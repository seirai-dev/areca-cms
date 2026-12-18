import { describe, expect, it } from 'vitest'

import { IMAGE_OPTIMIZER_DEFAULTS } from '#/lib/image-optimizer'

import { draftFrom, isDirty, settingsErrors, valuesFrom } from './settings-form'

describe('settings form', () => {
  const draft = draftFrom(IMAGE_OPTIMIZER_DEFAULTS)

  it('accepts the defaults', () => {
    expect(settingsErrors(draft)).toEqual({})
    expect(isDirty(draft, IMAGE_OPTIMIZER_DEFAULTS)).toBe(false)
    expect(valuesFrom(draft).maxEdge).toBe(1920)
  })

  it('rejects values outside the server limits', () => {
    const errors = settingsErrors({
      ...draft,
      maxEdge: '100',
      quality: '1.5',
      smallScalePercent: '',
    })
    expect(Object.keys(errors).sort()).toEqual([
      'maxEdge',
      'quality',
      'smallScalePercent',
    ])
  })

  it('limits both lanes together', () => {
    const errors = settingsErrors({
      ...draft,
      uploadConcurrency: '2',
      libraryConcurrency: '3',
    })
    expect(Object.keys(errors)).toEqual(['libraryConcurrency'])
  })

  it('notices a change', () => {
    expect(
      isDirty({ ...draft, uploadEnabled: false }, IMAGE_OPTIMIZER_DEFAULTS),
    ).toBe(true)
  })
})
