import { and, eq, inArray } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { db } from '#/db'
import {
  asset,
  assetRetiredFile,
  auditLog,
  entry,
  entryRevision,
  imageOptimizationJob,
  imageOptimizationRun,
  imageOptimizerSettings,
  organization,
  publication,
  storageObjectDeletion,
} from '#/db/schema'
import type { Snapshot } from '#/lib/types'
import { ValidationError } from '#/server/content/errors'
import {
  createSiteInOrganization,
  createTestCollection,
  withTestSite,
} from '#/server/content/test-utils'
import { derivedStorageKeys } from '#/server/assets/derived'

import {
  cancelImageJob,
  countClientOptimizedImages,
  dismissImageJob,
  restoreAssetOriginal,
  retryImageJob,
  setClientImageOptimization,
} from './controls'
import {
  cancelImageOptimizationRun,
  finishIdleRuns,
  startImageOptimizationRun,
} from './runs'
import {
  IMAGE_OPTIMIZER_SETTINGS_ID,
  getImageOptimizerSettings,
  saveImageOptimizerSettings,
  setLibraryPaused,
} from './settings'
import { pruneImageJobs, sweepRetiredFiles } from './sweep'
import {
  getImageOptimizerOverview,
  listImageJobHistory,
  listImageOptimizationRuns,
  listQueuedImageJobs,
} from './views'
import { claimImageJobs, processImageJob } from './worker'

const enabled = Boolean(process.env.DATABASE_URL)

const fileUrl = (key: string) => `/api/assets/file/${key}`
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000)

type AssetInsert = typeof asset.$inferInsert

/** An asset row without a stored file: runs, restore and sweep never read bytes. */
async function addAsset(
  organizationId: string,
  values: Partial<AssetInsert> = {},
) {
  const ext = values.mimeType === 'image/gif' ? 'gif' : 'jpg'
  const row = (
    await db
      .insert(asset)
      .values({
        organizationId,
        storageKey: `${organizationId}/${crypto.randomUUID()}.${ext}`,
        originalFilename: `photo.${ext}`,
        mimeType: 'image/jpeg',
        size: 5000,
        width: 2400,
        height: 1600,
        ...values,
      })
      .returning()
  ).at(0)
  if (!row) throw new Error('asset insert failed')
  return row
}

/** An asset that serves an optimizer WebP, its original kept. */
async function addOptimized(
  organizationId: string,
  values: Partial<AssetInsert> = {},
) {
  return addAsset(organizationId, {
    originalStorageKey: `${organizationId}/${crypto.randomUUID()}.jpg`,
    originalMimeType: 'image/jpeg',
    originalSize: 5000,
    originalWidth: 2400,
    originalHeight: 1600,
    storageKey: `${organizationId}/${crypto.randomUUID()}.webp`,
    originalFilename: 'photo.webp',
    mimeType: 'image/webp',
    size: 1000,
    width: 1920,
    height: 1280,
    optimizationStatus: 'optimized',
    ...values,
  })
}

function imageDoc(src: string) {
  return {
    type: 'doc',
    content: [{ type: 'image', attrs: { src, alt: 'Photo' } }],
  }
}

async function jobsOfRun(runId: string) {
  return db
    .select()
    .from(imageOptimizationJob)
    .where(eq(imageOptimizationJob.runId, runId))
}

async function assetRow(id: string) {
  const row = (await db.select().from(asset).where(eq(asset.id, id))).at(0)
  if (!row) throw new Error('asset missing')
  return row
}

async function runRow(id: string) {
  const row = (
    await db
      .select()
      .from(imageOptimizationRun)
      .where(eq(imageOptimizationRun.id, id))
  ).at(0)
  if (!row) throw new Error('run missing')
  return row
}

async function addPublication(
  siteId: string,
  snapshot: Partial<Snapshot>,
  status: 'live' | 'superseded' = 'live',
) {
  const row = (
    await db
      .insert(publication)
      .values({
        siteId,
        snapshot: {
          publicationId: '',
          siteKey: 'test',
          createdAt: new Date().toISOString(),
          hash: crypto.randomUUID(),
          collections: {},
          ...snapshot,
        },
        snapshotHash: crypto.randomUUID(),
        status,
      })
      .returning()
  ).at(0)
  if (!row) throw new Error('publication insert failed')
  return row
}

async function setDisabled(organizationId: string, disabled: boolean) {
  await db
    .update(organization)
    .set({ imageOptimizationDisabled: disabled })
    .where(eq(organization.id, organizationId))
}

describe.skipIf(!enabled)('image optimizer library', () => {
  beforeEach(async () => {
    // Jobs of other files in this worker's database must not be claimed here.
    await db.delete(imageOptimizationJob)
    await db
      .delete(imageOptimizerSettings)
      .where(eq(imageOptimizerSettings.id, IMAGE_OPTIMIZER_SETTINGS_ID))
  })
  afterEach(async () => {
    await db
      .delete(imageOptimizerSettings)
      .where(eq(imageOptimizerSettings.id, IMAGE_OPTIMIZER_SETTINGS_ID))
  })

  describe('runs', () => {
    it('"Optimize new images" queues never-optimized raster images of the chosen clients', async () =>
      withTestSite(async (a) =>
        withTestSite(async (b) => {
          const fresh = await addAsset(a.org.id)
          const failed = await addAsset(a.org.id, {
            mimeType: 'image/png',
            optimizationStatus: 'failed',
          })
          const gif = await addAsset(a.org.id, { mimeType: 'image/gif' })
          const skipped = await addAsset(a.org.id, {
            optimizationStatus: 'skipped',
          })
          const optimized = await addOptimized(a.org.id)
          const kept = await addAsset(a.org.id, {
            optimizationKeepOriginal: true,
          })
          const optedOut = await addAsset(b.org.id)
          await setDisabled(b.org.id, true)

          const run = await startImageOptimizationRun({
            mode: 'new',
            scope: { kind: 'clients', ids: [a.org.id, b.org.id] },
            actorId: a.actor.id,
          })
          expect(run.queued).toBe(2)
          const jobs = await jobsOfRun(run.runId)
          expect(jobs.map((job) => job.assetId).sort()).toEqual(
            [fresh.id, failed.id].sort(),
          )
          for (const job of jobs)
            expect(job).toMatchObject({
              lane: 'library',
              kind: 'optimize',
              status: 'queued',
            })
          expect((await assetRow(fresh.id)).optimizationStatus).toBe('queued')
          for (const untouched of [gif, skipped, optimized, kept, optedOut])
            expect((await assetRow(untouched.id)).optimizationStatus).toBe(
              untouched.optimizationStatus,
            )
          expect((await runRow(run.runId)).status).toBe('active')

          // A second run leaves assets with an open job alone.
          const again = await startImageOptimizationRun({
            mode: 'reoptimize',
            scope: { kind: 'clients', ids: [a.org.id] },
            actorId: null,
          })
          expect(
            (await jobsOfRun(again.runId)).map((job) => job.assetId).sort(),
          ).toEqual([skipped.id, optimized.id].sort())
          expect(
            (await jobsOfRun(again.runId)).every(
              (job) => job.kind === 'reoptimize',
            ),
          ).toBe(true)
        }),
      ))

    it('a site scope covers its uploads and the images its content references', async () =>
      withTestSite(async (ctx) => {
        const other = await createSiteInOrganization(ctx.org.id)
        const upload = await addAsset(ctx.org.id, { originSiteId: ctx.site.id })
        const inBody = await addAsset(ctx.org.id)
        const inHero = await addAsset(ctx.org.id)
        const inRevision = await addAsset(ctx.org.id)
        const elsewhere = await addAsset(ctx.org.id, {
          originSiteId: other.id,
        })
        const unused = await addAsset(ctx.org.id)
        const col = await createTestCollection(ctx.site.id)
        const [row] = await db
          .insert(entry)
          .values({
            siteId: ctx.site.id,
            collectionId: col.id,
            slug: 'hello',
            draftData: {
              title: 'Hello',
              slug: 'hello',
              body: imageDoc(fileUrl(inBody.storageKey)),
              heroImage: inHero.id,
            },
          })
          .returning()
        await db.insert(entryRevision).values({
          entryId: row.id,
          data: {
            title: 'Old',
            slug: 'hello',
            body: imageDoc(fileUrl(inRevision.storageKey)),
          },
        })

        const run = await startImageOptimizationRun({
          mode: 'new',
          scope: { kind: 'sites', ids: [ctx.site.id] },
          actorId: null,
        })
        const queued = (await jobsOfRun(run.runId)).map((job) => job.assetId)
        expect(queued.sort()).toEqual(
          [upload.id, inBody.id, inHero.id, inRevision.id].sort(),
        )
        expect(queued).not.toContain(elsewhere.id)
        expect(queued).not.toContain(unused.id)
      }))

    it('finishes idle runs, stores empty runs as done and cancels queued jobs', async () =>
      withTestSite(async (ctx) => {
        const empty = await startImageOptimizationRun({
          mode: 'new',
          scope: { kind: 'sites', ids: [ctx.site.id] },
          actorId: null,
        })
        expect(empty.queued).toBe(0)
        expect((await runRow(empty.runId)).status).toBe('done')

        const first = await addAsset(ctx.org.id)
        const second = await addAsset(ctx.org.id, {
          optimizationStatus: 'failed',
        })
        const run = await startImageOptimizationRun({
          mode: 'new',
          scope: { kind: 'clients', ids: [ctx.org.id] },
          actorId: null,
        })
        expect(run.queued).toBe(2)
        await finishIdleRuns()
        expect((await runRow(run.runId)).status).toBe('active')

        // One job runs; cancelling the run cancels the other.
        await db
          .update(imageOptimizationJob)
          .set({ status: 'running' })
          .where(eq(imageOptimizationJob.assetId, first.id))
        const cancelled = await cancelImageOptimizationRun(run.runId)
        expect(cancelled).toEqual({ cancelled: true, jobs: 1 })
        const jobs = await jobsOfRun(run.runId)
        expect(jobs.find((job) => job.assetId === second.id)?.status).toBe(
          'cancelled',
        )
        expect(jobs.find((job) => job.assetId === first.id)?.status).toBe(
          'running',
        )
        // The cancelled asset goes back to rest; the history keeps the failure
        // only on the job, so it reads `none` again.
        expect((await assetRow(second.id)).optimizationStatus).toBe('none')
        expect((await runRow(run.runId)).status).toBe('cancelled')
        expect(await cancelImageOptimizationRun(run.runId)).toEqual({
          cancelled: false,
          jobs: 0,
        })

        const other = await startImageOptimizationRun({
          mode: 'reoptimize',
          scope: { kind: 'clients', ids: [ctx.org.id] },
          actorId: null,
        })
        expect(other.queued).toBe(1)
        await db
          .update(imageOptimizationJob)
          .set({ status: 'done' })
          .where(eq(imageOptimizationJob.runId, other.runId))
        expect(await finishIdleRuns()).toBeGreaterThanOrEqual(1)
        const done = await runRow(other.runId)
        expect(done.status).toBe('done')
        expect(done.finishedAt).not.toBeNull()

        const listed = await listImageOptimizationRuns({
          page: 1,
          pageSize: 100,
        })
        const view = listed.items.find((item) => item.id === other.runId)
        expect(view).toMatchObject({
          mode: 'reoptimize',
          status: 'done',
          scope: { kind: 'clients', ids: [ctx.org.id] },
        })
        expect(view?.counts.done).toBe(1)
      }))
  })

  describe('retired-file sweep', () => {
    it('keeps referenced files and deletes unreferenced ones with their row', async () =>
      withTestSite(async (ctx) => {
        const item = await addOptimized(ctx.org.id)
        const retiredKey = `${ctx.org.id}/${crypto.randomUUID()}.webp`
        const recentKey = `${ctx.org.id}/${crypto.randomUUID()}.webp`
        await db.insert(assetRetiredFile).values([
          {
            assetId: item.id,
            organizationId: ctx.org.id,
            storageKey: retiredKey,
            retiredAt: hoursAgo(2),
          },
          {
            assetId: item.id,
            organizationId: ctx.org.id,
            storageKey: recentKey,
            retiredAt: new Date(),
          },
        ])
        // An older release still ships the retired WebP.
        const pub = await addPublication(
          ctx.site.id,
          {
            collections: {
              articles: [
                {
                  id: 'e1',
                  slug: 'a',
                  data: {
                    body: { html: `<img src="${fileUrl(retiredKey)}">` },
                  },
                } as never,
              ],
            },
          },
          'superseded',
        )
        const rows = () =>
          db
            .select()
            .from(assetRetiredFile)
            .where(eq(assetRetiredFile.assetId, item.id))
        const queuedDeletions = () =>
          db
            .select()
            .from(storageObjectDeletion)
            .where(
              inArray(storageObjectDeletion.storageKey, [
                retiredKey,
                ...derivedStorageKeys(retiredKey),
              ]),
            )

        await sweepRetiredFiles(1000)
        let kept = await rows()
        expect(kept.map((row) => row.storageKey).sort()).toEqual(
          [retiredKey, recentKey].sort(),
        )
        // Checked once; the file inside its grace hour is not checked yet.
        expect(
          kept.find((row) => row.storageKey === retiredKey)?.lastCheckedAt,
        ).not.toBeNull()
        expect(
          kept.find((row) => row.storageKey === recentKey)?.lastCheckedAt,
        ).toBeNull()
        expect(await queuedDeletions()).toEqual([])

        // A revision naming it also keeps it.
        await db.delete(publication).where(eq(publication.id, pub.id))
        const col = await createTestCollection(ctx.site.id)
        const [row] = await db
          .insert(entry)
          .values({
            siteId: ctx.site.id,
            collectionId: col.id,
            slug: 'x',
            draftData: { title: 'x', slug: 'x' },
          })
          .returning()
        const [revision] = await db
          .insert(entryRevision)
          .values({
            entryId: row.id,
            data: { body: imageDoc(fileUrl(retiredKey)) },
          })
          .returning()
        await sweepRetiredFiles(1000)
        expect((await rows()).map((r) => r.storageKey)).toContain(retiredKey)

        // Nothing names it any more: the object and its thumbnails are queued
        // for deletion and the row is gone.
        await db.delete(entryRevision).where(eq(entryRevision.id, revision.id))
        const result = await sweepRetiredFiles(1000)
        expect(result.deleted).toBeGreaterThanOrEqual(1)
        kept = await rows()
        expect(kept.map((r) => r.storageKey)).toEqual([recentKey])
        expect(
          (await queuedDeletions()).map((r) => r.storageKey).sort(),
        ).toEqual([retiredKey, ...derivedStorageKeys(retiredKey)].sort())
        await db
          .delete(storageObjectDeletion)
          .where(
            inArray(storageObjectDeletion.storageKey, [
              retiredKey,
              ...derivedStorageKeys(retiredKey),
            ]),
          )
      }))
  })

  describe('history prune', () => {
    it('removes finished jobs after 90 days and keeps failed ones', async () =>
      withTestSite(async (ctx) => {
        const items = await Promise.all(
          Array.from({ length: 5 }, () => addAsset(ctx.org.id)),
        )
        const statuses = ['done', 'skipped', 'cancelled', 'failed'] as const
        await db.insert(imageOptimizationJob).values([
          ...statuses.map((status, i) => ({
            assetId: items[i].id,
            organizationId: ctx.org.id,
            lane: 'library' as const,
            kind: 'optimize' as const,
            status,
            finishedAt: daysAgo(91),
          })),
          {
            assetId: items[4].id,
            organizationId: ctx.org.id,
            lane: 'library' as const,
            kind: 'optimize' as const,
            status: 'done' as const,
            finishedAt: daysAgo(89),
          },
        ])
        expect(await pruneImageJobs()).toBe(3)
        const left = await db
          .select({
            status: imageOptimizationJob.status,
            assetId: imageOptimizationJob.assetId,
          })
          .from(imageOptimizationJob)
          .where(eq(imageOptimizationJob.organizationId, ctx.org.id))
        expect(left.map((row) => row.status).sort()).toEqual(['done', 'failed'])
        expect(left.find((row) => row.status === 'done')?.assetId).toBe(
          items[4].id,
        )
      }))
  })

  describe('restore original', () => {
    it('swaps back, rewrites references, retires the WebP and keeps later runs away', async () =>
      withTestSite(async (ctx) => {
        const item = await addOptimized(ctx.org.id)
        const webpKey = item.storageKey
        const originalKey = item.originalStorageKey as string
        const col = await createTestCollection(ctx.site.id)
        const [row] = await db
          .insert(entry)
          .values({
            siteId: ctx.site.id,
            collectionId: col.id,
            slug: 'hello',
            draftData: {
              title: 'Hello',
              slug: 'hello',
              body: imageDoc(fileUrl(webpKey)),
            },
          })
          .returning()
        // A queued job of the asset is cancelled by the restore.
        await db.insert(imageOptimizationJob).values({
          assetId: item.id,
          organizationId: ctx.org.id,
          lane: 'library',
          kind: 'reoptimize',
        })

        expect(await countClientOptimizedImages(ctx.org.id)).toBe(1)
        expect(await restoreAssetOriginal(item.id)).toEqual({
          status: 'restored',
        })
        const restored = await assetRow(item.id)
        expect(restored).toMatchObject({
          storageKey: originalKey,
          mimeType: 'image/jpeg',
          optimizationKeepOriginal: true,
          optimizationStatus: 'none',
        })
        const draft = (
          await db.select().from(entry).where(eq(entry.id, row.id))
        ).at(0)?.draftData
        expect(JSON.stringify(draft)).toContain(originalKey)
        expect(JSON.stringify(draft)).not.toContain(webpKey)
        const retired = await db
          .select()
          .from(assetRetiredFile)
          .where(eq(assetRetiredFile.assetId, item.id))
        expect(retired.map((r) => r.storageKey)).toEqual([webpKey])
        expect(await countClientOptimizedImages(ctx.org.id)).toBe(0)

        const jobs = await db
          .select()
          .from(imageOptimizationJob)
          .where(eq(imageOptimizationJob.assetId, item.id))
        expect(jobs.map((job) => [job.kind, job.status]).sort()).toEqual(
          [
            ['reoptimize', 'cancelled'],
            ['restore', 'done'],
          ].sort(),
        )
        const history = await listImageJobHistory({
          organizationId: ctx.org.id,
          status: 'done',
          page: 1,
          pageSize: 10,
        })
        expect(history.items).toHaveLength(1)
        expect(history.items[0]).toMatchObject({
          kind: 'restore',
          canRestore: false,
          before: { size: 1000 },
          after: { size: 5000 },
        })

        // Restoring again changes nothing; no run takes it back.
        expect(await restoreAssetOriginal(item.id)).toEqual({
          status: 'not_optimized',
        })
        for (const mode of ['new', 'reoptimize'] as const) {
          const run = await startImageOptimizationRun({
            mode,
            scope: { kind: 'clients', ids: [ctx.org.id] },
            actorId: null,
          })
          expect(run.queued).toBe(0)
        }
      }))
  })

  describe('client opt-out', () => {
    it('cancels queued jobs, restores originals in a run and logs the change', async () =>
      withTestSite(async (ctx) => {
        const one = await addOptimized(ctx.org.id)
        const two = await addOptimized(ctx.org.id)
        const waiting = await addAsset(ctx.org.id)
        const run = await startImageOptimizationRun({
          mode: 'new',
          scope: { kind: 'clients', ids: [ctx.org.id] },
          actorId: null,
        })
        expect(run.queued).toBe(1)

        const result = await setClientImageOptimization({
          organizationId: ctx.org.id,
          disabled: true,
          restoreOriginals: true,
          actorId: ctx.actor.id,
        })
        expect(result).toMatchObject({
          disabled: true,
          cancelled: 1,
          restoreQueued: 2,
        })
        expect((await assetRow(waiting.id)).optimizationStatus).toBe('none')
        const restoreRun = await runRow(result.restoreRunId as string)
        expect(restoreRun).toMatchObject({
          mode: 'restore',
          status: 'active',
          scope: { kind: 'clients', ids: [ctx.org.id] },
        })
        const restoreJobs = await jobsOfRun(restoreRun.id)
        expect(restoreJobs.map((job) => job.assetId).sort()).toEqual(
          [one.id, two.id].sort(),
        )
        expect(
          restoreJobs.every(
            (job) => job.kind === 'restore' && job.lane === 'library',
          ),
        ).toBe(true)
        const queue = await listQueuedImageJobs({
          lane: 'library',
          page: 1,
          pageSize: 50,
        })
        expect(queue.total).toBe(2)
        expect(queue.items[0]).toMatchObject({
          kind: 'restore',
          clientName: ctx.org.name,
        })

        // The worker runs the restores.
        for (const job of await claimImageJobs()) await processImageJob(job)
        for (const job of await claimImageJobs()) await processImageJob(job)
        for (const id of [one.id, two.id]) {
          const row = await assetRow(id)
          expect(row.storageKey).toBe(row.originalStorageKey)
          expect(row.optimizationKeepOriginal).toBe(true)
          expect(row.optimizationStatus).toBe('none')
        }
        await finishIdleRuns()
        expect((await runRow(restoreRun.id)).status).toBe('done')

        const logged = await db
          .select()
          .from(auditLog)
          .where(
            and(
              eq(auditLog.organizationId, ctx.org.id),
              eq(auditLog.targetType, 'organization'),
            ),
          )
        expect(logged.map((row) => row.action)).toEqual([
          'organization.image_optimization_disabled',
        ])

        // Saving the same value again logs nothing and queues nothing.
        const same = await setClientImageOptimization({
          organizationId: ctx.org.id,
          disabled: true,
          restoreOriginals: false,
          actorId: ctx.actor.id,
        })
        expect(same).toMatchObject({ cancelled: 0, restoreRunId: null })
        // Opted out: runs skip the client.
        const skipped = await startImageOptimizationRun({
          mode: 'new',
          scope: { kind: 'all' },
          actorId: null,
        })
        expect(
          (await jobsOfRun(skipped.runId)).some(
            (job) => job.organizationId === ctx.org.id,
          ),
        ).toBe(false)
        const overview = await getImageOptimizerOverview()
        const stats = overview.clients.find(
          (client) => client.organizationId === ctx.org.id,
        )
        expect(stats).toMatchObject({
          optimizationDisabled: true,
          total: 3,
          optimized: 0,
          keptOriginal: 2,
          remaining: 1,
          notOptimizedBySetting: 1,
        })

        const back = await setClientImageOptimization({
          organizationId: ctx.org.id,
          disabled: false,
          restoreOriginals: true,
          actorId: ctx.actor.id,
        })
        expect(back).toMatchObject({ disabled: false, restoreRunId: null })
        const actions = await db
          .select({ action: auditLog.action })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.organizationId, ctx.org.id),
              eq(auditLog.targetType, 'organization'),
            ),
          )
        expect(actions.map((row) => row.action).sort()).toEqual([
          'organization.image_optimization_disabled',
          'organization.image_optimization_enabled',
        ])
      }))
  })

  describe('queue controls and settings', () => {
    it('cancels, retries and dismisses single jobs', async () =>
      withTestSite(async (ctx) => {
        const queuedAsset = await addAsset(ctx.org.id, {
          optimizationStatus: 'queued',
        })
        const failedAsset = await addAsset(ctx.org.id, {
          optimizationStatus: 'failed',
        })
        const [queued, failed] = await db
          .insert(imageOptimizationJob)
          .values([
            {
              assetId: queuedAsset.id,
              organizationId: ctx.org.id,
              lane: 'upload',
              kind: 'optimize',
            },
            {
              assetId: failedAsset.id,
              organizationId: ctx.org.id,
              lane: 'library',
              kind: 'optimize',
              status: 'failed',
              attempts: 4,
              error: 'boom',
              finishedAt: new Date(),
            },
          ])
          .returning()
        expect(await cancelImageJob(failed.id)).toBe(false)
        expect(await cancelImageJob(queued.id)).toBe(true)
        expect((await assetRow(queuedAsset.id)).optimizationStatus).toBe('none')

        expect(await dismissImageJob(queued.id)).toBe(false)
        expect(await retryImageJob(failed.id)).toEqual({ status: 'queued' })
        const retried = (
          await db
            .select()
            .from(imageOptimizationJob)
            .where(eq(imageOptimizationJob.id, failed.id))
        ).at(0)
        expect(retried).toMatchObject({
          status: 'queued',
          attempts: 0,
          error: null,
        })
        expect((await assetRow(failedAsset.id)).optimizationStatus).toBe(
          'queued',
        )
        expect(await retryImageJob(failed.id)).toEqual({ status: 'not_failed' })

        await db
          .update(imageOptimizationJob)
          .set({ status: 'failed' })
          .where(eq(imageOptimizationJob.id, failed.id))
        await setDisabled(ctx.org.id, true)
        expect(await retryImageJob(failed.id)).toEqual({
          status: 'client_opted_out',
        })
        expect(await dismissImageJob(failed.id)).toBe(true)
        expect(
          await db
            .select()
            .from(imageOptimizationJob)
            .where(eq(imageOptimizationJob.id, failed.id)),
        ).toEqual([])
      }))

    it('validates and saves settings, and pauses the library lane', async () => {
      const valid = {
        uploadEnabled: false,
        maxEdge: 2560,
        quality: 70,
        smallScalePercent: 10,
        uploadConcurrency: 1,
        libraryConcurrency: 3,
      }
      await expect(
        saveImageOptimizerSettings(
          { ...valid, uploadConcurrency: 2, libraryConcurrency: 3 },
          null,
        ),
      ).rejects.toBeInstanceOf(ValidationError)
      await expect(
        saveImageOptimizerSettings({ ...valid, maxEdge: 100 }, null),
      ).rejects.toBeInstanceOf(ValidationError)
      expect(await saveImageOptimizerSettings(valid, null)).toEqual({
        ...valid,
        libraryPaused: false,
      })
      expect((await setLibraryPaused(true, null)).libraryPaused).toBe(true)
      // Saving the settings tab leaves the pause alone.
      expect(
        (await saveImageOptimizerSettings({ ...valid, quality: 60 }, null))
          .libraryPaused,
      ).toBe(true)
      expect((await getImageOptimizerSettings()).quality).toBe(60)
    })
  })

  describe('overview', () => {
    it('counts sites whose live release still ships an original', async () =>
      withTestSite(async (ctx) => {
        const item = await addOptimized(ctx.org.id)
        const before = (await getImageOptimizerOverview()).sitesServingOriginals
        const assets = (storageKey: string) => [
          {
            id: item.id,
            storageKey,
            url: fileUrl(storageKey),
            filename: 'photo.jpg',
            mimeType: 'image/jpeg',
            size: 5000,
          },
        ]
        const live = await addPublication(ctx.site.id, {
          assets: assets(item.originalStorageKey as string),
        })
        const overview = await getImageOptimizerOverview()
        expect(overview.sitesServingOriginals).toBe(before + 1)
        expect(overview.savedBytes).toBeGreaterThanOrEqual(4000)
        expect(
          overview.clients.find((c) => c.organizationId === ctx.org.id),
        ).toMatchObject({
          optimized: 1,
          beforeBytes: 5000,
          afterBytes: 1000,
        })

        await db
          .update(publication)
          .set({
            snapshot: { ...live.snapshot, assets: assets(item.storageKey) },
          })
          .where(eq(publication.id, live.id))
        expect((await getImageOptimizerOverview()).sitesServingOriginals).toBe(
          before,
        )
      }))
  })
})
