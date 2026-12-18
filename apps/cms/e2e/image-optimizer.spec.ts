import { expect, test } from '@playwright/test'

import { hydrated, login, openAgency } from './helpers'

test('agency admin opens the image optimizer and switches tabs', async ({
  page,
}) => {
  test.setTimeout(90_000)

  await login(page)
  await openAgency(page)
  await page.getByTestId('agency-image-optimizer-nav').click()
  await expect(page).toHaveURL(/\/agency\/image-optimizer$/)
  const screen = page.getByTestId('image-optimizer-page')
  await hydrated(page, screen)

  await expect(page.getByTestId('image-optimizer-saved')).toBeVisible()
  await expect(page.getByTestId('image-optimizer-clients')).toBeVisible()

  await page.getByTestId('image-optimizer-tab-queue').click()
  await expect(page).toHaveURL(/tab=queue/)
  await expect(page.getByTestId('image-optimizer-queue')).toBeVisible()

  await page.getByTestId('image-optimizer-tab-history').click()
  await expect(page).toHaveURL(/tab=history/)
  await expect(page.getByTestId('image-optimizer-runs')).toBeVisible()

  await page.getByTestId('image-optimizer-tab-settings').click()
  await expect(page).toHaveURL(/tab=settings/)
  await expect(page.getByTestId('image-optimizer-maxEdge')).toBeVisible()

  // The run dialog opens and closes without starting anything.
  await page.getByTestId('image-optimizer-run').click()
  const dialog = page.getByTestId('image-optimizer-run-dialog')
  await expect(dialog).toBeVisible()
  await page.getByTestId('image-optimizer-scope-clients').click()
  await expect(page.getByTestId('image-optimizer-start-run')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})
