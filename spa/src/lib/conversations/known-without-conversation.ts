import type { TmuxSessionContent } from '../../types/tab'

/** Is it certain that a terminal pane has no conversation to type into? What is not read yet is not certain. */
export function knownWithoutConversation(content: TmuxSessionContent, liveAgentType: string | undefined, daemonCapabilities: readonly string[] | null | undefined): boolean {
  if (!liveAgentType && content.rebuild?.agentExited) return true
  const agent = liveAgentType || content.rebuild?.agent?.type
  if (agent && agent !== 'cc') return true
  return !!daemonCapabilities && !daemonCapabilities.includes('conversations.v1')
}
