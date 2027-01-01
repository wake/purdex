/** Is a modal on show? A minimized one (ApprovalDialogHost) is still in the page, hidden. */
export const modalIsUp = (): boolean =>
  [...document.querySelectorAll('[aria-modal="true"], dialog[open]')].some((modal) => !modal.closest('[hidden]'))
