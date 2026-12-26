import { normalizeHistoryToolParts, type HistoryToolPart } from "./historyTools.ts";
import { normalizeHistoryTextParts, type HistoryTextPart } from "./historyTextParts.ts";
export { normalizeHistoryToolParts, type HistoryToolPart } from "./historyTools.ts";
export { normalizeHistoryTextParts, type HistoryTextPart } from "./historyTextParts.ts";
import { normalizePromptRequestBinding, type PromptRequestBinding } from "./promptReceipt.ts";
import { normalizeConversationAudio, type ConversationAudio } from "./conversationAudio.ts";
import { normalizeConversationImages, normalizeConversationFiles, type ConversationImage, type ConversationFile } from "./conversationImages.ts";
import { normalizeMailboxEvent, type MailboxEvent } from "./mailboxEvent.ts";
import { NormalizedSseDecoder } from "./sse.ts";
import { parseSessionNotice } from "./parseSessionNotice.ts";

export type ResourceSubscription =
  | { readonly resource: "sessions"; readonly machines: readonly string[] }
  | { readonly resource: "layout" }
  | { readonly resource: "conversation"; readonly machine: string; readonly id: string };

export function resourceKey(subscription: ResourceSubscription): string {
  return subscription.resource === "conversation"
    ? `conversation/${encodeURIComponent(subscription.machine)}/${encodeURIComponent(subscription.id)}`
    : subscription.resource;
}
// The same normalized latest-page shape as the history HTTP response. Larger
// pages stay on HTTP so an eight-conversation stream remains bounded.
export const CONVERSATION_SNAPSHOT_MAX_BYTES = 60 * 1024;
export type HistoryRowClass = "runtime_command" | "shell_command" | "compaction" | "notice";
export function normalizeHistoryRowClass(value: unknown): HistoryRowClass | undefined {
  return value === "runtime_command" || value === "shell_command" || value === "compaction" || value === "notice" ? value : undefined;
}

/** A Claude shell-escape (`!cmd`) row: the command, or its output (nils-cli history-row-classes-v1). */
export type HistoryShellCommand =
  | { readonly phase: "input"; readonly command: string }
  | { readonly phase: "output"; readonly stdout: string; readonly stderr: string; readonly truncated: boolean };
/** Each shell field holds at most this many Unicode scalars. */
const SHELL_FIELD_SCALARS = 64 * 1024;
const shellField = (value: unknown): value is string => typeof value === "string" && [...value].length <= SHELL_FIELD_SCALARS;
/**
 * The closed shell_command object of a user row classed `shell_command`, or
 * undefined. An input row's text is its command; an output row's text is empty.
 * A classed row without a valid object is malformed and must be dropped.
 */
export function normalizeHistoryShellCommand(row: { readonly role?: unknown; readonly text?: unknown; readonly row_class?: unknown; readonly shell_command?: unknown }): HistoryShellCommand | undefined {
  const value = row.shell_command;
  if (row.row_class !== "shell_command" || row.role !== "user" || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>, keys = Object.keys(raw).sort().join();
  if (raw.phase === "input" && keys === "command,phase" && shellField(raw.command) && raw.command && row.text === raw.command) {
    return { phase: "input", command: raw.command };
  }
  if (raw.phase === "output" && keys === "phase,stderr,stdout,truncated" && shellField(raw.stdout) && shellField(raw.stderr)
    && typeof raw.truncated === "boolean" && row.text === "") {
    return { phase: "output", stdout: raw.stdout, stderr: raw.stderr, truncated: raw.truncated };
  }
  return undefined;
}

export interface HistoryCompaction { readonly summary_truncated: boolean }
export function normalizeHistoryCompaction(value: unknown, rowClass: HistoryRowClass | undefined): HistoryCompaction | undefined {
  if (rowClass !== "compaction" || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const truncated = (value as Record<string, unknown>).summary_truncated;
  return typeof truncated === "boolean" ? { summary_truncated: truncated } : undefined;
}

export interface ConversationSnapshot {
  readonly messages: Array<{ readonly id: string; readonly role: "user" | "assistant" | "goal" | "notice"; readonly text: string; readonly row_class?: HistoryRowClass; readonly shell_command?: HistoryShellCommand; readonly compaction?: HistoryCompaction; readonly images?: readonly ConversationImage[]; readonly files?: readonly ConversationFile[]; readonly audio?: readonly ConversationAudio[]; /** Optional display tools with edge-authorized owner siblings; absent when the runtime supplies no typed parts. */ readonly tool_parts?: readonly HistoryToolPart[]; /** Assistant text parts; reasoning parts carry presentation "summary". */ readonly text_parts?: readonly HistoryTextPart[]; readonly timestamp?: string; readonly mailbox?: MailboxEvent; readonly prompt_request?: PromptRequestBinding }>;
  readonly next_cursor?: string;
  readonly older_cursor?: string;
}
export function normalizeConversationSnapshot(value: unknown): ConversationSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.messages) || row.messages.length > 300) return undefined;
  const messages: ConversationSnapshot["messages"] = [];
  const ids = new Set<string>();
  for (const value of row.messages) {
    if (!value || typeof value !== "object") return undefined;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id || item.id.length > 160 || ids.has(item.id)
      || !["user", "assistant", "goal", "notice"].includes(String(item.role))
      || typeof item.text !== "string" || item.text.length > 64 * 1024
      || (item.timestamp !== undefined && (typeof item.timestamp !== "string" || item.timestamp.length > 64))) return undefined;
    const images = normalizeConversationImages(item.images);
    const files = item.role === "user" ? normalizeConversationFiles(item.files) : [];
    const audio = normalizeConversationAudio(item.audio, item.role);
    const toolParts = item.role === "assistant" ? normalizeHistoryToolParts(item.tool_parts) : [];
    const textParts = item.role === "assistant" ? normalizeHistoryTextParts(item.text_parts) : [];
    const rowClass = normalizeHistoryRowClass(item.row_class);
    const shellCommand = normalizeHistoryShellCommand(item);
    if (item.role === "notice" && (images.length || (!rowClass && !parseSessionNotice(item.text)))) continue;
    if (rowClass === "shell_command" && !shellCommand) continue;
    ids.add(item.id);
    const compaction = normalizeHistoryCompaction(item.compaction, rowClass);
    const mailbox = item.role === "notice" ? normalizeMailboxEvent(item.mailbox) : undefined;
    const promptRequest = item.role === "user" && !rowClass ? normalizePromptRequestBinding(item.prompt_request) : undefined;
    messages.push({ id: item.id, role: item.role as "user" | "assistant" | "goal" | "notice", text: item.text, ...(rowClass ? { row_class: rowClass } : {}), ...(shellCommand ? { shell_command: shellCommand } : {}), ...(compaction ? { compaction } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(audio.length ? { audio } : {}), ...(toolParts.length ? { tool_parts: toolParts } : {}), ...(textParts.length ? { text_parts: textParts } : {}),
      ...(typeof item.timestamp === "string" ? { timestamp: item.timestamp } : {}), ...(mailbox ? { mailbox } : {}), ...(promptRequest ? { prompt_request: promptRequest } : {}) });
  }
  const snapshot: ConversationSnapshot = { messages };
  for (const key of ["next_cursor", "older_cursor"] as const) {
    if (row[key] !== undefined && (typeof row[key] !== "string" || row[key].length > 256)) return undefined;
    if (typeof row[key] === "string") Object.assign(snapshot, { [key]: row[key] });
  }
  return new TextEncoder().encode(JSON.stringify(snapshot)).byteLength <= CONVERSATION_SNAPSHOT_MAX_BYTES ? snapshot : undefined;
}
export interface ResourceEvent {
  readonly schema_version: "agent-console.resource-event.v1";
  readonly type: "changed" | "heartbeat" | "unavailable";
  readonly resource: string;
  readonly revision: number;
  readonly conversation?: ConversationSnapshot;
  readonly conversation_delta?: { readonly base_revision: number; readonly retained: number };
}
export function normalizeResourceEvent(value: unknown): ResourceEvent | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.schema_version !== "agent-console.resource-event.v1"
    || !["changed", "heartbeat", "unavailable"].includes(String(row.type))
    || typeof row.resource !== "string" || row.resource.length > 1024
    || !/^(sessions|layout|conversation\/[^/]+\/[^/]+)$/.test(row.resource)
    || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0) return null;
  const metadata = { schema_version: "agent-console.resource-event.v1" as const, type: row.type as ResourceEvent["type"],
    resource: row.resource, revision: Number(row.revision) };
  const conversation = row.type === "changed" && row.resource.startsWith("conversation/")
    ? normalizeConversationSnapshot(row.conversation) : undefined;
  if (!conversation) return metadata;
  if (row.conversation_delta === undefined) return { ...metadata, conversation };
  const delta = row.conversation_delta as Partial<NonNullable<ResourceEvent["conversation_delta"]>> | null;
  if (!delta || !Number.isSafeInteger(delta.base_revision) || typeof delta.base_revision !== "number"
    || delta.base_revision < 1 || delta.base_revision >= metadata.revision
    || !Number.isSafeInteger(delta.retained) || typeof delta.retained !== "number"
    || delta.retained < 1 || delta.retained + conversation.messages.length > 300) return metadata;
  return { ...metadata, conversation, conversation_delta: { base_revision: delta.base_revision, retained: delta.retained } };
}
export class ResourceSseDecoder extends NormalizedSseDecoder<ResourceEvent> {
  constructor() { super(normalizeResourceEvent); }
}
