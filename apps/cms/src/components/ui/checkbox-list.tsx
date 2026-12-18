import * as React from 'react'
import { MagnifyingGlass } from '@phosphor-icons/react'

import { Checkbox } from '#/components/ui/checkbox'
import { Input } from '#/components/ui/input'
import { cn } from '#/lib/utils'

export type CheckboxListItem = {
  id: string
  label: string
  /** Quiet second line (the client of a site). */
  description?: React.ReactNode
  /** Small marker after the label ("Development"). */
  tag?: React.ReactNode
  /** Listed but not pickable; `disabledNote` says why. */
  disabled?: boolean
  disabledNote?: React.ReactNode
}

/**
 * A searchable list of checkboxes: a search field, "Select all" / "Clear"
 * over the visible rows, and a scrolling list where every row is a real
 * checkbox with its label. Disabled rows stay visible with their reason.
 */
export function CheckboxList({
  items,
  selected,
  onSelectedChange,
  label,
  searchPlaceholder,
  emptyLabel,
  selectAllLabel,
  clearLabel,
  countLabel,
  className,
  'data-testid': testId,
}: {
  items: readonly CheckboxListItem[]
  selected: ReadonlySet<string>
  onSelectedChange: (next: Set<string>) => void
  /** Accessible name of the group. */
  label: string
  searchPlaceholder: string
  /** Shown when the search matches nothing. */
  emptyLabel: string
  selectAllLabel: string
  clearLabel: string
  /** "3 selected". */
  countLabel?: React.ReactNode
  className?: string
  'data-testid'?: string
}) {
  const id = React.useId()
  const [search, setSearch] = React.useState('')
  const needle = search.trim().toLocaleLowerCase()
  const visible = needle
    ? items.filter((item) => item.label.toLocaleLowerCase().includes(needle))
    : items
  const pickable = visible.filter((item) => !item.disabled)

  const toggle = (itemId: string, on: boolean) => {
    const next = new Set(selected)
    if (on) next.add(itemId)
    else next.delete(itemId)
    onSelectedChange(next)
  }

  return (
    <div
      className={cn(
        'grid overflow-hidden rounded-card border border-border-default',
        className,
      )}
      data-testid={testId}
    >
      <div className="relative border-b border-border-default">
        <MagnifyingGlass
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-icon-muted"
        />
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          aria-controls={`${id}-list`}
          className="h-10 rounded-none border-0 pl-9 shadow-none focus-visible:outline-offset-[-2px]"
          data-testid={testId ? `${testId}-search` : undefined}
        />
      </div>
      <div className="flex items-center justify-between gap-2 border-b border-border-default px-3 py-1.5">
        <span
          className="whitespace-nowrap text-caption font-normal text-text-muted tnum"
          aria-live="polite"
        >
          {countLabel}
        </span>
        <span className="flex shrink-0 gap-1">
          <button
            type="button"
            className="rounded-[6px] px-1.5 py-0.5 text-caption whitespace-nowrap text-text-accent outline-none hover:underline focus-visible:outline-2 focus-visible:outline-border-focus disabled:text-text-disabled disabled:no-underline"
            disabled={pickable.length === 0}
            onClick={() => {
              const next = new Set(selected)
              for (const item of pickable) next.add(item.id)
              onSelectedChange(next)
            }}
          >
            {selectAllLabel}
          </button>
          <button
            type="button"
            className="rounded-[6px] px-1.5 py-0.5 text-caption whitespace-nowrap text-text-secondary outline-none hover:underline focus-visible:outline-2 focus-visible:outline-border-focus disabled:text-text-disabled disabled:no-underline"
            disabled={selected.size === 0}
            onClick={() => onSelectedChange(new Set())}
          >
            {clearLabel}
          </button>
        </span>
      </div>
      <div
        id={`${id}-list`}
        role="group"
        aria-label={label}
        className="max-h-64 overflow-y-auto overscroll-contain"
      >
        {visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-callout text-text-muted">
            {emptyLabel}
          </p>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {visible.map((item) => {
              const checkboxId = `${id}-${item.id}`
              return (
                <li key={item.id}>
                  <label
                    htmlFor={checkboxId}
                    className={cn(
                      'flex items-start gap-3 px-3 py-2.5',
                      item.disabled
                        ? 'cursor-not-allowed'
                        : 'cursor-pointer hover:bg-surface-state-hover',
                    )}
                    data-testid={
                      testId ? `${testId}-item-${item.id}` : undefined
                    }
                  >
                    <Checkbox
                      id={checkboxId}
                      className="mt-px"
                      checked={selected.has(item.id)}
                      disabled={item.disabled}
                      onCheckedChange={(checked) =>
                        toggle(item.id, checked === true)
                      }
                    />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            'truncate text-[14px] leading-5',
                            item.disabled
                              ? 'text-text-muted'
                              : 'text-text-primary',
                          )}
                        >
                          {item.label}
                        </span>
                        {item.tag}
                      </span>
                      {item.description ||
                      (item.disabled && item.disabledNote) ? (
                        <span className="truncate text-caption font-normal text-text-muted">
                          {item.disabled && item.disabledNote
                            ? item.disabledNote
                            : item.description}
                        </span>
                      ) : null}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
