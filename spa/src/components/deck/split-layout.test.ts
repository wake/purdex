import { describe, it, expect } from 'vitest'
import { sidebarWidth } from './split-layout'

describe('sidebarWidth', () => {
  it.each([
    // saved, pane width, drawn
    [280, null, 280], [280, 300, 280], [280, 667, 280], [280, 668, 280], [280, 2000, 280],
    [600, null, 600], [600, 300, 280], [600, 668, 280], [600, 800, 412], [600, 988, 600], [600, 2000, 600],
    [120, 300, 120], [120, 2000, 120], [279, 300, 279],
  ])('saved %i in a pane %s wide draws %i', (saved, paneW, drawn) => {
    expect(sidebarWidth(saved, paneW)).toBe(drawn)
  })
})
