import { eq, inArray, sql } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getStorage } from '#/adapters'
import { db } from '#/db'
import {
  asset,
  assetRetiredFile,
  deletedContentArchive,
  entry,
  entryRevision,
  imageOptimizationJob,
  imageOptimizerSettings,
  organization,
  publication,
  storageObjectDeletion,
} from '#/db/schema'
import {
  AssetInUseError,
  assetUsage,
  deleteAsset,
  loadAssetLookup,
  streamAssetFile,
  uploadAsset,
} from '#/server/assets'
import { readAll } from '#/server/assets/derived'
import {
  createTestCollection,
  createTestGlobal,
  withTestSite,
} from '#/server/content/test-utils'

import { enqueueImageOptimization } from './queue'
import { IMAGE_OPTIMIZER_SETTINGS_ID } from './settings'
import { swapAssetFile } from './swap'
import {
  IMAGE_JOB_MAX_ATTEMPTS,
  claimImageJobs,
  processImageJob,
  recoverExpiredImageJobs,
} from './worker'

const enabled = Boolean(process.env.DATABASE_URL && process.env.S3_ENDPOINT)

/** Random pixels, so the JPEG is large and the WebP is clearly smaller. */
async function photo(width = 2400, height = 1600) {
  const pixels = Buffer.alloc(width * height * 3)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7919) % 251
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer()
}

function imageDoc(src: string) {
  return {
    type: 'doc',
    content: [{ type: 'image', attrs: { src, alt: 'Photo' } }],
  }
}

const fileUrl = (key: string) => `/api/assets/file/${key}`

async function setSettings(
  values: Partial<typeof imageOptimizerSettings.$inferInsert>,
) {
  await db
    .insert(imageOptimizerSettings)
    .values({ id: IMAGE_OPTIMIZER_SETTINGS_ID, ...values })
    .onConflictDoUpdate({ target: imageOptimizerSettings.id, set: values })
}

async function upload(
  organizationId: string,
  buffer: Buffer,
  mimeType = 'image/jpeg',
  filename = 'photo.jpg',
) {
  return uploadAsset({
    organizationId,
    file: { buffer, filename, mimeType },
    actorId: null,
  })
}

async function jobsOf(assetId: string) {
  return db
    .select()
    .from(imageOptimizationJob)
    .where(eq(imageOptimizationJob.assetId, assetId))
}

async function assetRow(id: string) {
  const row = (await db.select().from(asset).where(eq(asset.id, id))).at(0)
  if (!row) throw new Error('asset missing')
  return row
}

describe.skipIf(!enabled)('image optimizer', () => {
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

  describe('enqueue on upload', () => {
    it('queues JPEG, PNG and WebP uploads in the upload lane', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo(64, 64))
        expect(uploaded.optimizationStatus).toBe('queued')
        const jobs = await jobsOf(uploaded.id)
        expect(jobs).toHaveLength(1)
        expect(jobs[0]).toMatchObject({
          lane: 'upload',
          kind: 'optimize',
          status: 'queued',
          organizationId: ctx.org.id,
        })
        expect((await assetRow(uploaded.id)).optimizationStatus).toBe('queued')
      }))

    it('does not queue GIFs, PDFs-like types or when switched off', async () =>
      withTestSite(async (ctx) => {
        const gif = await sharp({
          create: { width: 8, height: 8, channels: 3, background: '#f00' },
        })
          .gif()
          .toBuffer()
        const gifAsset = await upload(ctx.org.id, gif, 'image/gif', 'a.gif')
        expect(gifAsset.optimizationStatus).toBe('none')
        expect(await jobsOf(gifAsset.id)).toHaveLength(0)

        await setSettings({ uploadEnabled: false })
        const off = await upload(ctx.org.id, await photo(32, 32))
        expect(off.optimizationStatus).toBe('none')
        expect(await jobsOf(off.id)).toHaveLength(0)

        await setSettings({ uploadEnabled: true })
        await db
          .update(organization)
          .set({ imageOptimizationDisabled: true })
          .where(eq(organization.id, ctx.org.id))
        const optedOut = await upload(ctx.org.id, await photo(32, 32))
        expect(optedOut.optimizationStatus).toBe('none')
        expect(await jobsOf(optedOut.id)).toHaveLength(0)
      }))

    it('keeps one open job per asset', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo(32, 32))
        const again = await enqueueImageOptimization({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          lane: 'library',
          kind: 'reoptimize',
        })
        expect(again).toBe(false)
        expect(await jobsOf(uploaded.id)).toHaveLength(1)
      }))
  })

  describe('swap', () => {
    it('rewrites references silently and leaves publications alone', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo())
        const oldKey = uploaded.storageKey
        const doc = {
          title: 'Hello',
          slug: 'hello',
          body: imageDoc(fileUrl(oldKey)),
        }
        const col = await createTestCollection(ctx.site.id)
        const [row] = await db
          .insert(entry)
          .values({
            siteId: ctx.site.id,
            collectionId: col.id,
            slug: 'hello',
            status: 'published',
            draftData: doc,
            publishedData: doc,
            scheduledData: doc,
            originBaseline: { draftData: doc } as never,
            updatedAt: new Date('2026-01-01T00:00:00Z'),
          })
          .returning()
        await db.insert(entryRevision).values({ entryId: row.id, data: doc })
        const global = await createTestGlobal(ctx.site.id)
        await db
          .update(entry)
          .set({
            draftData: { email: 'a@b.c', logo: imageDoc(fileUrl(oldKey)) },
          })
          .where(eq(entry.id, global.entry.id))
        await db.insert(deletedContentArchive).values({
          organizationId: ctx.org.id,
          entityType: 'entry',
          entityId: 'gone',
          data: { draftData: doc },
        })
        const [pub] = await db
          .insert(publication)
          .values({
            siteId: ctx.site.id,
            snapshot: { collections: { articles: [{ data: doc }] } } as never,
            snapshotHash: 'h',
            status: 'live',
          })
          .returning()

        const encoded = await sharp(await photo())
          .resize(1920)
          .webp()
          .toBuffer()
        const outcome = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: oldKey,
          target: {
            kind: 'encoded',
            bytes: encoded,
            width: 1920,
            height: 1280,
          },
          result: {
            kind: 'optimize',
            outcome: 'optimized',
            before: { size: uploaded.size, width: 2400, height: 1600 },
          },
          skipIfKeepOriginal: true,
        })
        expect(outcome.status).toBe('swapped')
        if (outcome.status !== 'swapped') return
        const newKey = outcome.asset.storageKey
        expect(newKey).toMatch(
          new RegExp(`^${ctx.org.id}/[0-9a-f-]{36}\\.webp$`),
        )
        expect(outcome.retiredKey).toBeNull()
        expect(outcome.asset).toMatchObject({
          mimeType: 'image/webp',
          size: encoded.byteLength,
          width: 1920,
          height: 1280,
          originalFilename: 'photo.webp',
          originalStorageKey: oldKey,
          originalMimeType: 'image/jpeg',
          originalSize: uploaded.size,
          originalWidth: 2400,
          originalHeight: 1600,
          optimizationStatus: 'optimized',
        })

        const after = (
          await db.select().from(entry).where(eq(entry.id, row.id))
        ).at(0)!
        for (const data of [
          after.draftData,
          after.publishedData,
          after.scheduledData,
        ])
          expect((data as { body: unknown }).body).toEqual(
            imageDoc(fileUrl(newKey)),
          )
        expect(JSON.stringify(after.originBaseline)).toContain(newKey)
        expect(after.updatedAt.toISOString()).toBe('2026-01-01T00:00:00.000Z')
        expect(after.draftVersion).toBe(row.draftVersion)
        expect(after.contentVersion).toBe(row.contentVersion)
        expect(after.status).toBe('published')

        const revisions = await db
          .select()
          .from(entryRevision)
          .where(eq(entryRevision.entryId, row.id))
        expect(revisions).toHaveLength(1)
        expect(JSON.stringify(revisions[0].data)).toContain(newKey)
        expect(JSON.stringify(revisions[0].data)).not.toContain(oldKey)

        const globalAfter = (
          await db.select().from(entry).where(eq(entry.id, global.entry.id))
        ).at(0)!
        expect(JSON.stringify(globalAfter.draftData)).toContain(newKey)

        const [archive] = await db
          .select()
          .from(deletedContentArchive)
          .where(eq(deletedContentArchive.organizationId, ctx.org.id))
        expect(JSON.stringify(archive.data)).toContain(newKey)

        const pubAfter = (
          await db.select().from(publication).where(eq(publication.id, pub.id))
        ).at(0)!
        expect(JSON.stringify(pubAfter.snapshot)).toContain(oldKey)
        expect(JSON.stringify(pubAfter.snapshot)).not.toContain(newKey)

        // Both files are served; the original keeps its own type.
        const original = await streamAssetFile(oldKey)
        expect(original.headers.get('Content-Type')).toBe('image/jpeg')
        const current = await streamAssetFile(newKey)
        expect(current.headers.get('Content-Type')).toBe('image/webp')
        expect(Buffer.from(await current.arrayBuffer()).equals(encoded)).toBe(
          true,
        )
      }))

    it('retires the previous WebP on re-optimize and restores the original', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo())
        const originalKey = uploaded.storageKey
        const webp = await sharp(await photo())
          .webp()
          .toBuffer()
        const encoded = {
          kind: 'encoded' as const,
          bytes: webp,
          width: 2400,
          height: 1600,
        }
        const result = {
          kind: 'optimize' as const,
          outcome: 'optimized' as const,
          before: { size: 1, width: 1, height: 1 },
        }
        const first = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: originalKey,
          target: encoded,
          result,
          skipIfKeepOriginal: true,
        })
        if (first.status !== 'swapped') throw new Error(first.status)
        const firstKey = first.asset.storageKey

        const stale = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: originalKey,
          target: encoded,
          result,
          skipIfKeepOriginal: true,
        })
        expect(stale.status).toBe('stale')

        const second = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: firstKey,
          target: encoded,
          result: { ...result, kind: 'reoptimize' },
          skipIfKeepOriginal: true,
        })
        if (second.status !== 'swapped') throw new Error(second.status)
        expect(second.retiredKey).toBe(firstKey)
        expect(second.asset.originalStorageKey).toBe(originalKey)
        const retired = await db
          .select()
          .from(assetRetiredFile)
          .where(eq(assetRetiredFile.assetId, uploaded.id))
        expect(retired.map((r) => r.storageKey)).toEqual([firstKey])

        // The retired WebP still serves, with its type.
        const old = await streamAssetFile(firstKey)
        expect(old.headers.get('Content-Type')).toBe('image/webp')

        const restored = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: second.asset.storageKey,
          target: { kind: 'original' },
          result: { ...result, kind: 'restore', outcome: 'restored' },
          skipIfKeepOriginal: false,
        })
        if (restored.status !== 'swapped') throw new Error(restored.status)
        expect(restored.asset).toMatchObject({
          storageKey: originalKey,
          mimeType: 'image/jpeg',
          originalFilename: 'photo.jpg',
          optimizationKeepOriginal: true,
        })
        expect(restored.retiredKey).toBe(second.asset.storageKey)

        // A restored asset is left alone by optimize jobs.
        const skipped = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: originalKey,
          target: encoded,
          result,
          skipIfKeepOriginal: true,
        })
        expect(skipped.status).toBe('kept_original')
        // Abandoned objects are cleaned up.
        expect(
          await db
            .select()
            .from(storageObjectDeletion)
            .where(
              sql`${storageObjectDeletion.storageKey} like ${`${ctx.org.id}/%`}`,
            ),
        ).toEqual([])
      }))
  })

  describe('usage and delete', () => {
    it('counts references to the original and retired keys and deletes every file', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo())
        const originalKey = uploaded.storageKey
        const webp = await sharp(await photo())
          .webp()
          .toBuffer()
        const target = {
          kind: 'encoded' as const,
          bytes: webp,
          width: 2400,
          height: 1600,
        }
        const result = {
          kind: 'optimize' as const,
          outcome: 'optimized' as const,
          before: { size: 1, width: 1, height: 1 },
        }
        const first = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: originalKey,
          target,
          result,
          skipIfKeepOriginal: true,
        })
        if (first.status !== 'swapped') throw new Error(first.status)
        const second = await swapAssetFile({
          assetId: uploaded.id,
          organizationId: ctx.org.id,
          expectedStorageKey: first.asset.storageKey,
          target,
          result,
          skipIfKeepOriginal: true,
        })
        if (second.status !== 'swapped') throw new Error(second.status)
        const retiredKey = first.asset.storageKey

        // A stale editor saves the original key after the swap; a publication
        // keeps the retired WebP.
        const col = await createTestCollection(ctx.site.id)
        const [stale] = await db
          .insert(entry)
          .values({
            siteId: ctx.site.id,
            collectionId: col.id,
            slug: 'stale',
            draftData: { body: imageDoc(fileUrl(originalKey)) },
          })
          .returning()
        await db.insert(publication).values({
          siteId: ctx.site.id,
          snapshot: { x: imageDoc(fileUrl(retiredKey)) } as never,
          snapshotHash: 'h',
          status: 'live',
        })
        expect(await assetUsage(uploaded.id, ctx.org.id)).toBe(2)
        await expect(
          deleteAsset(uploaded.id, ctx.org.id),
        ).rejects.toBeInstanceOf(AssetInUseError)

        // Old keys resolve to the asset for saves and snapshots.
        const lookup = await loadAssetLookup(ctx.org.id, {
          ids: [],
          storageKeys: [originalKey, retiredKey],
        })
        expect(lookup.byStorageKey.get(originalKey)?.id).toBe(uploaded.id)
        expect(lookup.byStorageKey.get(retiredKey)?.id).toBe(uploaded.id)

        await db.delete(entry).where(eq(entry.id, stale.id))
        await db.delete(publication).where(eq(publication.siteId, ctx.site.id))
        expect(await assetUsage(uploaded.id, ctx.org.id)).toBe(0)
        await deleteAsset(uploaded.id, ctx.org.id)
        const storage = getStorage()
        for (const key of [originalKey, retiredKey, second.asset.storageKey])
          expect(await storage.get(key)).toBeNull()
      }))
  })

  describe('worker', () => {
    it('optimizes an upload end to end', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo())
        const jobs = await claimImageJobs()
        expect(jobs.map((job) => job.assetId)).toEqual([uploaded.id])
        expect((await assetRow(uploaded.id)).optimizationStatus).toBe('running')
        await processImageJob(jobs[0])

        const row = await assetRow(uploaded.id)
        expect(row.optimizationStatus).toBe('optimized')
        expect(row.mimeType).toBe('image/webp')
        expect(row.width).toBe(1920)
        expect(row.height).toBe(1280)
        expect(row.size).toBeLessThan(uploaded.size)
        expect(row.originalStorageKey).toBe(uploaded.storageKey)
        expect(row.optimizationResult).toMatchObject({
          kind: 'optimize',
          outcome: 'optimized',
          settings: { maxEdge: 1920, quality: 80, smallScalePercent: 0 },
        })
        const [job] = await jobsOf(uploaded.id)
        expect(job).toMatchObject({
          status: 'done',
          attempts: 1,
          beforeSize: uploaded.size,
          afterSize: row.size,
          afterWidth: 1920,
          leaseUntil: null,
        })
        const stored = await getStorage().get(row.storageKey)
        expect(
          (await sharp(await readAll(stored!.body)).metadata()).format,
        ).toBe('webp')
      }))

    it('holds each lane to its concurrency, upload lane first, and respects pause', async () =>
      withTestSite(async (ctx) => {
        await setSettings({ uploadConcurrency: 1, libraryConcurrency: 2 })
        const small = await photo(16, 16)
        const assets = []
        for (let i = 0; i < 6; i++) assets.push(await upload(ctx.org.id, small))
        // Make three of them library jobs.
        await db
          .update(imageOptimizationJob)
          .set({ lane: 'library' })
          .where(
            inArray(
              imageOptimizationJob.assetId,
              assets.slice(3).map((a) => a.id),
            ),
          )
        const first = await claimImageJobs()
        expect(first.filter((j) => j.lane === 'upload')).toHaveLength(1)
        expect(first.filter((j) => j.lane === 'library')).toHaveLength(2)
        // A second replica gets nothing while those leases are live.
        expect(await claimImageJobs()).toEqual([])

        // An expired lease frees its slot and requeues the job.
        await db
          .update(imageOptimizationJob)
          .set({ leaseUntil: new Date(Date.now() - 1000) })
          .where(eq(imageOptimizationJob.id, first[0].id))
        expect(await recoverExpiredImageJobs()).toBe(1)
        const [requeued] = await db
          .select()
          .from(imageOptimizationJob)
          .where(eq(imageOptimizationJob.id, first[0].id))
        expect(requeued).toMatchObject({ status: 'queued', attempts: 1 })
        expect((await assetRow(requeued.assetId)).optimizationStatus).toBe(
          'queued',
        )
        const next = await claimImageJobs()
        expect(next).toHaveLength(1)
        expect(next[0].lane).toBe(first[0].lane)

        // Paused: the library lane claims nothing even with free slots.
        await db
          .update(imageOptimizationJob)
          .set({ status: 'done', leaseUntil: null })
          .where(eq(imageOptimizationJob.status, 'running'))
        await setSettings({ libraryPaused: true })
        const paused = await claimImageJobs()
        expect(paused.every((j) => j.lane === 'upload')).toBe(true)
      }))

    it('retries after 1, 5 and 15 minutes, then fails and keeps the file', async () =>
      withTestSite(async (ctx) => {
        const uploaded = await upload(ctx.org.id, await photo(32, 32))
        // The object vanished: every attempt fails.
        await getStorage().delete(uploaded.storageKey)
        const delays: number[] = []
        for (let attempt = 1; attempt <= IMAGE_JOB_MAX_ATTEMPTS; attempt++) {
          await db
            .update(imageOptimizationJob)
            .set({ nextAttemptAt: new Date(Date.now() - 1000) })
            .where(eq(imageOptimizationJob.assetId, uploaded.id))
          const jobs = await claimImageJobs()
          expect(jobs).toHaveLength(1)
          const job = jobs[0]
          expect(job.attempts).toBe(attempt)
          const started = Date.now()
          await processImageJob(job)
          const [after] = await jobsOf(uploaded.id)
          if (attempt < IMAGE_JOB_MAX_ATTEMPTS) {
            expect(after.status).toBe('queued')
            expect(after.error).toMatch(/missing/)
            delays.push(after.nextAttemptAt.getTime() - started)
            expect((await assetRow(uploaded.id)).optimizationStatus).toBe(
              'queued',
            )
          } else {
            expect(after.status).toBe('failed')
            expect(after.finishedAt).not.toBeNull()
          }
        }
        const minutes = delays.map((ms) => Math.round(ms / 60_000))
        expect(minutes).toEqual([1, 5, 15])
        const row = await assetRow(uploaded.id)
        expect(row.optimizationStatus).toBe('failed')
        expect(row.storageKey).toBe(uploaded.storageKey)
      }))
  })
})
