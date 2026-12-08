import { useEffect, useRef } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { connectTerminal } from '../lib/ws'
import { useHostStore } from '../stores/useHostStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useAgentStore } from '../stores/useAgentStore'
import { compositeKey } from '../lib/composite-key'
import { canAttachTerminal } from '../lib/rebuild/attach-gate'

interface UseTerminalWsOpts {
  wsUrl: string
  termRef: React.RefObject<Terminal | null>
  fitAddonRef: React.RefObject<FitAddon | null>
  containerRef: React.RefObject<HTMLDivElement | null>
  hostId?: string
  /** With hostId, names the session whose agent type decides what Shift+Enter sends. */
  sessionCode?: string
  /**
   * The pane's tab is on screen, and the pane is its tab's focus target (shell cleanup spec §8.2). reveal() is a
   * first-mount activation path, so it focuses the terminal only when both hold at reveal time. Read through refs,
   * like the callbacks; an absent value reads as false.
   */
  active?: boolean
  isFocusTarget?: boolean
  onReady: () => void
  onDisconnect: () => void
  onReconnect: () => void
  getTicket?: () => Promise<string>
}

/**
 * Whether a terminal on `hostId` may open a socket again (every attempt after
 * the first, and the re-check once a ticket arrives): the host is one this
 * device has (`Object.hasOwn` — a prototype member name is not a host), it is
 * connected, and its attach gate is open. The effect only runs while the host
 * exists, so this is the check for the window before a deletion re-renders.
 */
export function canReconnectTerminal(hostId: string): boolean {
  const state = useHostStore.getState()
  if (!Object.hasOwn(state.hosts, hostId)) return false // host deleted — stop reconnecting
  const runtime = state.runtime[hostId]
  if (runtime && runtime.status !== 'connected') return false
  return canAttachTerminal(hostId)
}

export function useTerminalWs({ wsUrl, termRef, fitAddonRef, containerRef, hostId, sessionCode, active = false, isFocusTarget = false, onReady, onDisconnect, onReconnect, getTicket }: UseTerminalWsOpts) {
  const connRef = useRef<ReturnType<typeof connectTerminal> | null>(null)
  const revealDelayRef = useRef(useUISettingsStore.getState().terminalRevealDelay)

  // Stabilize callbacks via refs so the WS effect only re-runs on wsUrl change
  const onReadyRef = useRef(onReady)
  const onDisconnectRef = useRef(onDisconnect)
  const onReconnectRef = useRef(onReconnect)
  const activeRef = useRef(active)
  const isFocusTargetRef = useRef(isFocusTarget)
  useEffect(() => {
    onReadyRef.current = onReady
    onDisconnectRef.current = onDisconnect
    onReconnectRef.current = onReconnect
    activeRef.current = active
    isFocusTargetRef.current = isFocusTarget
  })

  useEffect(() => {
    return useUISettingsStore.subscribe((s) => { revealDelayRef.current = s.terminalRevealDelay })
  }, [])

  // Attach gate (spec §4.6): no terminal socket for this host until its current
  // host-events connection has reconciled a `sessions` payload, so the pane can
  // never attach to a session code a tmux restart handed to a stranger.
  //
  // Sticky per wsUrl on purpose. The gate closes again on every host-events
  // reconnect; tearing an already-verified terminal down for that would flicker
  // every pane on a transient blip. Later attempts are re-gated live through
  // `canReconnect` below, which is the path that actually re-opens a socket.
  const gateOpen = useHostStore((s) => (hostId ? s.runtime[hostId]?.attachReady === true : true))
  const gateLatchRef = useRef({ wsUrl, allowed: false })
  if (gateLatchRef.current.wsUrl !== wsUrl) gateLatchRef.current = { wsUrl, allowed: false }
  if (gateOpen) gateLatchRef.current.allowed = true
  const attachAllowed = gateLatchRef.current.allowed
  // The host must be one this device has — `Object.hasOwn`, so a prototype
  // member name is not a host. Checked before the FIRST connect exactly as
  // `canReconnect` checks every later one: the ticket request and the socket
  // would otherwise go through `getDaemonBase`'s fallback to another daemon.
  const hostKnown = useHostStore((s) => (hostId ? Object.hasOwn(s.hosts, hostId) : true))

  useEffect(() => {
    const term = termRef.current
    const container = containerRef.current
    if (!term || !container) return
    if (!attachAllowed) return
    if (!hostKnown) return

    let revealed = false
    const reveal = () => {
      if (revealed) return
      revealed = true
      onReadyRef.current()
      // Spec §8.2: focus only an on-screen tab's focus target. Another pane of the tab, or a pane of a hidden tab,
      // that finishes connecting must not take focus from where the user is.
      if (activeRef.current && isFocusTargetRef.current) term.focus()
    }

    const canReconnect = hostId ? () => canReconnectTerminal(hostId) : undefined

    const conn = connectTerminal(
      wsUrl,
      (data) => {
        term.write(new Uint8Array(data))
        if (!revealed) setTimeout(reveal, revealDelayRef.current)
      },
      () => onDisconnectRef.current(),
      () => {
        // On reconnect, show terminal immediately (buffer already has content).
        // On initial connect, let reveal() handle it after first data + delay.
        onReconnectRef.current()
        if (revealed) onReadyRef.current()
        fitAddonRef.current?.fit()
        conn.resize(term.cols, term.rows)
      },
      canReconnect,
      getTicket,
    )
    connRef.current = conn

    const ta = container.querySelector('.xterm-helper-textarea')

    // --- Shift+Enter: send \n (line feed) instead of \r (carriage return) ---
    // Traditional terminals can't distinguish Shift+Enter from Enter (both
    // send \r). We intercept on the container in capture phase (before xterm.js
    // handles it on the textarea) and send \n directly, which agents accept as a
    // newline insertion (same as Ctrl+J).
    // Claude Code gets the \n as a bracketed paste instead: under tmux
    // `extended-keys always` a bare \n reaches it as the key Ctrl+J, and its
    // Ctrl+J newline keeps the space it owes after an [Image #N] chip, which
    // then lands before the first character of the new line. A pasted \n, like
    // a real Shift+Enter, does not. The agent type is read from the store at
    // the keypress, so a session that just started or ended CC is never a
    // render behind.
    // shortcut: the agent type is per tmux session, not per pane, so a shell or
    // editor pane beside a CC pane gets the pasted \n too (#4010); upgrade when
    // the daemon reports the active pane's agent.
    const inClaudeCode = () => !!hostId && !!sessionCode
      && useAgentStore.getState().agentTypes[compositeKey(hostId, sessionCode)] === 'cc'
    let shiftEnterHandled = false
    const handleShiftEnter = (ev: Event) => {
      const ke = ev as KeyboardEvent
      if (ke.key === 'Enter' && ke.shiftKey && !ke.ctrlKey && !ke.metaKey) {
        ke.stopPropagation()
        ke.preventDefault()
        shiftEnterHandled = true
        conn.send(inClaudeCode() ? '\x1b[200~\n\x1b[201~' : '\n')
      }
    }
    container.addEventListener('keydown', handleShiftEnter, true)

    // --- IME duplicate guard ---
    // On macOS, pressing Cmd during CJK composition triggers xterm.js
    // _finalizeComposition (first send), then compositionend fires and sends
    // again. Mouse clicks can also re-trigger from residual textarea content.
    // Track last composed text and suppress duplicates until next compositionstart.
    let lastComposedSent = ''
    const handleCompositionStart = () => { lastComposedSent = '' }
    ta?.addEventListener('compositionstart', handleCompositionStart)

    // Suppress \r leaked from xterm.js after our Shift+Enter handler
    const onDataDisp = term.onData((data) => {
      if (shiftEnterHandled && data === '\r') { shiftEnterHandled = false; return }
      shiftEnterHandled = false
      // Suppress IME composition duplicates (same non-escape multi-char data, fixes #21)
      const isComposed = data.length > 1 && data.charCodeAt(0) !== 0x1b
      if (isComposed && data === lastComposedSent) return
      if (isComposed) lastComposedSent = data
      else lastComposedSent = '' // reset on non-composed input (fixes #21)
      conn.send(data)
    })
    const onResizeDisp = term.onResize(({ cols, rows }) => conn.resize(cols, rows))

    return () => {
      onDataDisp.dispose()
      onResizeDisp.dispose()
      container.removeEventListener('keydown', handleShiftEnter, true)
      ta?.removeEventListener('compositionstart', handleCompositionStart)
      conn.close()
      connRef.current = null
    }
  // Other deps (containerRef, fitAddonRef, getTicket, hostId, sessionCode, termRef) are stable refs or
  // props captured once at mount; callbacks stabilized via refs above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsUrl, attachAllowed, hostKnown])

  return connRef
}
