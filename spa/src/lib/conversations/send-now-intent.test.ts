// spa/src/lib/conversations/send-now-intent.test.ts — where a message is, as far as a remembered send-now cares (P3 plan, whereIs).
import { describe, it, expect } from 'vitest'
import { whereIs, type Where } from './send-now-intent'
import type { QueueEntry } from './send-queue'

const NOW = 1_000_000
const entry = (over: Partial<QueueEntry>): QueueEntry => ({ id: 'a', ids: ['a'], text: 'hi', state: 'sent', createdAt: NOW, undoUntil: NOW, startedAt: NOW, handedAt: NOW, ...over })
const stage = (s: string) => ({ stage: s, at: NOW })

describe('whereIs', () => {
  it.each<[string, Partial<QueueEntry>, boolean, Where]>([
    ['in the send buffer', { state: 'undo', handedAt: undefined }, true, 'way'],
    ['being sent, a busy retry too', { state: 'sending', handedAt: undefined }, true, 'way'],
    ['handed, not queued yet', { stage: stage('entered') }, true, 'way'],
    ['stage queued', { stage: stage('queued') }, true, 'queue'],
    ['stage queued, long after the hand-out', { stage: stage('queued'), handedAt: NOW - 600_000 }, true, 'queue'],
    ['a row claimed is not the daemon\'s word on a host with stages', { matched: true }, true, 'way'],
    ['no stages: a claimed row', { matched: true }, false, 'queue'],
    ['no stages: no claim yet', {}, false, 'way'],
    ['claimed a row but no `queued` within 60 s', { matched: true, handedAt: NOW - 60_000 }, true, 'out'],
    ['one ms inside the 60 s', { handedAt: NOW - 59_999 }, true, 'way'],
    ['sent with no hand-out time', { handedAt: undefined }, true, 'out'],
    ['read', { stage: stage('read') }, true, 'out'],
    ['maybe', { state: 'maybe' }, true, 'out'],
    ['failed', { state: 'failed' }, true, 'out'],
    ['superseded', { state: 'superseded' }, true, 'out'],
  ])('%s', (_, over, stagesMode, want) => {
    expect(whereIs(entry(over), stagesMode, NOW)).toBe(want)
  })
})
