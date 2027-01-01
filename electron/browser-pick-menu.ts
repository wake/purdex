// Where a picked element goes. Native, because the page's WebContentsView paints over anything the App page draws.
import { Menu, clipboard, type BrowserWindow } from 'electron'

const MAX_TARGETS = 30
const MAX_COPY = 4000

const isShort = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200
// A single & marks a shortcut letter, and is not drawn.
const shown = (label: string): string => label.replace(/&/g, '&&')
/** Numbers the labels macOS would draw the same: it drops "(&)" and turns "..." into one character. */
const apart = (labels: string[]): string[] => {
  const drawn = labels.map((label) => label.replaceAll('(&)', '').replaceAll('...', '…').trim())
  return labels.map((label, i) => {
    const nth = drawn.slice(0, i).filter((other) => other === drawn[i]).length + 1
    return nth === 1 ? label : `${label} #${nth}`
  })
}

/**
 * The chosen id; null when the menu was closed, "copy" was chosen (the text is copied here), or an argument is not as it should be.
 * `present` says whether the pane picked from is still there: it can go while the menu is open.
 */
export async function choosePickTarget(win: BrowserWindow, targets: unknown, copy: unknown, present: () => boolean): Promise<string | null> {
  if (!Array.isArray(targets) || targets.length > MAX_TARGETS) return null
  const { label, text } = (copy ?? {}) as Record<string, unknown>
  if (!isShort(label) || typeof text !== 'string' || text.length > MAX_COPY) return null
  const given: { id: string; label: string }[] = []
  for (const target of targets) {
    const item = (target ?? {}) as Record<string, unknown>
    if (!isShort(item.id) || !isShort(item.label)) return null
    given.push({ id: item.id, label: item.label })
  }

  const labels = apart(given.map((item) => item.label))
  return new Promise((resolve) => {
    Menu.buildFromTemplate([
      ...given.map((item, i) => ({ label: shown(labels[i]), click: () => resolve(item.id) })),
      ...(given.length ? [{ type: 'separator' as const }] : []),
      { label: shown(label), click: () => { if (present()) clipboard.writeText(text); resolve(null) } },
      // Closing can be told before the click that closed it.
    ]).popup({ window: win, callback: () => { setTimeout(() => resolve(null), 0) } })
  })
}
