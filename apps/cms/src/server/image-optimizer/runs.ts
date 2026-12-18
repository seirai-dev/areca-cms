import { and, eq, inArray, notExists, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'

import { db } from '#/db'
import type { Tx } from '#/db'
import {
  asset,
  imageOptimizationJob,
  imageOptimizationRun,
  organization,
  site,
} from '#/db/schema'
import { OPTIMIZABLE_MIME_TYPES } from '#/lib/image-optimizer'
import type {
  ImageOptimizationKind,
  ImageOptimizationRunMode,
  ImageOptimizationRunScope,
} from '#/lib/image-optimizer'
import { siteAssets } from '#/server/assets/site-scope'

import { IS_OPTIMIZED, STATUS_BEFORE_QUEUE, restingStatus } from './status'

/** Jobs are inserted this many at a time. */
const ENQUEUE_BATCH = 500
/** Site-scope asset ids are matched this many at a time (bind parameter limit). */
const SCOPE_ID_CHUNK = 5000

const OPTIMIZABLE = [...OPTIMIZABLE_MIME_TYPES]

const KIND_OF_MODE: Record<ImageOptimizationRunMode, ImageOptimizationKind> = {
  new: 'optimize',
  reoptimize: 'reoptimize',
  restore: 'restore',
}

/**
 * The assets a run of `mode` queues, before scope:
 * - never a restored asset (`keep_original`, D15);
 * - optimize and re-optimize skip opted-out clients (D16) and anything that
 *   is not a JPEG, PNG or WebP (D4: those would only end as `skipped`);
 * - `new` takes assets never optimized: status `none` or `failed` (D13);
 * - `reoptimize` takes every raster asset, re-encoded from its original;
 * - `restore` takes assets serving an optimizer WebP.
 */
function modeFilter(mode: ImageOptimizationRunMode): SQL {
  const notKept = eq(asset.optimizationKeepOriginal, false)
  if (mode === 'restore') return and(notKept, IS_OPTIMIZED) as SQL
  const clientOn = eq(organization.imageOptimizationDisabled, false)
  if (mode === 'new')
    return and(
      notKept,
      clientOn,
      inArray(asset.optimizationStatus, ['none', 'failed']),
      inArray(asset.mimeType, OPTIMIZABLE),
    ) as SQL
  return and(
    notKept,
    clientOn,
    inArray(
      sql`coalesce(${asset.originalMimeType}, ${asset.mimeType})`,
      OPTIMIZABLE,
    ),
  ) as SQL
}

/**
 * D12: the asset ids a site scope covers. A site means the assets its content
 * references (entries, globals and revisions, not only publications) plus its
 * own uploads (`originSiteId`), the same set the site's AI connection sees
 * (`siteAssets`). A dev environment shares its client's media, so its scope
 * is read the same way.
 */
async function siteScopeAssetIds(
  siteIds: readonly string[],
): Promise<string[]> {
  if (siteIds.length === 0) return []
  const sites = await db
    .select({ id: site.id, organizationId: site.organizationId })
    .from(site)
    .where(inArray(site.id, [...siteIds]))
  const ids = new Set<string>()
  for (const row of sites) {
    for (const item of await siteAssets(row.organizationId, row.id))
      ids.add(item.id)
  }
  return [...ids]
}

/** Candidates of `mode` within `scope`: asset and client ids. */
async function runCandidates(
  tx: Tx,
  mode: ImageOptimizationRunMode,
  scope: ImageOptimizationRunScope,
  siteAssetIds: readonly string[] | null,
): Promise<{ id: string; organizationId: string }[]> {
  const select = (scoped?: SQL) =>
    tx
      .select({ id: asset.id, organizationId: asset.organizationId })
      .from(asset)
      .innerJoin(organization, eq(organization.id, asset.organizationId))
      .where(and(modeFilter(mode), scoped))
      .orderBy(asset.createdAt, asset.id)
  if (scope.kind === 'all') return select()
  if (scope.kind === 'clients')
    return scope.ids.length
      ? select(inArray(asset.organizationId, scope.ids))
      : []
  const ids = siteAssetIds ?? []
  const rows: { id: string; organizationId: string }[] = []
  for (let i = 0; i < ids.length; i += SCOPE_ID_CHUNK)
    rows.push(
      ...(await select(inArray(asset.id, ids.slice(i, i + SCOPE_ID_CHUNK)))),
    )
  return rows
}

/**
 * Queues one job per asset in the library lane and marks those assets
 * `queued`. An asset with an open job keeps it (the partial unique index);
 * returns how many were queued.
 */
async function enqueueBatch(
  tx: Tx,
  rows: readonly { id: string; organizationId: string }[],
  kind: ImageOptimizationKind,
  runId: string,
): Promise<number> {
  let queued = 0
  for (let i = 0; i < rows.length; i += ENQUEUE_BATCH) {
    const chunk = rows.slice(i, i + ENQUEUE_BATCH)
    const inserted = await tx
      .insert(imageOptimizationJob)
      .values(
        chunk.map((row) => ({
          assetId: row.id,
          organizationId: row.organizationId,
          lane: 'library' as const,
          kind,
          runId,
        })),
      )
      .onConflictDoNothing({
        target: imageOptimizationJob.assetId,
        where: sql`${imageOptimizationJob.status} in ('queued', 'running')`,
      })
      .returning({ assetId: imageOptimizationJob.assetId })
    if (inserted.length === 0) continue
    await tx
      .update(asset)
      .set({ optimizationStatus: 'queued' })
      .where(
        inArray(
          asset.id,
          inserted.map((row) => row.assetId),
        ),
      )
    queued += inserted.length
  }
  return queued
}

export type StartedRun = {
  runId: string
  /** Jobs queued. 0 means nothing in scope needed work; the run is already done. */
  queued: number
}

/**
 * Starts a library run (D12, D13): creates the run and queues every
 * candidate in one transaction, so the worker never sees a half-queued run
 * as finished. A run with nothing to do is stored as `done` straight away.
 */
export async function startImageOptimizationRun(input: {
  mode: ImageOptimizationRunMode
  scope: ImageOptimizationRunScope
  actorId: string | null
}): Promise<StartedRun> {
  const siteAssetIds =
    input.scope.kind === 'sites'
      ? await siteScopeAssetIds(input.scope.ids)
      : null
  return db.transaction((tx) => createRun(tx, { ...input, siteAssetIds }))
}

/** The transactional half of `startImageOptimizationRun`. */
export async function createRun(
  tx: Tx,
  input: {
    mode: ImageOptimizationRunMode
    scope: ImageOptimizationRunScope
    actorId: string | null
    siteAssetIds?: readonly string[] | null
  },
): Promise<StartedRun> {
  const run = (
    await tx
      .insert(imageOptimizationRun)
      .values({
        mode: input.mode,
        scope: input.scope,
        createdBy: input.actorId,
      })
      .returning({ id: imageOptimizationRun.id })
  ).at(0)
  if (!run) throw new Error('Could not create the run.')
  const candidates = await runCandidates(
    tx,
    input.mode,
    input.scope,
    input.siteAssetIds ?? null,
  )
  const queued = await enqueueBatch(
    tx,
    candidates,
    KIND_OF_MODE[input.mode],
    run.id,
  )
  if (queued === 0)
    await tx
      .update(imageOptimizationRun)
      .set({ status: 'done', finishedAt: sql`now()` })
      .where(eq(imageOptimizationRun.id, run.id))
  return { runId: run.id, queued }
}

/**
 * Cancels queued jobs matching `where` and puts their assets back at the
 * status they had before. Running jobs finish. Returns how many were cancelled.
 */
export async function cancelQueuedJobs(tx: Tx, where: SQL): Promise<number> {
  const cancelled = await tx
    .update(imageOptimizationJob)
    .set({
      status: 'cancelled',
      leaseUntil: null,
      finishedAt: sql`now()`,
    })
    .where(and(eq(imageOptimizationJob.status, 'queued'), where))
    .returning({ assetId: imageOptimizationJob.assetId })
  await settleCancelledAssets(
    tx,
    cancelled.map((row) => row.assetId),
  )
  return cancelled.length
}

/**
 * After their jobs were cancelled, assets go back to what the last finished
 * attempt left behind.
 */
export async function settleCancelledAssets(tx: Tx, assetIds: string[]) {
  if (assetIds.length === 0) return
  await tx
    .update(asset)
    .set({ optimizationStatus: restingStatus(STATUS_BEFORE_QUEUE) })
    .where(inArray(asset.id, assetIds))
}

/**
 * Cancels a run: its queued jobs are cancelled, running ones finish (their
 * result stands). Returns false when the run is unknown or already over.
 */
export async function cancelImageOptimizationRun(
  runId: string,
): Promise<{ cancelled: boolean; jobs: number }> {
  return db.transaction(async (tx) => {
    const run = (
      await tx
        .update(imageOptimizationRun)
        .set({ status: 'cancelled', finishedAt: sql`now()` })
        .where(
          and(
            eq(imageOptimizationRun.id, runId),
            eq(imageOptimizationRun.status, 'active'),
          ),
        )
        .returning({ id: imageOptimizationRun.id })
    ).at(0)
    if (!run) return { cancelled: false, jobs: 0 }
    const jobs = await cancelQueuedJobs(
      tx,
      eq(imageOptimizationJob.runId, runId),
    )
    return { cancelled: true, jobs }
  })
}

/**
 * Marks active runs with no queued or running job left as `done`. Called by
 * the worker every tick; cheap, as only active runs are read.
 */
export async function finishIdleRuns(): Promise<number> {
  const done = await db
    .update(imageOptimizationRun)
    .set({ status: 'done', finishedAt: sql`now()` })
    .where(
      and(
        eq(imageOptimizationRun.status, 'active'),
        notExists(
          db
            .select({ one: sql`1` })
            .from(imageOptimizationJob)
            .where(
              and(
                eq(imageOptimizationJob.runId, imageOptimizationRun.id),
                inArray(imageOptimizationJob.status, ['queued', 'running']),
              ),
            ),
        ),
      ),
    )
    .returning({ id: imageOptimizationRun.id })
  return done.length
}
