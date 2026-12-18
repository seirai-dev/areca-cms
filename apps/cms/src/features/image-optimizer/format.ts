import { getLocale } from '#/paraglide/runtime'

/*
 * Number formatting for the Image optimizer screen. Sizes use decimal units
 * (1 MB = 1,000,000 bytes), like file managers on macOS.
 */

const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const

/** 0 → "0 bytes", 382_000 → "382 kB", 3_200_000_000 → "3.2 GB". */
export function formatBytes(bytes: number, locale = getLocale()) {
  const value = Math.max(0, bytes)
  let unit = 0
  let scaled = value
  while (scaled >= 1000 && unit < UNITS.length - 1) {
    scaled /= 1000
    unit += 1
  }
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: UNITS[unit],
    unitDisplay: unit === 0 ? 'long' : 'short',
    maximumFractionDigits: unit === 0 || scaled >= 100 ? 0 : 1,
  }).format(scaled)
}

/** 4812 → "4,812". */
export function formatCount(value: number, locale = getLocale()) {
  return new Intl.NumberFormat(locale).format(value)
}

/** The share removed: before 100, after 29 → 0.71. 0 when nothing was there. */
export function savedRatio(before: number, after: number) {
  if (before <= 0) return 0
  return Math.min(1, Math.max(0, (before - after) / before))
}

/** 0.712 → "71%". */
export function formatPercent(ratio: number, locale = getLocale()) {
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(ratio)
}

/** "4000 × 3000"; null when a side is unknown. */
export function formatDimensions(
  width: number | null | undefined,
  height: number | null | undefined,
) {
  if (!width || !height) return null
  return `${width} × ${height}`
}
