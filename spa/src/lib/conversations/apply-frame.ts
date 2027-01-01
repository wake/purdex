// spa/src/lib/conversations/apply-frame.ts — what one frame of the conversation stream does to the held document.
import {
  applyApprovalOp, applyApprovals, applyCapabilities, applyChanges, applyHeader, applySnapshot, applyStages, staleStages, type ConversationDoc,
} from './model'
import type { Frame } from './types'

export function applyFrame(d: ConversationDoc, frame: Frame): ConversationDoc {
  switch (frame.type) {
    case 'conversation.snapshot':
      return { ...applySnapshot(d, (frame as Extract<Frame, { type: 'conversation.snapshot' }>).value), stagesKnown: true }
    case 'conversation.changes':
      return applyChanges(d, (frame as Extract<Frame, { type: 'conversation.changes' }>).value)
    case 'conversation.header': {
      const v = (frame as Extract<Frame, { type: 'conversation.header' }>).value
      return applyHeader(d, v.header, v.cursor)
    }
    case 'conversation.capabilities':
      return applyCapabilities(d, (frame as Extract<Frame, { type: 'conversation.capabilities' }>).value.capabilities)
    case 'conversation.stages': {
      const v = (frame as Extract<Frame, { type: 'conversation.stages' }>).value
      return applyStages(d, v.stages ?? [], v.full === true && Array.isArray(v.stages)) // no list is no changes, never 「nothing left」
    }
    case 'approvals.snapshot':
      return applyApprovals(d, (frame as Extract<Frame, { type: 'approvals.snapshot' }>).value.approvals ?? [])
    case 'approval': {
      const v = (frame as Extract<Frame, { type: 'approval' }>).value
      return applyApprovalOp(d, v.op, v.approval)
    }
    case 'conversation.reset': // announces a snapshot that follows: until it is here the held stages are not current
      return staleStages(d)
    default: // a later version's
      return d
  }
}
