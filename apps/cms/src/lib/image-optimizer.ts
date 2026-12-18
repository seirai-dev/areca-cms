/*
 * Image optimizer vocabulary shared by the server and the UI
 * (docs/design/image-optimizer.md). Nothing here imports server code.
 */

/** `asset.optimization_status`. `skipped`: nothing to gain, or an excluded type. */
export type AssetOptimizationStatus =
  'none' | 'queued' | 'running' | 'optimized' | 'skipped' | 'failed'

export type ImageOptimizationLane = 'upload' | 'library'
export type ImageOptimizationKind = 'optimize' | 'reoptimize' | 'restore'
export type ImageOptimizationJobStatus =
  'queued' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled'

export type ImageOptimizationRunMode = 'new' | 'reoptimize' | 'restore'
export type ImageOptimizationRunStatus = 'active' | 'cancelled' | 'done'
export type ImageOptimizationRunScope =
  | { kind: 'all' }
  | { kind: 'clients'; ids: string[] }
  | { kind: 'sites'; ids: string[] }

/** Why a job kept the file it had (D3, D4). */
export type ImageOptimizationSkipReason =
  | 'not_smaller'
  | 'unsupported_type'
  | 'animated'
  | 'no_original'
  /** The client was marked "Do not optimize" while the job ran (D16). */
  | 'client_opted_out'

/** The settings an encode uses (D1). */
export type ImageEncodeSettings = {
  maxEdge: number
  quality: number
  /** Shrinks images at or under `maxEdge` by this many percent. 0 = off. */
  smallScalePercent: number
}

export type ImageOptimizerSettings = ImageEncodeSettings & {
  uploadEnabled: boolean
  uploadConcurrency: number
  libraryConcurrency: number
  libraryPaused: boolean
}

/** A missing settings row means these. */
export const IMAGE_OPTIMIZER_DEFAULTS: ImageOptimizerSettings = {
  uploadEnabled: true,
  maxEdge: 1920,
  quality: 80,
  smallScalePercent: 0,
  uploadConcurrency: 1,
  libraryConcurrency: 2,
  libraryPaused: false,
}

/** `asset.optimization_result`: the last attempt, for history and the agency screen. */
export type AssetOptimizationResult = {
  kind: ImageOptimizationKind
  outcome: 'optimized' | 'skipped' | 'restored'
  reason?: ImageOptimizationSkipReason
  before: { size: number; width: number | null; height: number | null }
  after?: { size: number; width: number | null; height: number | null }
  settings?: ImageEncodeSettings
}

/** Mime types the optimizer encodes. Everything else is never touched (D4). */
export const OPTIMIZABLE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
])

/** An editor sees "Optimizing" while a job is queued or running (D18). */
export function isOptimizing(status: string | null | undefined): boolean {
  return status === 'queued' || status === 'running'
}

/** What the agency settings form may store (D1, D10). */
export const IMAGE_OPTIMIZER_LIMITS = {
  maxEdge: { min: 320, max: 8192 },
  quality: { min: 1, max: 100 },
  smallScalePercent: { min: 0, max: 50 },
  /** Per lane. */
  concurrency: { min: 1, max: 3 },
  /** Upload plus library lane. */
  totalConcurrency: 4,
} as const

/** D19: finished jobs stay in History this long. Failed ones stay until handled. */
export const IMAGE_JOB_HISTORY_DAYS = 90

/** Job statuses History lists. */
export const FINISHED_IMAGE_JOB_STATUSES = [
  'done',
  'skipped',
  'failed',
  'cancelled',
] as const satisfies readonly ImageOptimizationJobStatus[]

/**
 * What went wrong with a job, in terms the agency can act on. The raw error
 * text stays stored on the job; the screen shows a plain sentence per code
 * and keeps the raw text behind "Details".
 */
export type ImageJobErrorCode =
  'damaged' | 'missing' | 'too_large' | 'interrupted' | 'changed' | 'unknown'

const ERROR_PATTERNS: ReadonlyArray<[ImageJobErrorCode, RegExp]> = [
  ['missing', /missing from storage|NoSuchKey/i],
  ['too_large', /pixel limit|too large|out of memory/i],
  ['interrupted', /stopped before the image was finished/i],
  ['changed', /asset changed/i],
  [
    'damaged',
    /corrupt|premature end|truncated|unsupported image format|bad (seek|huffman|marker)|vips(jpeg|png|webp)|libpng|libspng|not a known file format|invalid (png|jpeg|webp|image)|unexpected end/i,
  ],
]

/** Classifies a job's stored error text. Null when there is no error. */
export function imageJobErrorCode(
  error: string | null | undefined,
): ImageJobErrorCode | null {
  if (!error) return null
  for (const [code, pattern] of ERROR_PATTERNS)
    if (pattern.test(error)) return code
  return 'unknown'
}
