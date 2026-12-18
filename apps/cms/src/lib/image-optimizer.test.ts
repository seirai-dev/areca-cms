import { describe, expect, it } from 'vitest'

import { imageJobErrorCode } from './image-optimizer'

describe('imageJobErrorCode', () => {
  it('is null without an error', () => {
    expect(imageJobErrorCode(null)).toBeNull()
    expect(imageJobErrorCode('')).toBeNull()
  })

  it.each([
    [
      'Input buffer has corrupt header: VipsJpeg: premature end of JPEG file',
      'damaged',
    ],
    ['Input buffer contains unsupported image format', 'damaged'],
    ['VipsPng: libpng read error', 'damaged'],
    ['The image file is missing from storage.', 'missing'],
    ['Input image exceeds pixel limit', 'too_large'],
    ['The optimizer stopped before the image was finished.', 'interrupted'],
    ['The asset changed.', 'changed'],
    ['socket hang up ECONNRESET', 'unknown'],
  ] as const)('%s → %s', (error, code) => {
    expect(imageJobErrorCode(error)).toBe(code)
  })
})
