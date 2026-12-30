import { beforeEach, describe, expect, it } from 'vitest'
import type { AskQuestion } from './asks'
import { emptyDraft, forgetDockDraft, readDockDraft, writeDockDraft } from './dock-memory'

const q = (question: string, labels: string[] = ['甲', '乙'], multiple = false): AskQuestion => ({ question, header: '', multiple, options: labels.map((label) => ({ label, description: '' })) })
const asked = [q('一？'), q('二？')]
const key = 'p\0a'
const written = () => writeDockDraft(key, { ...emptyDraft(asked), picks: [{ chosen: ['甲'], other: '' }, { chosen: [], other: '' }], page: 1 })

beforeEach(() => forgetDockDraft(key))

describe('the page of a draft', () => {
  it('starts on the first question, and comes back as written', () => {
    expect(readDockDraft(key, asked).page).toBe(0)
    written()
    expect(readDockDraft(key, asked).page).toBe(1)
  })

  it.each([2, -1, 0.5])('a page of %s is the first', (page) => {
    writeDockDraft(key, { ...emptyDraft(asked), page })
    expect(readDockDraft(key, asked).page).toBe(0)
  })

  it.each([
    ['other question texts', [q('三？'), q('二？')]],
    ['other option texts', [q('一？', ['甲', '丙']), q('二？')]],
    ['another multiple flag', [q('一？', ['甲', '乙'], true), q('二？')]],
    ['another count', [q('一？')]],
  ])('the same id with %s is a fresh draft', (_, other) => {
    written()
    expect(readDockDraft(key, other)).toEqual(emptyDraft(other))
  })

  it('a draft read against other questions is gone: the first ones coming back start blank', () => {
    written()
    readDockDraft(key, [q('三？')])
    expect(readDockDraft(key, asked)).toEqual(emptyDraft(asked))
  })
})
