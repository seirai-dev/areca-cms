import { deflateSync } from 'node:zlib'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { IMAGE_OPTIMIZER_DEFAULTS } from '#/lib/image-optimizer'

import { isAnimatedPng, optimizeImage } from './encode'

const settings = {
  maxEdge: IMAGE_OPTIMIZER_DEFAULTS.maxEdge,
  quality: IMAGE_OPTIMIZER_DEFAULTS.quality,
  smallScalePercent: 0,
}

/** Random pixels, so encoders cannot shrink the image to nothing. */
function noise(width: number, height: number, channels: 3 | 4) {
  const pixels = Buffer.alloc(width * height * channels)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7919) % 251
  if (channels === 4) {
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = (i / 4) % 2 ? 0 : 255
  }
  return sharp(pixels, { raw: { width, height, channels } })
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Buffer) {
  let c = ~0
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8)
  return ~c >>> 0
}

function u32(...values: number[]) {
  const out = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => out.writeUInt32BE(value, i * 4))
  return out
}

function pngChunk(type: string, data: Buffer) {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data])
  return Buffer.concat([u32(data.length), typed, u32(crc32(typed))])
}

/**
 * A hand-built two-frame APNG (red, then blue), 64 × 64 RGB. sharp reads
 * only its default image and reports one page.
 */
function twoFrameApng() {
  const size = 64
  const frame = (r: number, g: number, b: number) => {
    const row = Buffer.alloc(1 + size * 3)
    for (let x = 0; x < size; x++) row.set([r, g, b], 1 + x * 3)
    return deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))
  }
  const frameControl = (sequence: number) =>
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
    pngChunk('fcTL', frameControl(0)),
    pngChunk('IDAT', frame(255, 0, 0)),
    pngChunk('fcTL', frameControl(1)),
    pngChunk('fdAT', Buffer.concat([u32(2), frame(0, 0, 255)])),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

describe('optimizeImage', () => {
  it('resizes a large JPEG to the longest edge and encodes WebP', async () => {
    const input = await noise(3000, 2000, 3).jpeg({ quality: 95 }).toBuffer()
    const result = await optimizeImage(input, settings)
    expect(result.kind).toBe('optimized')
    if (result.kind !== 'optimized') return
    expect(result.width).toBe(1920)
    expect(result.height).toBe(1280)
    expect(result.size).toBe(result.bytes.byteLength)
    expect(result.size).toBeLessThan(input.byteLength)
    const meta = await sharp(result.bytes).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(1920)
  })

  it('keeps the alpha channel of a PNG', async () => {
    const input = await noise(400, 300, 4).png().toBuffer()
    const result = await optimizeImage(input, settings)
    expect(result.kind).toBe('optimized')
    if (result.kind !== 'optimized') return
    expect(result.width).toBe(400)
    const meta = await sharp(result.bytes).metadata()
    expect(meta.hasAlpha).toBe(true)
  })

  it('skips when the WebP is not smaller than the input', async () => {
    const input = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .webp({ quality: 1 })
      .toBuffer()
    const result = await optimizeImage(input, { ...settings, quality: 100 })
    expect(result).toEqual({ kind: 'skipped', reason: 'not_smaller' })
  })

  it('never touches GIFs', async () => {
    const input = await noise(64, 64, 3).gif().toBuffer()
    expect(await optimizeImage(input, settings)).toEqual({
      kind: 'skipped',
      reason: 'unsupported_type',
    })
  })

  it('never touches animated WebP', async () => {
    const frame = (r: number) =>
      sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r, g: 0, b: 0 },
        },
      })
        .png()
        .toBuffer()
    const input = await sharp([await frame(0), await frame(255)], {
      join: { animated: true },
    })
      .webp()
      .toBuffer()
    expect((await sharp(input).metadata()).pages).toBe(2)
    expect(await optimizeImage(input, settings)).toEqual({
      kind: 'skipped',
      reason: 'animated',
    })
  })

  it('never touches an animated PNG (APNG)', async () => {
    const input = twoFrameApng()
    // libvips sees one page: only the acTL chunk tells it is animated.
    expect((await sharp(input, { animated: true }).metadata()).pages ?? 1).toBe(
      1,
    )
    expect(isAnimatedPng(input)).toBe(true)
    expect(await optimizeImage(input, settings)).toEqual({
      kind: 'skipped',
      reason: 'animated',
    })
  })

  it('reads a still PNG as not animated', async () => {
    expect(isAnimatedPng(await noise(40, 30, 3).png().toBuffer())).toBe(false)
    expect(isAnimatedPng(Buffer.from('not a png'))).toBe(false)
  })

  it('applies EXIF orientation and strips metadata', async () => {
    const input = await noise(300, 100, 3)
      .jpeg({ quality: 95 })
      .withMetadata({ orientation: 6 })
      .withExif({ IFD0: { Make: 'Test camera', Model: 'Secret model' } })
      .toBuffer()
    const before = await sharp(input).metadata()
    expect(before.orientation).toBe(6)
    expect(before.exif).toBeDefined()

    const result = await optimizeImage(input, settings)
    expect(result.kind).toBe('optimized')
    if (result.kind !== 'optimized') return
    expect(result.width).toBe(100)
    expect(result.height).toBe(300)
    const meta = await sharp(result.bytes).metadata()
    expect(meta.exif).toBeUndefined()
    expect(meta.xmp).toBeUndefined()
    expect(meta.orientation).toBeUndefined()
  })

  it('shrinks small images only when the scale setting is on', async () => {
    const input = await noise(1000, 500, 3).jpeg({ quality: 95 }).toBuffer()
    const kept = await optimizeImage(input, settings)
    expect(kept.kind === 'optimized' && kept.width).toBe(1000)
    const scaled = await optimizeImage(input, {
      ...settings,
      smallScalePercent: 25,
    })
    expect(scaled.kind === 'optimized' && scaled.width).toBe(750)
  })
})
