// Where a picked element goes. Native, because the page's WebContentsView paints over anything the App page draws.
import { Menu, clipboard, type BrowserWindow } from 'electron'

const MAX_TARGETS = 30
const MAX_COPY = 4000

const isShort = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200
// A single & marks a shortcut letter, and is not drawn.
const shown = (label: string): string => label.replace(/&/g, '&&')

/** The chosen id; null when the menu was closed, "copy" was chosen (the text is copied here), or an argument is not as it should be. */
export async function choosePickTarget(win: BrowserWindow, targets: unknown, copy: unknown): Promise<string | null> {
  if (!Array.isArray(targets) || targets.length > MAX_TARGETS) return null
  const { label, text } = (copy ?? {}) as Record<string, unknown>
  if (!isShort(label) || typeof text !== 'string' || text.length > MAX_COPY) return null
  const given: { id: string; label: string }[] = []
  for (const target of targets) {
    const item = (target ?? {}) as Record<string, unknown>
    if (!isShort(item.id) || !isShort(item.label)) return null
    given.push({ id: item.id, label: item.label })
  }

  return new Promise((resolve) => {
    Menu.buildFromTemplate([
      ...given.map((item) => ({ label: shown(item.label), click: () => resolve(item.id) })),
      ...(given.length ? [{ type: 'separator' as const }] : []),
      { label: shown(label), click: () => { clipboard.writeText(text); resolve(null) } },
      // Closing can be told before the click that closed it.
    ]).popup({ window: win, callback: () => { setTimeout(() => resolve(null), 0) } })
  })
}
