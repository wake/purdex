// Where an upload's placeholder lands (#3393): at the caret the file was dropped / pasted at, carried along by the edits made while
// it was on its way; several files of one drop stay together, in the files' order, at that one point.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { draftKey, readDraft, writeDraft, clearAllDrafts } from './draft-memory'
import { clearAllAttachments, readAttachments } from './attachment-memory'
import { expandPlaceholders } from './image-placeholder'
import { planSend } from './send-plan'
import { clearAllUploads, startUploads } from './attachment-upload'
import { clearAllAnchors } from './insertion-anchor'
import { releasePane } from './pane-release'
import { terminalAdapter } from './terminal-adapter'

const mocks = vi.hoisted(() => ({ upload: vi.fn() }))
vi.mock('../host-api', async (orig) => ({ ...(await orig<typeof import('../host-api')>()), agentUploadToPath: mocks.upload }))

const KEY = draftKey('pane-c', 'h', 's1')
const upload = terminalAdapter('h', 's1', 'dev001').upload!
const png = (name: string) => new File(['x'], name, { type: 'image/png' })
const pdf = (name: string) => new File(['x'], name, { type: 'application/pdf' })
const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve() }

/** Uploads settled by hand, one per file name. */
function held(...names: string[]) {
  const settle = new Map<string, () => void>()
  mocks.upload.mockImplementation((_h: string, f: File) => new Promise((res) => { settle.set(f.name, () => res({ filename: f.name, path: `/up/dev001/${f.name}` })) }))
  return { land: async (name: string) => { settle.get(name)!(); await flush() }, names }
}
const seqOf = (name: string) => readAttachments(KEY).find((a) => a.name === name)!.seq!

afterEach(() => { clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors(); mocks.upload.mockReset() })

describe('the placeholder lands at the caret', () => {
  it('in the middle of the draft, with a space on either side so it does not stick to a word', async () => {
    writeDraft(KEY, 'helloworld')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`hello [Image #${seqOf('a.png')}] world`)
  })
  it('at the start and at the end', async () => {
    writeDraft(KEY, 'tail')
    const h = held('a.png', 'b.png')
    startUploads(KEY, upload, [png('a.png')], 0)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}] tail`)
    startUploads(KEY, upload, [png('b.png')], readDraft(KEY)!.length)
    await h.land('b.png')
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}] tail [Image #${seqOf('b.png')}] `)
  })
  it('no space is added where whitespace already is', async () => {
    writeDraft(KEY, 'a b')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 2)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`a [Image #${seqOf('a.png')}] b`)
  })
  it('without a caret it is appended, as before', async () => {
    writeDraft(KEY, 'one two')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')])
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`one two [Image #${seqOf('a.png')}] `)
  })
  it('a caret past the end of the (shortened) draft falls back to the end', async () => {
    writeDraft(KEY, 'a long draft here')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 12)
    writeDraft(KEY, 'short')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`short [Image #${seqOf('a.png')}] `)
  })
})

describe('the insertion point moves with the edits made while the upload runs', () => {
  it('text added before it pushes it along', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'XYZ hello world')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`XYZ hello [Image #${seqOf('a.png')}] world`)
  })
  it('text removed before it pulls it back', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'llo world')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`llo [Image #${seqOf('a.png')}] world`)
  })
  it('text added after it does not move it', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'hello world, again')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`hello [Image #${seqOf('a.png')}] world, again`)
  })
  it('what is typed at the point itself goes before the placeholder (the reader keeps typing where the caret is)', async () => {
    writeDraft(KEY, 'hello')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'hello there')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`hello there [Image #${seqOf('a.png')}] `)
  })
  it('the text around the point is replaced: the point goes to the end of what replaced it', async () => {
    writeDraft(KEY, 'one two three')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 6)
    writeDraft(KEY, 'one 2 three')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`one 2 [Image #${seqOf('a.png')}] three`)
  })
  it('an upload that lands first moves the point of one still on its way', async () => {
    writeDraft(KEY, 'ab cd')
    const h = held('a.png', 'b.png')
    startUploads(KEY, upload, [png('a.png')], 1)
    startUploads(KEY, upload, [png('b.png')], 4)
    await h.land('a.png')
    await h.land('b.png')
    expect(readDraft(KEY)).toBe(`a [Image #${seqOf('a.png')}] b c [Image #${seqOf('b.png')}] d`)
  })
})

describe('several files of one drop', () => {
  it('stay together at the one point in the order of the files, whichever lands first, a space apart', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png', 'b.png', 'c.png')
    startUploads(KEY, upload, [png('a.png'), png('b.png'), png('c.png')], 5)
    await h.land('c.png')
    await h.land('a.png')
    await h.land('b.png')
    expect(readDraft(KEY)).toBe(`hello [Image #${seqOf('a.png')}] [Image #${seqOf('b.png')}] [Image #${seqOf('c.png')}] world`)
  })
  it('a file that is not an image puts its path on a line of its own at the same point', async () => {
    writeDraft(KEY, 'before after')
    const h = held('a.png', 'doc.pdf')
    startUploads(KEY, upload, [png('a.png'), pdf('doc.pdf')], 6)
    await h.land('doc.pdf')
    expect(readDraft(KEY)).toBe('before\n/up/dev001/doc.pdf\n after')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`before [Image #${seqOf('a.png')}]\n/up/dev001/doc.pdf\n after`)
  })
})

describe('the point is kept outside the input, per key', () => {
  it('a failed upload leaves no point behind that would move a later one', async () => {
    writeDraft(KEY, 'hello world')
    mocks.upload.mockRejectedValueOnce(Object.assign(new Error('net'), { kind: 'network' }))
    startUploads(KEY, upload, [png('bad.png')], 5)
    await flush()
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 11)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`hello world [Image #${seqOf('a.png')}] `)
  })
  it('a released pane writes nothing', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    releasePane('pane-c')
    await h.land('a.png')
    expect(readDraft(KEY) ?? '').not.toContain('[Image')
  })
})

describe('an edit that repeats the text next to it (the real caret of the edit settles where it was)', () => {
  it('text typed at the start that repeats the draft: the point moves with it', async () => {
    writeDraft(KEY, 'foo foo')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 3)
    writeDraft(KEY, 'foo foo foo', 4) // "foo " typed at the start, the caret ends up behind it
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`foo foo [Image #${seqOf('a.png')}] foo`)
  })
  it('a repeated character typed just before the point: the point moves with it', async () => {
    writeDraft(KEY, 'aa')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 1)
    writeDraft(KEY, 'aaa', 2) // typed between the two a, at the point: the caret is behind it
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`aa [Image #${seqOf('a.png')}] a`)
  })
  it('a delete next to a repeat: the point is pulled back by what was removed', async () => {
    writeDraft(KEY, 'foo foo bar')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'foo bar', 0) // the first "foo " removed, the caret at the start
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`f [Image #${seqOf('a.png')}] oo bar`)
  })
  it('a caret that does not fit the change (a hint from somewhere else) falls back to the comparison of the two drafts', async () => {
    writeDraft(KEY, 'hello world')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 5)
    writeDraft(KEY, 'XYZ hello world', 2)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`XYZ hello [Image #${seqOf('a.png')}] world`)
  })
})

describe('what lands at the very end of the draft has a separator behind it (#4111)', () => {
  const sent = (draft: string) => {
    const p = planSend(expandPlaceholders(draft, readAttachments(KEY)))
    return p.ok ? p.text : null
  }
  it('one image at the end: the draft ends with a space, the sent text has none', async () => {
    writeDraft(KEY, 'look')
    const h = held('a.png')
    startUploads(KEY, upload, [png('a.png')], 4)
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`look [Image #${seqOf('a.png')}] `)
    expect(sent(readDraft(KEY)!)).toBe('look [Image: source: /up/dev001/a.png]')
  })
  it('one path at the end: the draft ends with a line break, the sent text has none', async () => {
    writeDraft(KEY, 'look')
    const h = held('doc.pdf')
    startUploads(KEY, upload, [pdf('doc.pdf')], 4)
    await h.land('doc.pdf')
    expect(readDraft(KEY)).toBe('look\n/up/dev001/doc.pdf\n')
    expect(sent(readDraft(KEY)!)).toBe('look\n/up/dev001/doc.pdf')
  })
  it('image after image: one space between and one at the end, never two', async () => {
    writeDraft(KEY, 'x')
    const h = held('a.png', 'b.png')
    startUploads(KEY, upload, [png('a.png')], 1)
    await h.land('a.png')
    startUploads(KEY, upload, [png('b.png')], readDraft(KEY)!.length)
    await h.land('b.png')
    expect(readDraft(KEY)).toBe(`x [Image #${seqOf('a.png')}] [Image #${seqOf('b.png')}] `)
  })
  it('path after path: a line each, the last one ends with a line break, no blank line', async () => {
    writeDraft(KEY, 'x')
    const h = held('a.pdf', 'b.pdf')
    startUploads(KEY, upload, [pdf('a.pdf')], 1)
    await h.land('a.pdf')
    startUploads(KEY, upload, [pdf('b.pdf')], readDraft(KEY)!.length)
    await h.land('b.pdf')
    expect(readDraft(KEY)).toBe('x\n/up/dev001/a.pdf\n/up/dev001/b.pdf\n')
  })
  it('image then path, and path then image', async () => {
    writeDraft(KEY, 'x')
    const h = held('a.png', 'b.pdf', 'c.pdf', 'd.png')
    startUploads(KEY, upload, [png('a.png')], 1)
    await h.land('a.png')
    startUploads(KEY, upload, [pdf('b.pdf')], readDraft(KEY)!.length)
    await h.land('b.pdf')
    expect(readDraft(KEY)).toBe(`x [Image #${seqOf('a.png')}] \n/up/dev001/b.pdf\n`)
    writeDraft(KEY, 'x')
    startUploads(KEY, upload, [pdf('c.pdf')], 1)
    await h.land('c.pdf')
    startUploads(KEY, upload, [png('d.png')], readDraft(KEY)!.length)
    await h.land('d.png')
    expect(readDraft(KEY)).toBe(`x\n/up/dev001/c.pdf\n[Image #${seqOf('d.png')}] `)
  })
  it('one drop of an image and a path at the end, the image landing first: the invisible trailing space is kept in the draft, and not in the sent text', async () => {
    writeDraft(KEY, 'x')
    const h = held('a.png', 'b.pdf')
    startUploads(KEY, upload, [png('a.png'), pdf('b.pdf')], 1)
    await h.land('a.png')
    await h.land('b.pdf')
    expect(readDraft(KEY)).toBe(`x [Image #${seqOf('a.png')}] \n/up/dev001/b.pdf\n`)
    expect(sent(readDraft(KEY)!)).toBe('x [Image: source: /up/dev001/a.png]\n/up/dev001/b.pdf')
  })
})

// #4188: a path of the same drop that lands before an image keeps its own line.
describe('a path that lands before an image of the same drop keeps its line (#4188)', () => {
  const sent = (draft: string) => {
    const p = planSend(expandPlaceholders(draft, readAttachments(KEY)))
    return p.ok ? p.text : null
  }
  const dropAt = async (draft: string, pos: number, files: File[], order: string[]) => {
    writeDraft(KEY, draft)
    const h = held(...files.map((f) => f.name))
    startUploads(KEY, upload, files, pos)
    for (const n of order) await h.land(n)
    return h
  }
  it('image then path, the path first: empty draft, after a line break, and mid-line', async () => {
    await dropAt('', 0, [png('a.png'), pdf('b.pdf')], ['b.pdf', 'a.png'])
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}]\n/up/dev001/b.pdf\n`)
    clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
    await dropAt('x\n', 2, [png('c.png'), pdf('d.pdf')], ['d.pdf', 'c.png'])
    expect(readDraft(KEY)).toBe(`x\n[Image #${seqOf('c.png')}]\n/up/dev001/d.pdf\n`)
    clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
    await dropAt('x', 1, [png('e.png'), pdf('f.pdf')], ['f.pdf', 'e.png'])
    expect(readDraft(KEY)).toBe(`x [Image #${seqOf('e.png')}]\n/up/dev001/f.pdf\n`)
  })
  it('two images and a path: the path keeps its line in both orders that land it first', async () => {
    clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
    await dropAt('', 0, [png('a.png'), png('b.png'), pdf('c.pdf')], ['c.pdf', 'b.png', 'a.png'])
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}] [Image #${seqOf('b.png')}]\n/up/dev001/c.pdf\n`)
    // C, A, B: A ends its line in front of the path, and B lands behind it, at the start of the path's line: each image on a line of
    // its own. Pinned as it is: putting B back on A's line would move the point the anchor gave (see the PR).
    clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
    await dropAt('', 0, [png('a.png'), png('b.png'), pdf('c.pdf')], ['c.pdf', 'a.png', 'b.png'])
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}]\n[Image #${seqOf('b.png')}]\n/up/dev001/c.pdf\n`)
  })
  it('image, path, image: the path stays on its own line in every order', async () => {
    for (const order of [['b.pdf', 'a.png', 'c.png'], ['b.pdf', 'c.png', 'a.png'], ['c.png', 'b.pdf', 'a.png']]) {
      clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
      await dropAt('', 0, [png('a.png'), pdf('b.pdf'), png('c.png')], order)
      const draft = readDraft(KEY)!
      expect(draft).toContain('\n/up/dev001/b.pdf\n')
      expect(draft.indexOf('[Image #' + seqOf('a.png'))).toBeLessThan(draft.indexOf('/up/dev001/b.pdf'))
      expect(draft.indexOf('/up/dev001/b.pdf')).toBeLessThan(draft.indexOf('[Image #' + seqOf('c.png')))
      expect(draft.split('\n').filter((l) => l.includes('/up/dev001/b.pdf'))).toEqual(['/up/dev001/b.pdf'])
    }
  })
  it('path then path, the second first', async () => {
    await dropAt('', 0, [pdf('a.pdf'), pdf('b.pdf')], ['b.pdf', 'a.pdf'])
    expect(readDraft(KEY)).toBe('/up/dev001/a.pdf\n/up/dev001/b.pdf\n')
  })
  it('typing at the point, or behind the path, between the landings keeps the path on its line', async () => {
    const g = await dropAt('', 0, [png('c.png'), pdf('d.pdf')], ['d.pdf'])
    writeDraft(KEY, '/up/dev001/d.pdf\nZ')
    await g.land('c.png')
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('c.png')}]\n/up/dev001/d.pdf\nZ`)
    clearAllUploads(); clearAllAttachments(); clearAllDrafts(); clearAllAnchors()
    const k = await dropAt('', 0, [png('e.png'), pdf('f.pdf')], ['f.pdf'])
    writeDraft(KEY, 'hi/up/dev001/f.pdf\n') // typed at the point: the point moves behind it
    await k.land('e.png')
    expect(readDraft(KEY)).toBe(`hi [Image #${seqOf('e.png')}]\n/up/dev001/f.pdf\n`)
  })
  it('the draft rewritten after the path landed: judged by the text then, not by the old landing', async () => {
    const h = await dropAt('', 0, [png('a.png'), pdf('b.pdf')], ['b.pdf'])
    writeDraft(KEY, 'other text')
    await h.land('a.png')
    expect(readDraft(KEY)).not.toContain('\n')
    expect(readDraft(KEY)).toContain(`[Image #${seqOf('a.png')}] `)
  })
  it('a path line the reader changed (typed onto it) is no longer the landed line: the image takes a space', async () => {
    const h = await dropAt('', 0, [png('a.png'), pdf('b.pdf')], ['b.pdf'])
    writeDraft(KEY, '/up/dev001/b.pdfZ\n')
    await h.land('a.png')
    expect(readDraft(KEY)).toBe(`[Image #${seqOf('a.png')}] /up/dev001/b.pdfZ\n`)
  })
  it('a released pane forgets the landing of the drop', async () => {
    const h = await dropAt('', 0, [png('a.png'), pdf('b.pdf')], ['b.pdf'])
    releasePane('pane-c')
    await h.land('a.png')
    expect(readDraft(KEY) ?? '').not.toContain('[Image')
  })
  it('one file of the drop failing: the rest land in order, the path keeps its line', async () => {
    writeDraft(KEY, '')
    const settle = new Map<string, () => void>()
    mocks.upload.mockImplementation((_h: string, f: File) => new Promise((res, rej) => {
      settle.set(f.name, () => (f.name === 'a.png' ? rej(Object.assign(new Error('net'), { kind: 'network' })) : res({ filename: f.name, path: `/up/dev001/${f.name}` })))
    }))
    startUploads(KEY, upload, [png('a.png'), pdf('b.pdf'), png('c.png')], 0)
    settle.get('b.pdf')!(); await flush()
    settle.get('a.png')!(); await flush()
    settle.get('c.png')!(); await flush()
    expect(readDraft(KEY)).toBe(`/up/dev001/b.pdf\n[Image #${seqOf('c.png')}] `)
  })
  it('sent text: the path and the marker each on their own line', async () => {
    await dropAt('', 0, [png('a.png'), pdf('b.pdf')], ['b.pdf', 'a.png'])
    expect(sent(readDraft(KEY)!)).toBe('[Image: source: /up/dev001/a.png]\n/up/dev001/b.pdf')
  })
})
