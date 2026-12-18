import { createServerFn } from '@tanstack/react-start'

import { ID_MAX_LENGTH } from '#/lib/content-limits'
import { IMAGE_OPTIMIZER_LIMITS } from '#/lib/image-optimizer'
import { requireAgencyAdmin } from '#/lib/session.server'
import { z } from '#/lib/zod'
import {
  cancelImageJob,
  countClientOptimizedImages,
  dismissImageJob,
  restoreAssetOriginal,
  retryImageJob,
  setClientImageOptimization,
} from '#/server/image-optimizer/controls'
import {
  cancelImageOptimizationRun,
  startImageOptimizationRun,
} from '#/server/image-optimizer/runs'
import {
  getImageOptimizerSettings,
  saveImageOptimizerSettings,
  setLibraryPaused,
} from '#/server/image-optimizer/settings'
import {
  getImageOptimizerOverview,
  listImageJobHistory,
  listImageOptimizationRuns,
  listImageOptimizerTargets,
  listQueuedImageJobs,
} from '#/server/image-optimizer/views'

/*
 * The agency Image optimizer screen (docs/design/image-optimizer.md). Every
 * function is for agency admins only. Nothing here touches a secret, so no
 * fresh second factor is asked for.
 */

const imageFn = { strict: { output: false } as const }

const MAX_SCOPE_IDS = 500
const MAX_PAGE_SIZE = 100

const idSchema = z.string().min(1).max(ID_MAX_LENGTH)

const pageSchema = {
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(50),
}

const scopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({
    kind: z.literal('clients'),
    ids: z.array(idSchema).min(1).max(MAX_SCOPE_IDS),
  }),
  z.object({
    kind: z.literal('sites'),
    ids: z.array(idSchema).min(1).max(MAX_SCOPE_IDS),
  }),
])

const limits = IMAGE_OPTIMIZER_LIMITS
const intIn = (range: { min: number; max: number }) =>
  z.number().int().min(range.min).max(range.max)

const settingsSchema = z
  .object({
    uploadEnabled: z.boolean(),
    maxEdge: intIn(limits.maxEdge),
    quality: intIn(limits.quality),
    smallScalePercent: intIn(limits.smallScalePercent),
    uploadConcurrency: intIn(limits.concurrency),
    libraryConcurrency: intIn(limits.concurrency),
  })
  .refine(
    (value) =>
      value.uploadConcurrency + value.libraryConcurrency <=
      limits.totalConcurrency,
    { path: ['libraryConcurrency'] },
  )

/** Overview tab: running jobs, queue sizes, space saved, per-client stats. */
export const getImageOptimizerOverviewFn = createServerFn({
  method: 'GET',
  ...imageFn,
}).handler(async () => {
  await requireAgencyAdmin()
  return getImageOptimizerOverview()
})

/** Queue tab: queued and running jobs, running first. */
export const listImageOptimizerQueueFn = createServerFn({
  method: 'GET',
  ...imageFn,
})
  .validator(
    z.object({ lane: z.enum(['upload', 'library']).optional(), ...pageSchema }),
  )
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return listQueuedImageJobs(data)
  })

/** History tab: finished jobs, newest first. */
export const listImageOptimizerHistoryFn = createServerFn({
  method: 'GET',
  ...imageFn,
})
  .validator(
    z.object({
      status: z.enum(['done', 'skipped', 'failed', 'cancelled']).optional(),
      organizationId: idSchema.optional(),
      ...pageSchema,
    }),
  )
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return listImageJobHistory(data)
  })

/** Runs, newest first, with job counts per status. */
export const listImageOptimizationRunsFn = createServerFn({
  method: 'GET',
  ...imageFn,
})
  .validator(z.object(pageSchema))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return listImageOptimizationRuns(data)
  })

/** Clients and sites for the run dialog, with each client's opt-out. */
export const listImageOptimizerTargetsFn = createServerFn({
  method: 'GET',
  ...imageFn,
}).handler(async () => {
  await requireAgencyAdmin()
  return listImageOptimizerTargets()
})

export const getImageOptimizerSettingsFn = createServerFn({
  method: 'GET',
  ...imageFn,
}).handler(async () => {
  await requireAgencyAdmin()
  return getImageOptimizerSettings()
})

/** Settings tab. Applies to jobs that start from now on (D17). */
export const saveImageOptimizerSettingsFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(settingsSchema)
  .handler(async ({ data }) => {
    const session = await requireAgencyAdmin()
    return saveImageOptimizerSettings(data, session.user.id)
  })

/** Pauses or resumes the library lane. Running jobs finish. */
export const setImageOptimizerLibraryPausedFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(z.object({ paused: z.boolean() }))
  .handler(async ({ data }) => {
    const session = await requireAgencyAdmin()
    return setLibraryPaused(data.paused, session.user.id)
  })

/** "Run optimizer" (D12, D13). */
export const startImageOptimizationRunFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(
    z.object({ mode: z.enum(['new', 'reoptimize']), scope: scopeSchema }),
  )
  .handler(async ({ data }) => {
    const session = await requireAgencyAdmin()
    return startImageOptimizationRun({ ...data, actorId: session.user.id })
  })

/** Cancels a run's queued jobs; running ones finish. */
export const cancelImageOptimizationRunFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(z.object({ runId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return cancelImageOptimizationRun(data.runId)
  })

/** Cancels one queued job. */
export const cancelImageJobFn = createServerFn({ method: 'POST', ...imageFn })
  .validator(z.object({ jobId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return { cancelled: await cancelImageJob(data.jobId) }
  })

/** Puts a failed job back in its lane. */
export const retryImageJobFn = createServerFn({ method: 'POST', ...imageFn })
  .validator(z.object({ jobId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return retryImageJob(data.jobId)
  })

/** Removes a failed job from History. */
export const dismissImageJobFn = createServerFn({ method: 'POST', ...imageFn })
  .validator(z.object({ jobId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return { dismissed: await dismissImageJob(data.jobId) }
  })

/** History's "Restore original" (D15): immediate, not queued. */
export const restoreAssetOriginalFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(z.object({ assetId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return restoreAssetOriginal(data.assetId)
  })

/** N in "Also restore originals for this client's N optimized images" (D16). */
export const countClientOptimizedImagesFn = createServerFn({
  method: 'GET',
  ...imageFn,
})
  .validator(z.object({ organizationId: idSchema }))
  .handler(async ({ data }) => {
    await requireAgencyAdmin()
    return { count: await countClientOptimizedImages(data.organizationId) }
  })

/** Client settings' "Do not optimize images" switch (D16). */
export const setClientImageOptimizationFn = createServerFn({
  method: 'POST',
  ...imageFn,
})
  .validator(
    z.object({
      organizationId: idSchema,
      disabled: z.boolean(),
      restoreOriginals: z.boolean().default(false),
    }),
  )
  .handler(async ({ data }) => {
    const session = await requireAgencyAdmin()
    return setClientImageOptimization({ ...data, actorId: session.user.id })
  })
