import { createFileRoute } from '@tanstack/react-router'

import { ImageOptimizerScreen } from '#/features/image-optimizer/image-optimizer-screen'
import { IMAGE_OPTIMIZER_TABS } from '#/features/image-optimizer/tabs'
import { optionalParam, z } from '#/lib/search-params'

/** `/agency/image-optimizer?tab=overview|queue|history|settings`. */
export const Route = createFileRoute('/_app/agency/image-optimizer')({
  validateSearch: z.object({
    tab: optionalParam(z.enum(IMAGE_OPTIMIZER_TABS)),
  }),
  component: ImageOptimizerPage,
})

function ImageOptimizerPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ImageOptimizerScreen
      tab={search.tab ?? 'overview'}
      onTabChange={(next) =>
        void navigate({
          search: { tab: next === 'overview' ? undefined : next },
          replace: true,
        })
      }
    />
  )
}
