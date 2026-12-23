import { useEffect, useRef, useState } from "react";
import { agentProviderLabel } from "./AgentBadge.tsx";
import { isAgentProvider } from "@agent-console/shared/api";
import { listHistorySessions } from "./api.ts";
import { findHistoryEntry, type HistoryEntryResolution } from "./historyResumeById.ts";
import { useHistoryConversation } from "./HistoryConversation.tsx";
import { createAsyncPoller } from "./useAsyncPoll.ts";
import { useResourceEvents } from "./useResourceEvents.ts";
import { RESOURCE_RECONCILE_MS } from "./resourceEvents.ts";
import { resourceKey } from "@agent-console/shared/resources";
import type { Session } from "./types.ts";

/**
 * The service's history snapshot is cached, so a just-created session can be missing from it for a
 * while. A running session that has not matched yet shows a waiting state for this long before the
 * miss is reported as an error.
 */
const HISTORY_WAIT_MS = 60_000;

/** Rereads after a completed turn, for a final message that reaches history after the completion signal. */
const TURN_END_FOLLOW_UP_MS = [1000, 3000, 10_000] as const;

/** Shared live-session history reader for the full panel and desktop tiles. */
export function useLiveConversation(session: Session, {
  machineReachable = true, paused = false,
}: { readonly machineReachable?: boolean; readonly paused?: boolean } = {}) {
  const [error, setError] = useState<string>();
  const [resolving, setResolving] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const statusRef = useRef(session.status);
  statusRef.current = session.status;
  const conversation = useHistoryConversation(setError);
  const openConversation = conversation.open;
  const resetConversation = conversation.reset;
  const agent = session.provider_resume?.provider ?? session.agent;
  const provider = isAgentProvider(agent) ? agent : undefined;
  const providerSessionId = provider ? session.provider_resume?.session_id : undefined;
  const label = agentProviderLabel(agent);
  const latestRef = useRef(conversation.refreshLatest);
  latestRef.current = conversation.refreshLatest;
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    resetConversation();
    setResolving(false);
    setWaiting(false);
    setError(undefined);
    if (!providerSessionId) return;
    let cancelled = false;
    let firstMissAt: number | undefined;
    let searching = false;
    let bound = false;
    // The first transcript may appear after this view opens. Reuse ordinary
    // refresh triggers for discovery until bound, then only refresh messages.
    const refresh = async () => {
      if (cancelled || pausedRef.current) return;
      if (bound) return latestRef.current();
      if (searching) return;
      searching = true;
      setResolving(true);
      try {
        const found = await findHistoryEntry(session.machine, { providerSessionId, provider, label }, listHistorySessions)
          .catch((cause: Error): HistoryEntryResolution => ({ ok: false, error: cause.message }));
        if (cancelled) return;
        if (!found.ok) {
          // A running session's first transcript can lag the cached history snapshot: wait and keep
          // retrying instead of reporting a miss, even when the search hit the host's scan limit. A
          // miss when not running or past the window, or a failed search, keeps the error.
          firstMissAt ??= Date.now();
          if ((found.notFound || found.scanLimited) && statusRef.current === "running" && Date.now() - firstMissAt < HISTORY_WAIT_MS) {
            setWaiting(true);
            setError(undefined);
            return;
          }
          setWaiting(false);
          setError(found.error);
          return;
        }
        bound = true;
        setWaiting(false);
        await openConversation(found.session, found.latestMessagePaging);
      } finally {
        searching = false;
        if (!cancelled) setResolving(false);
      }
    };
    refreshRef.current = refresh;
    void refresh();
    return () => {
      cancelled = true;
      resetConversation();
    };
  }, [label, openConversation, resetConversation, provider, providerSessionId, session.machine]);

  // A panel can first render out of view. Discover history when it is shown,
  // including for stopped sessions that never start the live poll.
  useEffect(() => {
    if (!paused && !conversation.session) void refreshRef.current();
  }, [paused, conversation.session]);

  // A session that stops while waiting for its first history row is no longer expected to appear
  // soon: look once more so the miss is reported (or the row found) without a focus change.
  useEffect(() => {
    if (waiting && session.status !== "running") void refreshRef.current();
  }, [waiting, session.status]);

  // Turn completion refreshes immediately; periodic reads also pick up input
  // sent through the independently usable terminal.
  const completedAt = session.turn_state?.last_turn?.completed_at;
  const applyLatestRef = useRef(conversation.applyLatest);
  applyLatestRef.current = conversation.applyLatest;
  const pollingPausedRef = useRef(false);
  // A tick during an in-flight read is not skipped: the refresh queues behind it and reads again.
  pollingPausedRef.current = conversation.browsingOlder
    || (!conversation.latestMessagePaging && conversation.messagePage > 0);
  const conversationHealthy = useResourceEvents(
    machineReachable && session.status === "running" && !paused && conversation.session && !conversation.browsingOlder
      && (conversation.latestMessagePaging || conversation.messagePage === 0)
      ? { resource: "conversation", machine: conversation.session.machine, id: conversation.session.id } : null,
    (event) => {
      if (event && (!conversation.session || event.resource !== resourceKey({ resource: "conversation",
        machine: conversation.session.machine, id: conversation.session.id }))) return;
      if (event?.conversation && applyLatestRef.current(event.conversation)) return;
      if (!conversation.browsingOlder && (conversation.latestMessagePaging || conversation.messagePage === 0)) {
        void refreshRef.current();
      }
    },
  );
  // A healthy stream delivers changes, so polling falls back to the reconcile period; an unhealthy
  // one polls every 3 s. Refocus rereads in both cases, so a missed `changed` is recovered.
  useEffect(() => {
    if (!machineReachable || session.status !== "running" || paused) return;
    // The stream's own first notification covers the connect; only later ticks reconcile.
    let skipFirst = conversationHealthy;
    const refresh = async () => {
      if (document.visibilityState !== "visible" || pollingPausedRef.current) return;
      await refreshRef.current();
    };
    const poller = createAsyncPoller({ delayMs: conversationHealthy ? RESOURCE_RECONCILE_MS : 3000,
      task: async () => {
        if (skipFirst) { skipFirst = false; return; }
        await refresh();
      },
      setTimeout: (callback, delay) => window.setTimeout(callback, delay),
      clearTimeout: (timer) => window.clearTimeout(timer) });
    poller.start();
    // A stream that reads healthy can be silently dead in a long-open window, so refocus rereads either way.
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      poller.stop();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [machineReachable, session.status, paused, conversationHealthy]);
  const seenCompletedAtRef = useRef(completedAt);
  useEffect(() => {
    if (seenCompletedAtRef.current === completedAt) return;
    seenCompletedAtRef.current = completedAt;
    void refreshRef.current();
    // The final message can land in history after the completion signal, so reread a few times.
    const followUps = TURN_END_FOLLOW_UP_MS.map((delay) => window.setTimeout(() => void refreshRef.current(), delay));
    return () => followUps.forEach((timer) => window.clearTimeout(timer));
  }, [completedAt]);

  return { conversation, providerSessionId, label, error, resolving: resolving || waiting };
}
