import { app } from 'electron'
import type { Snapshot, ViewEntry } from './browser-view-manager'

export interface TabMetrics {
  paneId: string
  kind: string
  memoryKB: number
  cpuPercent: number
  state: 'active' | 'background' | 'discarded'
}

const DEFAULTS = {
  memoryLimitMB: 512,
}

export function checkMemoryLimit(views: Map<string, ViewEntry>, backgroundOldestFirst: () => ViewEntry[], discard: (paneId: string) => void): void {
  const metrics = app.getAppMetrics()
  let totalViewMemoryKB = 0

  for (const entry of views.values()) {
    if (entry.view.webContents.isDestroyed()) continue
    const pid = entry.view.webContents.getOSProcessId()
    const metric = metrics.find((m) => m.pid === pid)
    if (metric?.memory) {
      totalViewMemoryKB += metric.memory.workingSetSize ?? 0
    }
  }

  const totalMB = totalViewMemoryKB / 1024
  if (totalMB > DEFAULTS.memoryLimitMB) {
    // Discard oldest background view
    const oldest = backgroundOldestFirst().find((e) => !e.pageWindows.hasPopup())
    if (oldest) discard(oldest.paneId)
  }
}

export function getMetrics(views: Map<string, ViewEntry>, snapshots: Map<string, Snapshot>): TabMetrics[] {
  const appMetrics = app.getAppMetrics()
  const result: TabMetrics[] = []

  for (const entry of views.values()) {
    if (entry.view.webContents.isDestroyed()) continue
    const pid = entry.view.webContents.getOSProcessId()
    const metric = appMetrics.find((m) => m.pid === pid)
    result.push({
      paneId: entry.paneId,
      kind: 'browser',
      memoryKB: metric?.memory?.workingSetSize ?? 0,
      cpuPercent: metric?.cpu?.percentCPUUsage ?? 0,
      state: entry.state,
    })
  }

  // Add discarded snapshots
  for (const snapshot of snapshots.values()) {
    result.push({
      paneId: snapshot.paneId,
      kind: 'browser',
      memoryKB: 0,
      cpuPercent: 0,
      state: 'discarded',
    })
  }

  return result
}
