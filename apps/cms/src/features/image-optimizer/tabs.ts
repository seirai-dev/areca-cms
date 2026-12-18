/** The Image optimizer's tabs. The route validates `?tab=` against it. */
export const IMAGE_OPTIMIZER_TABS = [
  'overview',
  'queue',
  'history',
  'settings',
] as const
export type ImageOptimizerTab = (typeof IMAGE_OPTIMIZER_TABS)[number]
