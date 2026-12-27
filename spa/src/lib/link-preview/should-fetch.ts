// The one place that decides whether the App asks the main process to fetch a page for its preview; change the default or add conditions here only.
import { useUISettingsStore } from '../../stores/useUISettingsStore'

export function shouldFetchLinkPreview(url: string): boolean {
  if (useUISettingsStore.getState().linkHoverPreview === false) return false
  return /^https?:\/\//i.test(url)
}
