import { afterEach, expect, it } from 'vitest'
import { modalIsUp } from './modal-up'

afterEach(() => document.body.replaceChildren())

it.each([
  ['a modal', '<div aria-modal="true"></div>', true],
  ['an open dialog', '<dialog open></dialog>', true],
  ['one that is minimized (ApprovalDialogHost)', '<div hidden aria-modal="true"></div>', false],
  ['one inside something hidden', '<div hidden><dialog open></dialog></div>', false],
  ['a minimized one and another over it', '<div hidden aria-modal="true"></div><div aria-modal="true"></div>', true],
  ['none', '<dialog></dialog>', false],
])('%s', (_what, html, up) => {
  document.body.innerHTML = html
  expect(modalIsUp()).toBe(up)
})
