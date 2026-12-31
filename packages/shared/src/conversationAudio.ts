import { isConversationImageId, sanitizeAttachmentName } from "./conversationImages.ts";

/** Display metadata for one audio file in a history row, with an opaque daemon selector; no path and no bytes. */
export interface ConversationAudio {
  readonly id: string;
  /** Assistant rows only: the exact reference in the row text that the player replaces. */
  readonly ref?: string;
  readonly original_name: string;
  /** Absent, like `mime`, when the daemon could not verify the file; the audio route then gives the reason. */
  readonly bytes?: number;
  readonly mime?: ConversationAudioType;
}
export const CONVERSATION_AUDIO_MAX_BYTES = 16 * 1024 * 1024;
export const CONVERSATION_AUDIO_TYPES = ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/wav"] as const;
export type ConversationAudioType = (typeof CONVERSATION_AUDIO_TYPES)[number];

export function isConversationAudioType(value: unknown): value is ConversationAudioType {
  return CONVERSATION_AUDIO_TYPES.some(type => type === value);
}
/** The daemon builds audio and image selectors with one grammar. */
export function isConversationAudioId(value: unknown): value is string {
  return isConversationImageId(value);
}
/** Only user and assistant rows list audio. An entry that breaks the contract of its row is left out. */
export function normalizeConversationAudio(value: unknown, role: unknown): ConversationAudio[] {
  if (!Array.isArray(value) || (role !== "user" && role !== "assistant")) return [];
  return value.slice(0, 16).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { id, ref, original_name, bytes, mime } = entry as Record<string, unknown>;
    const name = sanitizeAttachmentName(original_name);
    if (!isConversationAudioId(id) || !name) return [];
    if (role === "assistant" && (typeof ref !== "string" || !/^agent-session-audio:[0-9a-f]{32}$/.test(ref))) return [];
    return [{ id, ...(role === "assistant" ? { ref: ref as string } : {}), original_name: name,
      ...(typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= CONVERSATION_AUDIO_MAX_BYTES ? { bytes } : {}),
      ...(isConversationAudioType(mime) ? { mime } : {}) }];
  });
}
