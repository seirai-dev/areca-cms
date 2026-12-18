import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import type { AnyColumn } from 'drizzle-orm'

import { db } from '#/db'
import type { Tx } from '#/db'
import {
  asset,
  assetRetiredFile,
  deletedContentArchive,
  entry,
  entryRevision,
  imageOptimizationJob,
  publication,
  site,
} from '#/db/schema'
import { IMAGE_JOB_HISTORY_DAYS } from '#/lib/image-optimizer'
import { derivedStorageKeys } from '#/server/assets/derived'
import { queueObjectDeletion } from '#/server/assets/storage-cleanup'
import { assetExclusiveLock } from '#/server/assets/usage'
import { createLogger } from '#/server/log'

const log = createLogger('image-optimizer')

/** Retired files checked per sweep. */
export const RETIRED_SWEEP_BATCH = 50
/**
 * A retired file is first checked this long after its swap, so an editor tab
 * opened before the swap can still show (and save) it meanwhile.
 */
export const RETIRED_GRACE_MS = 60 * 60 * 1000
/** Finished jobs pruned per statement; a backlog is worked off over ticks. */
const PRUNE_BATCH = 1000

type RetiredRow = typeof assetRetiredFile.$inferSelect

function mentions(column: AnyColumn, needle: string) {
  return sql`strpos(${column}::text, ${needle}) > 0`
}

/**
 * Whether any content of the organization still names `storageKey` (D14):
 * entry drafts, published and scheduled data and dev baselines (globals are
 * entries), revisions, archived content and every publication. Matched on the
 * key's file name (`<uuid>.webp`, unique by construction) as plain text, so a
 * URL, a bare key or an escaped form all count. Conservative: any mention
 * keeps the file.
 */
async function keyStillReferenced(
  tx: Tx,
  organizationId: string,
  storageKey: string,
): Promise<boolean> {
  const tail = storageKey.slice(storageKey.lastIndexOf('/') + 1)
  const orgSites = tx
    .select({ id: site.id })
    .from(site)
    .where(eq(site.organizationId, organizationId))
  const checks = [
    tx
      .select({ one: sql`1` })
      .from(entry)
      .where(
        and(
          inArray(entry.siteId, orgSites),
          or(
            mentions(entry.draftData, tail),
            mentions(entry.publishedData, tail),
            mentions(entry.scheduledData, tail),
            mentions(entry.originBaseline, tail),
          ),
        ),
      )
      .limit(1),
    tx
      .select({ one: sql`1` })
      .from(entryRevision)
      .innerJoin(entry, eq(entry.id, entryRevision.entryId))
      .where(
        and(
          inArray(entry.siteId, orgSites),
          mentions(entryRevision.data, tail),
        ),
      )
      .limit(1),
    tx
      .select({ one: sql`1` })
      .from(publication)
      .where(
        and(
          inArray(publication.siteId, orgSites),
          mentions(publication.snapshot, tail),
        ),
      )
      .limit(1),
    tx
      .select({ one: sql`1` })
      .from(deletedContentArchive)
      .where(
        and(
          eq(deletedContentArchive.organizationId, organizationId),
          mentions(deletedContentArchive.data, tail),
        ),
      )
      .limit(1),
  ]
  for (const check of checks) if ((await check).length > 0) return true
  return false
}

/**
 * Checks one retired file under the organization's exclusive asset lock (no
 * save can add a reference meanwhile). Unreferenced: the object and its
 * thumbnails are queued in `storage_object_deletion` and the row is deleted,
 * in one transaction. Otherwise `last_checked_at` moves on.
 */
async function sweepOne(row: RetiredRow): Promise<'deleted' | 'kept'> {
  return db.transaction(async (tx) => {
    await assetExclusiveLock(tx, row.organizationId)
    const current = (
      await tx
        .select()
        .from(assetRetiredFile)
        .where(eq(assetRetiredFile.id, row.id))
        .for('update')
    ).at(0)
    if (!current) return 'kept'
    // Never delete a key an asset serves again.
    const owner = (
      await tx
        .select({ id: asset.id })
        .from(asset)
        .where(
          or(
            eq(asset.storageKey, current.storageKey),
            eq(asset.originalStorageKey, current.storageKey),
          ),
        )
        .limit(1)
    ).at(0)
    if (owner) {
      await tx
        .delete(assetRetiredFile)
        .where(eq(assetRetiredFile.id, current.id))
      return 'kept'
    }
    if (
      await keyStillReferenced(tx, current.organizationId, current.storageKey)
    ) {
      await tx
        .update(assetRetiredFile)
        .set({ lastCheckedAt: sql`now()` })
        .where(eq(assetRetiredFile.id, current.id))
      return 'kept'
    }
    for (const key of [
      current.storageKey,
      ...derivedStorageKeys(current.storageKey),
    ])
      await queueObjectDeletion(tx, key)
    await tx.delete(assetRetiredFile).where(eq(assetRetiredFile.id, current.id))
    return 'deleted'
  })
}

/**
 * D14: checks up to `limit` retired WebPs (retired over an hour ago), least
 * recently checked first, and deletes the ones nothing references any more. The storage cleanup loop
 * removes the objects. Returns the counts.
 */
export async function sweepRetiredFiles(
  limit = RETIRED_SWEEP_BATCH,
  options: { signal?: AbortSignal; now?: Date } = {},
): Promise<{ checked: number; deleted: number }> {
  const now = options.now ?? new Date()
  const due = await db
    .select()
    .from(assetRetiredFile)
    .where(
      lt(
        assetRetiredFile.retiredAt,
        new Date(now.getTime() - RETIRED_GRACE_MS),
      ),
    )
    .orderBy(
      sql`${assetRetiredFile.lastCheckedAt} asc nulls first`,
      asc(assetRetiredFile.retiredAt),
    )
    .limit(limit)
  let deleted = 0
  let checked = 0
  for (const row of due) {
    if (options.signal?.aborted) break
    try {
      if ((await sweepOne(row)) === 'deleted') deleted++
      checked++
    } catch (error) {
      log.error('retired file check failed', {
        storageKey: row.storageKey,
        err: error,
      })
    }
  }
  return { checked, deleted }
}

/**
 * D19: deletes done, skipped and cancelled jobs that finished more than 90
 * days ago, one bounded batch per call. Failed jobs stay until an agency
 * admin retries or dismisses them. Runs keep their row; their counts come
 * from the jobs still kept.
 */
export async function pruneImageJobs(now = new Date()): Promise<number> {
  const cutoff = new Date(
    now.getTime() - IMAGE_JOB_HISTORY_DAYS * 24 * 60 * 60 * 1000,
  )
  const old = db
    .select({ id: imageOptimizationJob.id })
    .from(imageOptimizationJob)
    .where(
      and(
        inArray(imageOptimizationJob.status, ['done', 'skipped', 'cancelled']),
        lt(imageOptimizationJob.finishedAt, cutoff),
      ),
    )
    .limit(PRUNE_BATCH)
  const removed = await db
    .delete(imageOptimizationJob)
    .where(inArray(imageOptimizationJob.id, old))
    .returning({ id: imageOptimizationJob.id })
  return removed.length
}
