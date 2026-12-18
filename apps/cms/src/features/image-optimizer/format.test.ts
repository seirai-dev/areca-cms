import { describe, expect, it } from 'vitest'

import {
  formatBytes,
  formatDimensions,
  formatPercent,
  savedRatio,
} from './format'

describe('formatBytes', () => {
  it('picks a decimal unit', () => {
    expect(formatBytes(0, 'en')).toBe('0 bytes')
    expect(formatBytes(382_000, 'en')).toBe('382 kB')
    expect(formatBytes(2_450_000, 'en')).toBe('2.5 MB')
    expect(formatBytes(3_200_000_000, 'en')).toBe('3.2 GB')
  })
})

describe('savedRatio', () => {
  it('is the share removed, clamped to 0..1', () => {
    expect(savedRatio(100, 29)).toBeCloseTo(0.71)
    expect(savedRatio(0, 0)).toBe(0)
    expect(savedRatio(100, 120)).toBe(0)
  })
  it('formats as a whole percent', () => {
    expect(formatPercent(0.712, 'en')).toBe('71%')
  })
})

describe('formatDimensions', () => {
  it('needs both sides', () => {
    expect(formatDimensions(4000, 3000)).toBe('4000 × 3000')
    expect(formatDimensions(null, 3000)).toBeNull()
  })
})
