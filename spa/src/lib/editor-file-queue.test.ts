import { describe, expect, it } from 'vitest'
import { enqueueFileJob } from './editor-file-queue'

function gate() {
  let open!: () => void
  const promise = new Promise<void>((r) => { open = r })
  return { promise, open }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('editor file queue', () => {
  it('runs jobs of one key one after the other, even when an earlier one fails', async () => {
    const log: string[] = []
    const g = gate()
    const first = enqueueFileJob('k', '/p', async () => { log.push('a'); await g.promise; throw new Error('boom') })
    const second = enqueueFileJob('k', '/p', async () => { log.push('b') })
    await tick()
    expect(log).toEqual(['a'])
    g.open()
    await expect(first).rejects.toThrow('boom')
    await second
    expect(log).toEqual(['a', 'b'])
  })

  it('does not hold different keys back', async () => {
    const g = gate()
    const log: string[] = []
    void enqueueFileJob('x', '/x', () => g.promise)
    await enqueueFileJob('y', '/y', async () => { log.push('y') })
    expect(log).toEqual(['y'])
    g.open()
  })

  it('after a rename, work queued on the old and on the new key stays in the same line and sees the new path', async () => {
    const log: string[] = []
    const g = gate()
    const job = (name: string) => async (ctx: { key: string; filePath: string }) => { log.push(`${name}:${ctx.key}:${ctx.filePath}`) }
    const s1 = enqueueFileJob('old', '/old', async (ctx) => { await g.promise; log.push(`s1:${ctx.filePath}`) })
    const rename = enqueueFileJob('old', '/old', async (ctx) => { log.push('rename'); ctx.moveTo('new', '/new') })
    const s0 = gate()
    const after = enqueueFileJob('old', '/old', async (ctx) => { log.push(`s0:${ctx.filePath}`); await s0.promise })
    g.open()
    await Promise.all([s1, rename])
    await tick()
    // s0 is running now, so the line is not empty and both keys still lead to it.
    const onOld = enqueueFileJob('old', '/old', job('old-key'))
    const onNew = enqueueFileJob('new', '/new', job('new-key'))
    await tick()
    expect(log).toEqual(['s1:/old', 'rename', 's0:/new'])
    s0.open()
    await Promise.all([after, onOld, onNew])
    expect(log.slice(3)).toEqual(['old-key:new:/new', 'new-key:new:/new'])
  })

  it('a rename waits for a line that is still running under its new name', async () => {
    const log: string[] = []
    const g = gate()
    void enqueueFileJob('new', '/new', async () => { await g.promise; log.push('other done') })
    const rename = enqueueFileJob('old', '/old', async (ctx) => {
      await ctx.waitForKey('new')
      log.push('rename')
      ctx.moveTo('new', '/new')
    })
    await tick()
    expect(log).toEqual([])
    g.open()
    await rename
    expect(log).toEqual(['other done', 'rename'])
  })
})
