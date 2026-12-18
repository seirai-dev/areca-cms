/*
 * One asset can be served under several storage keys
 * (docs/design/image-optimizer.md): its current file, the original the
 * optimizer replaced (kept forever), and previous WebPs waiting for the
 * retired-file sweep. Content written before a swap, older publications and
 * stale editor tabs keep using the old keys, so usage, ownership and serving
 * treat every one of them as the same asset.
 */

/** An asset and the keys it answers to besides its current one. */
export type AssetKeys = {
  id: string
  storageKey: string
  originalStorageKey?: string | null
  /** Previous WebPs (`asset_retired_file`); leave out when not loaded. */
  retiredStorageKeys?: readonly string[]
}

/** Every storage key of the asset: current first, then original and retired. */
export function storageKeysOf(item: AssetKeys): string[] {
  const keys = [item.storageKey]
  if (item.originalStorageKey && item.originalStorageKey !== item.storageKey)
    keys.push(item.originalStorageKey)
  for (const key of item.retiredStorageKeys ?? [])
    if (!keys.includes(key)) keys.push(key)
  return keys
}
