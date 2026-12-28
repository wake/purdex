// spa/src/test-fetch-guard.ts — no test reaches the network (#4038). test-setup.ts makes `guardFetch` the global fetch and
// runs `checkNoRealFetch` after every test, so a test that leaves a daemon read unmocked goes red with the request it sent.
// A test that stubs fetch itself (vi.spyOn / vi.stubGlobal) never gets here.
const sent: string[] = []

/** The global fetch in every test: records the request, then fails it the way an unreachable host does. */
export function guardFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  sent.push(`${method} ${url}`)
  return Promise.reject(new TypeError(`fetch failed: a test does not reach the network (${method} ${url})`))
}

/** Throws, naming every request recorded since the last check; the record starts over either way. */
export function checkNoRealFetch(): void {
  if (sent.length === 0) return
  const requests = sent.splice(0).join(' | ')
  throw new Error(
    `a real fetch in this test: ${requests}. Mock the lib function that sends it (vi.mock of that module), ` +
      'not the global fetch. A request started by an earlier test in this file can land here too.',
  )
}
