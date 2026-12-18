import { and, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm'

import { getStorage } from '#/adapters'
import { db } from '#/db'
import type { Tx } from '#/db'
import { asset, imageOptimizationJob } from '#/db/schema'
import { OPTIMIZABLE_MIME_TYPES } from '#/lib/image-optimizer'
import type {
  AssetOptimizationResult,
  AssetOptimizationStatus,
  ImageOptimizationJobStatus,
  ImageOptimizationLane,
  ImageOptimizationSkipReason,
} from '#/lib/image-optimizer'
import { readAll } from '#/server/assets/derived'
import { createLogger, redactString } from '#/server/log'

import { optimizeImage } from './encode'
import { encodeSettings, getImageOptimizerSettings } from './settings'
import { swapAssetFile } from './swap'

const log = createLogger('image-optimizer')

export type ImageJob = typeof imageOptimizationJob.$inferSelect
type AssetRow = typeof asset.$inferSelect

/** A claim holds its job this long; renewed while the job runs. */
export const IMAGE_JOB_LEASE_MS = 60_000
const LEASE_RENEW_MS = 15_000
/** D11: three retries, then `failed`. */
export const IMAGE_JOB_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000]
export const IMAGE_JOB_MAX_ATTEMPTS = IMAGE_JOB_RETRY_DELAYS_MS.length + 1

const LANES: ImageOptimizationLane[] = ['upload', 'library']

/**
 * Claims queued jobs up to each lane's concurrency, counted across every
 * replica: one transaction under a global advisory lock counts the lane's
 * running jobs with a live lease and takes the rest with SKIP LOCKED. The
 * upload lane is served first; a paused library lane claims nothing.
 */
export async function claimImageJobs(): Promise<ImageJob[]> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('image-optimizer-claim'))`,
    )
    const settings = await getImageOptimizerSettings(tx)
    const running = await tx
      .select({
        lane: imageOptimizationJob.lane,
        count: sql<number>`count(*)::int`,
      })
      .from(imageOptimizationJob)
      .where(
        and(
          eq(imageOptimizationJob.status, 'running'),
          sql`${imageOptimizationJob.leaseUntil} > now()`,
        ),
      )
      .groupBy(imageOptimizationJob.lane)
    const claimed: ImageJob[] = []
    for (const lane of LANES) {
      if (lane === 'library' && settings.libraryPaused) continue
      const limit =
        lane === 'upload'
          ? settings.uploadConcurrency
          : settings.libraryConcurrency
      const busy = running.find((row) => row.lane === lane)?.count ?? 0
      const free = limit - busy
      if (free <= 0) continue
      const due = await tx
        .select({ id: imageOptimizationJob.id })
        .from(imageOptimizationJob)
        .where(
          and(
            eq(imageOptimizationJob.lane, lane),
            eq(imageOptimizationJob.status, 'queued'),
            lte(imageOptimizationJob.nextAttemptAt, sql`now()`),
          ),
        )
        .orderBy(imageOptimizationJob.nextAttemptAt, imageOptimizationJob.id)
        .limit(free)
        .for('update', { skipLocked: true })
      if (due.length === 0) continue
      const rows = await tx
        .update(imageOptimizationJob)
        .set({
          status: 'running',
          attempts: sql`${imageOptimizationJob.attempts} + 1`,
          leaseUntil: sql`now() + make_interval(secs => ${IMAGE_JOB_LEASE_MS / 1000})`,
          startedAt: sql`now()`,
        })
        .where(
          inArray(
            imageOptimizationJob.id,
            due.map((row) => row.id),
          ),
        )
        .returning()
      await setAssetStatus(
        tx,
        rows.map((row) => row.assetId),
        'running',
      )
      claimed.push(...rows)
    }
    return claimed
  })
}

async function setAssetStatus(
  tx: Tx,
  assetIds: string[],
  status: AssetOptimizationStatus,
) {
  if (assetIds.length === 0) return
  await tx
    .update(asset)
    .set({ optimizationStatus: status })
    .where(inArray(asset.id, assetIds))
}

/**
 * Jobs whose worker stopped (lease expired) go back to the queue; the lost
 * run counts as an attempt. A job that already used its last attempt fails.
 */
export async function recoverExpiredImageJobs(): Promise<number> {
  return db.transaction(async (tx) => {
    const expired = and(
      eq(imageOptimizationJob.status, 'running'),
      lt(imageOptimizationJob.leaseUntil, sql`now()`),
    )
    const requeued = await tx
      .update(imageOptimizationJob)
      .set({ status: 'queued', leaseUntil: null, nextAttemptAt: sql`now()` })
      .where(
        and(expired, lt(imageOptimizationJob.attempts, IMAGE_JOB_MAX_ATTEMPTS)),
      )
      .returning({ assetId: imageOptimizationJob.assetId })
    await setAssetStatus(
      tx,
      requeued.map((row) => row.assetId),
      'queued',
    )
    const failed = await tx
      .update(imageOptimizationJob)
      .set({
        status: 'failed',
        leaseUntil: null,
        finishedAt: sql`now()`,
        error: 'The optimizer stopped before the image was finished.',
      })
      .where(
        and(
          expired,
          gte(imageOptimizationJob.attempts, IMAGE_JOB_MAX_ATTEMPTS),
        ),
      )
      .returning({ assetId: imageOptimizationJob.assetId })
    for (const row of failed) await settleAssetStatus(tx, row.assetId, 'failed')
    return requeued.length + failed.length
  })
}

/** The write matches only while this claim still owns the job. */
function ownedBy(job: Pick<ImageJob, 'id' | 'attempts'>) {
  return and(
    eq(imageOptimizationJob.id, job.id),
    eq(imageOptimizationJob.attempts, job.attempts),
    eq(imageOptimizationJob.status, 'running'),
  )
}

/** Keeps the lease alive while the job runs. A stale write is a no-op. */
function keepLease(job: ImageJob) {
  const timer = setInterval(() => {
    void db
      .update(imageOptimizationJob)
      .set({
        leaseUntil: sql`now() + make_interval(secs => ${IMAGE_JOB_LEASE_MS / 1000})`,
      })
      .where(ownedBy(job))
      .catch((error: unknown) =>
        log.error('image job lease renewal failed', {
          jobId: job.id,
          err: error,
        }),
      )
  }, LEASE_RENEW_MS)
  return () => clearInterval(timer)
}

/**
 * The asset's status once a job is over. An asset that already serves an
 * optimized file stays `optimized` whatever a later job did.
 */
async function settleAssetStatus(
  tx: Tx,
  assetId: string,
  status: AssetOptimizationStatus,
) {
  await tx
    .update(asset)
    .set({
      optimizationStatus: sql`case
        when ${asset.originalStorageKey} is not null
          and ${asset.storageKey} <> ${asset.originalStorageKey}
        then 'optimized' else ${status} end`,
    })
    .where(eq(asset.id, assetId))
}

type JobOutcome =
  | {
      status: Extract<ImageOptimizationJobStatus, 'done' | 'skipped'>
      reason?: ImageOptimizationSkipReason
      before?: { size: number; width: number | null; height: number | null }
      after?: { size: number; width: number | null; height: number | null }
    }
  /** The asset is gone; its job went with it. */
  | { status: 'gone' }

function sizeOf(row: AssetRow, which: 'current' | 'original') {
  return which === 'original' && row.originalStorageKey
    ? {
        size: row.originalSize ?? row.size,
        width: row.originalWidth,
        height: row.originalHeight,
      }
    : { size: row.size, width: row.width, height: row.height }
}

/** Encodes (or restores) one asset and swaps the result in. Throws to retry. */
async function runImageJob(job: ImageJob): Promise<JobOutcome> {
  const row = (
    await db.select().from(asset).where(eq(asset.id, job.assetId)).limit(1)
  ).at(0)
  if (!row) return { status: 'gone' }

  if (job.kind === 'restore') {
    const before = sizeOf(row, 'current')
    const result: AssetOptimizationResult = {
      kind: 'restore',
      outcome: 'restored',
      before,
      after: sizeOf(row, 'original'),
    }
    const swapped = await swapAssetFile({
      assetId: row.id,
      organizationId: row.organizationId,
      expectedStorageKey: row.storageKey,
      target: { kind: 'original' },
      result,
      skipIfKeepOriginal: false,
    })
    if (swapped.status === 'stale') throw new Error('The asset changed.')
    if (swapped.status === 'gone') return { status: 'gone' }
    if (swapped.status !== 'swapped')
      return { status: 'skipped', reason: 'no_original', before }
    return { status: 'done', before, after: result.after }
  }

  if (row.optimizationKeepOriginal)
    return { status: 'skipped', reason: 'no_original' }
  // Optimizing an optimized file would encode a WebP again; only a
  // re-optimize run goes back to the original (D13, D17).
  const fromOriginal = job.kind === 'reoptimize' && !!row.originalStorageKey
  if (job.kind === 'optimize' && row.originalStorageKey)
    return { status: 'skipped', reason: 'not_smaller' }
  const sourceKey = fromOriginal
    ? (row.originalStorageKey as string)
    : row.storageKey
  const sourceMime = fromOriginal
    ? (row.originalMimeType ?? row.mimeType)
    : row.mimeType
  const before = sizeOf(row, fromOriginal ? 'original' : 'current')
  if (!OPTIMIZABLE_MIME_TYPES.has(sourceMime))
    return { status: 'skipped', reason: 'unsupported_type', before }

  const object = await getStorage().get(sourceKey)
  if (!object) throw new Error('The image file is missing from storage.')
  const bytes = await readAll(object.body)
  const settings = encodeSettings(await getImageOptimizerSettings())
  const encoded = await optimizeImage(bytes, settings)
  if (encoded.kind === 'skipped') {
    await db
      .update(asset)
      .set({
        optimizationResult: {
          kind: job.kind,
          outcome: 'skipped',
          reason: encoded.reason,
          before,
          settings,
        },
      })
      .where(eq(asset.id, row.id))
    return { status: 'skipped', reason: encoded.reason, before }
  }
  const after = {
    size: encoded.size,
    width: encoded.width,
    height: encoded.height,
  }
  const swapped = await swapAssetFile({
    assetId: row.id,
    organizationId: row.organizationId,
    expectedStorageKey: row.storageKey,
    target: {
      kind: 'encoded',
      bytes: encoded.bytes,
      width: encoded.width,
      height: encoded.height,
    },
    result: { kind: job.kind, outcome: 'optimized', before, after, settings },
    skipIfKeepOriginal: true,
  })
  if (swapped.status === 'stale') throw new Error('The asset changed.')
  if (swapped.status === 'gone') return { status: 'gone' }
  if (swapped.status !== 'swapped')
    return { status: 'skipped', reason: 'no_original', before }
  return { status: 'done', before, after }
}

/** Runs one claimed job to its end: done, skipped, a retry, or failed. */
export async function processImageJob(job: ImageJob): Promise<void> {
  const stopLease = keepLease(job)
  try {
    let outcome: JobOutcome
    try {
      outcome = await runImageJob(job)
    } catch (error) {
      await retryOrFail(job, error)
      return
    }
    if (outcome.status === 'gone') return
    await db.transaction(async (tx) => {
      const finished = await tx
        .update(imageOptimizationJob)
        .set({
          status: outcome.status,
          leaseUntil: null,
          finishedAt: sql`now()`,
          error: null,
          beforeSize: outcome.before?.size ?? null,
          beforeWidth: outcome.before?.width ?? null,
          beforeHeight: outcome.before?.height ?? null,
          afterSize: outcome.after?.size ?? null,
          afterWidth: outcome.after?.width ?? null,
          afterHeight: outcome.after?.height ?? null,
        })
        .where(ownedBy(job))
        .returning({ id: imageOptimizationJob.id })
      if (finished.length === 0) return
      if (outcome.status === 'skipped')
        await settleAssetStatus(
          tx,
          job.assetId,
          job.kind === 'restore' ? 'none' : 'skipped',
        )
    })
  } finally {
    stopLease()
  }
}

/** D11: retry after 1, 5 and 15 minutes, then `failed`. The asset keeps its file. */
async function retryOrFail(job: ImageJob, error: unknown) {
  const message = redactString(
    error instanceof Error ? error.message : String(error),
  ).slice(0, 1000)
  const delay = IMAGE_JOB_RETRY_DELAYS_MS[job.attempts - 1] as
    number | undefined
  log.warn('image job failed', {
    jobId: job.id,
    assetId: job.assetId,
    attempts: job.attempts,
    retry: delay !== undefined,
    err: error,
  })
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(imageOptimizationJob)
      .set(
        delay === undefined
          ? {
              status: 'failed',
              leaseUntil: null,
              finishedAt: sql`now()`,
              error: message,
            }
          : {
              status: 'queued',
              leaseUntil: null,
              nextAttemptAt: new Date(Date.now() + delay),
              error: message,
            },
      )
      .where(ownedBy(job))
      .returning({ id: imageOptimizationJob.id })
    if (updated.length === 0) return
    if (delay === undefined) await settleAssetStatus(tx, job.assetId, 'failed')
    else await setAssetStatus(tx, [job.assetId], 'queued')
  })
}

export type ImageJobRunner = {
  /** Recovers expired leases, claims free slots and starts those jobs without awaiting them. */
  tick: () => Promise<void>
  inFlight: () => number
  /** Stops claiming and waits (bounded) for running jobs. True if all finished. */
  drain: (timeoutMs?: number) => Promise<boolean>
}

/**
 * The worker loop's side of the optimizer. `tick` never waits for a job, so
 * a slow library image never holds back the upload lane; the lane limits are
 * enforced by the claim, across replicas.
 */
export function createImageJobRunner(): ImageJobRunner {
  const running = new Set<Promise<void>>()
  let stopped = false
  return {
    async tick() {
      if (stopped) return
      await recoverExpiredImageJobs()
      const jobs = await claimImageJobs()
      for (const job of jobs) {
        const task: Promise<void> = processImageJob(job)
          .catch((error: unknown) =>
            log.error('image job run failed', { jobId: job.id, err: error }),
          )
          .finally(() => running.delete(task))
        running.add(task)
      }
    },
    inFlight: () => running.size,
    async drain(timeoutMs = 30_000) {
      stopped = true
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })
      const done = Promise.allSettled([...running]).then(() => true as const)
      return Promise.race([done, deadline]).finally(() => clearTimeout(timer))
    },
  }
}
