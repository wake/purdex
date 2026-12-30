// Shared by the pane and mini-browser.html, so it imports nothing.
export type LoadErrorReason = 'name' | 'refused' | 'offline' | 'timeout' | 'cert' | 'other'

/** Chromium net error code of a failed main-frame load. */
export function loadErrorReason(code: number): LoadErrorReason {
  if (code === -105 || code === -137) return 'name'
  if (code === -102) return 'refused'
  if (code === -106) return 'offline'
  if (code === -7 || code === -118) return 'timeout'
  if (code >= -219 && code <= -200) return 'cert'
  return 'other'
}
