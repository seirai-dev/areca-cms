import { and, count, eq, inArray, sql } from 'drizzle-orm'

import { db } from '#/db'
import { asset, imageOptimizationJob, organization } from '#/db/schema'
import { m } from '#/paraglide/messages'
import { audit } from '#/server/audit'
import { NotFoundError } from '#/server/content/errors'

import { cancelQueuedJobs, createRun } from './runs'
import { IS_OPTIMIZED } from './status'
import { swapAssetFile } from './swap'

/* Agency actions on single jobs, single assets and clients. */

export type RestoreOriginalResult =
  /** The asset serves its original again and no run touches it (D15). */
  | { status: 'restored' }
  /** The asset does not serve an optimizer WebP (never optimized, or restored already). */
  | { status: 'not_optimized' }

/**
 * D15: restores one asset's original right away, without the queue: the swap
 * only points the row back at the original key and rewrites references (no
 * encode, no upload), so it is quick and works while the library lane is
 * paused. A queued job of the asset is cancelled first; a running one ends as
 * `skipped` when it reaches its swap (`keep_original`). The restore is
 * recorded as a finished `restore` job so it shows in History.
 */
export async function restoreAssetOriginal(
  assetId: string,
  tries = 3,
): Promise<RestoreOriginalResult> {
  const row = (
    await db.select().from(asset).where(eq(asset.id, assetId)).limit(1)
  ).at(0)
  if (!row) throw new NotFoundError(m.server_asset_not_found())
  if (!row.originalStorageKey || row.originalStorageKey === row.storageKey)
    return { status: 'not_optimized' }
  await db.transaction((tx) =>
    cancelQueuedJobs(tx, eq(imageOptimizationJob.assetId, assetId)),
  )
  const before = { size: row.size, width: row.width, height: row.height }
  const after = {
    size: row.originalSize ?? row.size,
    width: row.originalWidth,
    height: row.originalHeight,
  }
  const swapped = await swapAssetFile({
    assetId: row.id,
    organizationId: row.organizationId,
    expectedStorageKey: row.storageKey,
    target: { kind: 'original' },
    result: { kind: 'restore', outcome: 'restored', before, after },
    skipIfKeepOriginal: false,
  })
  if (swapped.status === 'gone')
    throw new NotFoundError(m.server_asset_not_found())
  // A job swapped the file in the moment between the read and the swap:
  // try once more against the new file.
  if (swapped.status === 'stale' && tries > 1)
    return restoreAssetOriginal(assetId, tries - 1)
  if (swapped.status !== 'swapped') return { status: 'not_optimized' }
  await db.insert(imageOptimizationJob).values({
    assetId: row.id,
    organizationId: row.organizationId,
    lane: 'library',
    kind: 'restore',
    status: 'done',
    attempts: 1,
    beforeSize: before.size,
    beforeWidth: before.width,
    beforeHeight: before.height,
    afterSize: after.size,
    afterWidth: after.width,
    afterHeight: after.height,
    startedAt: sql`now()`,
    finishedAt: sql`now()`,
  })
  return { status: 'restored' }
}

/** How many of the client's images serve an optimizer WebP: the D16 dialog's N. */
export async function countClientOptimizedImages(
  organizationId: string,
): Promise<number> {
  const row = (
    await db
      .select({ n: count() })
      .from(asset)
      .where(
        and(
          eq(asset.organizationId, organizationId),
          eq(asset.optimizationKeepOriginal, false),
          IS_OPTIMIZED,
        ),
      )
  ).at(0)
  return Number(row?.n ?? 0)
}

export type ClientOptimizationResult = {
  disabled: boolean
  /** Queued optimize and re-optimize jobs of the client that were cancelled. */
  cancelled: number
  /** The `restore` run, when originals were asked for and there were any. */
  restoreRunId: string | null
  restoreQueued: number
}

/**
 * D16: "Do not optimize images" for one client. Turning it on cancels the
 * client's queued optimize and re-optimize jobs (running ones finish) and,
 * with `restoreOriginals`, queues `restore` jobs for its optimized images in
 * a library run of mode `restore`, so they show in Runs and History. Turning
 * it off starts nothing. A change is logged in the activity log; saving the
 * value it already has changes and logs nothing.
 */
export async function setClientImageOptimization(input: {
  organizationId: string
  disabled: boolean
  restoreOriginals: boolean
  actorId: string
}): Promise<ClientOptimizationResult> {
  return db.transaction(async (tx) => {
    const client = (
      await tx
        .select({
          id: organization.id,
          disabled: organization.imageOptimizationDisabled,
        })
        .from(organization)
        .where(eq(organization.id, input.organizationId))
        .for('update')
    ).at(0)
    if (!client) throw new NotFoundError(m.server_organization_not_found())
    if (client.disabled !== input.disabled) {
      await tx
        .update(organization)
        .set({ imageOptimizationDisabled: input.disabled })
        .where(eq(organization.id, client.id))
      await audit(
        {
          organizationId: client.id,
          actorId: input.actorId,
          action: input.disabled
            ? 'organization.image_optimization_disabled'
            : 'organization.image_optimization_enabled',
          targetType: 'organization',
          targetId: client.id,
          meta: input.disabled
            ? { restoreOriginals: input.restoreOriginals }
            : undefined,
        },
        tx,
      )
    }
    const result: ClientOptimizationResult = {
      disabled: input.disabled,
      cancelled: 0,
      restoreRunId: null,
      restoreQueued: 0,
    }
    if (!input.disabled) return result
    result.cancelled = await cancelQueuedJobs(
      tx,
      and(
        eq(imageOptimizationJob.organizationId, client.id),
        inArray(imageOptimizationJob.kind, ['optimize', 'reoptimize']),
      )!,
    )
    if (input.restoreOriginals) {
      const run = await createRun(tx, {
        mode: 'restore',
        scope: { kind: 'clients', ids: [client.id] },
        actorId: input.actorId,
      })
      result.restoreRunId = run.runId
      result.restoreQueued = run.queued
    }
    return result
  })
}

/** Cancels one queued job. False when it is not queued (running, finished, gone). */
export async function cancelImageJob(jobId: string): Promise<boolean> {
  const cancelled = await db.transaction((tx) =>
    cancelQueuedJobs(tx, eq(imageOptimizationJob.id, jobId)),
  )
  return cancelled > 0
}

export type RetryImageJobResult =
  | { status: 'queued' }
  /** The asset already has an open job; the failed one was cleared. */
  | { status: 'already_queued' }
  | { status: 'not_failed' }
  /** An optimize job of a client marked "Do not optimize" (D16). */
  | { status: 'client_opted_out' }

/**
 * Puts a failed job back in its lane with fresh attempts (D19). When the
 * asset meanwhile got another open job, the failed one is simply cleared.
 */
export async function retryImageJob(
  jobId: string,
): Promise<RetryImageJobResult> {
  return db.transaction(async (tx) => {
    const job = (
      await tx
        .select()
        .from(imageOptimizationJob)
        .where(eq(imageOptimizationJob.id, jobId))
        .for('update')
    ).at(0)
    if (job?.status !== 'failed') return { status: 'not_failed' }
    if (job.kind !== 'restore') {
      const client = (
        await tx
          .select({ disabled: organization.imageOptimizationDisabled })
          .from(organization)
          .where(eq(organization.id, job.organizationId))
      ).at(0)
      if (client?.disabled) return { status: 'client_opted_out' }
    }
    const open = (
      await tx
        .select({ id: imageOptimizationJob.id })
        .from(imageOptimizationJob)
        .where(
          and(
            eq(imageOptimizationJob.assetId, job.assetId),
            inArray(imageOptimizationJob.status, ['queued', 'running']),
          ),
        )
        .limit(1)
    ).at(0)
    if (open) {
      await tx
        .delete(imageOptimizationJob)
        .where(eq(imageOptimizationJob.id, job.id))
      return { status: 'already_queued' }
    }
    await tx
      .update(imageOptimizationJob)
      .set({
        status: 'queued',
        attempts: 0,
        nextAttemptAt: sql`now()`,
        leaseUntil: null,
        error: null,
        startedAt: null,
        finishedAt: null,
      })
      .where(eq(imageOptimizationJob.id, job.id))
    await tx
      .update(asset)
      .set({ optimizationStatus: 'queued' })
      .where(eq(asset.id, job.assetId))
    return { status: 'queued' }
  })
}

/**
 * Removes a failed job from History (D19). The asset keeps its file and its
 * `failed` status, so the next "Optimize new images" run picks it up again.
 */
export async function dismissImageJob(jobId: string): Promise<boolean> {
  const removed = await db
    .delete(imageOptimizationJob)
    .where(
      and(
        eq(imageOptimizationJob.id, jobId),
        eq(imageOptimizationJob.status, 'failed'),
      ),
    )
    .returning({ id: imageOptimizationJob.id })
  return removed.length > 0
}
