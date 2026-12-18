import { StatusPill } from '#/components/ui/status-pill'
import { isOptimizing } from '#/lib/image-optimizer'
import { cn } from '#/lib/utils'
import { m } from '#/paraglide/messages'

/**
 * "Optimizing" on a media tile or the image well while the optimizer has the
 * file queued or running (docs/design/image-optimizer.md, D18). Nothing
 * otherwise: editors never see sizes, results or failures.
 */
export function OptimizingPill({
  status,
  className,
}: {
  status: string | null | undefined
  className?: string
}) {
  if (!isOptimizing(status)) return null
  return (
    <StatusPill
      tone="neutral"
      icon="spinner"
      size="sm"
      status="optimizing"
      label={m.media_optimizing()}
      data-testid="media-optimizing"
      className={cn(
        'pointer-events-none absolute top-2 left-2 bg-background-surface/90 shadow-card backdrop-blur-sm',
        className,
      )}
    />
  )
}

/** Poll while any loaded file is being optimized, so its new file shows up. */
export function optimizingRefetchInterval(
  assets: ReadonlyArray<{ optimizationStatus?: string | null }> | undefined,
): number | false {
  return assets?.some((asset) => isOptimizing(asset.optimizationStatus))
    ? 3000
    : false
}
