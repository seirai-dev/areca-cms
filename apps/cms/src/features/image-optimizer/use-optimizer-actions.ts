import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { errorMessage } from '#/lib/errors'
import type { ImageOptimizationRunScope } from '#/lib/image-optimizer'
import { queryKeys } from '#/lib/query-keys'
import { m } from '#/paraglide/messages'
import {
  cancelImageJobFn,
  cancelImageOptimizationRunFn,
  dismissImageJobFn,
  restoreAssetOriginalFn,
  retryImageJobFn,
  setImageOptimizerLibraryPausedFn,
  startImageOptimizationRunFn,
} from '#/server/fn/image-optimizer'

/**
 * Every action of the Image optimizer screen. Each one refreshes the whole
 * screen (one prefix), since a job moving changes the overview, the queue,
 * History and the runs at once.
 */
export function useOptimizerActions() {
  const queryClient = useQueryClient()
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.imageOptimizer() })
  const onError = (error: unknown) => toast.error(errorMessage(error))

  const setLibraryPaused = useMutation({
    mutationFn: (paused: boolean) =>
      setImageOptimizerLibraryPausedFn({ data: { paused } }),
    onSuccess: (settings) => {
      toast.success(
        settings.libraryPaused
          ? m.image_optimizer_paused_toast()
          : m.image_optimizer_resumed_toast(),
      )
      queryClient.setQueryData(queryKeys.imageOptimizerSettings(), settings)
      return refresh()
    },
    onError,
  })

  const startRun = useMutation({
    mutationFn: (input: {
      mode: 'new' | 'reoptimize'
      scope: ImageOptimizationRunScope
    }) => startImageOptimizationRunFn({ data: input }),
    onSuccess: (run) => {
      if (run.queued === 0) toast(m.image_optimizer_run_nothing_toast())
      else
        toast.success(
          run.queued === 1
            ? m.image_optimizer_run_started_one()
            : m.image_optimizer_run_started_other({ count: run.queued }),
        )
      return refresh()
    },
    onError,
  })

  // Run inside ConfirmDialog, which shows a rejection as a toast.
  const cancelRun = useMutation({
    mutationFn: (runId: string) =>
      cancelImageOptimizationRunFn({ data: { runId } }),
    onSuccess: () => {
      toast.success(m.image_optimizer_run_cancelled())
      return refresh()
    },
  })

  const cancelJob = useMutation({
    mutationFn: (jobId: string) => cancelImageJobFn({ data: { jobId } }),
    onSuccess: (result) => {
      if (result.cancelled) toast.success(m.image_optimizer_job_cancelled())
      else toast(m.image_optimizer_job_not_cancelled())
      return refresh()
    },
    onError,
  })

  const retry = useMutation({
    mutationFn: (jobId: string) => retryImageJobFn({ data: { jobId } }),
    onSuccess: (result) => {
      if (result.status === 'queued')
        toast.success(m.image_optimizer_retry_queued())
      else if (result.status === 'already_queued')
        toast(m.image_optimizer_retry_already())
      else if (result.status === 'client_opted_out')
        toast.error(m.image_optimizer_retry_opted_out())
      else toast(m.image_optimizer_retry_not_failed())
      return refresh()
    },
    onError,
  })

  const dismiss = useMutation({
    mutationFn: (jobId: string) => dismissImageJobFn({ data: { jobId } }),
    onSuccess: () => {
      toast.success(m.image_optimizer_dismissed())
      return refresh()
    },
    onError,
  })

  // Run inside ConfirmDialog, which shows a rejection as a toast.
  const restore = useMutation({
    mutationFn: (assetId: string) =>
      restoreAssetOriginalFn({ data: { assetId } }),
    onSuccess: (result) => {
      if (result.status === 'restored')
        toast.success(m.image_optimizer_restore_done())
      else toast(m.image_optimizer_restore_not_optimized())
      return refresh()
    },
  })

  return {
    setLibraryPaused,
    startRun,
    cancelRun,
    cancelJob,
    retry,
    dismiss,
    restore,
  }
}
