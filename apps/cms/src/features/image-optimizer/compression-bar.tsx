import { cn } from '#/lib/utils'
import { m } from '#/paraglide/messages'

import { formatBytes, formatPercent, savedRatio } from './format'

/**
 * Hatched "cut away" fill for the bytes the optimizer removed. Built from the
 * border token so it reads in light and dark.
 */
export const CUT_AWAY_STYLE = {
  backgroundImage:
    'repeating-linear-gradient(135deg, var(--color-border-strong) 0 1.5px, transparent 1.5px 6px)',
} as const

/**
 * The Image optimizer's signature element: the full width is the original
 * bytes, the solid accent fill is what is served now and the hatched end is
 * what the optimizer cut away. The fill width eases on change (instant under
 * reduced motion). Screen readers get the numbers as the image's name.
 */
export function CompressionBar({
  before,
  after,
  size = 'sm',
  className,
  'data-testid': testId,
}: {
  /** Bytes as uploaded. */
  before: number
  /** Bytes served now. */
  after: number
  size?: 'sm' | 'lg'
  className?: string
  'data-testid'?: string
}) {
  const ratio = savedRatio(before, after)
  const kept = before > 0 ? 1 - ratio : 0
  const label = m.image_optimizer_bar_label({
    after: formatBytes(after),
    before: formatBytes(before),
    removed: formatBytes(Math.max(0, before - after)),
    percent: formatPercent(ratio),
  })
  return (
    <div
      role="img"
      aria-label={label}
      data-testid={testId}
      data-saved={ratio.toFixed(3)}
      className={cn(
        'relative flex w-full overflow-hidden bg-background-subtle',
        size === 'lg' ? 'h-5 rounded-[7px]' : 'h-2 rounded-full',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="h-full shrink-0 bg-accent transition-[width] duration-700 ease-(--ease-standard) motion-reduce:transition-none"
        style={{ width: `${kept * 100}%` }}
      />
      {ratio > 0 ? (
        <span
          aria-hidden="true"
          className={cn(
            'h-full min-w-0 flex-1',
            size === 'lg' && 'border-l border-dashed border-border-strong',
          )}
          style={CUT_AWAY_STYLE}
        />
      ) : null}
    </div>
  )
}

/** Swatch for the bar's legend: the accent fill or the hatched cut. */
export function CompressionSwatch({ kind }: { kind: 'kept' | 'removed' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-block size-2.5 shrink-0 rounded-[3px]',
        kind === 'kept'
          ? 'bg-accent'
          : 'bg-background-subtle ring-1 ring-border-strong ring-inset',
      )}
      style={kind === 'removed' ? CUT_AWAY_STYLE : undefined}
    />
  )
}
