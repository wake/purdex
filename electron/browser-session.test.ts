import { describe, it, expect, vi, beforeEach } from 'vitest'

const setRequest = vi.fn()
const setCheck = vi.fn()
const fromPartition = vi.fn(() => ({ setPermissionRequestHandler: setRequest, setPermissionCheckHandler: setCheck, on }))
const touchedDefault = vi.fn()
const on = vi.fn()
const onDownload = vi.fn()

vi.mock('electron', () => ({
  session: { fromPartition, get defaultSession() { touchedDefault(); return {} } },
}))

async function load() {
  const mod = await import('./browser-session')
  mod.ensureBrowserSession(onDownload)
  const request = setRequest.mock.calls[0][0]
  const check = setCheck.mock.calls[0][0]
  const ask = (permission: string) => {
    const callback = vi.fn()
    request({}, permission, callback)
    return [callback.mock.calls, check({}, permission, 'https://a.example')]
  }
  return { mod, ask }
}

describe('ensureBrowserSession', () => {
  beforeEach(() => { vi.resetModules(); vi.clearAllMocks() })

  it.each(['media', 'geolocation', 'notifications', 'midi', 'midiSysex', 'pointerLock', 'display-capture',
    'clipboard-read', 'openExternal', 'fileSystem', 'unknown', 'something-new'])(
    'denies %s in both handlers', async (permission) => {
      const { ask } = await load()
      expect(ask(permission)).toEqual([[[false]], false])
    })

  it.each(['fullscreen', 'clipboard-sanitized-write'])('allows %s in both handlers', async (permission) => {
    const { ask } = await load()
    expect(ask(permission)).toEqual([[[true]], true])
  })

  it('installs once, on persist:browser, and never touches the default session', async () => {
    const { mod } = await load()
    mod.ensureBrowserSession(vi.fn())
    expect(mod.BROWSER_PARTITION).toBe('persist:browser')
    expect(fromPartition.mock.calls).toEqual([['persist:browser']])
    expect(setRequest).toHaveBeenCalledTimes(1)
    expect(setCheck).toHaveBeenCalledTimes(1)
    expect(on.mock.calls).toEqual([['will-download', onDownload]])
    expect(touchedDefault).not.toHaveBeenCalled()
  })
})
