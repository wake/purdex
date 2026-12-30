import { describe, it, expect } from 'vitest'
import { loadErrorReason } from '../browser-load-error'

describe('loadErrorReason', () => {
  it.each([
    [-105, 'name'], [-137, 'name'],
    [-102, 'refused'],
    [-106, 'offline'],
    [-7, 'timeout'], [-118, 'timeout'],
    [-199, 'other'], [-200, 'cert'], [-219, 'cert'], [-220, 'other'],
    [-2, 'other'],
  ])('%i -> %s', (code, reason) => {
    expect(loadErrorReason(code)).toBe(reason)
  })
})
