import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { Pause, Play, Tray } from '@phosphor-icons/react'

import { Button } from '#/components/ui/button'
import { EmptyState } from '#/components/ui/empty-state'
import { QueryError } from '#/components/ui/query-error'
import { SegmentedControl } from '#/components/ui/segmented-control'
import { Skeleton } from '#/components/ui/skeleton'
import { StatusPill } from '#/components/ui/status-pill'
import { absoluteTimeLabel, formatRelativeTime } from '#/lib/relative-time'
import { m } from '#/paraglide/messages'

import { JobThumb, LaneTag, Pager, kindLabel } from './parts'
import { QUEUE_PAGE_SIZE, queueQuery, settingsQuery } from './queries'
import type { LaneFilter, QueuedJob } from './queries'
import { useOptimizerActions } from './use-optimizer-actions'

/**
 * Queue tab: queued and running jobs, running first, with a lane filter,
 * Cancel on each waiting job and the library lane's pause switch.
 */
export function QueueTab() {
  const [lane, setLane] = React.useState<LaneFilter>('all')
  const [page, setPage] = React.useState(1)
  const query = useQuery(queueQuery(lane, page))
  const settings = useQuery(settingsQuery())
  const actions = useOptimizerActions()
  const paused = settings.data?.libraryPaused ?? false
  const data = query.data

  // Jobs finish while the list is open; step back from a page that emptied.
  React.useEffect(() => {
    if (!data) return
    const pages = Math.max(1, Math.ceil(data.total / QUEUE_PAGE_SIZE))
    if (page > pages) setPage(pages)
  }, [data, page])

  return (
    <div
      className="surface-card overflow-hidden"
      data-testid="image-optimizer-queue"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-default px-4 py-2.5">
        <SegmentedControl
          size="sm"
          value={lane}
          onValueChange={(next) => {
            setLane(next)
            setPage(1)
          }}
          aria-label={m.image_optimizer_queue_filter_label()}
          options={[
            {
              value: 'all',
              label: m.image_optimizer_queue_filter_all(),
              testId: 'image-optimizer-lane-all',
            },
            {
              value: 'upload',
              label: m.image_optimizer_lane_upload(),
              testId: 'image-optimizer-lane-upload',
            },
            {
              value: 'library',
              label: m.image_optimizer_lane_library(),
              testId: 'image-optimizer-lane-library',
            },
          ]}
        />
        {settings.data ? (
          <Button
            type="button"
            variant="quiet"
            size="sm"
            loading={actions.setLibraryPaused.isPending}
            onClick={() => actions.setLibraryPaused.mutate(!paused)}
            data-testid="image-optimizer-toggle-pause"
            data-paused={paused ? 'true' : 'false'}
          >
            {paused ? <Play /> : <Pause />}
            {paused
              ? m.image_optimizer_resume_library()
              : m.image_optimizer_pause_library()}
          </Button>
        ) : null}
      </div>

      {paused ? (
        <p
          role="status"
          className="border-b border-border-default bg-status-warning-bg px-4 py-2.5 text-callout text-text-primary"
        >
          <span className="font-medium">
            {m.image_optimizer_library_paused()}.
          </span>{' '}
          <span className="text-text-secondary">
            {m.image_optimizer_library_paused_body()}
          </span>
        </p>
      ) : null}

      {query.isError ? (
        <QueryError title={m.image_optimizer_queue_error()} query={query} />
      ) : !data ? (
        <div className="grid gap-2 p-4" aria-busy="true">
          <Skeleton className="h-14 rounded-control" />
          <Skeleton className="h-14 rounded-control" />
          <Skeleton className="h-14 rounded-control" />
        </div>
      ) : data.items.length === 0 ? (
        <EmptyState
          size="sm"
          tone="neutral"
          icon={<Tray />}
          title={m.image_optimizer_queue_empty_title()}
          description={m.image_optimizer_queue_empty_body()}
          data-testid="image-optimizer-queue-empty"
        />
      ) : (
        <>
          <ul className="divide-y divide-border-default">
            {data.items.map((job) => (
              <QueueRow key={job.jobId} job={job} />
            ))}
          </ul>
          <div className="border-t border-border-default">
            <Pager
              page={page}
              pageSize={QUEUE_PAGE_SIZE}
              total={data.total}
              onPageChange={setPage}
              busy={query.isFetching}
              data-testid="image-optimizer-queue-pager"
            />
          </div>
        </>
      )}
    </div>
  )
}

function QueueRow({ job }: { job: QueuedJob }) {
  const actions = useOptimizerActions()
  const retrying = job.status === 'queued' && job.attempts > 0
  const kind = kindLabel(job.kind)
  return (
    <li
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3"
      data-testid="image-optimizer-queue-row"
      data-status={job.status}
    >
      <JobThumb src={job.thumbnailUrl} className="row-span-2 self-start" />
      <div className="grid min-w-0 gap-0.5">
        <span
          className="truncate text-[14px] leading-5 font-medium text-text-primary"
          title={job.filename}
        >
          {job.filename}
        </span>
        <span className="truncate text-caption font-normal text-text-muted">
          {[job.clientName, kind].filter(Boolean).join(', ')}
        </span>
      </div>
      <div className="flex items-center gap-2 justify-self-end">
        <LaneTag lane={job.lane} />
        {job.status === 'queued' ? (
          <Button
            type="button"
            variant="quiet"
            size="xs"
            aria-label={m.image_optimizer_cancel_job_label({
              name: job.filename,
            })}
            disabled={actions.cancelJob.isPending}
            onClick={() => actions.cancelJob.mutate(job.jobId)}
            data-testid="image-optimizer-cancel-job"
          >
            {m.image_optimizer_cancel_job()}
          </Button>
        ) : null}
      </div>
      <div className="col-start-2 col-end-4 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {job.status === 'running' ? (
          <StatusPill
            tone="accent"
            icon="spinner"
            size="sm"
            label={m.image_optimizer_status_running()}
          />
        ) : retrying ? (
          <StatusPill
            tone="warning"
            icon="clock"
            size="sm"
            label={m.image_optimizer_status_retrying({
              time: formatRelativeTime(job.nextAttemptAt),
            })}
            title={absoluteTimeLabel(job.nextAttemptAt)}
          />
        ) : (
          <StatusPill
            tone="neutral"
            icon="queued"
            size="sm"
            label={m.image_optimizer_status_waiting()}
          />
        )}
        {retrying && job.error ? (
          <span
            className="min-w-0 truncate text-caption font-normal text-text-muted"
            title={job.error}
          >
            {job.error}
          </span>
        ) : null}
      </div>
    </li>
  )
}
