import { db } from '#/db'
import type { DbReader } from '#/db'
import { RICHTEXT_MAX_DEPTH, RICHTEXT_MAX_NODES } from '#/lib/content-limits'

import { assetOwningKey } from './asset-key-lookup'

/** Legacy editor images store a URL; keep the same tenant boundary as image IDs. */
export async function richTextAssetsAuthorized(
  value: unknown,
  organizationId: string,
  connection: DbReader = db,
): Promise<boolean> {
  // Iterative and bounded: the document is untrusted and may be nested deeply.
  const stack: unknown[] = [value]
  let visited = 0
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current || typeof current !== 'object') continue
    if (++visited > RICHTEXT_MAX_NODES) return false
    if (Array.isArray(current)) {
      for (const child of current) stack.push(child)
      continue
    }
    const node = current as {
      type?: string
      attrs?: { src?: unknown }
      content?: unknown
    }
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      let path: string
      try {
        path = decodeURIComponent(
          new URL(node.attrs.src, 'http://asset.local').pathname,
        )
      } catch {
        return false
      }
      const prefix = '/api/assets/file/'
      if (path.startsWith(prefix)) {
        // Current, original or retired key of one of the organization's assets.
        const owner = await assetOwningKey(
          path.slice(prefix.length),
          connection,
        )
        if (owner?.organizationId !== organizationId) return false
      }
    }
    stack.push(node.content)
  }
  return true
}

const ASSET_PATH_PREFIX = '/api/assets/file/'

/**
 * Synchronous counterpart of the traversal above: the storage keys of embedded
 * organization assets, and whether any image `src` is malformed (which makes
 * the document unauthorized, exactly as `richTextAssetsAuthorized` decides).
 */
export function richTextAssetRefs(value: unknown): {
  storageKeys: string[]
  malformed: boolean
} {
  const storageKeys: string[] = []
  let malformed = false
  const stack: unknown[] = [value]
  let visited = 0
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    if (++visited > RICHTEXT_MAX_NODES) {
      malformed = true
      break
    }
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child)
      continue
    }
    const item = node as {
      type?: string
      attrs?: { src?: unknown }
      content?: unknown
    }
    if (item.type === 'image' && typeof item.attrs?.src === 'string') {
      try {
        const path = decodeURIComponent(
          new URL(item.attrs.src, 'http://asset.local').pathname,
        )
        if (path.startsWith(ASSET_PATH_PREFIX))
          storageKeys.push(path.slice(ASSET_PATH_PREFIX.length))
      } catch {
        malformed = true
      }
    }
    stack.push(item.content)
  }
  return { storageKeys, malformed }
}

/** Same decision as `richTextAssetsAuthorized`, answered from a preloaded lookup. */
export function richTextAssetsAuthorizedFrom(
  value: unknown,
  lookup: { byStorageKey: Map<string, unknown> },
): boolean {
  const refs = richTextAssetRefs(value)
  return (
    !refs.malformed && refs.storageKeys.every((k) => lookup.byStorageKey.has(k))
  )
}

/** The decoded storage key an asset file URL names; null for any other URL. */
function assetKeyOfUrl(url: string): string | null {
  try {
    const path = decodeURIComponent(new URL(url, 'http://asset.local').pathname)
    return path.startsWith(ASSET_PATH_PREFIX)
      ? path.slice(ASSET_PATH_PREFIX.length)
      : null
  } catch {
    return null
  }
}

type RichTextNode = {
  type?: string
  attrs?: { src?: unknown }
  marks?: unknown
  content?: unknown
}

type LinkMark = { type?: unknown; attrs?: { href?: unknown } }

function linkMarksOf(node: RichTextNode): LinkMark[] {
  if (!Array.isArray(node.marks)) return []
  return (node.marks as unknown[]).filter(
    (mark): mark is LinkMark =>
      !!mark &&
      typeof mark === 'object' &&
      (mark as LinkMark).type === 'link' &&
      typeof (mark as LinkMark).attrs?.href === 'string',
  )
}

/** Storage keys named by link hrefs that point at asset files. */
export function richTextAssetLinkKeys(value: unknown): string[] {
  const keys: string[] = []
  const stack: unknown[] = [value]
  let visited = 0
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    if (++visited > RICHTEXT_MAX_NODES) break
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child)
      continue
    }
    const item = node as RichTextNode
    for (const mark of linkMarksOf(item)) {
      const key = assetKeyOfUrl(mark.attrs?.href as string)
      if (key) keys.push(key)
    }
    stack.push(item.content)
  }
  return keys
}

/**
 * `url` pointing at `currentKey` in canonical form: the plain key, with the
 * same origin when the URL was absolute (and the same query and hash).
 */
function canonicalAssetUrl(url: string, currentKey: string): string {
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(url)
  const parsed = new URL(url, 'http://asset.local')
  const origin = absolute
    ? parsed.origin
    : url.startsWith('//')
      ? `//${parsed.host}`
      : ''
  return `${origin}${ASSET_PATH_PREFIX}${currentKey}${parsed.search}${parsed.hash}`
}

function canonicalized(url: string, currentKeys: ReadonlyMap<string, string>) {
  const key = assetKeyOfUrl(url)
  const current = key === null ? undefined : currentKeys.get(key)
  if (current === undefined) return url
  return canonicalAssetUrl(url, current)
}

/**
 * Rewrites image `src` and link `href` values that name an asset file by an
 * alias (a percent-encoded key, the asset's original or a retired key) to
 * `/api/assets/file/<current storage key>`. `currentKeys` maps every key the
 * organization's assets answer to onto their current key; URLs it does not
 * know stay as they are. Returns `value` itself when nothing changed.
 */
export function canonicalRichTextAssetUrls(
  value: unknown,
  currentKeys: ReadonlyMap<string, string>,
): unknown {
  const visit = (node: unknown, depth: number): unknown => {
    // Saved documents passed validateRichText, so this bound never cuts one.
    if (!node || typeof node !== 'object' || depth > 4 * RICHTEXT_MAX_DEPTH)
      return node
    if (Array.isArray(node)) {
      const next = node.map((child) => visit(child, depth + 1))
      return next.some((child, i) => child !== node[i]) ? next : node
    }
    const item = node as RichTextNode & Record<string, unknown>
    let next: (RichTextNode & Record<string, unknown>) | null = null
    if (item.type === 'image' && typeof item.attrs?.src === 'string') {
      const src = canonicalized(item.attrs.src, currentKeys)
      if (src !== item.attrs.src)
        next = { ...item, attrs: { ...item.attrs, src } }
    }
    if (Array.isArray(item.marks) && linkMarksOf(item).length > 0) {
      const before = item.marks as unknown[]
      const marks = before.map((mark) => {
        const link = mark as LinkMark | null
        if (link?.type !== 'link' || typeof link.attrs?.href !== 'string')
          return mark
        const href = canonicalized(link.attrs.href, currentKeys)
        return href === link.attrs.href
          ? mark
          : { ...link, attrs: { ...link.attrs, href } }
      })
      if (marks.some((mark, i) => mark !== before[i]))
        next = { ...(next ?? item), marks }
    }
    if (item.content !== undefined) {
      const content = visit(item.content, depth + 1)
      if (content !== item.content) next = { ...(next ?? item), content }
    }
    return next ?? node
  }
  return visit(value, 0)
}
