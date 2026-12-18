import { deflateSync } from 'node:zlib'

import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getStorage } from '#/adapters'
import { db } from '#/db'
import {
  asset,
  assetRetiredFile,
  entry,
  imageOptimizationJob,
  imageOptimizerSettings,
  storageObjectDeletion,
} from '#/db/schema'
import { env } from '#/env'
import { uploadAsset } from '#/server/assets'
import { createEntry, updateDraft } from '#/server/content/entries'
import { createTestCollection, withTestSite } from '#/server/content/test-utils'

import { setClientImageOptimization } from './controls'
import { cancelImageOptimizationRun, startImageOptimizationRun } from './runs'
import { IMAGE_OPTIMIZER_SETTINGS_ID } from './settings'
import { swapAssetFile } from './swap'
import { listImageJobHistory } from './views'
import {
  claimImageJobs,
  processImageJob,
  recoverExpiredImageJobs,
} from './worker'

/*
 * Review fixes: the swap is fenced by job ownership and the client opt-out,
 * cancelled runs stay cancelled, skipped jobs keep their own reason, and
 * saves store canonical asset URLs.
 */

const enabled = Boolean(process.env.DATABASE_URL && process.env.S3_ENDPOINT)

async function photo(width = 2400, height = 1600) {
  const pixels = Buffer.alloc(width * height * 3)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7919) % 251
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer()
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function u32(...values: number[]) {
  const out = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => out.writeUInt32BE(value, i * 4))
  return out
}

function pngChunk(type: string, data: Buffer) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data])
  let c = ~0
  for (const byte of typed) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8)
  return Buffer.concat([u32(data.length), typed, u32(~c >>> 0)])
}

/** A two-frame APNG, 64 × 64 (see encode.test.ts). */
function apng() {
  const size = 64
  const frame = (r: number, b: number) => {
    const row = Buffer.alloc(1 + size * 3)
    for (let x = 0; x < size; x++) row.set([r, 0, b], 1 + x * 3)
    return deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))
  }
  const control = (sequence: number) =>
    Buffer.concat([
      u32(sequence, size, size, 0, 0),
      Buffer.from([0, 1, 0, 10, 0, 0]),
    ])
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk(
      'IHDR',
      Buffer.concat([u32(size, size), Buffer.from([8, 2, 0, 0, 0])]),
    ),
    pngChunk('acTL', u32(2, 0)),
    pngChunk('fcTL', control(0)),
    pngChunk('IDAT', frame(255, 0)),
    pngChunk('fcTL', control(1)),
    pngChunk('fdAT', Buffer.concat([u32(2), frame(0, 255)])),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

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

async function jobRow(id: string) {
  const row = (
    await db
      .select()
      .from(imageOptimizationJob)
      .where(eq(imageOptimizationJob.id, id))
  ).at(0)
  if (!row) throw new Error('job missing')
  return row
}

async function assetRow(id: string) {
  const row = (await db.select().from(asset).where(eq(asset.id, id))).at(0)
  if (!row) throw new Error('asset missing')
  return row
}

/** Optimizer WebP objects of the organization still in storage queue for deletion. */
async function pendingDeletions(organizationId: string) {
  const rows = await db.select().from(storageObjectDeletion)
  return rows
    .map((row) => row.storageKey)
    .filter((key) => key.startsWith(`${organizationId}/`))
}

describe.skipIf(!enabled)('image optimizer fences', () => {
  beforeEach(async () => {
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

  it('a claim that lost its job never swaps the file', async () =>
    withTestSite(async (ctx) => {
      const uploaded = await upload(ctx.org.id, await photo())
      const [lost] = await claimImageJobs()
      // The lease ran out and another claim took the job over.
      await db
        .update(imageOptimizationJob)
        .set({ leaseUntil: new Date(Date.now() - 1000) })
        .where(eq(imageOptimizationJob.id, lost.id))
      await recoverExpiredImageJobs()
      const [current] = await claimImageJobs()
      expect(current.attempts).toBe(2)

      await processImageJob(lost)
      const untouched = await assetRow(uploaded.id)
      expect(untouched.storageKey).toBe(uploaded.storageKey)
      expect(untouched.originalStorageKey).toBeNull()
      expect(await jobRow(current.id)).toMatchObject({
        status: 'running',
        attempts: 2,
      })
      // The encoded object of the lost claim was compensated.
      expect(await pendingDeletions(ctx.org.id)).toEqual([])

      await processImageJob(current)
      const optimized = await assetRow(uploaded.id)
      expect(optimized.mimeType).toBe('image/webp')
      // The swap wrote the terminal row in its own transaction.
      expect(await jobRow(current.id)).toMatchObject({
        status: 'done',
        leaseUntil: null,
        skipReason: null,
        beforeSize: uploaded.size,
        afterSize: optimized.size,
      })
    }))

  it('a swap for a job that is not running returns stale', async () =>
    withTestSite(async (ctx) => {
      const uploaded = await upload(ctx.org.id, await photo(64, 64))
      const [job] = await claimImageJobs()
      await db
        .update(imageOptimizationJob)
        .set({ status: 'cancelled' })
        .where(eq(imageOptimizationJob.id, job.id))
      const outcome = await swapAssetFile({
        assetId: uploaded.id,
        organizationId: ctx.org.id,
        expectedStorageKey: uploaded.storageKey,
        target: {
          kind: 'encoded',
          bytes: await sharp(await photo(64, 64))
            .webp()
            .toBuffer(),
          width: 64,
          height: 64,
        },
        result: {
          kind: 'optimize',
          outcome: 'optimized',
          before: { size: uploaded.size, width: 64, height: 64 },
        },
        skipIfKeepOriginal: true,
        job: { id: job.id, attempts: job.attempts },
      })
      expect(outcome.status).toBe('stale')
      expect((await assetRow(uploaded.id)).storageKey).toBe(uploaded.storageKey)
      expect((await jobRow(job.id)).status).toBe('cancelled')
    }))

  it('skips a running job whose client opted out meanwhile', async () =>
    withTestSite(async (ctx) => {
      const uploaded = await upload(ctx.org.id, await photo())
      const [job] = await claimImageJobs()
      await setClientImageOptimization({
        organizationId: ctx.org.id,
        disabled: true,
        restoreOriginals: false,
        actorId: ctx.actor.id,
      })
      await processImageJob(job)
      const row = await assetRow(uploaded.id)
      expect(row.storageKey).toBe(uploaded.storageKey)
      expect(row.originalStorageKey).toBeNull()
      expect(await jobRow(job.id)).toMatchObject({
        status: 'skipped',
        skipReason: 'client_opted_out',
      })
      expect(await pendingDeletions(ctx.org.id)).toEqual([])
      const history = await listImageJobHistory({
        organizationId: ctx.org.id,
        page: 1,
        pageSize: 10,
      })
      expect(history.items.map((item) => item.skipReason)).toEqual([
        'client_opted_out',
      ])
    }))

  it('keeps each skipped job its own reason', async () =>
    withTestSite(async (ctx) => {
      const animated = await upload(ctx.org.id, apng(), 'image/png', 'a.png')
      const [job] = await claimImageJobs()
      expect(job.assetId).toBe(animated.id)
      await processImageJob(job)
      expect(await jobRow(job.id)).toMatchObject({
        status: 'skipped',
        skipReason: 'animated',
      })
      expect((await assetRow(animated.id)).optimizationStatus).toBe('skipped')
    }))

  it('cancels instead of retrying a job whose run was cancelled', async () =>
    withTestSite(async (ctx) => {
      await setSettings({ uploadEnabled: false, libraryConcurrency: 2 })
      const failing = await upload(ctx.org.id, await photo(64, 64))
      const expiring = await upload(ctx.org.id, await photo(64, 64))
      const run = await startImageOptimizationRun({
        mode: 'new',
        scope: { kind: 'clients', ids: [ctx.org.id] },
        actorId: null,
      })
      expect(run.queued).toBe(2)
      const jobs = await claimImageJobs()
      expect(jobs).toHaveLength(2)
      // Running jobs survive the cancel; their next step must not requeue.
      await cancelImageOptimizationRun(run.runId)

      const failingJob = jobs.find((job) => job.assetId === failing.id)!
      await getStorage().delete(failing.storageKey)
      await processImageJob(failingJob)
      expect(await jobRow(failingJob.id)).toMatchObject({
        status: 'cancelled',
        leaseUntil: null,
      })
      expect((await assetRow(failing.id)).optimizationStatus).toBe('none')

      const expiringJob = jobs.find((job) => job.assetId === expiring.id)!
      await db
        .update(imageOptimizationJob)
        .set({ leaseUntil: new Date(Date.now() - 1000) })
        .where(eq(imageOptimizationJob.id, expiringJob.id))
      expect(await recoverExpiredImageJobs()).toBe(1)
      expect((await jobRow(expiringJob.id)).status).toBe('cancelled')
      expect((await assetRow(expiring.id)).optimizationStatus).toBe('none')
    }))

  it('saves rich-text asset URLs under the current key', async () =>
    withTestSite(async (ctx) => {
      await createTestCollection(ctx.site.id)
      const id = crypto.randomUUID()
      const current = `${ctx.org.id}/${crypto.randomUUID()}.webp`
      const original = `${ctx.org.id}/${crypto.randomUUID()}.jpg`
      const retired = `${ctx.org.id}/${crypto.randomUUID()}.webp`
      await db.insert(asset).values({
        id,
        organizationId: ctx.org.id,
        storageKey: current,
        originalStorageKey: original,
        originalMimeType: 'image/jpeg',
        originalFilename: 'photo.webp',
        mimeType: 'image/webp',
        size: 4,
      })
      await db.insert(assetRetiredFile).values({
        assetId: id,
        organizationId: ctx.org.id,
        storageKey: retired,
      })
      const file = '/api/assets/file/'
      const body = (srcs: string[], href: string) => ({
        type: 'doc',
        content: [
          ...srcs.map((src) => ({ type: 'image', attrs: { src, alt: 'A' } })),
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'Download',
                marks: [{ type: 'link', attrs: { href } }],
              },
            ],
          },
        ],
      })
      const aliases = [
        // Percent-encoded current key.
        `${file}${encodeURIComponent(current)}`,
        // The original, absolute as the editor stores it.
        `${env.APP_URL}${file}${original}`,
        `${file}${retired}`,
      ]
      const created = await createEntry({
        siteId: ctx.site.id,
        collectionKey: 'articles',
        data: {
          title: 'Hello',
          slug: 'hello',
          body: body(aliases, `${file}${original}`),
        },
        actorId: ctx.actor.id,
      })
      const canonical = body(
        [
          `${file}${current}`,
          `${env.APP_URL}${file}${current}`,
          `${file}${current}`,
        ],
        `${file}${current}`,
      )
      const stored = async () =>
        (
          await db
            .select({
              draftData: entry.draftData,
              draftVersion: entry.draftVersion,
            })
            .from(entry)
            .where(eq(entry.id, created.id))
        ).at(0)!
      expect((await stored()).draftData.body).toEqual(canonical)

      // A stale editor tab saves the retired key again.
      const before = await stored()
      await updateDraft(
        created.id,
        {
          title: 'Hello',
          slug: 'hello',
          body: body([`${file}${retired}`], `${file}${retired}`),
        },
        ctx.actor.id,
        before.draftVersion,
      )
      expect((await stored()).draftData.body).toEqual(
        body([`${file}${current}`], `${file}${current}`),
      )
    }))
})
