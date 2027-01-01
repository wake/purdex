// spa/src/lib/find-shortcut.test.ts — Mod+F (R3 plan T3.3).
import { describe, it, expect } from 'vitest'
import { findStep, isFindShortcut } from './find-shortcut'

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: 'f', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over }) as KeyboardEvent

describe('isFindShortcut', () => {
  it('is Cmd+F on a Mac', () => {
    expect(isFindShortcut(key({ metaKey: true }), true)).toBe(true)
    expect(isFindShortcut(key({ key: 'F', metaKey: true }), true)).toBe(true)
    expect(isFindShortcut(key({ ctrlKey: true }), true)).toBe(false)
  })

  it('is Ctrl+F elsewhere', () => {
    expect(isFindShortcut(key({ ctrlKey: true }), false)).toBe(true)
    expect(isFindShortcut(key({ metaKey: true }), false)).toBe(false)
  })

  // A F11: a non-Latin layout reports the character (Cyrillic а, Hebrew כ) in
  // `key`; `code` is the physical F key.
  it('is the physical F key on a non-Latin layout', () => {
    expect(isFindShortcut(key({ key: 'а', code: 'KeyF', metaKey: true }), true)).toBe(true)
    expect(isFindShortcut(key({ key: 'כ', code: 'KeyF', ctrlKey: true }), false)).toBe(true)
    expect(isFindShortcut(key({ key: 'п', code: 'KeyG', metaKey: true }), true)).toBe(false)
  })

  it('takes no other modifier and no other key', () => {
    expect(isFindShortcut(key({ metaKey: true, shiftKey: true }), true)).toBe(false)
    expect(isFindShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false)
    expect(isFindShortcut(key({ metaKey: true, ctrlKey: true }), true)).toBe(false)
    expect(isFindShortcut(key({ key: 'g', metaKey: true }), true)).toBe(false)
    expect(isFindShortcut(key({}), true)).toBe(false)
  })
})

describe('findStep', () => {
  const key = (e: object) => ({ key: 'g', code: 'KeyG', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, ...e })

  it.each([
    ['Cmd+G on a Mac', {}, true, 1],
    ['Shift+Cmd+G on a Mac', { key: 'G', shiftKey: true }, true, -1],
    ['Ctrl+G elsewhere', { metaKey: false, ctrlKey: true }, false, 1],
    ['a layout that types no Latin letter', { key: 'ㄕ' }, true, 1],
    ['the letter another layout has in that place', { key: 'i' }, true, null],
    ['an accented one', { key: 'ü' }, true, null],
    ['a key an input method is composing with', { key: 'Process', isComposing: true }, true, null],
    ['Ctrl+G on a Mac', { metaKey: false, ctrlKey: true }, true, null],
    ['Cmd+Alt+G', { altKey: true }, true, null],
    ['G alone', { metaKey: false }, true, null],
    ['another key', { key: 'f', code: 'KeyF' }, true, null],
  ])('%s', (_name, e, mac, step) => {
    expect(findStep(key(e), mac)).toBe(step)
  })
})
