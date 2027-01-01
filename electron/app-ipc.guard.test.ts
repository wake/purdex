// Keeps a new channel from being registered without the sender check. It catches oversights, not deliberate detours:
// nothing here follows a value across modules.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Every mention of `ipcMain` these files may have; an extra one, an alias or passing the object on is a failure.
const DIRECT: Record<string, string[]> = {
  // The wrapper itself.
  'app-ipc.ts': ['ipcMain', 'ipcMain.handle(channel', 'ipcMain.on(channel'],
  // Sent by guest pages, the reverse trust direction; it checks for a registered view itself.
  'browser-view-ipc.ts': ['ipcMain', "ipcMain.on('browser-view:link-click'", "ipcMain.on('browser-view:picked'"],
  // isSpaMainFrame is stricter than isAppSender, so switching would loosen it.
  'link-preview-ipc.ts': ['ipcMain', "ipcMain.handle('link-preview:fetch'"],
  // One-shot listeners that compare the sender with their own window and need removeListener.
  'window-manager.ts': [
    'ipcMain',
    "ipcMain.on('spa:ready'", "ipcMain.on('spa:ready'",
    "ipcMain.removeListener('spa:ready'", "ipcMain.removeListener('spa:ready'", "ipcMain.removeListener('spa:ready'",
  ],
}
// presence/ipc.ts also says `ipcMain.handle`, but imports no electron: it is the object main.ts injects (tested below).

const code = (source: string) => source.replace(/^\s*\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '')

/** Names of the files that reach `ipcMain` in a way not listed above. */
function offenders(files: Record<string, string>): string[] {
  return Object.keys(files).filter((name) => {
    const source = code(files[name])
    if (/\b(require|import)\s*\(\s*['"]electron(?:\/\w+)?['"]/.test(source)) return true
    // Anything but a `{ … }` clause (`* as`, a default import) hands over the whole module.
    const clauses = [...source.matchAll(/^\s*(?:im|ex)port\s+(?:type\s+)?([^'";]*?)\s*from\s*['"]electron(?:\/\w+)?['"]/gm)].map((m) => m[1])
    if (clauses.some((c) => !c.startsWith('{'))) return true
    const allowed = DIRECT[name]
    if (!allowed) return clauses.some((c) => /\bipcMain\b/.test(c))
    const uses = source.match(/\bipcMain\b(\s+as\s+\w+|\.\w+(\(\s*('[^']*'|\w+))?)?/g) ?? []
    return uses.map((u) => u.replace(/\(\s*/, '(')).sort().join() !== [...allowed].sort().join()
  })
}

const read = (name: string) => readFileSync(join(__dirname, name), 'utf8')
const sources = Object.fromEntries(
  readdirSync(__dirname, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('node_modules'))
    .map((f) => [f, read(f)]),
)

describe('ipcMain guard', () => {
  it('only the listed files use ipcMain, and only as listed', () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining(['main.ts', 'presence/ipc.ts', ...Object.keys(DIRECT)]))
    expect(offenders(sources)).toEqual([])
  })

  it.each([
    ['a new import', 'new-ipc.ts', "import { app, ipcMain } from 'electron'\nipcMain.handle('x', f)"],
    ['a new multi-line import', 'new-ipc.ts', "import {\n  app,\n  ipcMain,\n} from 'electron'"],
    ['an alias', 'new-ipc.ts', "import { ipcMain as ipc } from 'electron'"],
    ['a namespace import', 'new-ipc.ts', "import * as electron from 'electron'"],
    ['a default import', 'new-ipc.ts', "import electron from 'electron'"],
    ['a re-export', 'new-ipc.ts', "export { ipcMain } from 'electron'"],
    ['require', 'new-ipc.ts', "const { ipcMain } = require('electron')"],
    ['a dynamic import', 'new-ipc.ts', "const e = await import('electron')"],
    ['the electron/main entry', 'new-ipc.ts', "import { ipcMain } from 'electron/main'"],
    ['a dynamic import of electron/main', 'new-ipc.ts', "const e = await import('electron/main')"],
    ['an alias in a listed file', 'link-preview-ipc.ts', `${sources['link-preview-ipc.ts']}\nconst ipc = ipcMain`],
    ['the object passed on by a listed file', 'window-manager.ts', `${sources['window-manager.ts']}\nregister(ipcMain)`],
    ['another channel in a listed file', 'browser-view-ipc.ts', `${sources['browser-view-ipc.ts']}\nipcMain.handle('fs:read', f)`],
    ['an unwrapped registration in the wrapper', 'app-ipc.ts', `${sources['app-ipc.ts']}\nipcMain.handle(channel, listener)`],
  ])('catches %s', (_what, name, source) => {
    expect(offenders({ [name]: source })).toEqual([name])
  })
})

// main.ts has top-level side effects and cannot be loaded here, so these read its source.
describe('main.ts', () => {
  const DEV = [
    'dev:app-info', 'dev:apply-update', 'dev:check-update', 'dev:local-daemon-install',
    'dev:local-daemon-path-add-to-shell', 'dev:local-daemon-path-link', 'dev:local-daemon-restart',
    'dev:local-daemon-start', 'dev:local-daemon-status', 'dev:stream-check', 'dev:stream-check-stop',
  ]
  const ALWAYS = [
    'metrics:get', 'notification:focus-window', 'notification:show', 'spa:force-load', 'spa:ready', 'spa:reload',
    'window:get-all', 'window:merge', 'window:merge-workspace', 'window:tear-off', 'window:tear-off-workspace',
  ]
  const main = code(read('main.ts'))
  const channels = (source: string) => [...source.matchAll(/\bappIpc\.(?:handle|on)\(\s*'([^']+)'/g)].map((m) => m[1]).sort()

  it('registers exactly these channels through appIpc', () => {
    expect(channels(main)).toEqual([...ALWAYS, ...DEV].sort())
  })

  it('registers the dev ones inside the dev gate', () => {
    const gate = main.indexOf("if (process.env.PDX_DEV_MODE !== '0') {")
    expect(gate).toBeGreaterThan(-1)
    expect(channels(main.slice(gate, main.indexOf('\n  }\n', gate)))).toEqual(DEV)
  })

  it('injects appIpc into presence', () => {
    const call = main.slice(main.indexOf('startPresence({'))
    expect(call.slice(0, call.indexOf('\n    })')).match(/\bipcMain\b.*$/gm)).toEqual(['ipcMain: appIpc,'])
  })
})
