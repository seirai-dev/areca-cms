import * as React from 'react'
import { useQuery } from '@tanstack/react-query'

import { m } from '#/paraglide/messages'
import { getLocale } from '#/paraglide/runtime'

import { targetsQuery } from './queries'
import type { RunView } from './queries'

/* How a run is described in the Overview and History tabs. */

export type ScopeNames = {
  clients: ReadonlyMap<string, string>
  sites: ReadonlyMap<string, string>
}

/** Client and site names by id, from the run dialog's targets list. */
export function useScopeNames(): ScopeNames {
  const targets = useQuery(targetsQuery())
  return React.useMemo(
    () => ({
      clients: new Map(
        (targets.data?.clients ?? []).map((c) => [c.id, c.name]),
      ),
      sites: new Map((targets.data?.sites ?? []).map((s) => [s.id, s.name])),
    }),
    [targets.data],
  )
}

export function runModeLabel(mode: RunView['mode']) {
  if (mode === 'reoptimize') return m.image_optimizer_mode_reoptimize()
  if (mode === 'restore') return m.image_optimizer_mode_restore()
  return m.image_optimizer_mode_new()
}

/**
 * "All clients", "Acme and Northwind", or "5 clients" once more than three
 * are picked (or a name is unknown).
 */
export function scopeSummary(
  scope: RunView['scope'],
  names: ScopeNames,
  locale = getLocale(),
) {
  if (scope.kind === 'all') return m.image_optimizer_scope_all()
  const lookup = scope.kind === 'clients' ? names.clients : names.sites
  const known = scope.ids
    .map((id) => lookup.get(id))
    .filter((name): name is string => Boolean(name))
  if (known.length === scope.ids.length && known.length <= 3) {
    return new Intl.ListFormat(locale, { type: 'conjunction' }).format(known)
  }
  const count = scope.ids.length
  return scope.kind === 'clients'
    ? m.image_optimizer_scope_clients_other({ count })
    : m.image_optimizer_scope_sites_other({ count })
}
