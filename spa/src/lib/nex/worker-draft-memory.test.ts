import { beforeEach, describe, expect, it, vi } from 'vitest'

const load = async () => { vi.resetModules(); return import('./worker-draft-memory') }

beforeEach(() => { localStorage.clear() })

describe('worker-draft-memory persistence', () => {
  it('a written draft is read back after a restart', async () => {
    ;(await load()).writeWorkerDraft('h:e', 'reply')
    expect((await load()).readWorkerDraft('h:e')).toBe('reply')
  })

  it('an emptied or forgotten draft is gone after a restart', async () => {
    const m = await load()
    m.writeWorkerDraft('h:a', 'x'); m.writeWorkerDraft('h:a', '')
    m.writeWorkerDraft('h:b', 'y'); m.forgetWorkerDraft('h:b')
    const again = await load()
    expect([again.readWorkerDraft('h:a'), again.readWorkerDraft('h:b')]).toEqual([undefined, undefined])
  })
})
