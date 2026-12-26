import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DeleteConfirmDialog } from './DeleteConfirmDialog'

const props = { testIdPrefix: 'x', title: 't', message: 'm', paths: ['/a'], confirmLabel: 'Delete', cancelLabel: 'Cancel', onCancel: () => {}, onConfirm: () => {} }

describe('DeleteConfirmDialog initial focus', () => {
  it('moves no focus by default (the Storage pane keeps its behavior)', () => {
    render(<DeleteConfirmDialog {...props} />)
    expect(document.activeElement).not.toBe(screen.getByTestId('x-cancel'))
    expect(document.activeElement).not.toBe(screen.getByTestId('x-confirm'))
  })
  it('focuses Cancel when asked', () => {
    render(<DeleteConfirmDialog {...props} initialFocus="cancel" />)
    expect(document.activeElement).toBe(screen.getByTestId('x-cancel'))
  })
})
