import { IMAGE_OPTIMIZER_LIMITS } from '#/lib/image-optimizer'
import type { ImageOptimizerSettings } from '#/lib/image-optimizer'
import { m } from '#/paraglide/messages'

/*
 * The Settings tab's draft: numbers are kept as typed text so a half-typed
 * value is not rewritten under the cursor. The checks mirror the server's
 * (`imageOptimizerSettingsErrors`, the save schema).
 */

export const NUMBER_FIELDS = [
  'maxEdge',
  'quality',
  'smallScalePercent',
  'uploadConcurrency',
  'libraryConcurrency',
] as const
export type NumberField = (typeof NUMBER_FIELDS)[number]

export type SettingsDraft = { uploadEnabled: boolean } & Record<
  NumberField,
  string
>

export type SettingsValues = Omit<ImageOptimizerSettings, 'libraryPaused'>

const RANGES: Record<NumberField, { min: number; max: number }> = {
  maxEdge: IMAGE_OPTIMIZER_LIMITS.maxEdge,
  quality: IMAGE_OPTIMIZER_LIMITS.quality,
  smallScalePercent: IMAGE_OPTIMIZER_LIMITS.smallScalePercent,
  uploadConcurrency: IMAGE_OPTIMIZER_LIMITS.concurrency,
  libraryConcurrency: IMAGE_OPTIMIZER_LIMITS.concurrency,
}

export function rangeOf(field: NumberField) {
  return RANGES[field]
}

export function draftFrom(settings: ImageOptimizerSettings): SettingsDraft {
  return {
    uploadEnabled: settings.uploadEnabled,
    maxEdge: String(settings.maxEdge),
    quality: String(settings.quality),
    smallScalePercent: String(settings.smallScalePercent),
    uploadConcurrency: String(settings.uploadConcurrency),
    libraryConcurrency: String(settings.libraryConcurrency),
  }
}

function parseWhole(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  return Number(trimmed)
}

/** Field errors, keyed by field. Empty when the draft can be saved. */
export function settingsErrors(
  draft: SettingsDraft,
): Partial<Record<NumberField, string>> {
  const errors: Partial<Record<NumberField, string>> = {}
  for (const field of NUMBER_FIELDS) {
    const range = RANGES[field]
    const value = parseWhole(draft[field])
    if (value === null || value < range.min || value > range.max) {
      errors[field] = m.server_image_optimizer_out_of_range({
        min: range.min,
        max: range.max,
      })
    }
  }
  if (!errors.uploadConcurrency && !errors.libraryConcurrency) {
    const total =
      Number(draft.uploadConcurrency) + Number(draft.libraryConcurrency)
    if (total > IMAGE_OPTIMIZER_LIMITS.totalConcurrency) {
      errors.libraryConcurrency = m.server_image_optimizer_concurrency_total({
        max: IMAGE_OPTIMIZER_LIMITS.totalConcurrency,
      })
    }
  }
  return errors
}

/** The values to save. Call only when `settingsErrors` is empty. */
export function valuesFrom(draft: SettingsDraft): SettingsValues {
  return {
    uploadEnabled: draft.uploadEnabled,
    maxEdge: Number(draft.maxEdge.trim()),
    quality: Number(draft.quality.trim()),
    smallScalePercent: Number(draft.smallScalePercent.trim()),
    uploadConcurrency: Number(draft.uploadConcurrency.trim()),
    libraryConcurrency: Number(draft.libraryConcurrency.trim()),
  }
}

export function isDirty(
  draft: SettingsDraft,
  saved: ImageOptimizerSettings,
): boolean {
  const base = draftFrom(saved)
  if (draft.uploadEnabled !== base.uploadEnabled) return true
  return NUMBER_FIELDS.some((field) => draft[field].trim() !== base[field])
}
