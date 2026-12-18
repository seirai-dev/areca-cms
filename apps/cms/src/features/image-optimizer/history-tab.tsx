import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight, ImagesSquare } from '@phosphor-icons/react'

import { Button } from '#/components/ui/button'
import { ConfirmDialog } from '#/components/ui/confirm-dialog'
import { EmptyState } from '#/components/ui/empty-state'
import { QueryError } from '#/components/ui/query-error'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '#/components/ui/select'
import { Skeleton } from '#/components/ui/skeleton'
import { StatusPill } from '#/components/ui/status-pill'
import type { StatusIconKind, StatusTone } from '#/lib/status'
import { absoluteTimeLabel, formatRelativeTime } from '#/lib/relative-time'
import { m } from '#/paraglide/messages'

import {
  formatBytes,
  formatCount,
  formatDimensions,
  formatPercent,
  savedRatio,
} from './format'
import { JobError, JobThumb, LaneTag, Pager, kindLabel } from './parts'
import {
  HISTORY_PAGE_SIZE,
  RUNS_PAGE_SIZE,
  historyQuery,
  runsQuery,
  targetsQuery,
} from './queries'
import type { HistoryJob, HistoryStatusFilter, RunView } from './queries'
import { runModeLabel, scopeSummary, useScopeNames } from './run-labels'
import { useOptimizerActions } from './use-optimizer-actions'

const ALL_CLIENTS = 'all'

/**
 * History tab: finished jobs with before and after sizes, filtered by result
 * and client; Retry and Dismiss on failures, Restore original on optimized
 * images. Past runs are listed below.
 */
export function HistoryTab({ onRun }: { onRun: () => void }) {
  const [status, setStatus] = React.useState<HistoryStatusFilter>('all')
  const [clientId, setClientId] = React.useState(ALL_CLIENTS)
  const [page, setPage] = React.useState(1)
  const query = useQuery(
    historyQuery(status, clientId === ALL_CLIENTS ? '' : clientId, page),
  )
  const targets = useQuery(targetsQuery())
  const data = query.data
  const filtered = status !== 'all' || clientId !== ALL_CLIENTS

  React.useEffect(() => {
    if (!data) return
    const pages = Math.max(1, Math.ceil(data.total / HISTORY_PAGE_SIZE))
    if (page > pages) setPage(pages)
  }, [data, page])

  return (
    <div className="grid gap-10">
      <section
        aria-labelledby="io-history-images"
        className="grid gap-3"
        data-testid="image-optimizer-history"
      >
        <h2 id="io-history-images" className="sr-only">
          {m.image_optimizer_history_images_title()}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={status}
            onValueChange={(next) => {
              setStatus(next as HistoryStatusFilter)
              setPage(1)
            }}
          >
            <SelectTrigger
              className="w-full sm:w-44"
              aria-label={m.image_optimizer_status_label()}
              data-testid="image-optimizer-history-status"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">
                {m.image_optimizer_status_all()}
              </SelectItem>
              <SelectItem value="done">
                {m.image_optimizer_status_done()}
              </SelectItem>
              <SelectItem value="skipped">
                {m.image_optimizer_status_skipped()}
              </SelectItem>
              <SelectItem value="failed">
                {m.image_optimizer_status_failed()}
              </SelectItem>
              <SelectItem value="cancelled">
                {m.image_optimizer_status_cancelled()}
              </SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={clientId}
            onValueChange={(next) => {
              setClientId(next)
              setPage(1)
            }}
          >
            <SelectTrigger
              className="w-full sm:w-56"
              aria-label={m.image_optimizer_client_label()}
              data-testid="image-optimizer-history-client"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_CLIENTS}>
                {m.image_optimizer_all_clients()}
              </SelectItem>
              {(targets.data?.clients ?? []).map((client) => (
                <SelectItem key={client.id} value={client.id}>
                  {client.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {query.isError ? (
          <QueryError title={m.image_optimizer_history_error()} query={query} />
        ) : !data ? (
          <div className="grid gap-2" aria-busy="true">
            <Skeleton className="h-16 rounded-control" />
            <Skeleton className="h-16 rounded-control" />
            <Skeleton className="h-16 rounded-control" />
          </div>
        ) : data.items.length === 0 ? (
          filtered ? (
            <EmptyState
              card
              size="sm"
              tone="neutral"
              title={m.image_optimizer_history_empty_filtered()}
              data-testid="image-optimizer-history-empty"
            />
          ) : (
            <EmptyState
              card
              size="sm"
              tone="accent"
              icon={<ImagesSquare />}
              title={m.image_optimizer_history_empty_title()}
              description={m.image_optimizer_history_empty_body()}
              action={
                <Button type="button" variant="secondary" onClick={onRun}>
                  {m.image_optimizer_run()}
                </Button>
              }
              data-testid="image-optimizer-history-empty"
            />
          )
        ) : (
          <div className="surface-card overflow-hidden">
            <ul className="divide-y divide-border-default">
              {data.items.map((job) => (
                <HistoryRow key={job.jobId} job={job} />
              ))}
            </ul>
            {data.total > HISTORY_PAGE_SIZE ? (
              <div className="border-t border-border-default">
                <Pager
                  page={page}
                  pageSize={HISTORY_PAGE_SIZE}
                  total={data.total}
                  onPageChange={setPage}
                  busy={query.isFetching}
                  data-testid="image-optimizer-history-pager"
                />
              </div>
            ) : null}
          </div>
        )}
      </section>

      <RunsList />
    </div>
  )
}

const STATUS_PILL: Record<
  HistoryJob['status'],
  { tone: StatusTone; icon: StatusIconKind; label: () => string }
> = {
  done: {
    tone: 'success',
    icon: 'check',
    label: () => m.image_optimizer_status_done(),
  },
  skipped: {
    tone: 'neutral',
    icon: 'dot',
    label: () => m.image_optimizer_status_skipped(),
  },
  failed: {
    tone: 'error',
    icon: 'failed',
    label: () => m.image_optimizer_status_failed(),
  },
  cancelled: {
    tone: 'neutral',
    icon: 'cancelled',
    label: () => m.image_optimizer_status_cancelled(),
  },
}

function skipLabel(job: HistoryJob) {
  switch (job.skipReason) {
    case 'not_smaller':
      return m.image_optimizer_skip_not_smaller()
    case 'animated':
      return m.image_optimizer_skip_animated()
    case 'unsupported_type':
      return m.image_optimizer_skip_unsupported()
    case 'no_original':
      return m.image_optimizer_skip_no_original()
    case 'client_opted_out':
      return m.image_optimizer_skip_client_opted_out()
    default:
      return m.image_optimizer_skip_generic()
  }
}

/** "2.4 MB → 380 kB" and "4000 × 3000 → 1920 × 1440", read as "… to …". */
function SizeChange({ job }: { job: HistoryJob }) {
  const { before, after } = job
  if (!before || !after) return null
  const ratio = savedRatio(before.size, after.size)
  const beforeDims = formatDimensions(before.width, before.height)
  const afterDims = formatDimensions(after.width, after.height)
  const pair = (from: string, to: string) => (
    <span
      className="inline-flex items-center gap-1"
      aria-label={m.image_optimizer_size_change({ before: from, after: to })}
    >
      <span aria-hidden="true">{from}</span>
      <ArrowRight aria-hidden="true" className="size-3 text-icon-muted" />
      <span aria-hidden="true">{to}</span>
    </span>
  )
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption font-normal text-text-secondary tnum">
      {pair(formatBytes(before.size), formatBytes(after.size))}
      {beforeDims && afterDims && beforeDims !== afterDims
        ? pair(beforeDims, afterDims)
        : null}
      {job.kind !== 'restore' && ratio > 0 ? (
        <span className="font-medium text-text-success">
          {m.image_optimizer_smaller({ percent: formatPercent(ratio) })}
        </span>
      ) : null}
    </span>
  )
}

function HistoryRow({ job }: { job: HistoryJob }) {
  const actions = useOptimizerActions()
  const pill =
    job.kind === 'restore' && job.status === 'done'
      ? {
          tone: 'neutral' as const,
          icon: 'restore' as const,
          label: m.image_optimizer_restored(),
        }
      : {
          ...STATUS_PILL[job.status],
          label: STATUS_PILL[job.status].label(),
        }
  const kind = job.kind === 'restore' ? null : kindLabel(job.kind)

  return (
    <li
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 md:grid-cols-[auto_minmax(0,1fr)_auto]"
      data-testid="image-optimizer-history-row"
      data-status={job.status}
    >
      <JobThumb src={job.thumbnailUrl} className="row-span-3 md:row-span-2" />
      <div className="grid min-w-0 gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate text-[14px] leading-5 font-medium text-text-primary"
            title={job.filename}
          >
            {job.filename}
          </span>
          <StatusPill
            tone={pill.tone}
            icon={pill.icon}
            size="sm"
            label={pill.label}
            status={job.status}
          />
        </div>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-caption font-normal text-text-muted">
          <span className="truncate">
            {[job.clientName, kind].filter(Boolean).join(', ')}
          </span>
          {job.finishedAt ? (
            <time
              dateTime={job.finishedAt}
              title={absoluteTimeLabel(job.finishedAt)}
              className="whitespace-nowrap"
            >
              {formatRelativeTime(job.finishedAt, { withinDays: 7 })}
            </time>
          ) : null}
          <LaneTag lane={job.lane} />
        </span>
      </div>

      <div className="col-start-2 min-w-0 empty:hidden">
        {job.status === 'failed' ? (
          <JobError code={job.errorCode} raw={job.error} />
        ) : job.status === 'skipped' ? (
          <p className="text-caption font-normal text-text-muted">
            {skipLabel(job)}
          </p>
        ) : (
          <SizeChange job={job} />
        )}
      </div>
      <div className="col-start-2 flex min-w-0 flex-wrap items-center gap-2 empty:hidden md:col-start-3 md:row-span-2 md:row-start-1 md:self-center md:justify-self-end">
        {job.canRetry ? (
          <>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              loading={actions.retry.isPending}
              disabled={actions.dismiss.isPending}
              onClick={() => actions.retry.mutate(job.jobId)}
              data-testid="image-optimizer-retry"
            >
              {m.image_optimizer_retry()}
            </Button>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              loading={actions.dismiss.isPending}
              disabled={actions.retry.isPending}
              onClick={() => actions.dismiss.mutate(job.jobId)}
              data-testid="image-optimizer-dismiss"
            >
              {m.image_optimizer_dismiss()}
            </Button>
          </>
        ) : null}
        {job.status === 'done' && job.canRestore && job.kind !== 'restore' ? (
          <ConfirmDialog
            title={m.image_optimizer_restore_title({ name: job.filename })}
            description={m.image_optimizer_restore_body()}
            confirmLabel={m.image_optimizer_restore()}
            align="start"
            onConfirm={async () => {
              await actions.restore.mutateAsync(job.assetId)
            }}
          >
            <Button
              type="button"
              variant="quiet"
              size="xs"
              data-testid="image-optimizer-restore"
            >
              {m.image_optimizer_restore()}
            </Button>
          </ConfirmDialog>
        ) : null}
      </div>
    </li>
  )
}

const RUN_STATUS: Record<
  RunView['status'],
  { tone: StatusTone; icon: StatusIconKind; label: () => string }
> = {
  active: {
    tone: 'accent',
    icon: 'spinner',
    label: () => m.image_optimizer_run_active(),
  },
  done: {
    tone: 'success',
    icon: 'check',
    label: () => m.image_optimizer_run_done(),
  },
  cancelled: {
    tone: 'neutral',
    icon: 'cancelled',
    label: () => m.image_optimizer_run_cancelled_status(),
  },
}

function runCounts(run: RunView) {
  const c = run.counts
  const parts = [
    c.done > 0
      ? m.image_optimizer_count_optimized({ count: formatCount(c.done) })
      : null,
    c.skipped > 0
      ? m.image_optimizer_count_skipped({ count: formatCount(c.skipped) })
      : null,
    c.failed > 0
      ? m.image_optimizer_count_failed({ count: formatCount(c.failed) })
      : null,
    c.queued + c.running > 0
      ? m.image_optimizer_count_waiting({
          count: formatCount(c.queued + c.running),
        })
      : null,
    c.cancelled > 0
      ? m.image_optimizer_count_cancelled({ count: formatCount(c.cancelled) })
      : null,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : m.image_optimizer_run_nothing()
}

function RunsList() {
  const [page, setPage] = React.useState(1)
  const query = useQuery(runsQuery(page))
  const names = useScopeNames()
  const data = query.data

  return (
    <section
      aria-labelledby="io-runs"
      className="grid gap-3"
      data-testid="image-optimizer-runs"
    >
      <h2 id="io-runs" className="text-headline text-text-primary">
        {m.image_optimizer_runs_title()}
      </h2>
      {query.isError ? (
        <QueryError title={m.image_optimizer_runs_error()} query={query} />
      ) : !data ? (
        <Skeleton className="h-24 rounded-card" />
      ) : data.items.length === 0 ? (
        <p className="text-callout text-text-muted">
          {m.image_optimizer_runs_empty()}
        </p>
      ) : (
        <div className="surface-card overflow-hidden">
          <ul className="divide-y divide-border-default">
            {data.items.map((run) => {
              const status = RUN_STATUS[run.status]
              return (
                <li
                  key={run.id}
                  className="grid gap-1 px-4 py-3"
                  data-testid="image-optimizer-run-row"
                  data-status={run.status}
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="text-[14px] leading-5 font-medium text-text-primary">
                      {runModeLabel(run.mode)}
                    </span>
                    <StatusPill
                      tone={status.tone}
                      icon={status.icon}
                      size="sm"
                      label={status.label()}
                      status={run.status}
                    />
                  </div>
                  <span className="text-callout text-text-secondary tnum">
                    {[scopeSummary(run.scope, names), runCounts(run)].join(
                      ', ',
                    )}
                  </span>
                  <span className="flex flex-wrap gap-x-2 text-caption font-normal text-text-muted">
                    {run.createdBy ? (
                      <span>
                        {m.image_optimizer_run_started_by({
                          name: run.createdBy.name,
                        })}
                      </span>
                    ) : null}
                    <time
                      dateTime={run.createdAt}
                      title={absoluteTimeLabel(run.createdAt)}
                    >
                      {formatRelativeTime(run.createdAt, { withinDays: 7 })}
                    </time>
                  </span>
                </li>
              )
            })}
          </ul>
          {data.total > RUNS_PAGE_SIZE ? (
            <div className="border-t border-border-default">
              <Pager
                page={page}
                pageSize={RUNS_PAGE_SIZE}
                total={data.total}
                onPageChange={setPage}
                busy={query.isFetching}
              />
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
