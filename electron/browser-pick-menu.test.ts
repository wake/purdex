import { describe, it, expect, vi, beforeEach } from 'vitest'

interface Item { label?: string; type?: string; click?: () => void }

const h = vi.hoisted(() => ({
  template: [] as unknown[],
  popup: vi.fn(),
  writeText: vi.fn(),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: (template: unknown[]) => { h.template = template; return { popup: h.popup } } },
  clipboard: { writeText: h.writeText },
}))

import { choosePickTarget } from './browser-pick-menu'

const win = {}
const TARGETS = [{ id: 'p1', label: 'R&D' }, { id: 'p2', label: 'Two' }]
const COPY = { label: 'Copy', text: 'picked' }
let present = true
const choose = (targets: unknown = TARGETS, copy: unknown = COPY) => choosePickTarget(win as never, targets, copy, () => present)
const items = () => h.template as Item[]
const click = (label: string) => items().find((i) => i.label === label)!.click!()
const close = () => h.popup.mock.calls[0][0].callback()

beforeEach(() => { vi.clearAllMocks(); h.template = []; present = true })

describe('choosePickTarget', () => {
  it('lists the targets, then copy, in the window that asked, at the mouse', () => {
    void choose()
    expect(items().map((i) => i.label ?? i.type)).toEqual(['R&&D', 'Two', 'separator', 'Copy'])
    expect(h.popup.mock.calls[0][0]).toEqual({ window: win, callback: expect.any(Function) })
  })

  it.each([
    [['Ops', 'Ops'], ['1. Ops', '2. Ops']],
    [['Ops', 'Ops(&)'], ['1. Ops', '2. Ops(&&)']],
    [['Ops...', 'Ops…', '1. Ops…'], ['1. Ops...', '2. Ops…', '3. 1. Ops…']],
  ])('numbers the rows when macOS would draw two the same: %j', async (labels, drawn) => {
    const chosen = choose(labels.map((label, i) => ({ id: `p${i}`, label })))
    expect(items().slice(0, labels.length).map((i) => i.label)).toEqual(drawn)
    click(drawn[1])
    expect(await chosen).toBe('p1')
  })

  it('has copy alone when there is no target', () => {
    void choose([])
    expect(items().map((i) => i.label ?? i.type)).toEqual(['Copy'])
  })

  it.each([['before', true], ['after', false]])('gives the id of the chosen one, with the closing told %s the click', async (_when, closedFirst) => {
    const chosen = choose()
    if (closedFirst) close()
    click('Two')
    if (!closedFirst) close()
    expect(await chosen).toBe('p2')
    expect(h.writeText).not.toHaveBeenCalled()
  })

  it('copies the text, and gives no id', async () => {
    const chosen = choose()
    click('Copy')
    expect(await chosen).toBeNull()
    expect(h.writeText.mock.calls).toEqual([['picked']])
  })

  it('copies nothing once the pane picked from is gone', async () => {
    const chosen = choose()
    present = false
    click('Copy')
    expect(await chosen).toBeNull()
    expect(h.writeText).not.toHaveBeenCalled()
  })

  it('gives null, and copies nothing, when it is closed', async () => {
    const chosen = choose()
    close()
    expect(await chosen).toBeNull()
    expect(h.writeText).not.toHaveBeenCalled()
  })

  it('takes as much as is allowed', () => {
    void choose(Array(30).fill({ id: 'i'.repeat(200), label: 'l'.repeat(200) }), { label: 'c'.repeat(200), text: 't'.repeat(4000) })
    expect(h.popup).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['no targets', undefined, COPY],
    ['targets that are not a list', { length: 1 }, COPY],
    ['31 targets', Array(31).fill(TARGETS[0]), COPY],
    ['a target that is null', [null], COPY],
    ['an empty id', [{ id: '', label: 'a' }], COPY],
    ['an id that is not a string', [{ id: 1, label: 'a' }], COPY],
    ['a long id', [{ id: 'i'.repeat(201), label: 'a' }], COPY],
    ['an empty label', [{ id: 'a', label: '' }], COPY],
    ['a long label', [{ id: 'a', label: 'l'.repeat(201) }], COPY],
    ['no copy', TARGETS, undefined],
    ['no label to copy', TARGETS, { text: 'x' }],
    ['a text that is not a string', TARGETS, { label: 'Copy', text: ['x'] }],
    ['a long text', TARGETS, { label: 'Copy', text: 't'.repeat(4001) }],
  ])('opens no menu for %s', async (_what, targets, copy) => {
    const chosen = choosePickTarget(win as never, targets, copy, () => true)
    expect(h.popup).not.toHaveBeenCalled()
    expect(await chosen).toBeNull()
  })
})
