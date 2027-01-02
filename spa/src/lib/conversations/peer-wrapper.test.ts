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
    ['no attributes', '<cross-session-message>hi'],
    ['attributes over lines', '<cross-session-message\nfrom="a">hi'],
  ])('%s is a peer wrapper', (_, text) => expect(holdsPeerWrapper(text)).toBe(true))

  it.each([
    ['longer name', '<cross-session-message-example>hi'],
    ['longer name, escaped', '<\\cross-session-messages>hi'],
    ['longer name, preface', 'x:\n<cross-session-message-example>hi'],
    ['quoted mid-sentence', `see ${W}`],
    ['no closing bracket', '<cross-session-message'],
    ['attributes, no closing bracket', '<cross-session-message from="x" and then'],
    ['self-closing', '<cross-session-message/>'],
    ['self-closing, attributes', '<cross-session-message from="x" />'],
    ['slash after the name', '<cross-session-message/ x>'],
    ['another tag first', '<cross-session-message <b>'],
    ['preface, self-closing', 'x:\n<cross-session-message/>'],
    ['escaped, no closing bracket', '<\\cross-session-message is a tag'],
    ['preface, escaped', 'x:\n<\\cross-session-message <b>'],
  ])('%s is the person’s own', (_, text) => expect(holdsPeerWrapper(text)).toBe(false))
})
