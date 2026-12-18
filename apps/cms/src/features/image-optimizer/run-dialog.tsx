import * as React from 'react'
import { useQuery } from '@tanstack/react-query'

import { Button } from '#/components/ui/button'
import { CheckboxList } from '#/components/ui/checkbox-list'
import type { CheckboxListItem } from '#/components/ui/checkbox-list'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '#/components/ui/dialog'
import { QueryError } from '#/components/ui/query-error'
import { RadioCard, RadioCards } from '#/components/ui/radio-cards'
import { SegmentedControl } from '#/components/ui/segmented-control'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '#/components/ui/select'
import { Skeleton } from '#/components/ui/skeleton'
import { SlideOver } from '#/components/ui/slide-over'
import { Tag } from '#/components/ui/tag'
import { useIsMobile } from '#/hooks/use-mobile'
import type { ImageOptimizationRunScope } from '#/lib/image-optimizer'
import { m } from '#/paraglide/messages'

import { formatCount } from './format'
import { targetsQuery } from './queries'
import type { Targets } from './queries'
import { useOptimizerActions } from './use-optimizer-actions'

type ScopeKind = ImageOptimizationRunScope['kind']
type Mode = 'new' | 'reoptimize'

/**
 * "Run optimizer": scope (all clients, chosen clients or chosen sites) and
 * mode. A dialog on desktop, a bottom sheet on phones. "Start run" queues
 * the run and closes; the toast says how many images were queued.
 */
export function RunDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const mobile = useIsMobile()
  const actions = useOptimizerActions()
  const [scope, setScope] = React.useState<ScopeKind>('all')
  const [clients, setClients] = React.useState<Set<string>>(new Set())
  const [sites, setSites] = React.useState<Set<string>>(new Set())
  const [mode, setMode] = React.useState<Mode>('new')
  const busy = actions.startRun.isPending

  React.useEffect(() => {
    if (!open) return
    setScope('all')
    setClients(new Set())
    setSites(new Set())
    setMode('new')
  }, [open])

  const picked =
    scope === 'clients' ? clients : scope === 'sites' ? sites : null
  const canStart = picked === null || picked.size > 0

  const start = () => {
    if (!canStart || busy) return
    const runScope: ImageOptimizationRunScope =
      scope === 'all' ? { kind: 'all' } : { kind: scope, ids: [...picked!] }
    actions.startRun.mutate(
      { mode, scope: runScope },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  const body = (
    <RunForm
      compact={mobile}
      scope={scope}
      onScopeChange={setScope}
      clients={clients}
      onClientsChange={setClients}
      sites={sites}
      onSitesChange={setSites}
      mode={mode}
      onModeChange={setMode}
    />
  )

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-end gap-2">
      {!canStart ? (
        <span className="w-full text-caption font-normal text-text-muted sm:mr-auto sm:w-auto">
          {m.image_optimizer_choose_one()}
        </span>
      ) : null}
      <Button
        type="button"
        variant="quiet"
        disabled={busy}
        onClick={() => onOpenChange(false)}
      >
        {m.shared_cancel()}
      </Button>
      <Button
        type="submit"
        form="image-optimizer-run-form"
        loading={busy}
        disabled={!canStart}
        data-testid="image-optimizer-start-run"
      >
        {m.image_optimizer_start_run()}
      </Button>
    </div>
  )

  const form = (
    <form
      id="image-optimizer-run-form"
      className="grid gap-6"
      onSubmit={(event) => {
        event.preventDefault()
        start()
      }}
    >
      {body}
    </form>
  )

  if (mobile) {
    return (
      <SlideOver
        open={open}
        onOpenChange={(next) => !busy && onOpenChange(next)}
        title={m.image_optimizer_run()}
        description={m.image_optimizer_run_description()}
        wrapDescription
        footer={footer}
        data-testid="image-optimizer-run-dialog"
      >
        {form}
      </SlideOver>
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="lg" data-testid="image-optimizer-run-dialog">
        <DialogHeader>
          <DialogTitle>{m.image_optimizer_run()}</DialogTitle>
          <DialogDescription>
            {m.image_optimizer_run_description()}
          </DialogDescription>
        </DialogHeader>
        {form}
        {footer}
      </DialogContent>
    </Dialog>
  )
}

function RunForm({
  compact,
  scope,
  onScopeChange,
  clients,
  onClientsChange,
  sites,
  onSitesChange,
  mode,
  onModeChange,
}: {
  /** Phones: a select instead of the three-way switch, which cannot fit. */
  compact: boolean
  scope: ScopeKind
  onScopeChange: (scope: ScopeKind) => void
  clients: Set<string>
  onClientsChange: (next: Set<string>) => void
  sites: Set<string>
  onSitesChange: (next: Set<string>) => void
  mode: Mode
  onModeChange: (mode: Mode) => void
}) {
  const targets = useQuery(targetsQuery())
  const scopeLabelId = React.useId()
  const modeLabelId = React.useId()

  return (
    <>
      <fieldset className="grid min-w-0 gap-3">
        <legend
          id={scopeLabelId}
          className="mb-3 text-[14px] leading-5 font-medium text-text-primary"
        >
          {m.image_optimizer_scope_label()}
        </legend>
        {compact ? (
          <Select
            value={scope}
            onValueChange={(next) => onScopeChange(next as ScopeKind)}
          >
            <SelectTrigger
              className="w-full"
              aria-labelledby={scopeLabelId}
              data-testid="image-optimizer-scope"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" data-testid="image-optimizer-scope-all">
                {m.image_optimizer_scope_all()}
              </SelectItem>
              <SelectItem
                value="clients"
                data-testid="image-optimizer-scope-clients"
              >
                {m.image_optimizer_scope_choose_clients()}
              </SelectItem>
              <SelectItem
                value="sites"
                data-testid="image-optimizer-scope-sites"
              >
                {m.image_optimizer_scope_choose_sites()}
              </SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <SegmentedControl
            value={scope}
            onValueChange={onScopeChange}
            fullWidth
            aria-label={m.image_optimizer_scope_label()}
            data-testid="image-optimizer-scope"
            options={[
              {
                value: 'all',
                label: m.image_optimizer_scope_all(),
                testId: 'image-optimizer-scope-all',
              },
              {
                value: 'clients',
                label: m.image_optimizer_scope_choose_clients(),
                testId: 'image-optimizer-scope-clients',
              },
              {
                value: 'sites',
                label: m.image_optimizer_scope_choose_sites(),
                testId: 'image-optimizer-scope-sites',
              },
            ]}
          />
        )}
        {scope === 'all' ? null : targets.isError ? (
          <QueryError query={targets} />
        ) : !targets.data ? (
          <Skeleton className="h-48 rounded-card" />
        ) : scope === 'clients' ? (
          <CheckboxList
            items={clientItems(targets.data)}
            selected={clients}
            onSelectedChange={onClientsChange}
            label={m.image_optimizer_scope_choose_clients()}
            searchPlaceholder={m.image_optimizer_search_clients()}
            emptyLabel={m.image_optimizer_no_matches()}
            selectAllLabel={m.image_optimizer_select_all()}
            clearLabel={m.image_optimizer_clear_selection()}
            countLabel={m.image_optimizer_selected_count({
              count: formatCount(clients.size),
            })}
            data-testid="image-optimizer-pick-clients"
          />
        ) : (
          <CheckboxList
            items={siteItems(targets.data)}
            selected={sites}
            onSelectedChange={onSitesChange}
            label={m.image_optimizer_scope_choose_sites()}
            searchPlaceholder={m.image_optimizer_search_sites()}
            emptyLabel={m.image_optimizer_no_matches()}
            selectAllLabel={m.image_optimizer_select_all()}
            clearLabel={m.image_optimizer_clear_selection()}
            countLabel={m.image_optimizer_selected_count({
              count: formatCount(sites.size),
            })}
            data-testid="image-optimizer-pick-sites"
          />
        )}
      </fieldset>

      <fieldset className="grid min-w-0 gap-3">
        <legend
          id={modeLabelId}
          className="mb-3 text-[14px] leading-5 font-medium text-text-primary"
        >
          {m.image_optimizer_mode_label()}
        </legend>
        <RadioCards
          value={mode}
          onValueChange={(next) => onModeChange(next as Mode)}
          aria-labelledby={modeLabelId}
        >
          <RadioCard
            value="new"
            title={m.image_optimizer_mode_new()}
            description={m.image_optimizer_mode_new_help()}
            data-testid="image-optimizer-mode-new"
          />
          <RadioCard
            value="reoptimize"
            title={m.image_optimizer_mode_reoptimize()}
            description={m.image_optimizer_mode_reoptimize_help()}
            data-testid="image-optimizer-mode-reoptimize"
          />
        </RadioCards>
      </fieldset>
    </>
  )
}

function clientItems(targets: Targets): CheckboxListItem[] {
  return targets.clients.map((client) => ({
    id: client.id,
    label: client.name,
    disabled: client.optimizationDisabled,
    disabledNote: m.image_optimizer_not_optimized_setting(),
  }))
}

function siteItems(targets: Targets): CheckboxListItem[] {
  const clientNames = new Map(targets.clients.map((c) => [c.id, c.name]))
  return targets.sites.map((site) => ({
    id: site.id,
    label: site.name,
    description: clientNames.get(site.organizationId),
    tag:
      site.environment === 'development' ? (
        <Tag tone="outline">{m.image_optimizer_site_dev()}</Tag>
      ) : undefined,
    disabled: site.optimizationDisabled,
    disabledNote: m.image_optimizer_not_optimized_setting(),
  }))
}
