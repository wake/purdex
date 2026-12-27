import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { visibleAttachments, trackUpload, addAttachment, attachmentText, clearAllAttachments, forgetAttachmentsWhere, insertAttachmentText, isImageFile, readAttachments, removeAttachment, removeAttachmentText } from './attachment-memory'

afterEach(() => clearAllAttachments())

describe('attachment draft text', () => {
  it('an image becomes [Image: source: <path>]; any other file is only its path', () => {
    expect(attachmentText('/up/a.png', true)).toBe('[Image: source: /up/a.png]')
    expect(attachmentText('/up/a.pdf', false)).toBe('/up/a.pdf')
  })
  it('goes straight in an empty draft and on its own line after text', () => {
    expect(insertAttachmentText('', '/up/a.pdf')).toBe('/up/a.pdf')
    expect(insertAttachmentText('look at', '/up/a.pdf')).toBe('look at\n/up/a.pdf')
    expect(insertAttachmentText('look at\n', '/up/a.pdf')).toBe('look at\n/up/a.pdf')
  })
  it('removing takes out only that line and leaves the rest of the draft alone', () => {
    expect(removeAttachmentText('look at\n/up/a.pdf', '/up/a.pdf')).toBe('look at')
    expect(removeAttachmentText('/up/a.pdf\nthen this', '/up/a.pdf')).toBe('then this')
    expect(removeAttachmentText('a\n/up/a.pdf\nb', '/up/a.pdf')).toBe('a\nb')
    expect(removeAttachmentText('/up/a.pdf', '/up/a.pdf')).toBe('')
    expect(removeAttachmentText('typed it away', '/up/a.pdf')).toBe('typed it away')
  })
  it('a path that lands at the end of the draft has a line break behind it (#4111): removing it leaves what the old draft left', () => {
    expect(removeAttachmentText('look at\n/up/a.pdf\n', '/up/a.pdf')).toBe('look at')
    expect(removeAttachmentText('/up/a.pdf\n', '/up/a.pdf')).toBe('')
    expect(removeAttachmentText('/up/a.pdf\n/up/b.pdf\n', '/up/b.pdf')).toBe('/up/a.pdf')
    expect(removeAttachmentText('/up/a.pdf\n/up/b.pdf\n', '/up/a.pdf')).toBe('/up/b.pdf\n')
  })
  it('knows an image by type or extension', () => {
    expect(isImageFile(new File([''], 'x.bin', { type: 'image/png' }))).toBe(true)
    expect(isImageFile(new File([''], 'x.JPG'))).toBe(true)
    expect(isImageFile(new File([''], 'x.pdf', { type: 'application/pdf' }))).toBe(false)
  })
})

describe('attachment chips memory', () => {
  const att = (id: string) => ({ id, name: `${id}.png`, path: `/up/${id}.png`, text: `[Image: source: /up/${id}.png]` })
  it('keeps chips per key, in order, and removes one by id', () => {
    addAttachment('k', att('a')); addAttachment('k', att('b')); addAttachment('o', att('c'))
    expect(readAttachments('k').map((a) => a.id)).toEqual(['a', 'b'])
    removeAttachment('k', 'a')
    expect(readAttachments('k').map((a) => a.id)).toEqual(['b'])
    removeAttachment('k', 'b')
    expect(readAttachments('k')).toEqual([])
  })
  it('a release aborts the uploads of the matching keys only', () => {
    const a = new AbortController(), b = new AbortController()
    trackUpload('p1|h|s', a); trackUpload('p2|h|s', b)
    forgetAttachmentsWhere((k) => k.startsWith('p1|'))
    expect([a.signal.aborted, b.signal.aborted]).toEqual([true, false])
  })
  it('forgets by predicate', () => {
    addAttachment('p1|h|s', att('a')); addAttachment('p2|h|s', att('b'))
    forgetAttachmentsWhere((k) => k.startsWith('p1|'))
    expect(readAttachments('p1|h|s')).toEqual([])
    expect(readAttachments('p2|h|s')).toHaveLength(1)
  })
})

describe('visibleAttachments: the draft is the truth', () => {
  const a = (id: string, text: string) => ({ id, name: id, path: text, text })
  it('a chip whose marker line is gone from the draft is not shown', () => {
    const list = [a('1', '/up/a.pdf'), a('2', '/up/b.pdf')]
    expect(visibleAttachments('x\n/up/b.pdf', list).map((c) => c.id)).toEqual(['2'])
    expect(visibleAttachments('', list)).toEqual([])
  })
  it('a rewritten line (not exactly the marker) does not count', () => {
    expect(visibleAttachments('/up/a.pdf edited', [a('1', '/up/a.pdf')])).toEqual([])
  })
  it('identical markers need one line each', () => {
    const list = [a('1', '/up/a.pdf'), a('2', '/up/a.pdf')]
    expect(visibleAttachments('/up/a.pdf', list).map((c) => c.id)).toEqual(['1'])
    expect(visibleAttachments('/up/a.pdf\n/up/a.pdf', list)).toHaveLength(2)
  })
})

describe('attachment persistence across a restart', () => {
  const PFX = 'purdex-deck-attachments'
  const SEQ = 'purdex-deck-attachment-seq'
  const load = async () => { vi.resetModules(); return import('./attachment-memory') }
  const att = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `${id}.png`, path: `/up/${id}.png`, text: `[Image #${id}]`, ...extra })
  const store = (key: string, v: unknown) => localStorage.setItem(`${PFX}:${key}`, JSON.stringify({ v, at: Date.now() }))
  beforeEach(() => { localStorage.clear() })
  afterEach(() => { localStorage.clear() })

  it('keeps every field but previewUrl', async () => {
    const m = await load()
    m.addAttachment('k', { ...att('1'), image: true, mime: 'image/png', size: 9, seq: 1, hiddenSince: 5, previewUrl: 'blob:x' })
    expect(localStorage.getItem(`${PFX}:k`)).not.toContain('previewUrl')
    const [back] = (await load()).readAttachments('k')
    expect(back).toEqual({ ...att('1'), image: true, mime: 'image/png', size: 9, seq: 1, hiddenSince: 5 })
    expect(back).not.toHaveProperty('previewUrl')
  })

  it('removeAttachment of the last one, takeAttachments and forgetAttachmentsWhere (an unread key too) leave nothing after a restart', async () => {
    const m = await load()
    m.addAttachment('a', att('1')); m.removeAttachment('a', '1')
    m.addAttachment('b', att('2')); m.takeAttachments('b')
    store('c', [att('3')])
    m.forgetAttachmentsWhere((k) => k === 'c')
    const again = await load()
    expect(['a', 'b', 'c'].map((k) => again.readAttachments(k))).toEqual([[], [], []])
  })

  it('reconcileAttachments hiddenSince survives', async () => {
    const m = await load()
    m.addAttachment('k', att('1'))
    m.reconcileAttachments('k', 'no marker', { now: 1234 })
    expect((await load()).readAttachments('k')[0].hiddenSince).toBe(1234)
  })

  it('image numbers continue after a restart', async () => {
    const m = await load()
    expect([m.nextAttachmentSeq(), m.nextAttachmentSeq(), m.nextAttachmentSeq()]).toEqual([1, 2, 3])
    expect((await load()).nextAttachmentSeq()).toBe(4)
  })

  it('a stored list with seq 7 and no number key makes the next number 8', async () => {
    store('k', [att('1', { seq: 7 })])
    expect((await load()).nextAttachmentSeq()).toBe(8)
  })

  it('clearAllAttachments also forgets the number', async () => {
    const m = await load()
    m.nextAttachmentSeq(); m.clearAllAttachments()
    expect(localStorage.getItem(SEQ)).toBeNull()
  })

  it.each([
    ['not an array', { id: '1' }],
    ['seq is a string', [att('1', { seq: '1' })]],
    ['image is a string', [att('1', { image: 'yes' })]],
    ['size is null', [att('1', { size: null })]],
    ['carries a previewUrl', [att('1', { previewUrl: 'blob:x' })]],
  ])('a malformed stored list (%s) reads as empty (and is kept: a newer build may have written it)', async (_n, v) => {
    store('k', v)
    expect((await load()).readAttachments('k')).toEqual([])
    expect(localStorage.getItem(`${PFX}:k`)).not.toBeNull()
  })
})
