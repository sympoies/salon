import type { ServerResponse } from "node:http";
import { CONVERSATION_AUDIO_MAX_BYTES, isConversationAudioId, isConversationAudioType } from "@agent-console/shared/conversation-audio";
import { conversationImageFilename } from "@agent-console/shared/conversation-images";
import type { MachineConfig } from "./config.ts";
import { BodyTooLargeError, encodeFilename, readBounded } from "./historyImages.ts";
import { authedFetch, sendJson } from "./http.ts";

const REFUSAL_REASONS = ["outside-allowed-roots", "unsupported-type", "too-large", "source-changed"] as const;
type RefusalReason = (typeof REFUSAL_REASONS)[number];
// The largest file needs more than the image deadline on a slow link; the player gives up after 30 seconds.
const DAEMON_TIMEOUT_MS = 25_000;

/** Every response of the audio route carries these, so the server sets them before any check can refuse. */
export function setHistoryAudioHeaders(res: ServerResponse): void {
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
}

/** The one answer for a history, or a row of it, that the caller may not read. */
export function historyNotFound(res: ServerResponse): void {
  sendJson(res, 404, { ok: false, error: { message: "history session not found" } });
}

async function refusal(response: Response): Promise<{ code?: unknown; reason?: unknown }> {
  try {
    const { error } = JSON.parse((await readBounded(response, 16 * 1024)).toString("utf8")) as { error?: { code?: unknown; reason?: unknown } };
    return error ?? {};
  } catch { return {}; } // A daemon without this route, or a malformed refusal.
}

/**
 * The caller may already read the history. That is enough for audio on a user row. Audio on any other
 * row also needs `ownsHistory`, and only the daemon knows the row, so its role header decides here.
 */
export async function forwardHistoryAudio(res: ServerResponse, machine: MachineConfig, history: string, audio: string, ownsHistory: () => boolean): Promise<void> {
  const missing = (code: "history-audio-deleted" | "history-audio-not-found") =>
    sendJson(res, 404, { ok: false, error: { code, message: code === "history-audio-deleted" ? "Audio deleted" : "Audio not found" } });
  const unavailable = (reason?: RefusalReason) =>
    sendJson(res, 422, { ok: false, error: { code: "history-audio-unavailable", message: "Audio unavailable", ...(reason ? { reason } : {}) } });
  const failed = () => sendJson(res, 502, { ok: false, error: { code: "history-audio-read-failed", message: "Audio service unavailable" } });
  if (!isConversationAudioId(audio)) { missing("history-audio-not-found"); return; }
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", onClose);
  try {
    await authedFetch(`${machine.url}/history/sessions/${encodeURIComponent(history)}/audio/${encodeURIComponent(audio)}`, async (response) => {
      if (response.headers.get("x-history-audio-role") !== "user" && !ownsHistory()) {
        await response.body?.cancel(); historyNotFound(res); return;
      }
      if (response.status === 404 || response.status === 422) {
        const { code, reason } = await refusal(response);
        if (response.status === 404 && (code === "history-audio-deleted" || code === "history-audio-not-found")) missing(code);
        else unavailable(response.status === 422 && code === "history-audio-unavailable" ? REFUSAL_REASONS.find(known => known === reason) : undefined);
        return;
      }
      if (response.status !== 200) { await response.body?.cancel(); failed(); return; }
      const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
      if (!isConversationAudioType(mime)) { await response.body?.cancel(); unavailable("unsupported-type"); return; }
      const bytes = await readBounded(response, CONVERSATION_AUDIO_MAX_BYTES);
      const filename = conversationImageFilename(response.headers.get("content-disposition"));
      if (filename) res.setHeader("content-disposition", `inline; filename*=UTF-8''${encodeFilename(filename)}`);
      res.writeHead(200, { "content-type": mime, "content-length": bytes.byteLength });
      res.end(bytes);
    }, { token: machine.token, timeoutMs: DAEMON_TIMEOUT_MS, redirect: "error", signal: controller.signal });
  } catch (error) {
    if (!res.destroyed && !res.headersSent) { if (error instanceof BodyTooLargeError) unavailable("too-large"); else failed(); }
  } finally { res.off("close", onClose); }
}
