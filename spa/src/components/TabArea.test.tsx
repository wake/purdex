import { useContext } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { TabArea } from './TabArea'
import { SidebarSlotContext } from './sidebar-slot'

afterEach(cleanup)

function Probe() {
  const slot = useContext(SidebarSlotContext)
  return <div data-testid="content">{slot?.dataset.testid ?? 'none'}</div>
}

describe('TabArea', () => {
  it('with a bar: the bar in column 1, the content across both, the slot beside both', () => {
    render(<TabArea bar={<div data-testid="bar" />}><Probe /></TabArea>)
    const bar = screen.getByTestId('bar').parentElement!
    const content = screen.getByTestId('content').parentElement!
    const slot = screen.getByTestId('sidebar-slot')
    expect([...bar.parentElement!.children]).toEqual([bar, content, slot])
    // the sidebar's column may be squeezed: a window narrower than the sidebar must not widen the content, and the terminal with it
    expect(bar.parentElement).toHaveClass('grid-cols-[minmax(0,1fr)_minmax(0,auto)]')
    expect(bar).toHaveClass('col-start-1', 'row-start-1', 'min-w-0')
    expect(content).toHaveClass('col-span-2', 'row-start-2', 'min-w-0', 'min-h-0', 'relative', 'overflow-hidden')
    expect(slot).toHaveClass('col-start-2', 'row-start-1', 'row-span-2', 'z-0', 'min-w-0')
    expect(slot.childElementCount).toBe(0)
  })

  it('without a bar: no bar box', () => {
    render(<TabArea bar={null}><Probe /></TabArea>)
    expect(screen.getByTestId('sidebar-slot').parentElement!.childElementCount).toBe(2)
  })

  it('hands the slot element to its descendants', () => {
    render(<TabArea bar={null}><Probe /></TabArea>)
    expect(screen.getByTestId('content').textContent).toBe('sidebar-slot')
  })
})
