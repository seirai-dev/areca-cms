import * as React from 'react'

import { Button } from '#/components/ui/button'
import { PageHeader } from '#/components/ui/page-header'
import {
  PersistentTabsContent,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '#/components/ui/tabs'
import { m } from '#/paraglide/messages'

import { HistoryTab } from './history-tab'
import { OverviewTab } from './overview-tab'
import { QueueTab } from './queue-tab'
import { RunDialog } from './run-dialog'
import { SettingsTab } from './settings-tab'
import type { ImageOptimizerTab } from './tabs'

/**
 * Agency › Image optimizer (docs/design/image-optimizer.md): the page header
 * with "Run optimizer", and Overview, Queue, History and Settings tabs
 * (`?tab=`). The Settings tab keeps its draft while another tab is open.
 *
 * Test ids: `image-optimizer-page`, `image-optimizer-run`,
 * `image-optimizer-tab-{overview|queue|history|settings}`.
 */
export function ImageOptimizerScreen({
  tab,
  onTabChange,
}: {
  tab: ImageOptimizerTab
  onTabChange: (tab: ImageOptimizerTab) => void
}) {
  const [runOpen, setRunOpen] = React.useState(false)
  const openRun = () => setRunOpen(true)

  return (
    <div className="grid gap-8" data-testid="image-optimizer-page">
      <PageHeader
        title={m.image_optimizer_title()}
        description={m.image_optimizer_description()}
        actions={
          <Button
            type="button"
            onClick={openRun}
            data-testid="image-optimizer-run"
          >
            {m.image_optimizer_run()}
          </Button>
        }
      />

      <Tabs
        value={tab}
        onValueChange={(next) => onTabChange(next as ImageOptimizerTab)}
        className="gap-6"
      >
        <TabsList>
          <TabsTrigger
            value="overview"
            data-testid="image-optimizer-tab-overview"
          >
            {m.image_optimizer_tab_overview()}
          </TabsTrigger>
          <TabsTrigger value="queue" data-testid="image-optimizer-tab-queue">
            {m.image_optimizer_tab_queue()}
          </TabsTrigger>
          <TabsTrigger
            value="history"
            data-testid="image-optimizer-tab-history"
          >
            {m.image_optimizer_tab_history()}
          </TabsTrigger>
          <TabsTrigger
            value="settings"
            data-testid="image-optimizer-tab-settings"
          >
            {m.image_optimizer_tab_settings()}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview">
          <OverviewTab onRun={openRun} />
        </TabsContent>
        <TabsContent value="queue">
          <QueueTab />
        </TabsContent>
        <TabsContent value="history">
          <HistoryTab onRun={openRun} />
        </TabsContent>
        <PersistentTabsContent value="settings">
          <SettingsTab />
        </PersistentTabsContent>
      </Tabs>

      <RunDialog open={runOpen} onOpenChange={setRunOpen} />
    </div>
  )
}
