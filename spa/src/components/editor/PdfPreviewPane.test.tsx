import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import { PdfPreviewPane } from './PdfPreviewPane'
import type { Pane } from '../../types/tab'
import type { FileSource } from '../../types/fs'
import { getFsBackend } from '../../lib/fs-backend'
import { registerBuiltinFsBackends } from '../../lib/register-modules/fs-backends'
import { useHostStore } from '../../stores/useHostStore'
import type { PlatformCapabilities } from '../../lib/platform'

const read = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]))
const backendInstance = { read }

// Keep the real module reachable so the host-binding test can drive the pane
// through the REAL registry.
const fsBackendActual = vi.hoisted(() => ({
  current: null as typeof import('../../lib/fs-backend') | null,
}))

vi.mock('../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/fs-backend')>()
  fsBackendActual.current = actual
  return { ...actual, getFsBackend: vi.fn(() => backendInstance) }
})

const PDF_FS_CAPS: PlatformCapabilities = {
  devUpdateEnabled: false,
  hasLocalFilesystem: false,
}

function makePane(filePath: string, source: FileSource = { type: 'inapp' }): Pane {
  return { id: 'p1', content: { kind: 'pdf-preview', source, filePath } }
}

beforeEach(() => {
  read.mockClear()
  vi.mocked(getFsBackend).mockReturnValue(backendInstance as unknown as ReturnType<typeof getFsBackend>)
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:mock')
  globalThis.URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
})

describe('PdfPreviewPane', () => {
  it('fills its mount with an explicit height (h-full) so the embed height chain works under a non-flex parent', async () => {
    // Same root cause as ImagePreviewPane: the per-tab mount wrapper in
    // TabContent is position:absolute (a plain block, not a flex container), so
    // a `flex-1` root collapses to content height and the embed's `h-full` has
    // no definite height to resolve against. The pane must claim height via
    // `h-full w-full` like EditorPane. Guards against regressing to `flex-1`.
    render(<PdfPreviewPane pane={makePane('/doc.pdf')} isActive={true} />)
    const viewer = await screen.findByTitle('doc.pdf')
    const root = viewer.parentElement?.parentElement as HTMLElement
    expect(root.className).toContain('h-full')
    expect(root.className).not.toContain('flex-1')
  })

  describe('embed + blob lifecycle', () => {
    let n = 0
    beforeEach(() => {
      n = 0
      globalThis.URL.createObjectURL = vi.fn(() => `blob:mock-${++n}`)
    })

    it('renders an <embed type="application/pdf"> with the object URL and no iframe', async () => {
      const { container } = render(<PdfPreviewPane pane={makePane('/doc.pdf')} isActive={true} />)
      const embed = await screen.findByTitle('doc.pdf')
      expect(embed.tagName).toBe('EMBED')
      expect(embed.getAttribute('type')).toBe('application/pdf')
      expect(embed.getAttribute('src')).toBe('blob:mock-1')
      expect(container.querySelector('iframe')).toBeNull()
    })

    it('always builds the Blob as application/pdf, ignoring filename and content', async () => {
      read.mockResolvedValueOnce(new TextEncoder().encode('<html><script>alert(1)</script></html>'))
      render(<PdfPreviewPane pane={makePane('/evil.html')} isActive={true} />)
      await screen.findByTitle('evil.html')
      const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
      expect(blob.type).toBe('application/pdf')
    })

    it('revokes the original URL on unmount', async () => {
      const { unmount } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      await screen.findByTitle('a.pdf')
      unmount()
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
    })

    it('revokes the old URL and creates a new one when filePath changes', async () => {
      const { rerender } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      await screen.findByTitle('a.pdf')
      rerender(<PdfPreviewPane pane={makePane('/b.pdf')} isActive={true} />)
      await waitFor(() => expect(screen.getByTitle('b.pdf').getAttribute('src')).toBe('blob:mock-2'))
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:mock-2')
    })

    it('does not show the old PDF under the new name while the new one is still loading', async () => {
      const { rerender } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      await screen.findByTitle('a.pdf')
      let finish!: (d: Uint8Array) => void
      read.mockImplementationOnce(() => new Promise<Uint8Array>((r) => { finish = r }))
      rerender(<PdfPreviewPane pane={makePane('/b.pdf')} isActive={true} />)
      expect(screen.queryByTitle('b.pdf')).toBeNull()
      expect(screen.queryByTitle('a.pdf')).toBeNull()
      expect(screen.getByText('Loading...')).toBeTruthy()
      finish(new Uint8Array([4]))
      await waitFor(() => expect(screen.getByTitle('b.pdf').getAttribute('src')).toBe('blob:mock-2'))
    })

    it('the same path read from another backend shows Loading, not the first backend\'s PDF', async () => {
      const { rerender } = render(<PdfPreviewPane pane={makePane('/doc.pdf')} isActive={true} />)
      await screen.findByTitle('doc.pdf')
      let finish!: (d: Uint8Array) => void
      const other = { read: vi.fn(() => new Promise<Uint8Array>((r) => { finish = r })) }
      vi.mocked(getFsBackend).mockReturnValue(other as unknown as ReturnType<typeof getFsBackend>)
      rerender(<PdfPreviewPane pane={makePane('/doc.pdf', { type: 'daemon', hostId: 'hostB' })} isActive={true} />)
      expect(screen.queryByTitle('doc.pdf')).toBeNull()
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
      finish(new Uint8Array([4]))
      await waitFor(() => expect(screen.getByTitle('doc.pdf').getAttribute('src')).toBe('blob:mock-2'))
    })

    it('a read that finishes after the pane moved on makes no object URL (nothing left unrevoked)', async () => {
      let finishA!: (d: Uint8Array) => void
      read.mockImplementationOnce(() => new Promise<Uint8Array>((r) => { finishA = r }))
      const { rerender } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      rerender(<PdfPreviewPane pane={makePane('/b.pdf')} isActive={true} />)
      await screen.findByTitle('b.pdf')
      finishA(new Uint8Array([9]))
      await new Promise((r) => setTimeout(r, 0))
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
      expect(screen.getByTitle('b.pdf').getAttribute('src')).toBe('blob:mock-1')
    })

    it('switching away and straight back shows Loading, not the revoked URL of the first read', async () => {
      const { rerender } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      await screen.findByTitle('a.pdf')
      const pending: Array<(d: Uint8Array) => void> = []
      read.mockImplementation(() => new Promise<Uint8Array>((r) => { pending.push(r) }))
      rerender(<PdfPreviewPane pane={makePane('/b.pdf')} isActive={true} />)
      rerender(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
      expect(screen.queryByTitle('a.pdf')).toBeNull()
      pending[1](new Uint8Array([5]))
      await waitFor(() => expect(screen.getByTitle('a.pdf').getAttribute('src')).toBe('blob:mock-2'))
      read.mockReset()
      read.mockResolvedValue(new Uint8Array([1, 2, 3]))
    })

    it("a failed read of the old file does not stand in for the new one", async () => {
      read.mockRejectedValueOnce(new Error('boom'))
      const { rerender } = render(<PdfPreviewPane pane={makePane('/a.pdf')} isActive={true} />)
      await screen.findByText('boom')
      let finish!: (d: Uint8Array) => void
      read.mockImplementationOnce(() => new Promise<Uint8Array>((r) => { finish = r }))
      rerender(<PdfPreviewPane pane={makePane('/b.pdf')} isActive={true} />)
      expect(screen.queryByText('boom')).toBeNull()
      finish(new Uint8Array([4]))
      await screen.findByTitle('b.pdf')
    })
  })

  // Real-consumer coverage for host-bound resolution (T1.1). The read effect is
  // keyed on the resolved backend object, so this also pins the resolver's
  // per-host instance stability: a fresh instance per call would re-fire the
  // effect on every render and re-download the PDF forever.
  it('reads a remote PDF from its own host, not the active one', async () => {
    const actual = fsBackendActual.current!
    actual.clearFsBackendRegistry()
    vi.mocked(getFsBackend).mockImplementation(actual.getFsBackend)
    useHostStore.setState({
      hosts: {
        hostA: { id: 'hostA', name: 'A', ip: '10.0.0.1', port: 7860, order: 0 },
        hostB: { id: 'hostB', name: 'B', ip: '10.0.0.2', port: 7861, order: 1 },
      },
      hostOrder: ['hostA', 'hostB'],
      activeHostId: 'hostA',
      runtime: {},
    })
    registerBuiltinFsBackends(PDF_FS_CAPS)

    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }))
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(
        <PdfPreviewPane
          pane={makePane('/remote.pdf', { type: 'daemon', hostId: 'hostB' })}
          isActive={true}
        />,
      )
      await screen.findByTitle('remote.pdf')

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe('http://10.0.0.2:7861/api/fs/read')
    } finally {
      vi.unstubAllGlobals()
      actual.clearFsBackendRegistry()
      useHostStore.getState().reset()
    }
  })
})
