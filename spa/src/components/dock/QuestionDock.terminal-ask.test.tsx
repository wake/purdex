// The card-less ask (#4634) never takes the place of a real card, a closing one's note included. The note can outlast the
// hold when this dock's own send fails late, so the order is the dock's own rule, not the timer's.
import { describe, it, expect, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QuestionDock } from './QuestionDock'
import { footerContext } from '../deck/footer-context'
import { emptyDoc } from '../../lib/conversations/model'
import type { OpenAsk } from '../../lib/conversations/asks'
import type { ConversationApproval } from '../../lib/conversations/types'

const real: ConversationApproval = { id: 'a1', kind: 'hook_ask', state: 'open', payload: { questions: [{ question: '甲？', options: [{ label: '是' }] }] } }
const terminalAsk: OpenAsk = { id: 'terminal:s1', toolUseId: 's1', terminalOnly: true, questions: [{ question: '甲？', multiple: false, options: [{ label: '是' }] }] }
const ctx = (approvals: ConversationApproval[]) => footerContext('p', 'h', 's', { ...emptyDoc(), approvals, approvalsKnown: true }, [], () => {})

afterEach(cleanup)

describe('the card-less ask beside a real card', () => {
  it('waits behind the note of a card that just closed', () => {
    const view = render(<QuestionDock ctx={ctx([real])} />)
    view.rerender(<QuestionDock ctx={{ ...ctx([]), terminalAsk }} />)
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
    expect(screen.queryByTestId('dock-open-terminal')).toBeNull()
    expect(screen.queryByTestId('dock-more')).toBeNull()
  })
})
