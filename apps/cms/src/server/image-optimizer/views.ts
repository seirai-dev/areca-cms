import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm'

import { db } from '#/db'
import {
  asset,
  imageOptimizationJob,
  imageOptimizationRun,
  organization,
  site,
  user,
} from '#/db/schema'
import { assetFileUrl } from '#/lib/content/utils'
import {
  OPTIMIZABLE_MIME_TYPES,
  imageJobErrorCode,
} from '#/lib/image-optimizer'
import type { SiteEnvironment } from '#/lib/types'
import type {
  ImageOptimizationSkipReason,
  ImageJobErrorCode,
  ImageOptimizationJobStatus,
  ImageOptimizationKind,
  ImageOptimizationLane,
  ImageOptimizationRunMode,
  ImageOptimizationRunScope,
  ImageOptimizationRunStatus,
  ImageOptimizerSettings,
} from '#/lib/image-optimizer'

import { getImageOptimizerSettings } from './settings'
import { IS_OPTIMIZED } from './status'

/* Read models for the agency Image optimizer screen. Dates are ISO strings. */

const OPTIMIZABLE = [...OPTIMIZABLE_MIME_TYPES]

function iso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString()
}

/** The asset columns every job list carries, for a thumbnail and a name. */
const jobAssetColumns = {
  assetId: imageOptimizationJob.assetId,
  filename: asset.originalFilename,
  storageKey: asset.storageKey,
  mimeType: asset.mimeType,
  width: asset.width,
  organizationId: imageOptimizationJob.organizationId,
  clientName: organization.name,
}

type JobAssetRow = {
  assetId: string
  filename: string
  storageKey: string
  mimeType: string
  width: number | null
  organizationId: string
  clientName: string
}

export type JobAsset = JobAssetRow & {
  /** A 160 px wide thumbnail of the asset's current file. */
  thumbnailUrl: string
}

function jobAsset(row: JobAssetRow): JobAsset {
  return {
    assetId: row.assetId,
    filename: row.filename,
    storageKey: row.storageKey,
    mimeType: row.mimeType,
    width: row.width,
    organizationId: row.organizationId,
    clientName: row.clientName,
    thumbnailUrl: `${assetFileUrl(row.storageKey)}?w=160`,
  }
}

export type ClientImageStats = {
  organizationId: string
  name: string
  /** "Do not optimize images" (D16): runs skip the client. */
  optimizationDisabled: boolean
  /** JPEG, PNG and WebP assets (by their original type). */
  total: number
  /** Serving an optimizer WebP. */
  optimized: number
  /** Raster assets not optimized yet: never tried, queued, running or failed. */
  remaining: number
  queued: number
  /** Last attempt found nothing to gain (D3) or the file was animated (D4). */
  skipped: number
  failed: number
  /** Restored by the agency; never optimized again (D15). */
  keptOriginal: number
  /** `remaining` when the client is opted out, else 0: "Not optimized (client setting)". */
  notOptimizedBySetting: number
  /** Size of the raster assets as uploaded (originals). */
  beforeBytes: number
  /** Size of the raster assets as served now. */
  afterBytes: number
}

export type ImageOptimizerOverview = {
  settings: ImageOptimizerSettings
  running: (JobAsset & {
    jobId: string
    lane: ImageOptimizationLane
    kind: ImageOptimizationKind
    startedAt: string | null
  })[]
  queued: Record<ImageOptimizationLane, number>
  /** Bytes saved by the files served now: original size minus WebP size. */
  savedBytes: number
  clients: ClientImageStats[]
  /**
   * Sites whose current live (or demo) release still ships an original or a
   * retired WebP of an optimized asset: they switch at their next go live (D8).
   */
  sitesServingOriginals: number
  /** An active run exists. */
  activeRuns: number
}

const n = (value: unknown) => Number(value ?? 0)

/** Per-client counts and sizes over JPEG, PNG and WebP assets. */
async function clientStats(): Promise<ClientImageStats[]> {
  const raster = inArray(
    sql`coalesce(${asset.originalMimeType}, ${asset.mimeType})`,
    OPTIMIZABLE,
  )
  const notOptimized = sql`not ${IS_OPTIMIZED} and not ${asset.optimizationKeepOriginal}`
  const rows = await db
    .select({
      organizationId: organization.id,
      name: organization.name,
      optimizationDisabled: organization.imageOptimizationDisabled,
      total: sql<number>`count(${asset.id})::int`,
      optimized: sql<number>`count(${asset.id}) filter (where ${IS_OPTIMIZED})::int`,
      remaining: sql<number>`count(${asset.id}) filter (where ${notOptimized}
        and ${asset.optimizationStatus} <> 'skipped')::int`,
      queued: sql<number>`count(${asset.id}) filter (where ${asset.optimizationStatus} in ('queued', 'running'))::int`,
      skipped: sql<number>`count(${asset.id}) filter (where ${notOptimized}
        and ${asset.optimizationStatus} = 'skipped')::int`,
      failed: sql<number>`count(${asset.id}) filter (where ${asset.optimizationStatus} = 'failed')::int`,
      keptOriginal: sql<number>`count(${asset.id}) filter (where ${asset.optimizationKeepOriginal})::int`,
      beforeBytes: sql<string>`coalesce(sum(coalesce(${asset.originalSize}, ${asset.size})), 0)`,
      afterBytes: sql<string>`coalesce(sum(${asset.size}), 0)`,
    })
    .from(organization)
    .leftJoin(asset, and(eq(asset.organizationId, organization.id), raster))
    .groupBy(organization.id)
    .orderBy(asc(organization.name))
  return rows.map((row) => ({
    organizationId: row.organizationId,
    name: row.name,
    optimizationDisabled: row.optimizationDisabled,
    total: n(row.total),
    optimized: n(row.optimized),
    remaining: n(row.remaining),
    queued: n(row.queued),
    skipped: n(row.skipped),
    failed: n(row.failed),
    keptOriginal: n(row.keptOriginal),
    notOptimizedBySetting: row.optimizationDisabled ? n(row.remaining) : 0,
    beforeBytes: n(row.beforeBytes),
    afterBytes: n(row.afterBytes),
  }))
}

/**
 * D8 approximation: per site, its newest `live` or `demo` publication; it
 * counts when the asset list the snapshot stores (`snapshot.assets`) names
 * the original key of an asset now serving a WebP, or a retired WebP.
 * Publications stored before snapshots carried their asset list are not
 * counted, and only the stored list is read, never the whole snapshot.
 */
async function countSitesServingOriginals(): Promise<number> {
  const result = await db.execute<{ n: number }>(sql`
    with current as (
      select distinct on (p.site_id) p.site_id, p.snapshot, s.organization_id
      from publication p
      join site s on s.id = p.site_id
      where p.status in ('live', 'demo')
      order by p.site_id, p.created_at desc
    ),
    shipped as (
      select c.site_id, c.organization_id, item ->> 'storageKey' as storage_key
      from current c
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(c.snapshot -> 'assets') = 'array'
          then c.snapshot -> 'assets' else '[]'::jsonb end
      ) as item
    )
    select count(distinct shipped.site_id)::int as n
    from shipped
    where exists (
        select 1 from asset a
        where a.original_storage_key = shipped.storage_key
          and a.organization_id = shipped.organization_id
          and a.storage_key <> a.original_storage_key
      ) or exists (
        select 1 from asset_retired_file r
        where r.storage_key = shipped.storage_key
          and r.organization_id = shipped.organization_id
      )
  `)
  return n(result.rows[0]?.n)
}

export async function getImageOptimizerOverview(): Promise<ImageOptimizerOverview> {
  const [settings, running, queued, saved, clients, sites, activeRuns] =
    await Promise.all([
      getImageOptimizerSettings(),
      db
        .select({
          jobId: imageOptimizationJob.id,
          lane: imageOptimizationJob.lane,
          kind: imageOptimizationJob.kind,
          startedAt: imageOptimizationJob.startedAt,
          ...jobAssetColumns,
        })
        .from(imageOptimizationJob)
        .innerJoin(asset, eq(asset.id, imageOptimizationJob.assetId))
        .innerJoin(
          organization,
          eq(organization.id, imageOptimizationJob.organizationId),
        )
        .where(eq(imageOptimizationJob.status, 'running'))
        .orderBy(asc(imageOptimizationJob.startedAt)),
      db
        .select({ lane: imageOptimizationJob.lane, n: count() })
        .from(imageOptimizationJob)
        .where(eq(imageOptimizationJob.status, 'queued'))
        .groupBy(imageOptimizationJob.lane),
      db
        .select({
          bytes: sql<string>`coalesce(sum(${asset.originalSize} - ${asset.size}), 0)`,
        })
        .from(asset)
        .where(IS_OPTIMIZED),
      clientStats(),
      countSitesServingOriginals(),
      db
        .select({ n: count() })
        .from(imageOptimizationRun)
        .where(eq(imageOptimizationRun.status, 'active')),
    ])
  return {
    settings,
    running: running.map((row) => ({
      ...jobAsset(row),
      jobId: row.jobId,
      lane: row.lane,
      kind: row.kind,
      startedAt: iso(row.startedAt),
    })),
    queued: {
      upload: n(queued.find((row) => row.lane === 'upload')?.n),
      library: n(queued.find((row) => row.lane === 'library')?.n),
    },
    savedBytes: n(saved[0]?.bytes),
    clients,
    sitesServingOriginals: sites,
    activeRuns: n(activeRuns[0]?.n),
  }
}

export type Page<T> = {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export type QueuedImageJob = JobAsset & {
  jobId: string
  runId: string | null
  lane: ImageOptimizationLane
  kind: ImageOptimizationKind
  status: Extract<ImageOptimizationJobStatus, 'queued' | 'running'>
  attempts: number
  /** Set after a failed attempt: the retry waits until then (D11). */
  nextAttemptAt: string
  /** The last attempt's error while a retry waits. */
  error: string | null
  errorCode: ImageJobErrorCode | null
  createdAt: string
  startedAt: string | null
}

/** Queued and running jobs: running first, then in claim order. */
export async function listQueuedImageJobs(input: {
  lane?: ImageOptimizationLane
  page: number
  pageSize: number
}): Promise<Page<QueuedImageJob>> {
  const where = and(
    inArray(imageOptimizationJob.status, ['queued', 'running']),
    input.lane ? eq(imageOptimizationJob.lane, input.lane) : undefined,
  )
  const [rows, total] = await Promise.all([
    db
      .select({
        jobId: imageOptimizationJob.id,
        runId: imageOptimizationJob.runId,
        lane: imageOptimizationJob.lane,
        kind: imageOptimizationJob.kind,
        status: imageOptimizationJob.status,
        attempts: imageOptimizationJob.attempts,
        nextAttemptAt: imageOptimizationJob.nextAttemptAt,
        error: imageOptimizationJob.error,
        createdAt: imageOptimizationJob.createdAt,
        startedAt: imageOptimizationJob.startedAt,
        ...jobAssetColumns,
      })
      .from(imageOptimizationJob)
      .innerJoin(asset, eq(asset.id, imageOptimizationJob.assetId))
      .innerJoin(
        organization,
        eq(organization.id, imageOptimizationJob.organizationId),
      )
      .where(where)
      .orderBy(
        sql`${imageOptimizationJob.status} = 'running' desc`,
        sql`${imageOptimizationJob.lane} = 'upload' desc`,
        asc(imageOptimizationJob.nextAttemptAt),
        asc(imageOptimizationJob.id),
      )
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    db.select({ n: count() }).from(imageOptimizationJob).where(where),
  ])
  return {
    items: rows.map((row) => ({
      ...jobAsset(row),
      jobId: row.jobId,
      runId: row.runId,
      lane: row.lane,
      kind: row.kind,
      status: row.status as 'queued' | 'running',
      attempts: row.attempts,
      nextAttemptAt: iso(row.nextAttemptAt) as string,
      error: row.error,
      errorCode: imageJobErrorCode(row.error),
      createdAt: iso(row.createdAt) as string,
      startedAt: iso(row.startedAt),
    })),
    total: n(total[0]?.n),
    page: input.page,
    pageSize: input.pageSize,
  }
}

export type FinishedImageJob = JobAsset & {
  jobId: string
  runId: string | null
  lane: ImageOptimizationLane
  kind: ImageOptimizationKind
  status: Extract<
    ImageOptimizationJobStatus,
    'done' | 'skipped' | 'failed' | 'cancelled'
  >
  attempts: number
  before: { size: number; width: number | null; height: number | null } | null
  after: { size: number; width: number | null; height: number | null } | null
  /** The stored error text, for "Details". */
  error: string | null
  errorCode: ImageJobErrorCode | null
  finishedAt: string | null
  /** Why this job kept the file, when it was `skipped`. */
  skipReason: ImageOptimizationSkipReason | null
  /** "Restore original" applies: the asset serves an optimizer WebP now (D15). */
  canRestore: boolean
  /** "Retry" and "Dismiss" apply. */
  canRetry: boolean
}

/** History (D19): finished jobs, newest first, filtered by status and client. */
export async function listImageJobHistory(input: {
  status?: FinishedImageJob['status']
  organizationId?: string
  page: number
  pageSize: number
}): Promise<Page<FinishedImageJob>> {
  const where = and(
    input.status
      ? eq(imageOptimizationJob.status, input.status)
      : inArray(imageOptimizationJob.status, [
          'done',
          'skipped',
          'failed',
          'cancelled',
        ]),
    input.organizationId
      ? eq(imageOptimizationJob.organizationId, input.organizationId)
      : undefined,
  )
  const [rows, total] = await Promise.all([
    db
      .select({
        jobId: imageOptimizationJob.id,
        runId: imageOptimizationJob.runId,
        lane: imageOptimizationJob.lane,
        kind: imageOptimizationJob.kind,
        status: imageOptimizationJob.status,
        attempts: imageOptimizationJob.attempts,
        beforeSize: imageOptimizationJob.beforeSize,
        beforeWidth: imageOptimizationJob.beforeWidth,
        beforeHeight: imageOptimizationJob.beforeHeight,
        afterSize: imageOptimizationJob.afterSize,
        afterWidth: imageOptimizationJob.afterWidth,
        afterHeight: imageOptimizationJob.afterHeight,
        error: imageOptimizationJob.error,
        finishedAt: imageOptimizationJob.finishedAt,
        skipReason: imageOptimizationJob.skipReason,
        canRestore: sql<boolean>`${IS_OPTIMIZED} and not ${asset.optimizationKeepOriginal}`,
        ...jobAssetColumns,
      })
      .from(imageOptimizationJob)
      .innerJoin(asset, eq(asset.id, imageOptimizationJob.assetId))
      .innerJoin(
        organization,
        eq(organization.id, imageOptimizationJob.organizationId),
      )
      .where(where)
      .orderBy(
        sql`${imageOptimizationJob.finishedAt} desc nulls last`,
        desc(imageOptimizationJob.id),
      )
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    db.select({ n: count() }).from(imageOptimizationJob).where(where),
  ])
  const dims = (
    size: number | null,
    width: number | null,
    height: number | null,
  ) => (size === null ? null : { size, width, height })
  return {
    items: rows.map((row) => ({
      ...jobAsset(row),
      jobId: row.jobId,
      runId: row.runId,
      lane: row.lane,
      kind: row.kind,
      status: row.status as FinishedImageJob['status'],
      attempts: row.attempts,
      before: dims(row.beforeSize, row.beforeWidth, row.beforeHeight),
      after: dims(row.afterSize, row.afterWidth, row.afterHeight),
      error: row.error,
      errorCode: imageJobErrorCode(row.error),
      finishedAt: iso(row.finishedAt),
      skipReason: row.skipReason as ImageOptimizationSkipReason | null,
      canRestore: Boolean(row.canRestore),
      canRetry: row.status === 'failed',
    })),
    total: n(total[0]?.n),
    page: input.page,
    pageSize: input.pageSize,
  }
}

export type ImageOptimizationRunView = {
  id: string
  mode: ImageOptimizationRunMode
  scope: ImageOptimizationRunScope
  status: ImageOptimizationRunStatus
  createdBy: { id: string; name: string } | null
  createdAt: string
  finishedAt: string | null
  /** Counts of the run's jobs still kept (D19 prunes finished jobs after 90 days). */
  counts: Record<ImageOptimizationJobStatus, number>
}

/** Runs, newest first, with job counts per status. */
export async function listImageOptimizationRuns(input: {
  page: number
  pageSize: number
}): Promise<Page<ImageOptimizationRunView>> {
  const [runs, total] = await Promise.all([
    db
      .select({
        id: imageOptimizationRun.id,
        mode: imageOptimizationRun.mode,
        scope: imageOptimizationRun.scope,
        status: imageOptimizationRun.status,
        createdById: imageOptimizationRun.createdBy,
        createdByName: user.name,
        createdAt: imageOptimizationRun.createdAt,
        finishedAt: imageOptimizationRun.finishedAt,
      })
      .from(imageOptimizationRun)
      .leftJoin(user, eq(user.id, imageOptimizationRun.createdBy))
      .orderBy(
        desc(imageOptimizationRun.createdAt),
        desc(imageOptimizationRun.id),
      )
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    db.select({ n: count() }).from(imageOptimizationRun),
  ])
  const ids = runs.map((run) => run.id)
  const counts = ids.length
    ? await db
        .select({
          runId: imageOptimizationJob.runId,
          status: imageOptimizationJob.status,
          n: count(),
        })
        .from(imageOptimizationJob)
        .where(inArray(imageOptimizationJob.runId, ids))
        .groupBy(imageOptimizationJob.runId, imageOptimizationJob.status)
    : []
  return {
    items: runs.map((run) => {
      const byStatus: Record<ImageOptimizationJobStatus, number> = {
        queued: 0,
        running: 0,
        done: 0,
        skipped: 0,
        failed: 0,
        cancelled: 0,
      }
      for (const row of counts)
        if (row.runId === run.id) byStatus[row.status] = n(row.n)
      return {
        id: run.id,
        mode: run.mode,
        scope: run.scope,
        status: run.status,
        createdBy:
          run.createdById && run.createdByName
            ? { id: run.createdById, name: run.createdByName }
            : null,
        createdAt: iso(run.createdAt) as string,
        finishedAt: iso(run.finishedAt),
        counts: byStatus,
      }
    }),
    total: n(total[0]?.n),
    page: input.page,
    pageSize: input.pageSize,
  }
}

export type ImageOptimizerTargets = {
  clients: {
    id: string
    name: string
    slug: string
    /** Disabled in the picker: "Not optimized (client setting)" (D16). */
    optimizationDisabled: boolean
  }[]
  sites: {
    id: string
    name: string
    organizationId: string
    environment: SiteEnvironment
    /** The client is opted out; a run over this site queues nothing. */
    optimizationDisabled: boolean
  }[]
}

/** Clients and sites for the run dialog's pickers. */
export async function listImageOptimizerTargets(): Promise<ImageOptimizerTargets> {
  const [clients, sites] = await Promise.all([
    db
      .select({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        optimizationDisabled: organization.imageOptimizationDisabled,
      })
      .from(organization)
      .orderBy(asc(organization.name)),
    db
      .select({
        id: site.id,
        name: site.name,
        organizationId: site.organizationId,
        environment: site.environment,
        optimizationDisabled: organization.imageOptimizationDisabled,
      })
      .from(site)
      .innerJoin(organization, eq(organization.id, site.organizationId))
      .orderBy(asc(site.name)),
  ])
  return { clients, sites }
}
