import * as React from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { Checkbox } from '#/components/ui/checkbox'
import { ConfirmDialog } from '#/components/ui/confirm-dialog'
import { QueryError } from '#/components/ui/query-error'
import { SettingsSection } from '#/components/ui/settings-section'
import { Skeleton } from '#/components/ui/skeleton'
import { Switch } from '#/components/ui/switch'
import { errorMessage } from '#/lib/errors'
import { queryKeys } from '#/lib/query-keys'
import { m } from '#/paraglide/messages'
import {
  countClientOptimizedImagesFn,
  setClientImageOptimizationFn,
} from '#/server/fn/image-optimizer'

import { formatCount } from './format'
import { targetsQuery } from './queries'

/**
 * Client › Settings: "Do not optimize images" (D16). Turning it on asks
 * first and offers to restore the client's optimized images; turning it off
 * applies right away.
 *
 * Test ids: `client-no-optimize`, `client-restore-originals`.
 */
export function ClientOptimizationSection({
  organizationId,
  name,
}: {
  organizationId: string
  name: string
}) {
  const queryClient = useQueryClient()
  const targets = useQuery(targetsQuery())
  const disabled = targets.data?.clients.find(
    (client) => client.id === organizationId,
  )?.optimizationDisabled
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [restore, setRestore] = React.useState(false)

  const optimized = useQuery({
    queryKey: queryKeys.clientOptimizedImages(organizationId),
    queryFn: () => countClientOptimizedImagesFn({ data: { organizationId } }),
    enabled: confirmOpen,
  })
  const count = optimized.data?.count ?? 0

  const save = useMutation({
    mutationFn: (input: { disabled: boolean; restoreOriginals: boolean }) =>
      setClientImageOptimizationFn({ data: { organizationId, ...input } }),
    onSuccess: (result) => {
      if (result.disabled) {
        toast.success(m.image_optimizer_client_off_toast({ name }), {
          description:
            result.restoreQueued > 0
              ? result.restoreQueued === 1
                ? m.image_optimizer_client_restoring_one()
                : m.image_optimizer_client_restoring_other({
                    count: formatCount(result.restoreQueued),
                  })
              : undefined,
        })
      } else {
        toast.success(m.image_optimizer_client_on_toast({ name }))
      }
      return queryClient.invalidateQueries({
        queryKey: queryKeys.imageOptimizer(),
      })
    },
  })

  return (
    <SettingsSection
      title={m.image_optimizer_client_section_title()}
      description={m.image_optimizer_client_section_description()}
      data-testid="client-image-optimization"
    >
      {targets.isError ? (
        <QueryError title={m.image_optimizer_client_error()} query={targets} />
      ) : disabled === undefined ? (
        <Skeleton className="h-12 rounded-control" />
      ) : (
        <div className="flex items-start justify-between gap-4">
          <div className="grid gap-0.5">
            <label
              htmlFor="client-no-optimize"
              className="text-[14px] leading-5 font-medium text-text-primary"
            >
              {m.image_optimizer_client_switch()}
            </label>
            <p
              id="client-no-optimize-hint"
              className="text-callout text-text-secondary"
            >
              {m.image_optimizer_client_switch_hint()}
            </p>
          </div>
          <Switch
            id="client-no-optimize"
            data-testid="client-no-optimize"
            aria-describedby="client-no-optimize-hint"
            checked={disabled}
            disabled={save.isPending}
            onCheckedChange={(next) => {
              if (next) {
                setRestore(false)
                setConfirmOpen(true)
              } else {
                save.mutate(
                  { disabled: false, restoreOriginals: false },
                  { onError: (error) => toast.error(errorMessage(error)) },
                )
              }
            }}
          />
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={m.image_optimizer_client_confirm_title({ name })}
        align="start"
        description={
          <div className="grid gap-4">
            <p>{m.image_optimizer_client_confirm_body()}</p>
            {count > 0 ? (
              <label
                htmlFor="client-restore-originals"
                className="flex cursor-pointer items-start gap-3 text-left text-text-primary"
              >
                <Checkbox
                  id="client-restore-originals"
                  data-testid="client-restore-originals"
                  className="mt-px"
                  checked={restore}
                  onCheckedChange={(checked) => setRestore(checked === true)}
                />
                <span>
                  {count === 1
                    ? m.image_optimizer_client_restore_one()
                    : m.image_optimizer_client_restore_other({
                        count: formatCount(count),
                      })}
                </span>
              </label>
            ) : null}
          </div>
        }
        confirmLabel={m.image_optimizer_client_confirm()}
        onConfirm={async () => {
          await save.mutateAsync({
            disabled: true,
            restoreOriginals: restore && count > 0,
          })
        }}
        testId="client-no-optimize-confirm"
      />
    </SettingsSection>
  )
}
