import { describe, it, expect } from 'vitest'
import { stepsDone } from './steps-done'
import type { PanelTurn } from '../conversations/panel-resolve'
import type { ConversationItem } from '../conversations/types'

const step = (id: string, status: string) => ({ type: 'step', id, status }) as unknown as ConversationItem
const text = { type: 'agent_text', id: 'a' } as unknown as ConversationItem
const turn = (index: number, items: ConversationItem[]): PanelTurn => ({ id: `t${index}`, index, items })

describe('stepsDone', () => {
  it('names the last turn and counts its finished steps only', () => {
    expect(stepsDone([turn(0, [step('a', 'done')]), turn(3, [step('b', 'done'), text, step('c', 'running'), step('d', 'failed')])])).toBe('3:2')
  })
  it('turn 0 with one step is not turn 1 with none', () => {
    expect(stepsDone([turn(0, [step('a', 'done')])])).not.toBe(stepsDone([turn(1, [])]))
  })
  it('older turns loading above do not change it', () => {
    const last = turn(5, [step('a', 'done')])
    expect(stepsDone([turn(4, [step('x', 'done')]), last])).toBe(stepsDone([turn(3, []), turn(4, []), last]))
  })
  it('no turns is empty', () => expect(stepsDone([])).toBe(''))
})
