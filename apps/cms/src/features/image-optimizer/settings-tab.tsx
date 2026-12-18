import * as React from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { Button } from '#/components/ui/button'
import {
  FloatingBar,
  FloatingBarDivider,
  FloatingBarLabel,
} from '#/components/ui/floating-bar'
import { FormField } from '#/components/ui/form-field'
import { Input } from '#/components/ui/input'
import { QueryError } from '#/components/ui/query-error'
import { SettingsSection } from '#/components/ui/settings-section'
import { Skeleton } from '#/components/ui/skeleton'
import { Switch } from '#/components/ui/switch'
import { errorMessage } from '#/lib/errors'
import { queryKeys } from '#/lib/query-keys'
import { m } from '#/paraglide/messages'
import { saveImageOptimizerSettingsFn } from '#/server/fn/image-optimizer'

import { settingsQuery } from './queries'
import type { OptimizerSettings } from './queries'
import {
  draftFrom,
  isDirty,
  rangeOf,
  settingsErrors,
  valuesFrom,
} from './settings-form'
import type { NumberField, SettingsDraft } from './settings-form'

/**
 * Settings tab: upload optimizing, encode settings and lane speeds, saved
 * together from the floating bar. Applies to jobs that start from now on.
 */
export function SettingsTab() {
  const query = useQuery(settingsQuery())
  if (query.isError)
    return (
      <QueryError title={m.image_optimizer_settings_error()} query={query} />
    )
  if (!query.data)
    return (
      <div className="grid gap-4" aria-busy="true">
        <Skeleton className="h-32 rounded-card" />
        <Skeleton className="h-48 rounded-card" />
      </div>
    )
  return <SettingsForm saved={query.data} />
}

function SettingsForm({ saved }: { saved: OptimizerSettings }) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = React.useState<SettingsDraft>(() =>
    draftFrom(saved),
  )
  // Errors show once a field was left, or after a save attempt.
  const [touched, setTouched] = React.useState<Set<NumberField>>(new Set())
  const [submitted, setSubmitted] = React.useState(false)
  const errors = settingsErrors(draft)
  const hasErrors = Object.keys(errors).length > 0
  const dirty = isDirty(draft, saved)

  const save = useMutation({
    mutationFn: () => saveImageOptimizerSettingsFn({ data: valuesFrom(draft) }),
    onSuccess: (next) => {
      toast.success(m.image_optimizer_settings_saved())
      queryClient.setQueryData(queryKeys.imageOptimizerSettings(), next)
      setDraft(draftFrom(next))
      setTouched(new Set())
      setSubmitted(false)
      void queryClient.invalidateQueries({
        queryKey: queryKeys.imageOptimizerOverview(),
      })
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  const errorFor = (field: NumberField) =>
    submitted || touched.has(field) ? errors[field] : undefined

  const numberField = (
    field: NumberField,
    label: string,
    hint: string,
    suffix?: string,
  ) => {
    const range = rangeOf(field)
    const id = `image-optimizer-${field}`
    return (
      <FormField
        label={label}
        htmlFor={id}
        hint={hint}
        error={errorFor(field)}
        required
      >
        <div className="relative">
          <Input
            id={id}
            data-testid={id}
            inputMode="numeric"
            type="number"
            min={range.min}
            max={range.max}
            step={1}
            className={suffix ? 'pr-10 tnum' : 'tnum'}
            value={draft[field]}
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, [field]: event.target.value }))
            }
            onBlur={() => setTouched((prev) => new Set(prev).add(field))}
          />
          {suffix ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-3 grid place-content-center text-callout text-text-muted"
            >
              {suffix}
            </span>
          ) : null}
        </div>
      </FormField>
    )
  }

  return (
    <form
      noValidate
      className="pb-24"
      data-testid="image-optimizer-settings"
      onSubmit={(event) => {
        event.preventDefault()
        setSubmitted(true)
        if (!hasErrors && dirty) save.mutate()
      }}
    >
      <SettingsSection
        title={m.image_optimizer_settings_uploads_title()}
        description={m.image_optimizer_settings_uploads_description()}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="grid gap-0.5">
            <label
              htmlFor="image-optimizer-upload-enabled"
              className="text-[14px] leading-5 font-medium text-text-primary"
            >
              {m.image_optimizer_settings_upload_enabled()}
            </label>
            <p
              id="image-optimizer-upload-enabled-hint"
              className="text-callout text-text-secondary"
            >
              {m.image_optimizer_settings_upload_enabled_hint()}
            </p>
          </div>
          <Switch
            id="image-optimizer-upload-enabled"
            data-testid="image-optimizer-upload-enabled"
            aria-describedby="image-optimizer-upload-enabled-hint"
            checked={draft.uploadEnabled}
            onCheckedChange={(checked) =>
              setDraft((prev) => ({ ...prev, uploadEnabled: checked }))
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection
        title={m.image_optimizer_settings_quality_title()}
        description={m.image_optimizer_settings_quality_description()}
      >
        {numberField(
          'maxEdge',
          m.image_optimizer_settings_max_edge(),
          m.image_optimizer_settings_max_edge_hint(),
          'px',
        )}
        {numberField(
          'quality',
          m.image_optimizer_settings_quality(),
          m.image_optimizer_settings_quality_hint(),
        )}
        {numberField(
          'smallScalePercent',
          m.image_optimizer_settings_small_scale(),
          m.image_optimizer_settings_small_scale_hint(),
          '%',
        )}
      </SettingsSection>

      <SettingsSection
        title={m.image_optimizer_settings_speed_title()}
        description={m.image_optimizer_settings_speed_description()}
      >
        <div className="grid gap-5 sm:grid-cols-2">
          {numberField(
            'uploadConcurrency',
            m.image_optimizer_settings_upload_concurrency(),
            m.image_optimizer_settings_concurrency_hint(),
          )}
          {numberField(
            'libraryConcurrency',
            m.image_optimizer_settings_library_concurrency(),
            m.image_optimizer_settings_concurrency_hint(),
          )}
        </div>
      </SettingsSection>

      <FloatingBar
        open={dirty}
        label={m.shared_unsaved_changes()}
        data-testid="image-optimizer-save-bar"
      >
        <FloatingBarLabel>{m.shared_unsaved_changes()}</FloatingBarLabel>
        <FloatingBarDivider />
        <Button
          type="button"
          variant="quiet"
          size="sm"
          disabled={save.isPending}
          onClick={() => {
            setDraft(draftFrom(saved))
            setTouched(new Set())
            setSubmitted(false)
          }}
        >
          {m.settings_discard()}
        </Button>
        <Button
          type="submit"
          size="sm"
          className="rounded-full"
          loading={save.isPending}
          disabled={submitted && hasErrors}
          data-testid="image-optimizer-save"
        >
          {m.image_optimizer_settings_save()}
        </Button>
      </FloatingBar>
    </form>
  )
}
