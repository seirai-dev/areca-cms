import sharp from 'sharp'
import type { Metadata } from 'sharp'

import type {
  ImageEncodeSettings,
  ImageOptimizationSkipReason,
} from '#/lib/image-optimizer'
import { MAX_IMAGE_PIXELS } from '#/server/assets/image-validation'

export type OptimizeImageResult =
  | {
      kind: 'optimized'
      bytes: Buffer
      width: number
      height: number
      size: number
    }
  | { kind: 'skipped'; reason: ImageOptimizationSkipReason }

/** Formats the optimizer encodes. GIF, SVG and PDF are never touched (D4). */
const ENCODABLE = new Set(['jpeg', 'png', 'webp'])

/** EXIF orientations 5–8 turn the image a quarter, so width and height swap. */
function uprightSize(meta: Metadata) {
  const { width, height } = meta
  return (meta.orientation ?? 1) >= 5
    ? { width: height, height: width }
    : { width, height }
}

/**
 * The size to encode at: the longest edge brought down to `maxEdge`, or, for
 * an image already at or under it, shrunk by `smallScalePercent`. Null keeps
 * the size.
 */
function targetSize(
  width: number,
  height: number,
  settings: ImageEncodeSettings,
): { width: number; height: number } | null {
  const longest = Math.max(width, height)
  let scale = 1
  if (longest > settings.maxEdge) scale = settings.maxEdge / longest
  else if (settings.smallScalePercent > 0)
    scale = 1 - Math.min(settings.smallScalePercent, 99) / 100
  if (scale >= 1) return null
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/**
 * Re-encodes one image as WebP (docs/design/image-optimizer.md, D1–D4):
 * upright per EXIF, sRGB, no other metadata, alpha kept, resized only when
 * too large. Returns `skipped` when the input is not a still JPEG, PNG or WebP,
 * or when the result is not strictly smaller than the input. Pure: no storage
 * or database access.
 */
export async function optimizeImage(
  input: Buffer,
  settings: ImageEncodeSettings,
): Promise<OptimizeImageResult> {
  const options = {
    limitInputPixels: MAX_IMAGE_PIXELS,
    failOn: 'warning',
  } as const
  const meta = await sharp(input, { ...options, animated: true }).metadata()
  if (!ENCODABLE.has(meta.format))
    return { kind: 'skipped', reason: 'unsupported_type' }
  if ((meta.pages ?? 1) > 1) return { kind: 'skipped', reason: 'animated' }
  if (!meta.width || !meta.height)
    return { kind: 'skipped', reason: 'unsupported_type' }

  const upright = uprightSize(meta)
  const size = targetSize(upright.width, upright.height, settings)
  let pipeline = sharp(input, options).rotate()
  if (size) {
    pipeline = pipeline.resize({
      width: size.width,
      height: size.height,
      fit: 'inside',
      withoutEnlargement: true,
    })
  }
  // sharp drops all metadata (EXIF, GPS, XMP, ICC) unless asked to keep it;
  // the pixels are converted to sRGB first.
  const { data, info } = await pipeline
    .toColourspace('srgb')
    .webp({ quality: settings.quality, lossless: false })
    .toBuffer({ resolveWithObject: true })

  if (data.byteLength >= input.byteLength)
    return { kind: 'skipped', reason: 'not_smaller' }
  return {
    kind: 'optimized',
    bytes: data,
    width: info.width,
    height: info.height,
    size: data.byteLength,
  }
}
