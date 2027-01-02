// spa/src/lib/conversations/send-queue-types.ts — what one message of the send queue is. Moved out of send-queue.ts, which re-exports it.
import type { SendOutcome } from './send'
import type { Attachment } from './attachment-memory'
import type { Reset } from './send-refusal'
import type { Rush } from './send-now-intent'

/** What the box held when the message was sent: the draft as typed (`[Image #N]` placeholders and all) and its chips (previews still alive). */
export interface HeldDraft {
  draft: string
  chips: readonly Attachment[]
}

/** The daemon's word on where the entry's message is (message stages): the stage of its newest id that has one (L1). */
export interface StageMark {
  stage: string
  at: number
  reason?: string
  mode?: 'fill' | 'keys'
  entered_at?: number
  queue_at?: number
  item_id?: string
}

export type EntryState = 'undo' | 'sending' | 'sent' | 'maybe' | 'failed' | 'superseded'

export interface QueueEntry {
  /** The entry's identity (its first client_msg_id). */
  id: string
  /** Every client_msg_id this entry used, oldest first (a busy retry takes a new one); the last is the one in use. An echo carrying any of them settles it. */
  ids: string[]
  text: string
  state: EntryState
  createdAt: number
  undoUntil: number
  /** When the latest submit started (the text-match window is around it). */
  startedAt: number
  /** When the latest submit got its answer. */
  settledAt?: number
  outcome?: SendOutcome
  /** The box as it was when this was queued, kept while the message can still come back (the send buffer, in flight): what a recall puts back. Let go when the daemon takes the message or it is dropped. */
  held?: HeldDraft
  /** The person pressed to send it again: the daemon refuses it when the pane shows another conversation by now. */
  resent?: true
  /** Sent as 「重置後送出」: a busy retry keeps it; 「再試一次」 makes an entry without it. */
  reset?: Reset
  /** The id of the message that replaced this one after a manual resend (the old entry is kept for the audit trail). */
  supersededBy?: string
  /** Busy retries used. */
  busyRetries?: number
  /** `handed`: how the daemon put it in (`keys` = no mod confirmed it). */
  mode?: 'fill' | 'keys'
  /** When the daemon handed it over. */
  handedAt?: number
  /** Claude Code's own queue line (header.queued) renders the row this entry CLAIMED right now: the entry is hidden, the row stands for it. */
  matched?: boolean
  /** The `at` of the header row this entry claimed, kept after the row is gone (the order Claude Code reads its queue in). Unset = never claimed, or dropped because `queue_at` names another row. */
  claimAt?: number
  /** The text of the row it claimed (a long message's row is cut, so it is not the entry's `text`). */
  claimText?: string
  /** Set while the daemon reports stages for this message (`conversations.stages.v1`); absent = today's matching. The entry is then THE bubble: a row it claimed is covered, not the entry. */
  stage?: StageMark
  /**
   * The daemon's ledger lost the stage of a message it had entered (`from` = its `entered_at`, host clock): `stage` is then the App's own verdict.
   * `at`: when the App found the loss, or the link last came back (its clock); `sawQueued`: the message was, or may have been, seen on the queue.
   */
  lost?: { from: number; at: number; sawQueued: boolean }
  /** A refused one that was sent again: `superseded` no longer tells that it never reached Claude Code. */
  unsent?: boolean
  /** Set on the view while the host reports stages: before the daemon's first stage the entry is 「在本機」 (still on this device). */
  stagesHost?: boolean
  /** A remembered 「強制送出」 (send-now-intent.ts). */
  rush?: Rush
}

/** A row of Claude Code's own queue line, identified by (text, at). */
export interface HeaderRow { text: string; at: number }
