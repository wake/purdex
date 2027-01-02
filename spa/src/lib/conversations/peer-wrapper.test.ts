import { describe, expect, it } from 'vitest'
import { holdsPeerWrapper } from './peer-wrapper'

const W = '<cross-session-message from-name="a">hi</cross-session-message>'
const ESC = W.replace('<cross', '<\\cross')

describe('holdsPeerWrapper', () => {
  it.each([
    ['plain', W],
    ['preface', `Another Claude session sent a message:\n${W}`],
    ['escaped', ESC],
    ['preface and escaped', `訊息：\n${ESC}`],
    ['bare name', '<cross-session-message'],
    ['self-closing', '<cross-session-message/>'],
  ])('%s is a peer wrapper', (_, text) => expect(holdsPeerWrapper(text)).toBe(true))

  it.each([
    ['longer name', '<cross-session-message-example>hi'],
    ['longer name, escaped', '<\\cross-session-messages>hi'],
    ['longer name, preface', 'x:\n<cross-session-message-example>hi'],
    ['quoted mid-sentence', `see ${W}`],
  ])('%s is the person’s own', (_, text) => expect(holdsPeerWrapper(text)).toBe(false))
})
