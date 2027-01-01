import { describe, expect, it } from 'vitest'
import type { TmuxSessionContent } from '../../types/tab'
import { knownWithoutConversation } from './known-without-conversation'

const content = (rebuild?: object) => ({ kind: 'tmux-session', hostId: 'h', sessionCode: 's', mode: 'terminal', cachedName: '', tmuxInstance: '', rebuild }) as TmuxSessionContent
const exited = content({ agent: { type: 'cc' }, agentExited: { at: 1, reason: 'exit' } })
const served = ['conversations.v1']

describe('knownWithoutConversation', () => {
  it.each([
    ['another agent runs', content(), 'codex', served],
    ['the recorded agent has exited and none is reported', exited, undefined, served],
    ['an empty live type says nothing, and the record says exited', exited, '', served],
    ['none is reported and the record names another agent', content({ agent: { type: 'codex' } }), undefined, served],
    ['the host does not serve conversations', content(), 'cc', ['session.launch.v1']],
  ] as const)('is sure when %s', (_when, c, live, caps) => {
    expect(knownWithoutConversation(c, live, caps)).toBe(true)
  })

  it.each([
    ['Claude Code is reported, whatever the record says', exited, 'cc', served],
    ['none is reported and the record names Claude Code', content({ agent: { type: 'cc' } }), undefined, served],
    ['nothing is known', content(), undefined, undefined],
    ['the capabilities are not read', content(), undefined, null],
  ] as const)('is not sure when %s', (_when, c, live, caps) => {
    expect(knownWithoutConversation(c, live, caps)).toBe(false)
  })
})
