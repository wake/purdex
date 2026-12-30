import type { LinkOpener } from '../types'
import { openLinkByClick, type LinkOpenDeps } from '../../link-open'

export type UrlOpenerDeps = LinkOpenDeps

export function createUrlOpener(deps: UrlOpenerDeps): LinkOpener {
  return {
    id: 'builtin:url',
    // priority 0 = builtin default，讓第三方 opener 以更高 priority 覆寫
    priority: 0,
    canOpen: (token) => token.type === 'url',
    open: (token, ctx, event) => {
      openLinkByClick(token.text, event, deps, ctx.hostId)
    },
  }
}
