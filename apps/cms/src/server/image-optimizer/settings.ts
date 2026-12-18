import { eq } from 'drizzle-orm'

import { db } from '#/db'
import type { DbReader } from '#/db'
import { imageOptimizerSettings } from '#/db/schema'
import { IMAGE_OPTIMIZER_DEFAULTS } from '#/lib/image-optimizer'
import type {
  ImageEncodeSettings,
  ImageOptimizerSettings,
} from '#/lib/image-optimizer'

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
