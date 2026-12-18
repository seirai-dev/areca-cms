import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { AnyColumn } from 'drizzle-orm'

import { getStorage } from '#/adapters'
import { db } from '#/db'
import type { Tx } from '#/db'
import {
  asset,
  assetRetiredFile,
  deletedContentArchive,
  entry,
  entryRevision,
  site,
} from '#/db/schema'
import type { AssetOptimizationResult } from '#/lib/image-optimizer'
import type { Asset } from '#/server/assets'
import {
  beginObjectUpload,
  completeObjectUpload,
  compensateObjectUpload,
} from '#/server/assets/storage-cleanup'
import { assetExclusiveLock } from '#/server/assets/usage'

/** What the asset switches to: freshly encoded bytes, or back to its original (restore). */
export type SwapTarget =
  | { kind: 'encoded'; bytes: Buffer; width: number; height: number }
  | { kind: 'original' }

export type SwapInput = {
  assetId: string
  organizationId: string
  /**
   * The asset's current key when the job read it. The swap is abandoned
   * (`stale`) if the asset has moved on since, so an older encode never
   * replaces a newer file.
   */
  expectedStorageKey: string
  target: SwapTarget
  /** Stored as `optimization_result`. */
  result: AssetOptimizationResult
  /** Optimize and re-optimize leave a restored asset alone (D15). */
  skipIfKeepOriginal: boolean
}

export type SwapOutcome =
  | {
      status: 'swapped'
      asset: Asset
      previousKey: string
      /** The previous WebP, now waiting for the retired-file sweep (D14). */
      retiredKey: string | null
      /** Content rows whose references were rewritten. */
      rewritten: number
    }
  /** The asset was deleted meanwhile. */
  | { status: 'gone' }
  /** The asset was restored to its original meanwhile. */
  | { status: 'kept_original' }
  /** The asset's file changed since the job read it. */
  | { status: 'stale' }
  /** Restore: there is no original to go back to, or it is already in use. */
  | { status: 'no_original' }

function withExtension(filename: string, extension: string) {
  const dot = filename.lastIndexOf('.')
  return `${dot > 0 ? filename.slice(0, dot) : filename}.${extension}`
}

function extensionOf(storageKey: string) {
  const dot = storageKey.lastIndexOf('.')
  return dot > storageKey.lastIndexOf('/') ? storageKey.slice(dot + 1) : 'bin'
}

/**
 * The commit step shared by optimize, re-optimize and restore
 * (docs/design/image-optimizer.md, "Engine"):
 *
 * 1. Encoded bytes go to a new key `<org>/<uuid>.webp`; keys are served
 *    immutable, so bytes under an existing key never change. Restore writes
 *    nothing: it points the asset back at its original key.
 * 2. One transaction, under the organization's exclusive asset lock (it
 *    excludes every attacher, so no save adds a reference to the old key
 *    mid-rewrite): reload the row, remember the original on the first
 *    optimization, point the row at the new file, rewrite references to the
 *    old key in place (D7) and retire the previous WebP when it was not the
 *    original (D14).
 * 3. When the new object ends up unused (any failure or abandoned swap), its
 *    upload is compensated.
 *
 * The rewrite is silent: no revision, status, `updatedAt`, content version,
 * activity or link-index writes, and publications are never touched.
 */
export async function swapAssetFile(input: SwapInput): Promise<SwapOutcome> {
  const newKey =
    input.target.kind === 'encoded'
      ? `${input.organizationId}/${crypto.randomUUID()}.webp`
      : null
  if (newKey && input.target.kind === 'encoded') {
    await beginObjectUpload(newKey)
  }
  let outcome: SwapOutcome
  try {
    if (newKey && input.target.kind === 'encoded') {
      await getStorage().put(newKey, input.target.bytes, 'image/webp')
    }
    outcome = await db.transaction((tx) => commitSwap(tx, input, newKey))
  } catch (error) {
    if (!newKey) throw error
    try {
      await compensateObjectUpload(newKey)
    } catch (cleanupError) {
      // The upload intent stays durable; the cleanup loop removes the object.
      throw new AggregateError(
        [error, cleanupError],
        'Swap failed; object cleanup is queued',
      )
    }
    throw error
  }
  // Abandoned: the new object is not used by anything.
  if (newKey && outcome.status !== 'swapped')
    await compensateObjectUpload(newKey)
  return outcome
}

async function commitSwap(
  tx: Tx,
  input: SwapInput,
  newKey: string | null,
): Promise<SwapOutcome> {
  await assetExclusiveLock(tx, input.organizationId)
  const row = (
    await tx
      .select()
      .from(asset)
      .where(
        and(
          eq(asset.id, input.assetId),
          eq(asset.organizationId, input.organizationId),
        ),
      )
      .for('update')
  ).at(0)
  if (!row) return { status: 'gone' }
  if (input.skipIfKeepOriginal && row.optimizationKeepOriginal)
    return { status: 'kept_original' }
  if (row.storageKey !== input.expectedStorageKey) return { status: 'stale' }

  const previousKey = row.storageKey
  let patch: Partial<typeof asset.$inferInsert>
  if (input.target.kind === 'encoded' && newKey) {
    patch = {
      // Set once, on the first optimization (D6).
      ...(row.originalStorageKey
        ? {}
        : {
            originalStorageKey: row.storageKey,
            originalMimeType: row.mimeType,
            originalSize: row.size,
            originalWidth: row.width,
            originalHeight: row.height,
          }),
      storageKey: newKey,
      mimeType: 'image/webp',
      size: input.target.bytes.byteLength,
      width: input.target.width,
      height: input.target.height,
      originalFilename: withExtension(row.originalFilename, 'webp'),
      optimizationStatus: 'optimized',
      optimizedAt: new Date(),
      optimizationResult: input.result,
    }
  } else {
    const original = row.originalStorageKey
    if (!original || original === row.storageKey || !row.originalMimeType)
      return { status: 'no_original' }
    patch = {
      storageKey: original,
      mimeType: row.originalMimeType,
      size: row.originalSize ?? row.size,
      width: row.originalWidth,
      height: row.originalHeight,
      originalFilename: withExtension(
        row.originalFilename,
        extensionOf(original),
      ),
      optimizationStatus: 'none',
      optimizationKeepOriginal: true,
      optimizationResult: input.result,
    }
  }
  const nextKey = patch.storageKey as string
  const updated = (
    await tx.update(asset).set(patch).where(eq(asset.id, row.id)).returning()
  ).at(0)
  if (!updated) return { status: 'gone' }
  if (newKey) await completeObjectUpload(tx, newKey)

  const rewritten = await rewriteAssetKey(
    tx,
    input.organizationId,
    previousKey,
    nextKey,
  )

  // The previous file was an optimizer WebP, not the original: it waits for
  // the sweep, which deletes it once nothing references it.
  const original = updated.originalStorageKey
  const retiredKey = previousKey !== original ? previousKey : null
  if (retiredKey) {
    await tx
      .insert(assetRetiredFile)
      .values({
        assetId: row.id,
        organizationId: input.organizationId,
        storageKey: retiredKey,
      })
      .onConflictDoNothing()
  }
  // A key in use again (the original on restore) is no longer retired.
  await tx
    .delete(assetRetiredFile)
    .where(
      and(
        eq(assetRetiredFile.assetId, row.id),
        eq(assetRetiredFile.storageKey, nextKey),
      ),
    )
  return {
    status: 'swapped',
    asset: updated,
    previousKey,
    retiredKey,
    rewritten,
  }
}

/** `column` with every `from` replaced by `to` in its JSON text. Null stays null. */
function replaced(column: AnyColumn, from: string, to: string) {
  return sql`replace(${column}::text, ${from}, ${to})::jsonb`
}

function mentions(columns: AnyColumn[], key: string) {
  return or(
    ...columns.map((column) => sql`strpos(${column}::text, ${key}) > 0`),
  )
}

/**
 * Rewrites `from` to `to` inside the organization's content (D7): entry
 * drafts, published and scheduled data and the dev-environment baseline
 * (globals are entries too), revisions and archived content. Keys are
 * `<org>/<uuid>.<ext>`, so a plain text replace only ever hits this file.
 * Publications are frozen and never rewritten. Must run under the
 * organization's exclusive asset lock. Returns the number of rows changed.
 */
export async function rewriteAssetKey(
  tx: Tx,
  organizationId: string,
  from: string,
  to: string,
): Promise<number> {
  const orgSites = tx
    .select({ id: site.id })
    .from(site)
    .where(eq(site.organizationId, organizationId))
  const entryColumns = [
    entry.draftData,
    entry.publishedData,
    entry.scheduledData,
    entry.originBaseline,
  ]
  const entries = await tx
    .update(entry)
    .set({
      draftData: replaced(entry.draftData, from, to),
      publishedData: replaced(entry.publishedData, from, to),
      scheduledData: replaced(entry.scheduledData, from, to),
      originBaseline: replaced(entry.originBaseline, from, to),
    })
    .where(and(inArray(entry.siteId, orgSites), mentions(entryColumns, from)))
    .returning({ id: entry.id })
  const revisions = await tx
    .update(entryRevision)
    .set({ data: replaced(entryRevision.data, from, to) })
    .where(
      and(
        inArray(
          entryRevision.entryId,
          tx
            .select({ id: entry.id })
            .from(entry)
            .where(inArray(entry.siteId, orgSites)),
        ),
        mentions([entryRevision.data], from),
      ),
    )
    .returning({ id: entryRevision.id })
  const archives = await tx
    .update(deletedContentArchive)
    .set({ data: replaced(deletedContentArchive.data, from, to) })
    .where(
      and(
        eq(deletedContentArchive.organizationId, organizationId),
        mentions([deletedContentArchive.data], from),
      ),
    )
    .returning({ id: deletedContentArchive.id })
  return entries.length + revisions.length + archives.length
}
