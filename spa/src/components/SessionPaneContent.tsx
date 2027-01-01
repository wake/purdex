import { useEffect, useMemo, useRef, useState } from 'react'
import TerminalView from './TerminalView'
import { TerminatedPane } from './TerminatedPane'
import { MissingHostPane } from './MissingHostPane'
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { fetchWsTicket } from '../lib/host-api'
import { useHostStore } from '../stores/useHostStore'
import { useI18nStore } from '../stores/useI18nStore'
import { selectSessionView, sessionBinding, useSessionViewStore } from '../stores/useSessionViewStore'
import { useAttachStall } from '../hooks/useAttachStall'
import { useConversationOfPane } from '../hooks/useConversationOfPane'
import { useSendQueueDriver } from '../hooks/useSendQueueDriver'
import { coveredFrom } from '../lib/conversations/send-queue-lost'
import { shownHeaderQueue } from '../hooks/usePending'
import { bindAdapter } from '../lib/conversations/deck-adapter'
import { draftKey } from '../lib/conversations/draft-memory'
import { paneSendTarget, terminalAdapter } from '../lib/conversations/terminal-adapter'
import { terminalWaitingAsk, useHeldAsk, withTerminalAsk } from '../lib/conversations/terminal-ask'
import { useConversationViewGate } from '../hooks/useConversationViewGate'
import { useLaunchPlanCandidate } from '../hooks/useLaunchPlanCandidate'
import { ChatPane } from './deck/ChatPane'
import { AskStrip } from './dock/AskStrip'
import { QuestionDock } from './dock/QuestionDock'
import { openAsks } from '../lib/conversations/asks'
import { DeckPane } from './deck/DeckPane'
import { useSessionSeat } from '../hooks/useSessionSeat'
import { compositeKey } from '../lib/composite-key'
import { knownWithoutConversation } from '../lib/conversations/known-without-conversation'
import { useNoPaneComposer } from '../lib/conversations/pane-composer'
import { useAgentStore } from '../stores/useAgentStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { LaunchPanel } from './LaunchPanel'
import { WatchLaunchPanel } from './watch/WatchLaunchPanel'
import { WATCH_GUARDIAN_TAB_ID } from '../lib/watch/ids'
import { LaunchPlanError } from './LaunchPlanError'
import { useLaunchPlan, useLaunchPlanInstance } from '../hooks/useLaunchPlan'
import { useSessionStore } from '../stores/useSessionStore'
import { QuickReplies } from './deck/QuickReplies'
import { SessionInput } from './deck/SessionInput'
import { SessionStatusRow } from './deck/SessionStatusRow'
import { SessionPanelSplit } from './deck/SessionPanelSplit'
import { ConversationHostContext } from './deck/conversation-host'
import { conversationBinding, StaleFilesPanel, useCloseStaleFilesPanel, usePanel } from '../lib/conversations/panel-memory'
import type { DeckFooterContext } from './deck/footer-context'
import { retireStaleSessions } from '../lib/conversations/pane-release'
import { findPane } from '../lib/pane-tree'
import { probeSessionCwd } from '../lib/rebuild/cwd-probe'
import { probeSessionProvenance } from '../lib/rebuild/provenance-probe'
import type { PaneRendererProps } from '../lib/module-registry'


export function SessionPaneContent({ pane, isActive, isFocusTarget = false }: PaneRendererProps) {
  const content = pane.content
  const sessionCode = content.kind === 'tmux-session' ? content.sessionCode : ''
  const hostId = content.kind === 'tmux-session' ? content.hostId : ''
  const tmuxInstance = content.kind === 'tmux-session' ? content.tmuxInstance : ''
  const terminated = content.kind === 'tmux-session' ? content.terminated : undefined
  // Who the agent of this pane is, when it is a persona (name pool v2 spec §9.4): its face and name head the deck's speech.
  const seat = useSessionSeat(hostId, sessionCode, tmuxInstance)

  const wsBase = useHostStore((s) => s.getWsBase(hostId))
  // A reference this device cannot resolve (host ownership spec §3.2) is kept
  // verbatim and rendered as missing. It must be checked before anything that
  // reaches the network: `getWsBase` falls back to the active host for an
  // unknown id, so attaching would open a terminal on the WRONG host.
  // `Object.hasOwn`, not a lookup: `toString` / `__proto__` & co. are not hosts.
  const hostKnown = useHostStore((s) => hostId !== '' && Object.hasOwn(s.hosts, hostId))

  // Second of the two cwd-probe triggers (spec §4.4): a pane opened after the
  // session list has settled gets no further `sessions` broadcast, so it would
  // otherwise never learn its own directory. Once per binding — the probe
  // itself deduplicates against the sessions-branch sweep.
  //
  // Gated on the same attach gate as the terminal WS (spec §4.6.2). The other
  // trigger fires from inside the reconciliation that opens the gate, so only
  // this one can run against a connection that has not yet proved which
  // generation owns the pane's code. Subscribed rather than merely read, so
  // the probe fires when the gate opens under an already-mounted pane.
  const attachGateOpen = useHostStore((s) => (hostId ? s.runtime[hostId]?.attachReady === true : true))
  useEffect(() => {
    if (terminated) return
    if (!hostKnown) return
    if (!attachGateOpen) return
    probeSessionCwd(hostId, sessionCode, tmuxInstance)
    // The third provenance trigger (spec §5.4), under the same gate and the
    // same binding: a pane opened after the list settled gets no sweep, and a
    // session whose agent is silent sends no hook, so without this one nothing
    // would ever ask on its behalf. The probe itself decides whether this
    // binding still wants an answer.
    probeSessionProvenance(hostId, sessionCode, tmuxInstance)
  }, [hostId, sessionCode, tmuxInstance, terminated, hostKnown, attachGateOpen])

  // #1474: a reachable host whose session list never arrives keeps the gate
  // shut, and the terminal would say "connecting..." forever. Called before the
  // early returns below (rules of hooks); the message only shows while the
  // terminal is not yet attached, which is the only time its overlay is up.
  const t = useI18nStore((s) => s.t)
  const attachStalled = useAttachStall(hostKnown ? hostId : '')

  // Look up tabId from store (pane renderers don't receive tabId as a prop)
  const tabId = useTabStore((s) => {
    for (const id of Object.keys(s.tabs)) {
      if (findPane(s.tabs[id].layout, pane.id)) return id
    }
    return ''
  })

  // The guardian tab is a stock session tab; only its launch / rebuild slots differ (watcher area plan T-a3.5): no rebuild
  // (the daemon restarts the watcher), and the watcher's own launch panel where the stock one would start another agent.
  const isGuardian = tabId === WATCH_GUARDIAN_TAB_ID

  // Link-source workspace for terminal link openers (PR-5): use the workspace
  // that owns this tab, not active workspace. `undefined` for standalone tabs.
  const workspaceId = useWorkspaceStore((s) =>
    tabId ? s.findWorkspaceByTab(tabId)?.id : undefined,
  ) ?? undefined

  // Which view this device shows for the pane (U3 plan D1). Read before the early returns (rules of hooks).
  const view = useSessionViewStore(selectSessionView(tabId, pane.id, sessionBinding(hostId, sessionCode)))

  // The pane holds its conversation's stream in every view (plan D4: the terminal view needs the approvals too), as long
  // as it is a live Claude Code session on a host that serves conversations. Before the early returns (rules of hooks).
  const gate = useConversationViewGate(pane.content)
  const conversation = useConversationOfPane(pane.content, gate.ok)

  // The no-agent launch panel (spec 2026-10-12 §3). Whether the daemon is worth asking is decided HERE, once, for every view: a
  // live session whose conversation would be `off` (no Claude Code to read, or a host that does not serve conversations), on a
  // host that serves `session.launch.v1`. The read is made in the terminal view too, so the status bar already has an answer
  // (it enables deck / chat only on a ready plan with no agent running). Other reasons keep today's views.
  const launchRule = useLaunchPlanCandidate(pane.content, gate)
  const sessionKey = useSessionStore((s) => {
    const x = (Object.hasOwn(s.sessions, hostId) ? s.sessions[hostId] : undefined)?.find((c) => c.code === sessionCode)
    return x ? [x.tmux_instance, x.cwd, x.current_command, x.branch].join('\0') : ''
  })
  const sessionBranch = useSessionStore((s) => (Object.hasOwn(s.sessions, hostId) ? s.sessions[hostId] : undefined)?.find((c) => c.code === sessionCode)?.branch)
  const planCandidate = content.kind === 'tmux-session' && !terminated && hostKnown
    && conversation.state === 'off' && launchRule
  const planInstance = useLaunchPlanInstance(hostId, sessionCode, tmuxInstance)
  const launchPlan = useLaunchPlan(planCandidate, hostId, sessionCode, sessionKey, planInstance)
  // Not asked yet (the effect has not run) reads as loading. In deck / chat the pane never falls through to DeckPane /
  // ChatPane while the plan is unknown (no flash of "no_session" / an empty chat); a plan that says an agent is running
  // (it started after the user got here) is the one answer that leaves today's views.
  const planStatus = launchPlan.entry?.status ?? 'loading'
  const planAgentRunning = planStatus === 'ready' && launchPlan.entry?.plan?.agentRunning === true
  const showLaunchView = planCandidate && (view === 'deck' || view === 'chat') && !planAgentRunning
  const launchReady = planStatus === 'ready' ? launchPlan.entry?.plan ?? null : null
  // Text sent here from outside (a picked element) is told at once when this pane has no input for it.
  const liveAgentType = useAgentStore((s) => s.agentTypes[compositeKey(hostId, sessionCode)])
  const daemonCapabilities = useNexHostStore((s) => s.byHost[hostId]?.daemonCapabilities)
  useNoPaneComposer(pane.id, content.kind === 'tmux-session' && (
    terminated !== undefined || !hostKnown || view === 'terminal' || conversation.state === 'unreadable'
    || knownWithoutConversation(content, liveAgentType, daemonCapabilities) || (showLaunchView && planStatus !== 'loading')
  ))
  // The pane now reads another conversation (/clear, relay, rebuild): what it kept for the old one will not be read again
  // (#2457). Importing the module also installs the release of a pane that leaves the tab world.
  const readSession = conversation.state === 'ready' ? conversation.sessionId : ''
  useEffect(() => { retireStaleSessions(pane.id, hostId, readSession) }, [pane.id, hostId, readSession])
  // The send queue is driven from here, which stays mounted under every view (the terminal's too): a message Claude Code queued is matched with its line
  // and an echo is matched whatever the reader is looking at.
  const readyDoc = conversation.state === 'ready' ? conversation.entry?.doc : undefined
  const readyItems = useMemo(() => (readyDoc ? readyDoc.turns.flatMap((turn) => turn.items) : []), [readyDoc])
  // The terminal adapter of this pane's input, bound to its key BEFORE any queue access (the queue takes its port from the bound adapter): a
  // message is typed by the daemon at the pane's live target (code + tmux generation), read at each send.
  const paneId = pane.id
  const sendAdapter = useMemo(
    () => terminalAdapter(hostId, readSession, sessionCode, () => paneSendTarget(paneId, hostId, sessionCode)),
    [paneId, hostId, readSession, sessionCode],
  )
  if (readSession && sessionCode) bindAdapter(draftKey(paneId, hostId, readSession), sendAdapter)
  const loadedFrom = useMemo(() => (readyDoc ? coveredFrom(readyDoc.turns, readyDoc.hasMoreBefore, readyDoc.detached) : Infinity), [readyDoc])
  useSendQueueDriver(pane.id, hostId, readSession, readyItems, shownHeaderQueue(readyDoc?.header?.queued, readyDoc?.header?.status), readyDoc?.stages, {
    rawRows: readyDoc?.header?.queued, queueCut: readyDoc?.header?.queue_cut === true, coveredFrom: loadedFrom,
    live: conversation.state === 'ready' && conversation.entry?.status === 'live' && readyDoc?.stagesKnown === true,
    // a kept-alive pane that is hidden is not watched: a remembered send now waits, and holds nothing back
    linked: isActive && conversation.state === 'ready' && conversation.entry?.status === 'live',
  })
  const waitingAsk = useHeldAsk(readyDoc ? terminalWaitingAsk(readyDoc) : null)
  const switchToTerminal = () => useSessionViewStore.getState().setView(tabId, pane.id, sessionBinding(hostId, sessionCode), 'terminal')

  // The terminal layer's own panel (#4118). When it closes, the keyboard goes back to the terminal: if focus is nowhere (the ✕ it
  // sat on is gone) or still inside this pane (the overlay hands it back to the button that opened it).
  const showTerminal = view === 'terminal'
  const terminalBinding = conversationBinding(hostId, readSession)
  const stalePanel = useCloseStaleFilesPanel(pane.id, terminalBinding, hostId, sessionCode, tmuxInstance)
  const panelOpen = usePanel(pane.id, terminalBinding) !== undefined && showTerminal
  const rootRef = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)
  const [refocus, setRefocus] = useState(0)
  useEffect(() => {
    if (wasOpen.current && !panelOpen) {
      const at = document.activeElement
      if (!at || at === document.body || rootRef.current?.contains(at)) setRefocus((n) => n + 1) // eslint-disable-line react-hooks/set-state-in-effect -- a signal to the terminal after the DOM settled
    }
    wasOpen.current = panelOpen
  }, [panelOpen])

  // The footer of the deck AND the chat, top to bottom: [dock cards (U3-4 stacks them here)] → quick replies → input → status row.
  const drawFooter = (ctx: DeckFooterContext) => (
    // With a question card open the footer is capped, and the card's content gives way (it scrolls): the card gets about 45% of the column
    // (9.5rem is the room of the input and the status row under it), and 3rem always stays for the conversation.
    <div data-testid="session-footer" className="flex flex-col has-[[data-question-dock]]:max-h-[min(calc(100%_-_3rem),calc(45%_+_9.5rem))]">
      <QuestionDock ctx={ctx} />
      <div className="shrink-0">
        <QuickReplies paneKey={ctx.paneKey} hostId={ctx.hostId} sessionId={ctx.sessionId} capabilities={ctx.capabilities} asking={ctx.asking} />
        <SessionInput {...ctx} onSwitchToTerminal={switchToTerminal} sessionCode={sessionCode} pendingInStream active={isActive} />
        <SessionStatusRow sessionCode={sessionCode} tmuxInstance={tmuxInstance} cwd={content.kind === 'tmux-session' ? content.rebuild?.cwd : undefined} ctx={ctx} />
      </div>
    </div>
  )

  const footer = (ctx: DeckFooterContext) => drawFooter(withTerminalAsk(ctx, waitingAsk))

  if (content.kind === 'tmux-session' && content.terminated) {
    if (isGuardian) return <WatchLaunchPanel title={t('watch.launch.not_running')} />
    return <TerminatedPane content={content} tabId={tabId} paneId={pane.id} />
  }

  if (content.kind !== 'tmux-session') return null

  if (!hostKnown) return <MissingHostPane hostId={hostId} />

  // The swap (D2): the terminal stays mounted whatever the view, so its WebSocket, scrollback and size survive a trip to
  // the deck or the chat. Hidden with `visibility` (not `display:none`: the fit observer skips zero-size boxes) and
  // `inert` (no focus, no clicks, not read out). `visible` goes false with it, so the view stops asking to be refit or
  // focused; coming back flips it to true and the terminal refits and takes focus as on any activation.
  return (
    <StaleFilesPanel.Provider value={stalePanel}>
    <div ref={rootRef} className="relative h-full w-full">
      <div
        data-testid="session-terminal-layer"
        className="absolute inset-0"
        style={showTerminal ? undefined : { visibility: 'hidden' }}
        inert={!showTerminal}
      >
        <ConversationHostContext.Provider value={hostId}>
        <SessionPanelSplit
          paneKey={pane.id}
          binding={terminalBinding}
          turns={readyDoc?.turns ?? []}
          active={isActive && isFocusTarget && showTerminal}
          visible={isActive && showTerminal}
          shown={showTerminal}
          status={readyDoc?.header?.status ?? 'unknown'}
          capabilities={readyDoc?.capabilities ?? undefined}
        >
          <div className="relative min-h-0 flex-1">
            <AskStrip open={showTerminal && readyDoc !== undefined && openAsks(readyDoc.approvals).length > 0} />
            <TerminalView
              key={pane.id}
              wsUrl={`${wsBase}/ws/terminal/${encodeURIComponent(sessionCode)}`}
              visible={isActive && showTerminal}
              isFocusTarget={isFocusTarget && showTerminal}
              refocus={refocus}
              hostId={hostId}
              sessionCode={sessionCode}
              workspaceId={workspaceId}
              getTicket={() => fetchWsTicket(hostId)}
              connectingMessage={attachStalled ? t('session.attach_stalled') : undefined}
            />
          </div>
        </SessionPanelSplit>
        </ConversationHostContext.Provider>
      </div>
      {showLaunchView && (
        <div data-testid="session-view-launch" className="absolute inset-0 bg-surface-primary">
          {isGuardian && <WatchLaunchPanel title={t('watch.launch.not_running')} />}
          {!isGuardian && launchReady && (
            <LaunchPanel
              hostId={hostId}
              sessionCode={sessionCode}
              tmuxInstance={tmuxInstance}
              branch={sessionBranch}
              plan={launchReady}
              onRefresh={launchPlan.refresh}
              onSwitchToTerminal={switchToTerminal}
            />
          )}
          {!isGuardian && planStatus === 'error' && <LaunchPlanError onRefresh={launchPlan.refresh} onSwitchToTerminal={switchToTerminal} />}
        </div>
      )}
      {!showLaunchView && view === 'deck' && (
        <DeckPane
          paneId={pane.id}
          conversation={conversation}
          isActive={isActive}
          isFocusTarget={isFocusTarget}
          onSwitchToTerminal={switchToTerminal}
          footer={footer}
          seat={seat}
        />
      )}
      {!showLaunchView && view === 'chat' && (
        <ChatPane
          paneId={pane.id}
          conversation={conversation}
          title={content.cachedName}
          isActive={isActive}
          isFocusTarget={isFocusTarget}
          onSwitchToTerminal={switchToTerminal}
          footer={footer}
        />
      )}
    </div>
    </StaleFilesPanel.Provider>
  )
}
