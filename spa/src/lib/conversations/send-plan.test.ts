// The App's "is this a slash command" against the daemon's slashcmds.Name: both read testdata/slash/cases.json.
import { describe, it, expect } from 'vitest'
import casesRaw from '../../../../testdata/slash/cases.json?raw'
import { isSlashCommand } from './send-plan'

const cases: { case: string; text: string; slash: boolean }[] = JSON.parse(casesRaw)

describe('isSlashCommand', () => {
  it('reads the shared fixture', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30)
  })
  it.each(cases)('$case', ({ text, slash }) => {
    expect(isSlashCommand(text)).toBe(slash)
  })
})
