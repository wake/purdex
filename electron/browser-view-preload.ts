import { ipcRenderer } from 'electron'

function onLinkClick(e: MouseEvent): void {
  // A page can dispatch clicks itself; those keep the browser's default, so they count as window.open.
  if (!e.isTrusted) return
  // auxclick also fires for the right button.
  const middle = e.type === 'auxclick'
  if (middle && e.button !== 1) return
  // Not e.target: for a link inside a shadow root that is the host element.
  const link = e.composedPath().find((n): n is HTMLAnchorElement => n instanceof HTMLAnchorElement)
  if (!link) return
  const href = link.href
  if (!href || href.startsWith('javascript:')) return

  const target = link.target || document.querySelector<HTMLBaseElement>('base[target]')?.target
  const targetBlank = target?.toLowerCase() === '_blank'
  // Cmd and middle clicks would otherwise reach window.open and use up the page's own allowance.
  if (middle || e.shiftKey || e.metaKey || targetBlank) {
    e.preventDefault()
    ipcRenderer.send('browser-view:link-click', {
      url: href,
      shiftKey: e.shiftKey,
      targetBlank,
    })
  }
  // Normal links: don't intercept, let will-navigate handle
}

document.addEventListener('click', onLinkClick, true)
document.addEventListener('auxclick', onLinkClick, true)
