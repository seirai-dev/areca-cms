import { eq, sql } from 'drizzle-orm'

import { db } from '#/db'
import type { DbExecutor } from '#/db'
import { asset, imageOptimizationJob, organization } from '#/db/schema'
import { OPTIMIZABLE_MIME_TYPES } from '#/lib/image-optimizer'
import type {
  AssetOptimizationStatus,
  ImageOptimizationKind,
  ImageOptimizationLane,
} from '#/lib/image-optimizer'
import { createLogger } from '#/server/log'

import { getImageOptimizerSettings } from './settings'

const log = createLogger('image-optimizer')

export type EnqueueInput = {
  assetId: string
  organizationId: string
  lane: ImageOptimizationLane
  kind: ImageOptimizationKind
  runId?: string | null
}

/**
 * Queues one job and marks the asset `queued`. An asset has at most one open
 * (queued or running) job, so a second enqueue for it is a no-op and returns
 * false. Pass a transaction to enqueue together with other writes.
 */
export async function enqueueImageOptimization(
  input: EnqueueInput,
  connection: DbExecutor = db,
): Promise<boolean> {
  const inserted = await connection
    .insert(imageOptimizationJob)
    .values({
      assetId: input.assetId,
      organizationId: input.organizationId,
      lane: input.lane,
      kind: input.kind,
      runId: input.runId ?? null,
    })
    .onConflictDoNothing({
      target: imageOptimizationJob.assetId,
      where: sql`${imageOptimizationJob.status} in ('queued', 'running')`,
    })
    .returning({ id: imageOptimizationJob.id })
  if (inserted.length === 0) return false
  await connection
    .update(asset)
    .set({ optimizationStatus: 'queued' })
    .where(eq(asset.id, input.assetId))
  return true
}

/**
 * D9: after an upload commits, queue it in the `upload` lane when upload
 * optimizing is on, the client is not opted out, and the file is a JPEG, PNG
 * or WebP. Never fails the upload: the asset then simply stays as uploaded.
 * Returns the status the asset now has.
 */
export async function enqueueUploadOptimization(row: {
  id: string
  organizationId: string
  mimeType: string
  optimizationStatus: AssetOptimizationStatus
}): Promise<AssetOptimizationStatus> {
  if (!OPTIMIZABLE_MIME_TYPES.has(row.mimeType)) return row.optimizationStatus
  try {
    const settings = await getImageOptimizerSettings()
    if (!settings.uploadEnabled) return row.optimizationStatus
    const optedOut = (
      await db
        .select({ disabled: organization.imageOptimizationDisabled })
        .from(organization)
        .where(eq(organization.id, row.organizationId))
        .limit(1)
    ).at(0)?.disabled
    if (optedOut !== false) return row.optimizationStatus
    const queued = await db.transaction((tx) =>
      enqueueImageOptimization(
        {
          assetId: row.id,
          organizationId: row.organizationId,
          lane: 'upload',
          kind: 'optimize',
        },
        tx,
      ),
    )
    return queued ? 'queued' : row.optimizationStatus
  } catch (error) {
    log.error('could not queue the upload for optimizing', {
      assetId: row.id,
      err: error,
    })
    return row.optimizationStatus
  }
}
