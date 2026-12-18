import { useQuery } from '@tanstack/react-query'
import { Info, Pause } from '@phosphor-icons/react'

import { Button } from '#/components/ui/button'
import { ConfirmDialog } from '#/components/ui/confirm-dialog'
import { EmptyState } from '#/components/ui/empty-state'
import { QueryError } from '#/components/ui/query-error'
import { Skeleton } from '#/components/ui/skeleton'
import { StatusPill } from '#/components/ui/status-pill'
import { cn } from '#/lib/utils'
import { m } from '#/paraglide/messages'

import { CompressionBar, CompressionSwatch } from './compression-bar'
import { formatBytes, formatCount, formatPercent, savedRatio } from './format'
import { JobThumb, LaneTag, kindLabel } from './parts'
import { overviewQuery, runsQuery } from './queries'
import type { ClientStats, Overview, RunView } from './queries'
import { runModeLabel, scopeSummary, useScopeNames } from './run-labels'
import { useOptimizerActions } from './use-optimizer-actions'

/**
 * Overview tab: the space-saved readout with its compression bar, what runs
 * now, what waits, active runs and one bar per client. Polls while anything
 * is queued or running (`overviewQuery`).
 */
export function OverviewTab({ onRun }: { onRun: () => void }) {
  const query = useQuery(overviewQuery())
  const overview = query.data

  if (query.isError)
    return <QueryError title={m.image_optimizer_load_error()} query={query} />
  if (!overview)
    return (
      <div className="grid gap-6" aria-busy="true">
        <Skeleton className="h-36 rounded-card" />
        <Skeleton className="h-24 rounded-card" />
        <Skeleton className="h-48 rounded-card" />
      </div>
    )

  return (
    <div className="grid gap-10" data-testid="image-optimizer-overview">
      <SavedReadout overview={overview} onRun={onRun} />
      <Activity overview={overview} />
      <ClientBars clients={overview.clients} />
    </div>
  )
}

function SavedReadout({
  overview,
  onRun,
}: {
  overview: Overview
  onRun: () => void
}) {
  const before = overview.clients.reduce((sum, c) => sum + c.beforeBytes, 0)
  const after = overview.clients.reduce((sum, c) => sum + c.afterBytes, 0)
  const optimized = overview.clients.reduce((sum, c) => sum + c.optimized, 0)
  const ratio = savedRatio(before, after)

  if (optimized === 0 && overview.savedBytes === 0) {
    return (
      <section
        className="grid gap-5 border-b border-border-default pb-10"
        data-testid="image-optimizer-saved"
        data-empty="true"
      >
        <EmptyState
          size="sm"
          tone="accent"
          className="items-start px-0 py-0 text-left"
          title={m.image_optimizer_nothing_saved_title()}
          description={m.image_optimizer_nothing_saved_body()}
          action={
            <Button type="button" variant="secondary" onClick={onRun}>
              {m.image_optimizer_run()}
            </Button>
          }
        />
        <CompressionBar before={before} after={after} size="lg" />
      </section>
    )
  }

  return (
    <section
      className="grid gap-5 border-b border-border-default pb-10"
      aria-labelledby="image-optimizer-saved-total"
      data-testid="image-optimizer-saved"
    >
      <div className="flex flex-col gap-x-6 gap-y-1 sm:flex-row sm:items-end">
        <p
          id="image-optimizer-saved-total"
          className="text-display text-text-primary tnum"
          data-testid="image-optimizer-saved-total"
        >
          {formatBytes(overview.savedBytes)}
        </p>
        <div className="grid gap-0.5 sm:pb-0.5">
          <p className="text-headline text-text-primary">
            {optimized === 1
              ? m.image_optimizer_saved_across_one()
              : m.image_optimizer_saved_across_other({
                  count: formatCount(optimized),
                })}
          </p>
          <p className="text-callout text-text-secondary">
            {m.image_optimizer_smaller_than_originals({
              percent: formatPercent(ratio),
            })}
          </p>
        </div>
      </div>
      <CompressionBar
        before={before}
        after={after}
        size="lg"
        data-testid="image-optimizer-total-bar"
      />
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-caption font-normal text-text-secondary tnum">
        <span className="inline-flex items-center gap-1.5">
          <CompressionSwatch kind="kept" />
          {m.image_optimizer_legend_kept({ size: formatBytes(after) })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <CompressionSwatch kind="removed" />
          {m.image_optimizer_legend_removed({
            size: formatBytes(Math.max(0, before - after)),
          })}
        </span>
      </div>
    </section>
  )
}

/** Running now, waiting per lane, active runs and the go-live note. */
function Activity({ overview }: { overview: Overview }) {
  const actions = useOptimizerActions()
  const paused = overview.settings.libraryPaused
  const runs = useQuery({
    ...runsQuery(1, overview.activeRuns > 0),
    enabled: overview.activeRuns > 0,
  })
  const activeRuns = (runs.data?.items ?? []).filter(
    (run) => run.status === 'active',
  )
  const waiting = [
    overview.queued.upload > 0
      ? overview.queued.upload === 1
        ? m.image_optimizer_waiting_upload_one()
        : m.image_optimizer_waiting_upload_other({
            count: formatCount(overview.queued.upload),
          })
      : null,
    overview.queued.library > 0
      ? overview.queued.library === 1
        ? m.image_optimizer_waiting_library_one()
        : m.image_optimizer_waiting_library_other({
            count: formatCount(overview.queued.library),
          })
      : null,
  ].filter(Boolean)

  return (
    <div className="grid gap-8">
      {paused ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-control bg-status-warning-bg p-3"
          data-testid="image-optimizer-paused"
        >
          <Pause weight="fill" className="size-4 shrink-0 text-icon-warning" />
          <div className="grid min-w-0 flex-1 gap-0.5">
            <span className="text-callout font-medium text-text-primary">
              {m.image_optimizer_library_paused()}
            </span>
            <span className="text-callout text-text-secondary">
              {m.image_optimizer_library_paused_body()}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={actions.setLibraryPaused.isPending}
            onClick={() => actions.setLibraryPaused.mutate(false)}
            data-testid="image-optimizer-resume"
          >
            {m.image_optimizer_resume()}
          </Button>
        </div>
      ) : null}

      <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:gap-10">
        <section
          aria-labelledby="io-running"
          className="grid content-start gap-3"
        >
          <h2 id="io-running" className="text-headline text-text-primary">
            {m.image_optimizer_running_title()}
          </h2>
          {overview.running.length === 0 ? (
            <p className="text-callout text-text-muted">
              {m.image_optimizer_running_none()}
            </p>
          ) : (
            <ul
              className="grid gap-3"
              data-testid="image-optimizer-running"
              aria-live="polite"
            >
              {overview.running.map((job) => (
                <li key={job.jobId} className="flex items-center gap-3">
                  <JobThumb src={job.thumbnailUrl} />
                  <div className="grid min-w-0 flex-1 gap-0.5">
                    <span
                      className="truncate text-[14px] leading-5 font-medium text-text-primary"
                      title={job.filename}
                    >
                      {job.filename}
                    </span>
                    <span className="truncate text-caption font-normal text-text-muted">
                      {[job.clientName, kindLabel(job.kind)]
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                  </div>
                  <LaneTag lane={job.lane} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          aria-labelledby="io-waiting"
          className="grid content-start gap-3"
        >
          <h2 id="io-waiting" className="text-headline text-text-primary">
            {m.image_optimizer_waiting_title()}
          </h2>
          <p
            className="text-callout text-text-secondary tnum"
            data-testid="image-optimizer-waiting"
          >
            {waiting.length > 0
              ? waiting.join(', ')
              : m.image_optimizer_waiting_none()}
          </p>
          {activeRuns.length > 0 ? (
            <ul
              className="grid gap-2"
              data-testid="image-optimizer-active-runs"
            >
              {activeRuns.map((run) => (
                <ActiveRunRow key={run.id} run={run} />
              ))}
            </ul>
          ) : null}
        </section>
      </div>

      {overview.sitesServingOriginals > 0 ? (
        <div
          className="flex items-start gap-2.5 border-t border-border-default pt-6"
          data-testid="image-optimizer-sites-originals"
        >
          <Info className="mt-0.5 size-4 shrink-0 text-icon-muted" />
          <div className="grid gap-0.5">
            <p className="text-callout font-medium text-text-primary">
              {overview.sitesServingOriginals === 1
                ? m.image_optimizer_sites_originals_one()
                : m.image_optimizer_sites_originals_other({
                    count: formatCount(overview.sitesServingOriginals),
                  })}
            </p>
            <p className="max-w-[65ch] text-callout text-text-secondary">
              {m.image_optimizer_sites_originals_body()}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ActiveRunRow({ run }: { run: RunView }) {
  const actions = useOptimizerActions()
  const names = useScopeNames()
  const c = run.counts
  const total = c.queued + c.running + c.done + c.skipped + c.failed
  const done = c.done + c.skipped + c.failed
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-border-default px-3 py-2.5">
      <div className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-callout font-medium text-text-primary">
          {runModeLabel(run.mode)}
        </span>
        <span className="text-caption font-normal text-text-muted tnum">
          {[
            scopeSummary(run.scope, names),
            m.image_optimizer_run_progress({
              done: formatCount(done),
              total: formatCount(total),
            }),
          ].join(', ')}
        </span>
      </div>
      <ConfirmDialog
        title={m.image_optimizer_cancel_run_title()}
        description={m.image_optimizer_cancel_run_body()}
        confirmLabel={m.image_optimizer_cancel_run()}
        cancelLabel={m.image_optimizer_keep_running()}
        variant="destructive"
        onConfirm={async () => {
          await actions.cancelRun.mutateAsync(run.id)
        }}
      >
        <Button
          type="button"
          variant="quiet"
          size="sm"
          data-testid="image-optimizer-cancel-run"
        >
          {m.image_optimizer_cancel_run()}
        </Button>
      </ConfirmDialog>
    </li>
  )
}

/** One thin bar per client; opted-out clients are muted with a note. */
function ClientBars({ clients }: { clients: ClientStats[] }) {
  return (
    <section aria-labelledby="io-clients" className="grid gap-4">
      <h2 id="io-clients" className="text-headline text-text-primary">
        {m.image_optimizer_clients_title()}
      </h2>
      {clients.length === 0 ? (
        <p className="text-callout text-text-muted">
          {m.image_optimizer_clients_empty()}
        </p>
      ) : (
        <ul
          className="divide-y divide-border-default border-y border-border-default"
          data-testid="image-optimizer-clients"
        >
          {clients.map((client) => (
            <ClientBarRow key={client.organizationId} client={client} />
          ))}
        </ul>
      )}
    </section>
  )
}

function ClientBarRow({ client }: { client: ClientStats }) {
  const muted = client.optimizationDisabled
  const saved = Math.max(0, client.beforeBytes - client.afterBytes)
  const progress = [
    m.image_optimizer_client_progress({
      optimized: formatCount(client.optimized),
      total: formatCount(client.total),
    }),
    client.remaining > 0 && !muted
      ? m.image_optimizer_client_remaining({
          count: formatCount(client.remaining),
        })
      : null,
    client.failed > 0
      ? m.image_optimizer_client_failed({ count: formatCount(client.failed) })
      : null,
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <li
      className="grid gap-2 py-3.5"
      data-testid="image-optimizer-client-row"
      data-client={client.organizationId}
      data-disabled={muted ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <span
          className={cn(
            'min-w-0 truncate text-[14px] leading-5 font-medium',
            muted ? 'text-text-muted' : 'text-text-primary',
          )}
        >
          {client.name}
        </span>
        {muted ? (
          <StatusPill
            tone="neutral"
            variant="plain"
            size="sm"
            label={m.image_optimizer_not_optimized_setting()}
          />
        ) : saved > 0 ? (
          <span className="text-callout font-medium text-text-primary tnum">
            {m.image_optimizer_client_saved({ size: formatBytes(saved) })}
          </span>
        ) : null}
      </div>
      {client.total === 0 ? (
        <span className="text-caption font-normal text-text-muted">
          {m.image_optimizer_client_no_images()}
        </span>
      ) : (
        <>
          {muted ? null : (
            <CompressionBar
              before={client.beforeBytes}
              after={client.afterBytes}
            />
          )}
          <span className="text-caption font-normal text-text-muted tnum">
            {progress}
          </span>
        </>
      )}
    </li>
  )
}
