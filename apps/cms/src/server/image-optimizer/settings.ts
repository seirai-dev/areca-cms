import { eq } from 'drizzle-orm'

import { db } from '#/db'
import type { DbReader } from '#/db'
import { imageOptimizerSettings } from '#/db/schema'
import {
  IMAGE_OPTIMIZER_DEFAULTS,
  IMAGE_OPTIMIZER_LIMITS,
} from '#/lib/image-optimizer'
import type {
  ImageEncodeSettings,
  ImageOptimizerSettings,
} from '#/lib/image-optimizer'
import { m } from '#/paraglide/messages'
import { ValidationError } from '#/server/content/errors'

/** Id of the singleton settings row. */
export const IMAGE_OPTIMIZER_SETTINGS_ID = 'default'

/** The optimizer settings. No row yet means the defaults (D17: new jobs only). */
export async function getImageOptimizerSettings(
  connection: DbReader = db,
): Promise<ImageOptimizerSettings> {
  const row = (
    await connection
      .select()
      .from(imageOptimizerSettings)
      .where(eq(imageOptimizerSettings.id, IMAGE_OPTIMIZER_SETTINGS_ID))
      .limit(1)
  ).at(0)
  if (!row) return { ...IMAGE_OPTIMIZER_DEFAULTS }
  return {
    uploadEnabled: row.uploadEnabled,
    maxEdge: row.maxEdge,
    quality: row.quality,
    smallScalePercent: row.smallScalePercent,
    uploadConcurrency: row.uploadConcurrency,
    libraryConcurrency: row.libraryConcurrency,
    libraryPaused: row.libraryPaused,
  }
}

/** The part of the settings an encode uses, recorded with each result. */
export function encodeSettings(
  settings: ImageOptimizerSettings,
): ImageEncodeSettings {
  return {
    maxEdge: settings.maxEdge,
    quality: settings.quality,
    smallScalePercent: settings.smallScalePercent,
  }
}

/** The Settings tab's values; `libraryPaused` is the queue's own switch. */
export type ImageOptimizerSettingsInput = Omit<
  ImageOptimizerSettings,
  'libraryPaused'
>

/** Range checks the form schema also makes, repeated for non-form callers. */
export function imageOptimizerSettingsErrors(
  input: ImageOptimizerSettingsInput,
): { path: string; message: string }[] {
  const errors: { path: string; message: string }[] = []
  const limits = IMAGE_OPTIMIZER_LIMITS
  const inRange = (
    path: keyof ImageOptimizerSettingsInput,
    value: number,
    range: { min: number; max: number },
  ) => {
    if (!Number.isInteger(value) || value < range.min || value > range.max)
      errors.push({
        path,
        message: m.server_image_optimizer_out_of_range({
          min: range.min,
          max: range.max,
        }),
      })
  }
  inRange('maxEdge', input.maxEdge, limits.maxEdge)
  inRange('quality', input.quality, limits.quality)
  inRange(
    'smallScalePercent',
    input.smallScalePercent,
    limits.smallScalePercent,
  )
  inRange('uploadConcurrency', input.uploadConcurrency, limits.concurrency)
  inRange('libraryConcurrency', input.libraryConcurrency, limits.concurrency)
  if (
    input.uploadConcurrency + input.libraryConcurrency >
    limits.totalConcurrency
  )
    errors.push({
      path: 'libraryConcurrency',
      message: m.server_image_optimizer_concurrency_total({
        max: limits.totalConcurrency,
      }),
    })
  return errors
}

/** Saves the Settings tab. Applies to jobs that start from now on (D17). */
export async function saveImageOptimizerSettings(
  input: ImageOptimizerSettingsInput,
  actorId: string | null,
): Promise<ImageOptimizerSettings> {
  const errors = imageOptimizerSettingsErrors(input)
  if (errors.length > 0) throw new ValidationError(errors)
  const values = {
    uploadEnabled: input.uploadEnabled,
    maxEdge: input.maxEdge,
    quality: input.quality,
    smallScalePercent: input.smallScalePercent,
    uploadConcurrency: input.uploadConcurrency,
    libraryConcurrency: input.libraryConcurrency,
    updatedBy: actorId,
    updatedAt: new Date(),
  }
  await db
    .insert(imageOptimizerSettings)
    .values({ id: IMAGE_OPTIMIZER_SETTINGS_ID, ...values })
    .onConflictDoUpdate({ target: imageOptimizerSettings.id, set: values })
  return getImageOptimizerSettings()
}

/** Pauses or resumes the library lane (D10). Running jobs finish. */
export async function setLibraryPaused(
  paused: boolean,
  actorId: string | null,
): Promise<ImageOptimizerSettings> {
  const values = {
    libraryPaused: paused,
    updatedBy: actorId,
    updatedAt: new Date(),
  }
  await db
    .insert(imageOptimizerSettings)
    .values({ id: IMAGE_OPTIMIZER_SETTINGS_ID, ...values })
    .onConflictDoUpdate({ target: imageOptimizerSettings.id, set: values })
  return getImageOptimizerSettings()
}
