import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { IMAGE_OPTIMIZER_DEFAULTS } from '#/lib/image-optimizer'

import { optimizeImage } from './encode'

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
