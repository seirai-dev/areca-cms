import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'

import { asset } from '#/db/schema'
import type { AssetOptimizationStatus } from '#/lib/image-optimizer'

/**
 * The status an asset rests at once it has no open job. An asset serving an
 * optimizer WebP stays `optimized` whatever a later job did; a restored one
 * (`keep_original`, D15) is `none`, so editors never see "Optimized" for it.
 * Otherwise `fallback`.
 */
export function restingStatus(fallback: AssetOptimizationStatus | SQL): SQL {
  return sql`case
    when ${asset.optimizationKeepOriginal} then 'none'
    when ${asset.originalStorageKey} is not null
      and ${asset.storageKey} <> ${asset.originalStorageKey}
    then 'optimized'
    else ${fallback} end`
}

/**
 * After a queued job is cancelled: what the last finished attempt left behind
 * (`skipped` when it found nothing to gain, else `none`).
 */
export const STATUS_BEFORE_QUEUE: SQL = sql`case
  when ${asset.optimizationResult} ->> 'outcome' = 'skipped' then 'skipped'
  else 'none' end`

/** Optimized now: serving an optimizer WebP instead of its original. */
export const IS_OPTIMIZED: SQL = sql`(${asset.originalStorageKey} is not null
  and ${asset.storageKey} <> ${asset.originalStorageKey})`
