// Every id this App gives a host has to pass `isHostId`, or main refuses the pane bound to it.
import { beforeEach, describe, expect, it } from 'vitest'
import { useHostStore } from '../../stores/useHostStore'
import { isHostId } from '../loopback-url'

describe('isHostId against the ids the App creates', () => {
  beforeEach(() => {
    localStorage.clear()
    useHostStore.getState().reset()
  })

  const ids = () => useHostStore.getState().hostOrder

  it('the default host, addHost, registerLocalHost and a host transfer', () => {
    useHostStore.getState().addHost({ name: 'a', ip: '10.0.0.1', port: 7860 })
    useHostStore.getState().registerLocalHost({ url: 'http://127.0.0.1:7861', token: 't', hostname: 'mini' })
    const res = useHostStore.getState().applyHostTransfer({
      create: [{ name: 'air26', ip: '100.64.0.4', port: 7860, token: 'tok', daemonId: 'air:123456', look: {} }],
      overwrite: [],
    })
    expect(res.kind).toBe('applied')
    expect(ids()).toHaveLength(4)
    for (const id of ids()) expect(isHostId(id), id).toBe(true)
  })

  it('a daemon id (name:code) does not pass', () => {
    expect(isHostId('mini-lab:278cbm')).toBe(false)
  })
})
