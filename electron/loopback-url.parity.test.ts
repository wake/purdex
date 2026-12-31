// spa/src/lib/loopback-url.ts is a copy of electron/loopback-url.ts: neither side can import the other (see
// photo-allowlist.parity.test.ts). The pane and the main process have to agree on what "loopback" means.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = __dirname
const read = (rel: string) => readFileSync(join(here, rel), 'utf8')

/** The code from the first constant on: the header comment may differ, the logic may not. */
function logic(src: string): string {
  const at = src.indexOf('const LOCALHOST_NAME')
  expect(at).toBeGreaterThan(-1)
  return src.slice(at)
}

describe('loopback url copies', () => {
  it('the SPA module has exactly the logic of electron/loopback-url.ts', () => {
    expect(logic(read('../spa/src/lib/loopback-url.ts'))).toBe(logic(read('loopback-url.ts')))
  })
})
