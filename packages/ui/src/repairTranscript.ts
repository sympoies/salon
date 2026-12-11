import { isAgentProvider } from "@agent-console/shared/api";
import { agentProviderLabel } from "./AgentBadge.tsx";
import { listHistoryMessages, listHistorySessions } from "./api.ts";
import { TRANSCRIPT_CLOCK_SKEW_MS } from "./conversationOutbox.ts";
import { findHistoryEntry } from "./historyResumeById.ts";
import { OLDER_PROOF_PAGES } from "./SharedOutgoingReplies.tsx";
import type { HistoryMessage, Session } from "./types.ts";

const earliest = (messages: readonly HistoryMessage[]) =>
  messages.reduce((at, message) => Math.min(at, Date.parse(message.timestamp ?? "") || Infinity), Infinity);

/**
 * A live session's transcript from the latest page back to `since`, read the way the conversation
 * view reads it for reply proof. Null when it cannot reach that far, so a repair never treats an
 * unchecked reply as stuck.
 */
export async function readRepairTranscript(session: Session, since: number,
  history = { listHistorySessions, listHistoryMessages }): Promise<readonly HistoryMessage[] | null> {
  const agent = session.provider_resume?.provider ?? session.agent;
  const providerSessionId = session.provider_resume?.session_id;
  if (!isAgentProvider(agent) || !providerSessionId) return null;
  const found = await findHistoryEntry(session.machine, { providerSessionId, provider: agent, label: agentProviderLabel(agent) },
    history.listHistorySessions).catch(() => null);
  if (!found?.ok || !found.latestMessagePaging) return null;
  let messages: HistoryMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page <= OLDER_PROOF_PAGES; page++) {
    const result = await history.listHistoryMessages(found.session.machine, found.session.id,
      page === 0 ? { direction: "latest" } : { direction: "older", cursor }).catch(() => null);
    if (!result?.ok) return null;
    messages = [...result.messages, ...messages];
    if (earliest(messages) <= since - TRANSCRIPT_CLOCK_SKEW_MS || !result.olderCursor) return messages;
    cursor = result.olderCursor;
  }
  return null;
}
