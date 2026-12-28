import '@testing-library/jest-dom/vitest'
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { registerBuiltinLocales } from './lib/register-locales'
import { clearLocaleRegistry } from './lib/locale-registry'
import { keyboardGuard } from './components/approval-dialog-helpers'
import { clearAllWorkerDrafts } from './lib/nex/worker-draft-memory'
import { checkNoRealFetch, guardFetch } from './test-fetch-guard'

// The workspace icon set is fetched from /icons/<weight>.json at run time; no test reaches that file (#4038). The prefetch is
// a no-op everywhere, so icons draw their fallback; icon-path-cache.test.ts unmocks the module to test the real fetch.
vi.mock('./features/workspace/lib/icon-path-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./features/workspace/lib/icon-path-cache')>()),
  prefetchWeight: vi.fn(() => Promise.resolve()),
}))

// Register built-in locales once so t() returns real strings in all tests
beforeAll(() => {
  clearLocaleRegistry()
  registerBuiltinLocales()
})

// jsdom's fireEvent.click has detail 0, which the approval dialog reads as the keyboard: no guard unless a test asks for it
beforeEach(() => { keyboardGuard.ms = 0 })

// Auto-cleanup after each test (required because vitest doesn't expose afterEach globally). The fetch check comes last, so a
// test it fails has still been cleaned up and the next one does not see its DOM.
afterEach(() => { cleanup(); clearAllWorkerDrafts(); checkNoRealFetch() })

// No test reaches the network (#4038): an unmocked fetch fails like an unreachable host, and the check above turns it red.
// A plain `globalThis.fetch = …` in one test is undone by neither restoreAllMocks nor unstubAllGlobals, so before every test
// fetch is put back to what it was when the file's first test started: the guard, or a mock the file set up while loading
// or in its beforeAll. A file's own beforeEach runs after this one and still overrides it. A request sent after a file's
// last test is caught by the afterAll.
globalThis.fetch = guardFetch as typeof fetch
let fileFetch: typeof fetch | null = null
beforeEach(() => {
  if (fileFetch === null) fileFetch = globalThis.fetch
  else globalThis.fetch = fileFetch
})
afterAll(checkNoRealFetch)

// jsdom does not implement ResizeObserver
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// jsdom 不提供 matchMedia — skip under `@vitest-environment node` (no window;
// used by tests that need a real ReadableStream/TextEncoder for SSE parsing).
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}
