import { describe, it, expect } from 'vitest'
import { terminalWaitingAsk, withTerminalAsk } from './terminal-ask'
import { footerContext } from '../../components/deck/footer-context'
import { emptyDoc, type ConversationDoc } from './model'
import type { ConversationApproval, ConversationItem } from './types'

const step = (id: string, status = 'running') => ({
  type: 'step', id, at: 1, index: 0, kind: 'other', tool: 'AskUserQuestion', status, summary: 'q', started_at: 1, input: null,
  question: { questions: [{ question: '先做哪個？', header: '方案', multiple: false, options: [{ label: '甲案' }] }] },
}) as unknown as ConversationItem
const doc = (over: Partial<ConversationDoc> = {}, items: ConversationItem[] = [step('s1')]): ConversationDoc => ({
  ...emptyDoc(), approvalsKnown: true, header: { title: 'T', status: 'waiting', backend: 'terminal', live: true },
  turns: [{ id: 't0', index: 0, started_at: 1, outcome: 'running', items }], ...over,
})
const approval = (terminalOnly: boolean): ConversationApproval => ({
  id: 'a1', kind: 'hook_ask', state: 'open', payload: { terminal_only: terminalOnly, questions: [{ question: 'q', options: [{ label: 'x' }] }] },
})

describe('terminalWaitingAsk', () => {
  it('is a read-only ask made from the last running question step', () => {
    expect(terminalWaitingAsk(doc({}, [step('s1'), step('s2')]))).toEqual({
      id: 'terminal:s2', toolUseId: 's2', terminalOnly: true,
      questions: [{ question: '先做哪個？', header: '方案', multiple: false, options: [{ label: '甲案' }] }],
    })
  })
  it.each([
    ['the connection is away', doc({ approvalsKnown: false })],
    ['the status is not waiting', doc({ header: { title: 'T', status: 'running', backend: 'terminal', live: true } })],
    ['a card is open', doc({ approvals: [approval(false)] })],
    ['the step has ended', doc({}, [step('s1', 'done')])],
    ['the question is only in an earlier turn', doc({ turns: [...doc().turns, { id: 't1', index: 1, started_at: 2, outcome: 'running', items: [] }] })],
  ])('is nothing when %s', (_, d) => { expect(terminalWaitingAsk(d)).toBeNull() })
  it('is nothing for another tool whose input has questions (it waits on a permission)', () => {
    expect(terminalWaitingAsk(doc({}, [{ ...step('s1'), tool: 'mcp__x__ask' } as ConversationItem]))).toBeNull()
  })
  it('is nothing when a later step still runs (the wait may be that one\'s)', () => {
    const bash = { ...step('b1'), tool: 'Bash', question: undefined } as ConversationItem
    expect(terminalWaitingAsk(doc({}, [step('s1'), bash]))).toBeNull()
  })
  it('is nothing while the document is detached from the end', () => {
    expect(terminalWaitingAsk(doc({ detached: true }))).toBeNull()
  })
  it('an approval that cannot be read is not a card', () => {
    expect(terminalWaitingAsk(doc({ approvals: [{ id: 'a', kind: 'hook_ask', payload: {} }] }))).not.toBeNull()
  })
})

describe('a worker (no terminal view)', () => {
  const ask = terminalWaitingAsk(doc())
  it('is left as it was', () => {
    const ctx = footerContext('p', 'h', 's', doc({ approvals: [approval(true)] }), [])
    expect(ctx.askingInTerminal).toBe(false)
    const quiet = footerContext('p', 'h', 's', doc(), [])
    expect(withTerminalAsk(quiet, ask)).toBe(quiet)
  })
})
