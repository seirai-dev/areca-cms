import {
  canonicalRichTextAssetUrls,
  richTextAssetLinkKeys,
  richTextAssetRefs,
  richTextAssetsAuthorizedFrom,
} from '#/server/assets/richtext-ownership'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from '#/lib/zod'

import { db } from '#/db'
import type { DbReader } from '#/db'
import { asset, collection, entry } from '#/db/schema'
import { assetsByAnyKey } from '#/server/assets/asset-key-lookup'
import {
  ENTRY_DATA_MAX_BYTES,
  ID_MAX_LENGTH,
  MAX_FIELDS_PER_COLLECTION,
  SELECT_VALUE_MAX_LENGTH,
  SLUG_MAX_LENGTH,
  TEXTAREA_MAX_LENGTH,
  TEXT_MAX_LENGTH,
  URL_MAX_LENGTH,
} from '#/lib/content-limits'
import {
  I18N_KEY,
  LOCALE_KEY,
  SLUG_KEY,
  isTranslatable,
  isValidLocaleTag,
} from '#/lib/content-locale'
import { isEmptyRichText } from '#/lib/rich-text-empty'
import { SEO_KEY, entrySeoSchema, readEntrySeo } from '#/lib/seo'
import type { EntryData, Field } from '#/lib/types'
import { SLUG_PATTERN } from '#/lib/slug'
import { m } from '#/paraglide/messages'
import { validateRichText } from '#/server/richtext'

import { getCollection } from './collections.ts'
import { isPlainObject } from '#/lib/is-plain-object'

const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** Entry or section data as sent by a client: any object of field values, capped in field count. */
export const entryDataSchema = z
  .record(z.string(), z.unknown())
  .refine((data) => Object.keys(data).length <= MAX_FIELDS_PER_COLLECTION, {
    error: () => m.server_too_many_fields(),
  })

export type FieldError = { path: string; message: string }

export type ValidateEntryResult =
  { ok: true; data: EntryData } | { ok: false; errors: FieldError[] }

export type SchemaMode = 'strict' | 'partial'

function isIsoDateTime(value: string) {
  return (
    ISO_DATETIME.test(value) &&
    z.iso.date().safeParse(value.slice(0, 10)).success &&
    Number(value.slice(11, 13)) < 24 &&
    !Number.isNaN(Date.parse(value))
  )
}

function wrap(
  schema: z.ZodType,
  field: Field,
  mode: SchemaMode,
  allowEmptyString: boolean,
): z.ZodType {
  const empty: [z.ZodType, ...z.ZodType[]] = allowEmptyString
    ? [z.null(), z.literal('')]
    : [z.null()]

  if (mode === 'partial' || !field.required) {
    return z.union([schema, ...empty]).optional()
  }
  return schema
}

function schemaForField(field: Field, mode: SchemaMode): z.ZodType {
  switch (field.type) {
    case 'text':
    case 'textarea': {
      const max = field.type === 'text' ? TEXT_MAX_LENGTH : TEXTAREA_MAX_LENGTH
      if (field.required) {
        // A draft may leave a required value out (a translation can be saved
        // before the main language is filled in). Blank strings still fail.
        const required = z.string().min(1, m.server_required()).max(max)
        return mode === 'partial' ? required.optional() : required
      }
      return wrap(z.string().max(max), field, mode, true)
    }
    case 'slug':
      if (field.required) {
        const required = z
          .string()
          .min(1, m.server_required())
          .max(SLUG_MAX_LENGTH)
          .regex(SLUG_PATTERN, m.server_invalid_slug())
        return mode === 'partial' ? required.optional() : required
      }
      return wrap(
        z
          .string()
          .max(SLUG_MAX_LENGTH)
          .regex(SLUG_PATTERN, m.server_invalid_slug()),
        field,
        mode,
        true,
      )
    case 'richtext': {
      const richtext = z.any().superRefine((value, ctx) => {
        if (value != null && value !== '') {
          const errors = validateRichText(value)
          if (errors.length) {
            for (const message of errors)
              ctx.addIssue({ code: 'custom', message })
            return
          }
        }
        if (isEmptyRichText(value)) {
          if (mode === 'strict' && field.required) {
            ctx.addIssue({ code: 'custom', message: m.server_required() })
          }
          return
        }
      })
      if (mode === 'partial' || !field.required) {
        return richtext.optional()
      }
      return richtext
    }
    case 'image':
    case 'reference':
      return wrap(
        field.required && mode === 'strict'
          ? z.string().min(1).max(ID_MAX_LENGTH)
          : z.string().max(ID_MAX_LENGTH),
        field,
        mode,
        true,
      )
    case 'date':
      return wrap(z.iso.date(), field, mode, true)
    case 'datetime':
      return wrap(
        z.string().max(64).refine(isIsoDateTime, {
          message: m.server_invalid_datetime(),
        }),
        field,
        mode,
        true,
      )
    case 'select': {
      const options = field.options ?? []
      const selectSchema =
        options.length > 0
          ? z
              .string()
              .max(SELECT_VALUE_MAX_LENGTH)
              .refine((value) => options.includes(value), {
                message: m.server_select_must_be_one_of({
                  options: options.join(', '),
                }),
              })
          : z.string().max(SELECT_VALUE_MAX_LENGTH)
      return wrap(selectSchema, field, mode, true)
    }
    case 'boolean':
      return wrap(z.boolean(), field, mode, false)
    case 'number':
      return wrap(z.number(), field, mode, false)
    case 'url':
      return wrap(
        z
          .string()
          .max(URL_MAX_LENGTH)
          .url()
          .refine(
            (value) => {
              try {
                const parsed = new URL(value)
                return (
                  parsed.protocol === 'http:' || parsed.protocol === 'https:'
                )
              } catch {
                return false
              }
            },
            { message: m.server_invalid_url() },
          ),
        field,
        mode,
        true,
      )
  }
}

export function buildEntrySchema(
  fields: Field[],
  options: { mode?: SchemaMode } = {},
): z.ZodType {
  const mode = options.mode ?? 'strict'
  const shape: Record<string, z.ZodType> = {}
  for (const field of fields) {
    shape[field.key] = schemaForField(field, mode)
  }
  // Unknown keys are stripped here; writes reject them first (see
  // `findUnknownKeys` in `validateEntryData`).
  return z.object(shape)
}

/** Keys of `data` that no field declares. Own enumerable keys only. */
export function findUnknownKeys(
  fields: Field[],
  data: Record<string, unknown>,
): string[] {
  const declared = new Set(fields.map((field) => field.key))
  return Object.keys(data).filter(
    (key) =>
      key !== SEO_KEY &&
      key !== I18N_KEY &&
      key !== LOCALE_KEY &&
      !declared.has(key),
  )
}

/**
 * Copy of `data` holding only declared fields. Use this for stored data that
 * may predate a schema change (removed fields) before exporting it.
 */
export function pickDeclaredFields(
  fields: Field[],
  data: Record<string, unknown>,
): EntryData {
  const out: EntryData = {}
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(data, field.key)) {
      out[field.key] = data[field.key]
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, SEO_KEY)) {
    out[SEO_KEY] = data[SEO_KEY]
  }
  return out
}

function entryDataTooLarge(data: unknown): boolean {
  try {
    // JSON.stringify returns undefined for undefined input, despite its string type.
    const json = JSON.stringify(data) as string | undefined
    return Buffer.byteLength(json ?? '', 'utf8') > ENTRY_DATA_MAX_BYTES
  } catch {
    // Unserializable or nested past the engine's stack: reject either way.
    return true
  }
}

export function validateEntryData(
  fields: Field[],
  data: unknown,
  options: {
    mode?: SchemaMode
    /**
     * Set for incoming writes: unknown keys are rejected (instead of silently
     * stripped) and the total serialized size is capped.
     */
    write?: boolean
  } = {},
): ValidateEntryResult {
  if (data == null || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      errors: [{ path: '', message: m.server_expected_object() }],
    }
  }

  if (options.write) {
    const unknown = findUnknownKeys(fields, data as Record<string, unknown>)
    if (unknown.length > 0) {
      return {
        ok: false,
        errors: unknown.slice(0, 20).map((key) => ({
          path: key,
          message: m.server_unknown_field({ field: key }),
        })),
      }
    }
    if (entryDataTooLarge(data)) {
      return {
        ok: false,
        errors: [
          {
            path: '',
            message: m.server_entry_data_too_large({
              bytes: String(ENTRY_DATA_MAX_BYTES),
            }),
          },
        ],
      }
    }
  }

  const record = data as Record<string, unknown>
  const hasSeo = record[SEO_KEY] != null
  const result = buildEntrySchema(fields, options).safeParse(data)
  const seoResult = hasSeo ? entrySeoSchema.safeParse(record[SEO_KEY]) : null
  const languageErrors = validateLanguageData(fields, record)
  if (
    !result.success ||
    (seoResult && !seoResult.success) ||
    languageErrors.length
  ) {
    return {
      ok: false,
      errors: [
        ...(result.success ? [] : result.error.issues).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
        ...(seoResult && !seoResult.success ? seoResult.error.issues : []).map(
          (issue) => ({
            path: [SEO_KEY, ...issue.path].join('.'),
            message: issue.message,
          }),
        ),
        ...languageErrors,
      ],
    }
  }

  const parsed = result.data as EntryData
  if (seoResult?.success) parsed[SEO_KEY] = seoResult.data
  // Language data is not in the field schema, so zod strips it. Keep it as written.
  if (record[LOCALE_KEY] !== undefined) parsed[LOCALE_KEY] = record[LOCALE_KEY]
  if (record[I18N_KEY] !== undefined) parsed[I18N_KEY] = record[I18N_KEY]
  const dateErrors = validateDateOrder(fields, parsed)
  if (dateErrors.length > 0) {
    return { ok: false, errors: dateErrors }
  }

  return { ok: true, data: parsed }
}

/** Errors in the language keys (`$locale`, `$i18n`) of a write. */
export function validateLanguageData(
  fields: Field[],
  record: Record<string, unknown>,
): FieldError[] {
  return [...validateLocaleKey(record), ...validateTranslations(fields, record)]
}

function validateLocaleKey(record: Record<string, unknown>): FieldError[] {
  const value = record[LOCALE_KEY]
  if (value === undefined || value === null) return []
  if (typeof value === 'string' && isValidLocaleTag(value)) return []
  return [{ path: LOCALE_KEY, message: 'Invalid language code' }]
}

/**
 * Each `$i18n.<locale>` slot holds only translatable fields, `$seo` and
 * `$slug`. Its values use the same per-field schemas as the base, in partial
 * mode: a translation may be incomplete while it is a draft.
 */
function validateTranslations(
  fields: Field[],
  record: Record<string, unknown>,
): FieldError[] {
  const translations = record[I18N_KEY]
  if (translations === undefined || translations === null) return []
  if (typeof translations !== 'object' || Array.isArray(translations)) {
    return [{ path: I18N_KEY, message: m.server_expected_object() }]
  }
  const translatable = fields.filter(isTranslatable)
  const translatableKeys = new Set(translatable.map((field) => field.key))
  // A language may be a partial draft, so nothing in its slot is required.
  const slotSchema = buildEntrySchema(
    translatable.map((field) => ({ ...field, required: false })),
    { mode: 'partial' },
  )
  const errors: FieldError[] = []

  for (const [locale, slot] of Object.entries(translations)) {
    const path = `${I18N_KEY}.${locale}`
    if (!isValidLocaleTag(locale)) {
      errors.push({ path, message: 'Invalid language code' })
      continue
    }
    if (slot === undefined || slot === null) continue
    if (typeof slot !== 'object' || Array.isArray(slot)) {
      errors.push({ path, message: m.server_expected_object() })
      continue
    }
    const values = slot as Record<string, unknown>
    for (const key of Object.keys(values)) {
      if (key === SEO_KEY || key === SLUG_KEY || translatableKeys.has(key))
        continue
      errors.push({
        path: `${path}.${key}`,
        message: m.server_unknown_field({ field: key }),
      })
    }
    const parsed = slotSchema.safeParse(values)
    if (!parsed.success) {
      errors.push(
        ...parsed.error.issues.map((issue) => ({
          path: [path, ...issue.path].join('.'),
          message: issue.message,
        })),
      )
    }
    const slug = values[SLUG_KEY]
    if (slug !== undefined && slug !== null && slug !== '') {
      if (
        typeof slug !== 'string' ||
        !SLUG_PATTERN.test(slug) ||
        slug.length > SLUG_MAX_LENGTH
      ) {
        errors.push({
          path: `${path}.${SLUG_KEY}`,
          message: m.server_invalid_slug(),
        })
      }
    }
    if (values[SEO_KEY] != null) {
      const seo = entrySeoSchema.safeParse(values[SEO_KEY])
      if (!seo.success) {
        errors.push(
          ...seo.error.issues.map((issue) => ({
            path: [path, SEO_KEY, ...issue.path].join('.'),
            message: issue.message,
          })),
        )
      }
    }
  }
  return errors
}

function validateDateOrder(fields: Field[], data: EntryData): FieldError[] {
  const errors: FieldError[] = []
  for (const field of fields) {
    if ((field.type !== 'date' && field.type !== 'datetime') || !field.after) {
      continue
    }
    const value = data[field.key]
    const other = data[field.after]
    if (typeof value !== 'string' || value === '') continue
    if (typeof other !== 'string' || other === '') continue
    if (Date.parse(value) < Date.parse(other)) {
      errors.push({
        path: field.key,
        message: m.server_must_be_on_or_after({ path: field.after }),
      })
    }
  }
  return errors
}

export async function validateReferences(
  siteId: string,
  fields: Field[],
  data: EntryData,
  options: { requirePublished?: boolean } = {},
  connection: DbReader = db,
): Promise<FieldError[]> {
  const errors: FieldError[] = []

  for (const field of fields) {
    if (field.type !== 'reference') continue
    const value = data[field.key]
    if (value == null || value === '') continue
    if (typeof value !== 'string') {
      errors.push({
        path: field.key,
        message: m.server_expected_entry_id(),
      })
      continue
    }
    if (!field.collection) {
      errors.push({
        path: field.key,
        message: m.server_reference_missing_collection(),
      })
      continue
    }

    const refCollection = await getCollection(
      siteId,
      field.collection,
      connection,
    )
    if (!refCollection) {
      errors.push({
        path: field.key,
        message: m.server_unknown_collection({
          collection: field.collection,
        }),
      })
      continue
    }

    const ref = (
      await connection
        .select({
          id: entry.id,
          status: entry.status,
          publishedData: entry.publishedData,
          publishedSlug: entry.publishedSlug,
        })
        .from(entry)
        .where(
          and(eq(entry.id, value), eq(entry.collectionId, refCollection.id)),
        )
        .limit(1)
    ).at(0)

    if (!ref) {
      errors.push({
        path: field.key,
        message: m.server_referenced_entry_not_found(),
      })
      continue
    }
    if (options.requirePublished !== false && !isApprovedReferenceTarget(ref)) {
      errors.push({
        path: field.key,
        message: m.server_referenced_entry_not_published(),
      })
    }
  }

  return errors
}

/** A scheduled replacement retains the already-approved reference version. */
export function isApprovedReferenceTarget(ref: {
  status: string
  publishedData: unknown
  publishedSlug: string | null
}): boolean {
  return (
    (ref.status === 'published' || ref.status === 'scheduled') &&
    ref.publishedData != null &&
    Boolean(ref.publishedSlug)
  )
}

export function resolveSlug(
  data: EntryData,
  fields: Field[],
): string | undefined {
  if (typeof data.slug === 'string' && data.slug.length > 0) {
    return data.slug
  }
  const slugField = fields.find((field) => field.type === 'slug')
  if (!slugField) return undefined
  const value = data[slugField.key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Drafts may be incomplete, but supplied IDs must belong to their authorized
 * scope. Checks the base values and every `$i18n.<locale>` slot, so a
 * translation cannot point at another organization's asset or entry.
 *
 * Every id in the document is collected first and looked up in at most two
 * queries (assets by id or storage key, referenced entries), so a long article
 * with many images costs the same as a short one. This runs inside the save
 * transaction, where each round trip holds a pool connection.
 */
export async function validateContentOwnership(
  siteId: string,
  organizationId: string,
  fields: Field[],
  data: EntryData,
  connection: DbReader = db,
) {
  return (
    await checkContentOwnership(
      siteId,
      organizationId,
      fields,
      data,
      connection,
    )
  ).errors
}

/**
 * `validateContentOwnership`, plus `data` with every rich-text asset URL in
 * canonical form: an image `src` or link `href` that names one of the
 * organization's assets by an alias (a percent-encoded key, its original or
 * a retired key, e.g. from an editor tab opened before the optimizer swapped
 * the file) points at `/api/assets/file/<current key>` again. Saves store
 * that data, so the retired-file sweep's literal key check sees every use.
 * Run it under the save's asset lock: then no swap can move a key between
 * this lookup and the write.
 */
export async function checkContentOwnership(
  siteId: string,
  organizationId: string,
  fields: Field[],
  data: EntryData,
  connection: DbReader = db,
): Promise<{ errors: FieldError[]; data: EntryData }> {
  const scopes: { data: EntryData; prefix: string }[] = [{ data, prefix: '' }]
  const translations = data[I18N_KEY]
  if (isPlainObject(translations)) {
    for (const [locale, slot] of Object.entries(translations)) {
      if (!isPlainObject(slot)) continue
      scopes.push({ data: slot, prefix: `${I18N_KEY}.${locale}.` })
    }
  }

  const assetIds = new Set<string>()
  const storageKeys = new Set<string>()
  /** Keys named by asset links: canonicalized, but not an ownership check. */
  const linkKeys = new Set<string>()
  const referenceIds = new Set<string>()
  for (const scope of scopes) {
    const ogImage = readEntrySeo(scope.data).ogImage
    if (ogImage) assetIds.add(ogImage)
    for (const field of fields) {
      const value = scope.data[field.key]
      if (field.type === 'richtext') {
        const refs = richTextAssetRefs(value)
        if (!refs.malformed) refs.storageKeys.forEach((k) => storageKeys.add(k))
        richTextAssetLinkKeys(value).forEach((k) => linkKeys.add(k))
      }
      if (typeof value !== 'string' || !value) continue
      if (field.type === 'reference' && field.collection)
        referenceIds.add(value)
      if (field.type === 'image') assetIds.add(value)
    }
  }

  const ownedIds = new Set<string>()
  const ownedKeys = new Map<string, unknown>()
  /** Every key of an organization asset named in the document → its current key. */
  const currentKeys = new Map<string, string>()
  if (assetIds.size > 0) {
    const rows = await connection
      .select({ id: asset.id })
      .from(asset)
      .where(
        and(
          eq(asset.organizationId, organizationId),
          inArray(asset.id, [...assetIds]),
        ),
      )
    for (const row of rows) ownedIds.add(row.id)
  }
  if (storageKeys.size > 0 || linkKeys.size > 0) {
    // A rich-text image may still name the asset's original or a retired WebP
    // (an editor tab opened before the optimizer swapped the file).
    const matches = await assetsByAnyKey(
      organizationId,
      [...new Set([...storageKeys, ...linkKeys])],
      (ids) =>
        connection
          .select({ id: asset.id, storageKey: asset.storageKey })
          .from(asset)
          .where(inArray(asset.id, ids)),
      connection,
    )
    for (const { row, keys } of matches)
      for (const key of keys) {
        currentKeys.set(key, row.storageKey)
        if (storageKeys.has(key)) ownedKeys.set(key, true)
      }
  }
  const references = new Set<string>()
  if (referenceIds.size > 0) {
    const rows = await connection
      .select({ id: entry.id, collectionKey: collection.key })
      .from(entry)
      .innerJoin(collection, eq(entry.collectionId, collection.id))
      .where(
        and(inArray(entry.id, [...referenceIds]), eq(entry.siteId, siteId)),
      )
    for (const row of rows)
      references.add(`${row.collectionKey}\u0000${row.id}`)
  }

  const errors: FieldError[] = []
  for (const { data: scopeData, prefix } of scopes) {
    const ogImage = readEntrySeo(scopeData).ogImage
    if (ogImage && !ownedIds.has(ogImage))
      errors.push({
        path: `${prefix}${SEO_KEY}.ogImage`,
        message: m.server_asset_not_found_in_organization(),
      })
    for (const field of fields) {
      const value = scopeData[field.key]
      if (
        field.type === 'richtext' &&
        !richTextAssetsAuthorizedFrom(value, { byStorageKey: ownedKeys })
      ) {
        errors.push({
          path: `${prefix}${field.key}`,
          message: m.server_embedded_asset_not_found_in_organization(),
        })
      }
      if (typeof value !== 'string' || !value) continue
      if (
        field.type === 'reference' &&
        !(
          field.collection &&
          references.has(`${field.collection}\u0000${value}`)
        )
      )
        errors.push({
          path: `${prefix}${field.key}`,
          message: m.server_referenced_entry_not_found(),
        })
      if (field.type === 'image' && !ownedIds.has(value))
        errors.push({
          path: `${prefix}${field.key}`,
          message: m.server_asset_not_found_in_organization(),
        })
    }
  }
  return { errors, data: withCanonicalAssetUrls(data, fields, currentKeys) }
}

/** `data` with its rich-text asset URLs canonical, in every language slot. */
function withCanonicalAssetUrls(
  data: EntryData,
  fields: Field[],
  currentKeys: ReadonlyMap<string, string>,
): EntryData {
  if (currentKeys.size === 0) return data
  const canonicalSlot = (slot: EntryData): EntryData => {
    let next = slot
    for (const field of fields) {
      if (field.type !== 'richtext' || !(field.key in slot)) continue
      const value = canonicalRichTextAssetUrls(slot[field.key], currentKeys)
      if (value !== slot[field.key]) next = { ...next, [field.key]: value }
    }
    return next
  }
  let next = canonicalSlot(data)
  const translations = data[I18N_KEY]
  if (isPlainObject(translations)) {
    let changed = false
    const slots: Record<string, unknown> = {}
    for (const [locale, slot] of Object.entries(translations)) {
      const canonical = isPlainObject(slot) ? canonicalSlot(slot) : slot
      if (canonical !== slot) changed = true
      slots[locale] = canonical
    }
    if (changed) next = { ...next, [I18N_KEY]: slots }
  }
  return next
}
