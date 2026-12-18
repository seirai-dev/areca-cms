import { and, eq, sql } from 'drizzle-orm'

import type * as imageOptimizerFns from '#/server/fn/image-optimizer'
import { imageOptimizationRun, organization } from '#/db/schema'

import { absent, exists } from './shared'
import type { MatrixFor } from './shared'

const AGENCY_NOTE =
  'Agency admins only (MFA); no secrets, so no fresh second factor.'

export const imageOptimizerRows = {
  getImageOptimizerOverviewFn: { policy: 'agency', note: AGENCY_NOTE },
  listImageOptimizerQueueFn: {
    policy: 'agency',
    prepare: () => ({ data: {} }),
  },
  listImageOptimizerHistoryFn: {
    policy: 'agency',
    prepare: (w) => ({ data: { organizationId: w.X.org.id } }),
  },
  listImageOptimizationRunsFn: {
    policy: 'agency',
    prepare: () => ({ data: {} }),
  },
  listImageOptimizerTargetsFn: { policy: 'agency' },
  getImageOptimizerSettingsFn: { policy: 'agency' },
  saveImageOptimizerSettingsFn: {
    policy: 'agency',
    note: 'Saves the defaults, so the shared test database keeps its behaviour.',
    prepare: () => ({
      data: {
        uploadEnabled: true,
        maxEdge: 1920,
        quality: 80,
        smallScalePercent: 0,
        uploadConcurrency: 1,
        libraryConcurrency: 2,
      },
    }),
  },
  setImageOptimizerLibraryPausedFn: {
    policy: 'agency',
    prepare: () => ({ data: { paused: false } }),
  },
  startImageOptimizationRunFn: {
    policy: 'agency',
    note: 'Scoped to a fresh client without images: the run queues nothing.',
    prepare: async (w) => {
      const client = await w.fresh.org('imgopt')
      return {
        data: { mode: 'new', scope: { kind: 'clients', ids: [client.id] } },
        untouched: absent(
          imageOptimizationRun,
          sql`strpos(${imageOptimizationRun.scope}::text, ${client.id}) > 0`,
        ),
      }
    },
  },
  cancelImageOptimizationRunFn: {
    policy: 'agency',
    prepare: () => ({ data: { runId: 'no-such-run' } }),
  },
  cancelImageJobFn: {
    policy: 'agency',
    prepare: () => ({ data: { jobId: 'no-such-job' } }),
  },
  retryImageJobFn: {
    policy: 'agency',
    prepare: () => ({ data: { jobId: 'no-such-job' } }),
  },
  dismissImageJobFn: {
    policy: 'agency',
    prepare: () => ({ data: { jobId: 'no-such-job' } }),
  },
  restoreAssetOriginalFn: {
    policy: 'agency',
    note: 'The seeded asset was never optimized: allowed callers get `not_optimized`.',
    prepare: (w) => ({ data: { assetId: w.X.asset.id } }),
  },
  countClientOptimizedImagesFn: {
    policy: 'agency',
    prepare: (w) => ({ data: { organizationId: w.X.org.id } }),
  },
  setClientImageOptimizationFn: {
    policy: 'agency',
    note: 'Logged in the activity log; the call targets a fresh client each time.',
    prepare: async (w) => {
      const client = await w.fresh.org('imgopt')
      return {
        data: {
          organizationId: client.id,
          disabled: true,
          restoreOriginals: true,
        },
        untouched: exists(
          organization,
          and(
            eq(organization.id, client.id),
            eq(organization.imageOptimizationDisabled, false),
          ),
        ),
      }
    },
  },
} satisfies MatrixFor<typeof imageOptimizerFns>
