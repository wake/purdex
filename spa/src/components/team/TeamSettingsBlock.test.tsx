// spa/src/components/team/TeamSettingsBlock.test.tsx — the team settings block at the team panel's bottom (name pool v2 spec §9.5, journal v5 §3.9, U14): the cap.
// A host's relay quota capability adds no line and no read. Real stores and panels; only the HTTP is mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import { TeamSettingsBlock } from './TeamSettingsBlock'
import { useHostStore } from '../../stores/useHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useTeamRosterStore } from '../../stores/useTeamRosterStore'
import { useUnattendedStore } from '../../stores/useUnattendedStore'
import { useRelayQuotaStore } from '../../lib/team/relay-quota'
import { resetWriter } from '../../lib/team/relay-quota-writer'
import { resetReader } from '../../lib/team/unattended-reader'
import { getUnattended, putRelayQuota } from '../../lib/team/unattended-api'
import type { RosterSession, TeamRoster } from '../../lib/team/roster'

vi.mock('../../lib/team/unattended-api', () => ({ getUnattended: vi.fn(), putRelayQuota: vi.fn() }))
const mockedGet = vi.mocked(getUnattended)
const mockedPut = vi.mocked(putRelayQuota)

const A = 'host-a'
const T = 't-L'
const sess = (id: string): RosterSession => ({ session_id: id, ref: `_${id}`, address: `mlab/${id}-xx`, live: true })
const team = (over: Partial<TeamRoster> = {}): TeamRoster => ({
  id: T, host_id: 'd', created_at: 1, team_name: 'Payments', team_label: '', lead: sess('L'),
  members: [{ ...sess('M1'), state: 'active', origin: 'spawned', joined_at: 1 }], ...over,
})
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })

function openSettings() {
  return render(<TeamSettingsBlock hostId={A} teamId={T} name="Payments" />)
}
const settings = () => screen.getByTestId('team-settings-block')

beforeEach(() => {
  resetReader()
  resetWriter()
  mockedGet.mockReset()
  mockedPut.mockReset()
  mockedPut.mockReturnValue(new Promise(() => {})) // a write stays out: what shows is the desired value
  useI18nStore.getState().setLocale('zh-TW')
  useHostStore.setState({ hosts: { [A]: { id: A, name: 'mlab', ip: '1', port: 1, token: 't', order: 0 } }, hostOrder: [A], activeHostId: A, runtime: {} })
  useTeamRosterStore.getState().reset()
  useTeamRosterStore.getState().apply(A, [team()])
  useRelayQuotaStore.getState().reset()
  useUnattendedStore.getState().reset()
  useUnattendedStore.getState().setQuotaSupport(A, 'yes') // the capability is there; the block must not care
})
afterEach(() => { resetReader(); resetWriter(); useHostStore.getState().reset() })

describe('the block', () => {
  it('the cap is the only line, under a top border, though the host lists the relay quota: no quota line and nothing is read', async () => {
    useUnattendedStore.getState().setMaxMembersSupport(A, 'yes')
    useTeamRosterStore.getState().apply(A, [team({ max_members: 3, in_use: 1 })])
    openSettings()
    await flush()
    const block = settings()
    expect(Array.from(block.children).map((c) => c.getAttribute('data-testid'))).toEqual(['team-settings-cap'])
    expect(block.className).toContain('border-t')
    expect(within(block).getByTestId('team-settings-cap')).toHaveTextContent('成員上限')
    expect(within(block).getByTestId('team-settings-in-use')).toHaveTextContent('用了 1')
    expect(mockedGet).not.toHaveBeenCalled()
  })

  it('a team the roster no longer holds has no block (and reads nothing)', () => {
    useTeamRosterStore.getState().apply(A, [])
    openSettings()
    expect(screen.queryByTestId('team-settings-block')).toBeNull()
    expect(mockedGet).not.toHaveBeenCalled()
  })

  it('a host that offers nothing to set has no block, the relay quota alone is not something to set', () => {
    openSettings()
    expect(screen.queryByTestId('team-settings-block')).toBeNull()
  })
})

