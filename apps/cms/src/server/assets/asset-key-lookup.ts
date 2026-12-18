import { and, eq, inArray, or } from 'drizzle-orm'

import { db } from '#/db'
import type { DbReader } from '#/db'
import { asset, assetRetiredFile } from '#/db/schema'

/* Database lookups for the asset keys described in asset-keys.ts. */

/** Retired keys per asset id. */
export async function retiredKeysByAsset(
  assetIds: readonly string[],
  connection: DbReader = db,
): Promise<Map<string, string[]>> {
  const byAsset = new Map<string, string[]>()
  if (assetIds.length === 0) return byAsset
  const rows = await connection
    .select({
      assetId: assetRetiredFile.assetId,
      storageKey: assetRetiredFile.storageKey,
    })
    .from(assetRetiredFile)
    .where(inArray(assetRetiredFile.assetId, [...assetIds]))
  for (const row of rows) {
    const list = byAsset.get(row.assetId) ?? []
    list.push(row.storageKey)
    byAsset.set(row.assetId, list)
  }
  return byAsset
}

/** What a file request needs to know about the asset that owns a key. */
export type KeyOwner = {
  assetId: string
  organizationId: string
  /** The type and width of the file under this key, which may be an older one. */
  mimeType: string
  width: number | null
}

/**
 * The asset that owns `storageKey` as its current, original or retired file.
 * Undefined when no asset does (deleted, or not an asset key).
 */
export async function assetOwningKey(
  storageKey: string,
  connection: DbReader = db,
): Promise<KeyOwner | undefined> {
  const row = (
    await connection
      .select({
        id: asset.id,
        organizationId: asset.organizationId,
        originalStorageKey: asset.originalStorageKey,
        mimeType: asset.mimeType,
        width: asset.width,
        originalMimeType: asset.originalMimeType,
        originalWidth: asset.originalWidth,
      })
      .from(asset)
      .where(
        or(
          eq(asset.storageKey, storageKey),
          eq(asset.originalStorageKey, storageKey),
        ),
      )
      .limit(1)
  ).at(0)
  if (row) {
    const original =
      row.originalStorageKey === storageKey && row.originalMimeType !== null
    return {
      assetId: row.id,
      organizationId: row.organizationId,
      mimeType: original ? (row.originalMimeType as string) : row.mimeType,
      width: original ? row.originalWidth : row.width,
    }
  }
  const retired = (
    await connection
      .select({
        assetId: assetRetiredFile.assetId,
        organizationId: assetRetiredFile.organizationId,
      })
      .from(assetRetiredFile)
      .where(eq(assetRetiredFile.storageKey, storageKey))
      .limit(1)
  ).at(0)
  // Retired files are always the optimizer's WebPs; their width is not kept.
  return retired
    ? { ...retired, mimeType: 'image/webp', width: null }
    : undefined
}

/**
 * The organization's assets among these storage keys, matched by current,
 * original or retired key, with the keys that matched each one.
 */
export async function assetsByAnyKey<T extends { id: string }>(
  organizationId: string,
  storageKeys: readonly string[],
  load: (ids: string[]) => Promise<T[]>,
  connection: DbReader = db,
): Promise<{ row: T; keys: string[] }[]> {
  if (storageKeys.length === 0) return []
  const wantedSet = new Set(storageKeys)
  const wanted = [...wantedSet]
  const [direct, retired] = await Promise.all([
    connection
      .select({
        id: asset.id,
        storageKey: asset.storageKey,
        originalStorageKey: asset.originalStorageKey,
      })
      .from(asset)
      .where(
        and(
          eq(asset.organizationId, organizationId),
          or(
            inArray(asset.storageKey, wanted),
            inArray(asset.originalStorageKey, wanted),
          ),
        ),
      ),
    connection
      .select({
        id: assetRetiredFile.assetId,
        storageKey: assetRetiredFile.storageKey,
      })
      .from(assetRetiredFile)
      .where(
        and(
          eq(assetRetiredFile.organizationId, organizationId),
          inArray(assetRetiredFile.storageKey, wanted),
        ),
      ),
  ])
  const keysById = new Map<string, Set<string>>()
  const add = (id: string, key: string | null) => {
    if (!key || !wantedSet.has(key)) return
    const set = keysById.get(id) ?? new Set<string>()
    set.add(key)
    keysById.set(id, set)
  }
  for (const row of direct) {
    add(row.id, row.storageKey)
    add(row.id, row.originalStorageKey)
  }
  for (const row of retired) add(row.id, row.storageKey)
  if (keysById.size === 0) return []
  const rows = await load([...keysById.keys()])
  return rows.map((row) => ({ row, keys: [...(keysById.get(row.id) ?? [])] }))
}
