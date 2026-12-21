import { Component, type ReactNode } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { loadable } from './loadable'

class Boundary extends Component<{ onCatch: (e: unknown) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(e: unknown) { this.props.onCatch(e) }
  render() { return this.state.failed ? <div>app boundary</div> : this.props.children }
}

const Hello = ({ name }: { name: string }) => <div>hello {name}</div>

describe('loadable', () => {
  it('shows loading, then the component', async () => {
    const Lazy = loadable(async () => Hello)
    render(<Lazy name="a" />)
    expect(screen.getByText('Loading editor...')).toBeInTheDocument()
    expect(await screen.findByText('hello a')).toBeInTheDocument()
  })

  it('keeps a rejected load inside its own box and retries on demand', async () => {
    const load = vi.fn<() => Promise<typeof Hello>>().mockRejectedValueOnce(new Error('chunk 404')).mockResolvedValueOnce(Hello)
    const Lazy = loadable(load)
    const onCatch = vi.fn()
    render(<Boundary onCatch={onCatch}><Lazy name="b" /><span>sibling</span></Boundary>)

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('hello b')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
    expect(onCatch).not.toHaveBeenCalled()
    expect(screen.getByText('sibling')).toBeInTheDocument()
  })

  it('retry shows the component when another instance has loaded it meanwhile', async () => {
    const load = vi.fn<() => Promise<typeof Hello>>()
      .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(Hello)
    const Lazy = loadable(load)
    render(<><Lazy name="one" /><Lazy name="two" /></>)
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(2))
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0])
    await screen.findByText('hello one')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('hello two')).toBeInTheDocument()
  })

  it('does not throw to the boundary while the load keeps failing', async () => {
    const Lazy = loadable<{ name: string }>(() => Promise.reject(new Error('offline')))
    const onCatch = vi.fn()
    render(<Boundary onCatch={onCatch}><Lazy name="c" /><span>sibling</span></Boundary>)
    await screen.findByRole('button', { name: 'Retry' })
    expect(onCatch).not.toHaveBeenCalled()
    expect(screen.getByText('sibling')).toBeInTheDocument()
  })

  it('renders synchronously once it has loaded', async () => {
    const load = vi.fn(async () => Hello)
    const Lazy = loadable(load)
    const first = render(<Lazy name="d" />)
    await screen.findByText('hello d')
    first.unmount()
    render(<Lazy name="e" />)
    expect(screen.getByText('hello e')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('does not set state after unmount', async () => {
    let resolve!: (c: typeof Hello) => void
    const Lazy = loadable<{ name: string }>(() => new Promise<typeof Hello>((r) => { resolve = r }))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = render(<Lazy name="f" />)
    unmount()
    resolve(Hello)
    await waitFor(() => expect(err).not.toHaveBeenCalled())
    err.mockRestore()
  })
})
