import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorConflictBanner } from './EditorConflictBanner'
import { useI18nStore } from '../../stores/useI18nStore'
import type { EditorConflict } from '../../stores/useEditorStore'

const META = { size: 1, mtime: 1 }
const changed = (over: Partial<Extract<EditorConflict, { kind: 'changed' }>> = {}): EditorConflict => ({
  kind: 'changed', meta: META, disk: { text: 'x', encoding: 'utf8' }, dismissed: false, comparing: false, ...over,
})
const actions = () => ({ onReload: vi.fn(), onKeep: vi.fn(), onCompare: vi.fn(), onOverwrite: vi.fn() })
const buttons = () => screen.getAllByRole('button').map((b) => b.textContent)

afterEach(cleanup)

describe('EditorConflictBanner', () => {
  it('changed with disk text: four buttons in order', () => {
    useI18nStore.getState().setLocale('zh-TW')
    render(<EditorConflictBanner conflict={changed()} {...actions()} />)
    expect(screen.getByTestId('editor-conflict-banner').dataset.conflict).toBe('changed')
    expect(screen.getByText('磁碟上的檔案已變更')).toBeTruthy()
    expect(buttons()).toEqual(['重新載入', '保留我的', '比較', '覆寫'])
  })

  it('changed without disk text: keep and overwrite only', () => {
    useI18nStore.getState().setLocale('zh-TW')
    render(<EditorConflictBanner conflict={changed({ disk: null })} {...actions()} />)
    expect(buttons()).toEqual(['保留我的', '覆寫'])
  })

  it('deleted: its own sentence, keep and save back', () => {
    useI18nStore.getState().setLocale('zh-TW')
    render(<EditorConflictBanner conflict={{ kind: 'deleted', dismissed: false }} {...actions()} />)
    expect(screen.getByTestId('editor-conflict-banner').dataset.conflict).toBe('deleted')
    expect(screen.getByText('檔案已從磁碟刪除')).toBeTruthy()
    expect(buttons()).toEqual(['保留我的', '存回磁碟'])
  })

  it('renders nothing when absent or dismissed', () => {
    const { container, rerender } = render(<EditorConflictBanner conflict={undefined} {...actions()} />)
    expect(container.innerHTML).toBe('')
    rerender(<EditorConflictBanner conflict={changed({ dismissed: true })} {...actions()} />)
    expect(container.innerHTML).toBe('')
  })

  it('each button calls its own action', () => {
    const a = actions()
    render(<EditorConflictBanner conflict={changed()} {...a} />)
    for (const [id, fn] of [['reload', a.onReload], ['keep', a.onKeep], ['compare', a.onCompare], ['overwrite', a.onOverwrite]] as const) {
      fireEvent.click(screen.getByTestId(`conflict-${id}`))
      expect(fn).toHaveBeenCalledTimes(1)
    }
  })

  it('the deleted overwrite button is the same action', () => {
    const a = actions()
    render(<EditorConflictBanner conflict={{ kind: 'deleted', dismissed: false }} {...a} />)
    fireEvent.click(screen.getByTestId('conflict-overwrite'))
    expect(a.onOverwrite).toHaveBeenCalledTimes(1)
  })

  it('every button is off while an overwrite is on its way', () => {
    const a = actions()
    render(<EditorConflictBanner conflict={changed({ writing: true })} {...a} />)
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(button)
    }
    for (const fn of Object.values(a)) expect(fn).not.toHaveBeenCalled()
  })

  it('compare is pressed while comparing', () => {
    const { rerender } = render(<EditorConflictBanner conflict={changed()} {...actions()} />)
    expect(screen.getByTestId('conflict-compare').getAttribute('aria-pressed')).toBe('false')
    rerender(<EditorConflictBanner conflict={changed({ comparing: true })} {...actions()} />)
    expect(screen.getByTestId('conflict-compare').getAttribute('aria-pressed')).toBe('true')
  })
})
