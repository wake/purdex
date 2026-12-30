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
  mod.ensureBrowserSession(mod.BROWSER_PARTITION, onDownload)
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
    mod.ensureBrowserSession(mod.BROWSER_PARTITION, vi.fn())
    expect(mod.BROWSER_PARTITION).toBe('persist:browser')
    expect(fromPartition.mock.calls).toEqual([['persist:browser']])
    expect(setRequest).toHaveBeenCalledTimes(1)
    expect(setCheck).toHaveBeenCalledTimes(1)
    expect(on.mock.calls).toEqual([['will-download', onDownload]])
    expect(touchedDefault).not.toHaveBeenCalled()
  })

  it('installs on each partition once and returns that partition session', async () => {
    const sessions = new Map<string, { setPermissionRequestHandler: typeof setRequest; setPermissionCheckHandler: typeof setCheck; on: typeof on }>()
    fromPartition.mockImplementation((...args: unknown[]) => {
      const name = args[0] as string
      if (!sessions.has(name)) sessions.set(name, { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), on: vi.fn() })
      return sessions.get(name)!
    })
    const { ensureBrowserSession } = await import('./browser-session')
    const first = vi.fn()
    const a = ensureBrowserSession('persist:a', first)
    const b = ensureBrowserSession('persist:b', first)
    expect(ensureBrowserSession('persist:a', vi.fn())).toBe(a)
    expect(a).toBe(sessions.get('persist:a'))
    expect(b).toBe(sessions.get('persist:b'))
    for (const ses of sessions.values()) {
      expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
      expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(1)
      expect(vi.mocked(ses.on).mock.calls).toEqual([['will-download', first]])
    }
    expect(touchedDefault).not.toHaveBeenCalled()
  })
})
