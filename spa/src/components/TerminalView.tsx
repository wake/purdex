import { useEffect, useState, useRef, useCallback, useMemo } from 'react'
import { UploadSimple, Spinner } from '@phosphor-icons/react'
import { useTerminal } from '../hooks/useTerminal'
import { useTerminalWs } from '../hooks/useTerminalWs'
import { useHostConnection } from '../hooks/useHostConnection'
import { useActivationFocus } from '../hooks/useActivationFocus'
import { useAgentStore } from '../stores/useAgentStore'
import { useUploadStore } from '../stores/useUploadStore'
import { useI18nStore } from '../stores/useI18nStore'
import { compositeKey } from '../lib/composite-key'
import { agentUpload } from '../lib/host-api'
import '@xterm/xterm/css/xterm.css'

interface Props {
  wsUrl: string
  visible?: boolean
  /** The pane is its tab's focus target (`PaneRendererProps.isFocusTarget`); absent reads as false. */
  isFocusTarget?: boolean
  /** Bumped by the host when the keyboard should come back to the terminal (a side panel closed); applies only while `visible`. */
  refocus?: number
  connectingMessage?: string
  hostId?: string
  sessionCode?: string
  workspaceId?: string
  getTicket?: () => Promise<string>
}

export default function TerminalView({ wsUrl, visible = true, isFocusTarget = false, refocus = 0, connectingMessage, hostId, sessionCode, workspaceId, getTicket }: Props) {
  const setOscTitle = useAgentStore((s) => s.setOscTitle)
  const handleTitle = useCallback((title: string) => {
    if (hostId && sessionCode) setOscTitle(hostId, sessionCode, title)
  }, [hostId, sessionCode, setOscTitle])

  const linkContext = useMemo(() => ({ hostId, sessionCode, workspaceId }), [hostId, sessionCode, workspaceId])
  const { termRef, fitAddonRef, containerRef } = useTerminal({ linkContext, onTitle: handleTitle, active: visible })
  const [ready, setReady] = useState(false)
  const [disconnected, setDisconnected] = useState(false)
  const prevVisible = useRef(visible)

  const handleReady = useCallback(() => { setReady(true) }, [])
  const handleDisconnect = useCallback(() => { setDisconnected(true) }, [])
  const handleReconnect = useCallback(() => { setDisconnected(false) }, [])

  const connRef = useTerminalWs({
    wsUrl,
    termRef,
    fitAddonRef,
    containerRef,
    hostId,
    sessionCode,
    active: visible,
    isFocusTarget,
    onReady: handleReady,
    onDisconnect: handleDisconnect,
    onReconnect: handleReconnect,
    getTicket,
  })

  // Manual reconnect — retrying resets when SM fast-retry cycle completes,
  // or when hostStatus changes (fallback: retryAtStatus !== hostStatus).
  const { manualRetry, status: hostStatus } = useHostConnection(hostId ?? '')
  const [retryAtStatus, setRetryAtStatus] = useState<string | null>(null)
  const retrying = retryAtStatus !== null && retryAtStatus === hostStatus
  const handleRetry = useCallback(() => {
    setRetryAtStatus(hostStatus)
    Promise.resolve(manualRetry()).finally(() => setRetryAtStatus(null))
  }, [hostStatus, manualRetry])

  // Drag-drop state
  const [isDragging, setIsDragging] = useState(false)
  const dragCounter = useRef(0)
  const ck = hostId && sessionCode ? compositeKey(hostId, sessionCode) : undefined
  const agentStatus = useAgentStore((s) => ck ? s.statuses[ck] : undefined)
  const agentActive = agentStatus != null
  const t = useI18nStore((s) => s.t)

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    if (!agentActive) return
    dragCounter.current++
    if (dragCounter.current === 1) setIsDragging(true)
  }, [agentActive])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    dragCounter.current--
    if (dragCounter.current <= 0) {
      dragCounter.current = 0
      setIsDragging(false)
    }
  }, [])

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    dragCounter.current = 0
    if (!agentActive || !hostId || !sessionCode) return

    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return

    const { startUpload, fileCompleted, fileFailed, nextFile } = useUploadStore.getState()
    startUpload(hostId, sessionCode, files.length, files[0].name) // overwrites any previous done/error state

    for (let i = 0; i < files.length; i++) {
      if (i > 0) nextFile(hostId, sessionCode, files[i].name)
      try {
        await agentUpload(hostId, files[i], sessionCode)
        fileCompleted(hostId, sessionCode)
      } catch (err) {
        fileFailed(hostId, sessionCode, files[i].name, err)
      }
    }
  }, [agentActive, hostId, sessionCode])

  // Reset state on wsUrl change. React guarantees effects fire in declaration
  // order, so useTerminal (mount) → useTerminalWs (connect) → this reset.
  // Sync setState is intentional: the effect acts as a state-reset synchronizer
  // when the wsUrl prop changes, ensuring stale ready/disconnected state from
  // the previous connection doesn't leak into the new one.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReady(false)
    setDisconnected(false)
  }, [wsUrl])

  // Refit when becoming visible after being hidden (keep-alive). Focus is not
  // part of this: it follows the activation rule below.
  // TabContent hides an inactive tab in place (`visibility: hidden` + `inert`,
  // same absolute inset-0 box), so the terminal kept its layout the whole
  // time (useTerminal's ResizeObserver keeps fitting it) and no overlay or
  // delay is needed; this refit is only a safety net.
  // Force ready=true to suppress any lingering connecting overlay —
  // the terminal was alive and connected the whole time.
  useEffect(() => {
    if (visible && !prevVisible.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync reset for keep-alive tab re-show
      setReady(true)
      requestAnimationFrame(() => {
        fitAddonRef.current?.fit()
        const term = termRef.current
        const conn = connRef.current
        if (term && conn) conn.resize(term.cols, term.rows)
      })
    }
    prevVisible.current = visible
  }, [visible, termRef, fitAddonRef, connRef])

  // Spec §8.2: focus only at activation (shown again, or mounted visible) and
  // only as the tab's focus target. Declared after the refit effect, so its
  // frame runs after the fit. reveal() in useTerminalWs is the other
  // first-mount path, under the same gate; a second focus() is harmless.
  useActivationFocus(visible, isFocusTarget, () => termRef.current?.focus(), { raf: true })

  const lastRefocus = useRef(refocus)
  useEffect(() => {
    if (refocus !== lastRefocus.current && visible) termRef.current?.focus()
    lastRefocus.current = refocus
  }, [refocus, visible, termRef])

  const showOverlay = !ready || disconnected

  return (
    <div
      className="w-full h-full relative bg-terminal-bg"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div ref={containerRef} className="w-full h-full" />
      <div
        data-testid="terminal-overlay"
        className={`absolute inset-0 flex flex-col items-center justify-center ${disconnected ? '' : 'pointer-events-none'}`}
        style={{
          background: disconnected ? 'color-mix(in srgb, var(--terminal-bg) 50%, transparent)' : 'var(--terminal-bg)',
          opacity: showOverlay ? 1 : 0,
          transition: 'opacity 0.3s ease-out',
        }}
      >
        <span className="text-text-muted text-sm" style={{ animation: 'breathing 2s ease-in-out infinite' }}>
          {disconnected ? 'reconnecting...' : (connectingMessage || 'connecting...')}
        </span>
        {disconnected && (
          <button
            data-testid="reconnect-btn"
            className="mt-4 px-4 py-2 rounded bg-zinc-700 hover:bg-zinc-600 text-sm text-text-secondary cursor-pointer disabled:opacity-50"
            onClick={handleRetry}
            disabled={retrying}
          >
            {retrying ? <Spinner size={16} className="animate-spin" /> : t('connection.reconnect')}
          </button>
        )}
        <style>{`@keyframes breathing { 0%, 100% { opacity: 0.3; } 50% { opacity: 1; } }`}</style>
      </div>
      {isDragging && (
        <div
          data-testid="drop-overlay"
          className="absolute inset-0 flex flex-col items-center justify-center gap-2 pointer-events-none z-20"
          style={{ background: 'rgba(0, 0, 0, 0.6)' }}
        >
          <UploadSimple size={32} className="text-text-secondary" />
          <span className="text-text-secondary text-sm">{t('upload.drop_files')}</span>
        </div>
      )}
    </div>
  )
}
