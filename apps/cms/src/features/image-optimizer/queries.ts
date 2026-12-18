import { keepPreviousData, queryOptions } from '@tanstack/react-query'

import { queryKeys } from '#/lib/query-keys'
import {
  getImageOptimizerOverviewFn,
  getImageOptimizerSettingsFn,
  listImageOptimizationRunsFn,
  listImageOptimizerHistoryFn,
  listImageOptimizerQueueFn,
  listImageOptimizerTargetsFn,
} from '#/server/fn/image-optimizer'

/*
 * Query options for the agency Image optimizer screen
 * (docs/design/image-optimizer.md). Every key sits under
 * `queryKeys.imageOptimizer()`, so one invalidation refreshes the screen.
 */

export type Overview = Awaited<ReturnType<typeof getImageOptimizerOverviewFn>>
export type ClientStats = Overview['clients'][number]
export type RunningJob = Overview['running'][number]
export type QueuePage = Awaited<ReturnType<typeof listImageOptimizerQueueFn>>
export type QueuedJob = QueuePage['items'][number]
export type HistoryPage = Awaited<
  ReturnType<typeof listImageOptimizerHistoryFn>
>
export type HistoryJob = HistoryPage['items'][number]
export type RunsPage = Awaited<ReturnType<typeof listImageOptimizationRunsFn>>
export type RunView = RunsPage['items'][number]
export type Targets = Awaited<ReturnType<typeof listImageOptimizerTargetsFn>>
export type OptimizerSettings = Awaited<
  ReturnType<typeof getImageOptimizerSettingsFn>
>

export type LaneFilter = 'all' | 'upload' | 'library'
export type HistoryStatusFilter =
  'all' | 'done' | 'skipped' | 'failed' | 'cancelled'

export const POLL_MS = 3000
export const QUEUE_PAGE_SIZE = 25
export const HISTORY_PAGE_SIZE = 25
export const RUNS_PAGE_SIZE = 10

/** Anything queued or running: the screen keeps polling. */
export function isBusy(overview: Overview | undefined) {
  if (!overview) return false
  return (
    overview.running.length > 0 ||
    overview.queued.upload + overview.queued.library > 0
  )
}

export function overviewQuery() {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerOverview(),
    queryFn: () => getImageOptimizerOverviewFn(),
    refetchInterval: (query) => (isBusy(query.state.data) ? POLL_MS : false),
  })
}

export function queueQuery(lane: LaneFilter, page: number) {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerQueue(lane, page),
    queryFn: () =>
      listImageOptimizerQueueFn({
        data: {
          lane: lane === 'all' ? undefined : lane,
          page,
          pageSize: QUEUE_PAGE_SIZE,
        },
      }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      (query.state.data?.total ?? 0) > 0 ? POLL_MS : false,
  })
}

export function historyQuery(
  status: HistoryStatusFilter,
  clientId: string,
  page: number,
) {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerHistory(status, clientId, page),
    queryFn: () =>
      listImageOptimizerHistoryFn({
        data: {
          status: status === 'all' ? undefined : status,
          organizationId: clientId || undefined,
          page,
          pageSize: HISTORY_PAGE_SIZE,
        },
      }),
    placeholderData: keepPreviousData,
  })
}

export function runsQuery(page: number, poll = false) {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerRuns(page),
    queryFn: () =>
      listImageOptimizationRunsFn({
        data: { page, pageSize: RUNS_PAGE_SIZE },
      }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      poll || query.state.data?.items.some((run) => run.status === 'active')
        ? POLL_MS
        : false,
  })
}

export function targetsQuery() {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerTargets(),
    queryFn: () => listImageOptimizerTargetsFn(),
    staleTime: 30_000,
  })
}

export function settingsQuery() {
  return queryOptions({
    queryKey: queryKeys.imageOptimizerSettings(),
    queryFn: () => getImageOptimizerSettingsFn(),
  })
}
