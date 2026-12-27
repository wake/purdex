// #3393: a file dropped on, pasted into or picked for the session input leaves its placeholder at the caret the box had at that moment
// (not at the end of the draft), and a paste that also carries text puts the placeholder after that text.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionInput } from './SessionInput'
import { clearAllDrafts } from '../../lib/conversations/draft-memory'
import { clearAllAttachments } from '../../lib/conversations/attachment-memory'
import { clearAllUploads } from '../../lib/conversations/attachment-upload'
import { clearAllAnchors } from '../../lib/conversations/insertion-anchor'
import { clearAllSendQueues } from '../../lib/conversations/send-queue'
import { dropTargetIn } from '../../lib/conversations/pane-drop'

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), upload: vi.fn() }))
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: mocks.fetch, agentUploadToPath: mocks.upload }))

const SID = '11111111-2222-4333-8444-555555555555'
const ui = () => <SessionInput paneKey="p1" hostId="h" sessionId={SID} sessionCode="dev001" capabilities={{ send: 'prompt' }} onSwitchToTerminal={() => {}} />
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const png = (name = 'shot.png') => new File(['x'], name, { type: 'image/png' })
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve() })
const type = (value: string, caret: number) => { fireEvent.change(box(), { target: { value } }); box().setSelectionRange(caret, caret) }
/** A change as the browser makes it: the value changes and the caret is left where the edit ended (jsdom would put it at the end). */
const typeAt = (value: string, caret: number) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value)
  box().setSelectionRange(caret, caret)
  fireEvent.input(box())
}

/** Uploads that land only when `land()` says so. */
function held() {
  const settle: Array<() => void> = []
  mocks.upload.mockImplementation((_h: string, f: File) => new Promise((res) => { settle.push(() => res({ filename: f.name, path: `/up/dev001/${f.name}` })) }))
  return { land: async () => { settle.splice(0).forEach((s) => s()); await flush() } }
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:test/x'); URL.revokeObjectURL = vi.fn()
  mocks.fetch.mockReset()
})
afterEach(() => { cleanup(); clearAllUploads(); clearAllDrafts(); clearAllAttachments(); clearAllSendQueues(); clearAllAnchors(); mocks.upload.mockReset() })

describe('SessionInput: the placeholder goes where the caret was', () => {
  it('a drop with the caret in the middle of the draft', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.drop(screen.getByTestId('session-input-drop'), { dataTransfer: { files: [png()], types: ['Files'] } })
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
  })

  it('a paste of a picture with the caret in the middle of the draft', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.paste(box(), { clipboardData: { files: [png()], getData: () => '', types: ['Files'] } })
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
  })

  it('a paste that carries text too: the browser puts the text at the caret, the placeholder follows that text', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.paste(box(), { clipboardData: { files: [png()], getData: () => 'XX', types: ['Files', 'text/plain'] } })
    typeAt('helloXXworld', 7) // what the browser's own paste does next
    await up.land()
    expect(box().value).toBe('helloXX [Image #1] world')
  })

  it('files picked with the attach button', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.change(screen.getByTestId('attach-file-input'), { target: { files: [png()] } })
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
  })

  it('a file handed to the pane-level drop target (the pane takes a drop anywhere on it)', async () => {
    const { container } = render(ui())
    const up = held()
    type('helloworld', 5)
    dropTargetIn(container)!([png()])
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
  })

  it('typing before the point while the upload runs moves the placeholder along', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.drop(screen.getByTestId('session-input-drop'), { dataTransfer: { files: [png()], types: ['Files'] } })
    typeAt('>> helloworld', 3)
    await up.land()
    expect(box().value).toBe('>> hello [Image #1] world')
  })

  it('typing text that repeats the draft before the point: the box\'s own caret tells where the edit was', async () => {
    render(ui())
    const up = held()
    type('foo foo', 3)
    fireEvent.drop(screen.getByTestId('session-input-drop'), { dataTransfer: { files: [png()], types: ['Files'] } })
    typeAt('foo foo foo', 4) // "foo " typed at the start
    await up.land()
    expect(box().value).toBe('foo foo [Image #1] foo')
  })

  it('two pictures dropped together stay in order at the one point', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    fireEvent.drop(screen.getByTestId('session-input-drop'), { dataTransfer: { files: [png('a.png'), png('b.png')], types: ['Files'] } })
    await up.land()
    expect(box().value).toBe('hello [Image #1] [Image #2] world')
  })
})

// A change of the text made by the App (not typed) leaves the browser's caret at the end of the whole text: the placeholder landed
// in the middle and the caret jumped away from it.
describe('SessionInput: the caret after a placeholder lands', () => {
  const drop = (...files: File[]) => fireEvent.drop(screen.getByTestId('session-input-drop'), { dataTransfer: { files: files.length ? files : [png()], types: ['Files'] } })
  const caretIs = (start: string, end = start) => expect([box().selectionStart, box().selectionEnd]).toEqual([start.length, end.length])

  it('is behind the placeholder and the space after it', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop()
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
    caretIs('hello [Image #1] ')
  })

  it('a space that was already there is stepped over the same way', async () => {
    render(ui())
    const up = held()
    type('hello world', 5)
    drop()
    await up.land()
    expect(box().value).toBe('hello [Image #1] world')
    caretIs('hello [Image #1] ')
  })

  it('a line break after the point is not stepped over', async () => {
    render(ui())
    const up = held()
    type('hello\nworld', 5)
    drop()
    await up.land()
    expect(box().value).toBe('hello [Image #1]\nworld')
    caretIs('hello [Image #1]')
  })

  it('two pictures of one drop: behind the last of them', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop(png('a.png'), png('b.png'))
    await up.land()
    expect(box().value).toBe('hello [Image #1] [Image #2] world')
    caretIs('hello [Image #1] [Image #2] ')
  })

  it('a caret moved in front of the point meanwhile stays where it is', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop()
    box().setSelectionRange(2, 2)
    await up.land()
    caretIs('he')
  })

  it('a caret moved behind the point meanwhile keeps its place in the text', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop()
    box().setSelectionRange(8, 8)
    await up.land()
    caretIs('hello [Image #1] wor')
  })

  it('a selection is carried the same way', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop()
    box().setSelectionRange(7, 9)
    await up.land()
    caretIs('hello [Image #1] wo', 'hello [Image #1] worl')
  })

  it('the caret is put back once: what is typed afterwards is left alone', async () => {
    render(ui())
    const up = held()
    type('helloworld', 5)
    drop()
    await up.land()
    typeAt('hello [Image #1] Xworld', 18)
    caretIs('hello [Image #1] X')
  })

  it('a file that is not a picture, whose path gets a line of its own: on the next line, whether the line break was put in or was there', async () => {
    const pdf = () => new File(['x'], 'doc.pdf', { type: 'application/pdf' })
    render(ui())
    const up = held()
    type('before after', 6)
    drop(pdf())
    await up.land()
    expect(box().value).toBe('before\n/up/dev001/doc.pdf\n after')
    caretIs('before\n/up/dev001/doc.pdf\n')
    type('before\nafter', 6)
    drop(pdf())
    await up.land()
    expect(box().value).toBe('before\n/up/dev001/doc.pdf\nafter')
    caretIs('before\n/up/dev001/doc.pdf\n')
  })

  it('at the end of the draft it is the end', async () => {
    render(ui())
    const up = held()
    type('hello', 5)
    drop()
    await up.land()
    expect(box().value).toBe('hello [Image #1] ')
    caretIs('hello [Image #1] ')
  })
})
