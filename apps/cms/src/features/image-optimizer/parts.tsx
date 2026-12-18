import * as React from 'react'
import { CaretLeft, CaretRight, ImageSquare } from '@phosphor-icons/react'

import { Button } from '#/components/ui/button'
import { Tag } from '#/components/ui/tag'
import type {
  ImageJobErrorCode,
  ImageOptimizationKind,
  ImageOptimizationLane,
} from '#/lib/image-optimizer'
import { cn } from '#/lib/utils'
import { m } from '#/paraglide/messages'

/* Small pieces shared by the Image optimizer tabs. */

export function laneLabel(lane: ImageOptimizationLane) {
  return lane === 'upload'
    ? m.image_optimizer_lane_upload()
    : m.image_optimizer_lane_library()
}

/** "Re-optimize" or "Restore original"; nothing for a plain optimize. */
export function kindLabel(kind: ImageOptimizationKind) {
  if (kind === 'reoptimize') return m.image_optimizer_kind_reoptimize()
  if (kind === 'restore') return m.image_optimizer_kind_restore()
  return null
}

/** A plain sentence for a job's error; the raw text stays behind "Details". */
export function errorLabel(code: ImageJobErrorCode | null) {
  switch (code) {
    case 'damaged':
      return m.image_optimizer_error_damaged()
    case 'missing':
      return m.image_optimizer_error_missing()
    case 'too_large':
      return m.image_optimizer_error_too_large()
    case 'interrupted':
      return m.image_optimizer_error_interrupted()
    case 'changed':
      return m.image_optimizer_error_changed()
    default:
      return m.image_optimizer_error_unknown()
  }
}

/**
 * A failed job's reason in plain words, with the stored error text in a
 * small "Details" disclosure for whoever has to dig further.
 */
export function JobError({
  code,
  raw,
}: {
  code: ImageJobErrorCode | null
  raw: string | null
}) {
  return (
    <div className="grid min-w-0 gap-1" data-testid="image-optimizer-error">
      <p
        className="text-caption font-normal text-text-error"
        data-error-code={code ?? 'unknown'}
      >
        {errorLabel(code)}
      </p>
      {raw ? (
        <details className="group/details min-w-0 text-caption font-normal text-text-muted">
          <summary className="w-fit cursor-pointer rounded-[4px] select-none hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus">
            {m.image_optimizer_error_details()}
          </summary>
          <p className="mt-1 font-mono text-[12px] leading-4 break-words text-text-secondary">
            {raw}
          </p>
        </details>
      ) : null}
    </div>
  )
}

export function LaneTag({ lane }: { lane: ImageOptimizationLane }) {
  return (
    <Tag tone={lane === 'upload' ? 'accent' : 'neutral'} data-lane={lane}>
      {laneLabel(lane)}
    </Tag>
  )
}

/** 40 px square thumbnail of the asset's current file. */
export function JobThumb({
  src,
  className,
}: {
  src: string
  className?: string
}) {
  const [failed, setFailed] = React.useState(false)
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-10 shrink-0 place-content-center overflow-hidden rounded-[9px] border border-border-default bg-background-subtle text-icon-muted',
        className,
      )}
    >
      {failed ? (
        <ImageSquare className="size-4" />
      ) : (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          className="size-full object-cover"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  )
}

/** Previous / Next with "Page 2 of 5". Renders nothing for a single page. */
export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  busy,
  'data-testid': testId,
}: {
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  busy?: boolean
  'data-testid'?: string
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (pages <= 1) return null
  return (
    <nav
      className="flex items-center justify-between gap-3 px-4 py-2.5"
      aria-label={m.image_optimizer_page({ page, pages })}
      data-testid={testId}
    >
      <Button
        type="button"
        variant="quiet"
        size="sm"
        disabled={page <= 1 || busy}
        onClick={() => onPageChange(page - 1)}
      >
        <CaretLeft />
        {m.image_optimizer_previous()}
      </Button>
      <span className="text-caption font-normal text-text-muted tnum">
        {m.image_optimizer_page({ page, pages })}
      </span>
      <Button
        type="button"
        variant="quiet"
        size="sm"
        disabled={page >= pages || busy}
        onClick={() => onPageChange(page + 1)}
      >
        {m.image_optimizer_next()}
        <CaretRight />
      </Button>
    </nav>
  )
}
