import { normalizePromptObservation, normalizePromptRequestBinding, type PromptRequestBinding } from "@agent-console/shared/prompt-receipt";
import { normalizeConversationAudio } from "@agent-console/shared/conversation-audio";
import { normalizeConversationImages, normalizeConversationFiles } from "@agent-console/shared/conversation-images";
import { normalizeHistoryRowClass, normalizeHistoryCompaction, normalizeHistoryShellCommand, normalizeHistoryToolParts, normalizeHistoryTextParts, normalizeMailboxEvent, parseSessionNotice, type HistoryTextPart, type HistoryToolPart } from "@agent-console/shared";
import type { ServerResponse } from "node:http";
import { sendJson } from "./http.ts";
import type { DaemonResult } from "./upstream.ts";
import { normalizeSessionTitleState } from "@agent-console/shared/title";
import { normalizeSessionModelSettings } from "@agent-console/shared/session-model";
import {
  ACCOUNT_PROVIDER_LABELS,
  isAgentProvider,
  isResumeProvider,
  ACCOUNT_PROVIDERS,
  confirmsAccountSwitch,
  confirmsCreatedAccountBinding,
  normalizeAccountStatus,
  normalizeAccountSummaries,
  normalizeAuthRecheck,
  normalizeAgentLaunchProfileId,
  normalizeAutoResumeStatus,
  normalizeCodexAccountReadiness,
  normalizeSelectionStrategies,
  normalizeStartupStatus,
  normalizePublicSessionDeleteResult,
  normalizeSessionRefresh,
  CONVERSATION_SWITCH_UNFOLLOWED_CODE,
  conversationSwitchExplanation,
  conversationSwitchWaysOut,
  normalizeConversationSwitch,
  type ConversationSwitch,
  normalizeSessionWorkspace,
  normalizeSessionOrigin,
  normalizeSessionLaunchEnv,
  projectPublicAgentSession,
  type AccountProvider,
  type AuthRecheck,
  type AuthRecheckState,
} from "@agent-console/shared/api";
import {
  MAINTENANCE_SCHEMA_VERSION,
  normalizeSessionMaintenanceActionResult,
  normalizeSessionMaintenanceError,
  normalizeSessionMaintenancePreview,
  type SessionMaintenanceActionRequest,
  type SessionMaintenancePreview,
  type SessionMaintenancePreviewExpectation,
} from "@agent-console/shared/maintenance";

// Uniform edge envelope: unwrap the daemon `{schema_version, ok, data}` into
// `{ok, data, error}` so every API route returns one shape. An empty 2xx daemon
// body is a success; never invent `{ok:false}` for a 200.
export function forwardDaemon(res: ServerResponse, r: DaemonResult): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const b = r.body as { ok?: boolean; data?: unknown; error?: unknown } | undefined;
  if (b === undefined) {
    sendJson(res, r.status, ok2xx ? { ok: true } : { ok: false, error: { message: `daemon status ${r.status}` } });
    return;
  }
  sendJson(res, r.status, { ok: b.ok ?? ok2xx, data: b.data, error: b.error });
}

/** Whether the reader of an answer may read the session that holds the conversation the provider shows. */
export type ConversationOwnerReadable = (ownerSessionId: string) => boolean;

/**
 * Leaves only the reason of `conversation-live-elsewhere` in a projected session when its reader may
 * not read the session that holds the conversation: the ids and the command all lead to that session.
 */
export function withholdConversationOwner(session: Record<string, unknown>, readable: ConversationOwnerReadable): Record<string, unknown> {
  const withheld: Record<string, unknown> = {};
  for (const field of ["conversation_switch", "conversation_not_opened"] as const) {
    const shown = session[field] as ConversationSwitch | undefined;
    if (shown?.reason !== "conversation-live-elsewhere") continue;
    if (shown.owner_session_id === undefined || !readable(shown.owner_session_id)) withheld[field] = { reason: shown.reason };
  }
  return { ...session, ...withheld };
}

/** An answer that carries the daemon's session record, reduced to its public projection. */
export function forwardSessionDaemon(res: ServerResponse, r: DaemonResult, ownerReadable: ConversationOwnerReadable): void {
  const body = r.body as { data?: { session?: unknown } } | undefined;
  if (!body?.data?.session) return forwardDaemon(res, r);
  const session = withholdConversationOwner(projectPublicAgentSession(body.data.session), ownerReadable);
  forwardDaemon(res, { ...r, body: { ...body, data: { ...body.data, session } } });
}

export function forwardDisplayMetadataDaemon(res: ServerResponse, machine: string, sessionId: string, r: DaemonResult, ownerReadable: ConversationOwnerReadable): void {
  const body = r.body as {ok?: boolean; data?: {session?: unknown}; error?: {code?: unknown}} | undefined;
  const ok2xx = r.status >= 200 && r.status < 300;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {ok:false,error:safeDaemonError(body?.error?.code, "Title mode update failed.")});
    return;
  }
  const session = withholdConversationOwner(projectPublicAgentSession(body?.data?.session), ownerReadable);
  if (session.id !== sessionId || typeof session.agent !== "string") {
    sendJson(res, 502, {ok:false,error:{message:"Invalid title mode daemon response."}});
    return;
  }
  sendJson(res, r.status, {ok:true,data:{machine,session}});
}

function boundedHistoryString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function projectHistorySession(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = boundedHistoryString(raw.id, 80);
  const providerSessionId = boundedHistoryString(raw.provider_session_id, 256);
  const provider = isAgentProvider(raw.provider) ? raw.provider : undefined;
  const cwd = boundedHistoryString(raw.cwd, 4096);
  const createdAt = boundedHistoryString(raw.created_at, 64);
  const updatedAt = boundedHistoryString(raw.updated_at, 64);
  if (!id || !providerSessionId || !provider || !cwd || !createdAt || !updatedAt) return null;
  const projected: Record<string, unknown> = {
    id,
    provider,
    provider_session_id: providerSessionId,
    cwd,
    created_at: createdAt,
    updated_at: updatedAt,
    resumable: isResumeProvider(provider) && raw.resumable === true,
  };
  const agentProfile = normalizeAgentLaunchProfileId(raw.agent_profile);
  if (agentProfile) projected.agent_profile = agentProfile;
  if (raw.title === null) projected.title = null;
  else {
    const title = boundedHistoryString(raw.title, 512);
    if (title) projected.title = title;
  }
  for (const [field, max] of [
    ["prompt_preview", 1024],
    ["first_user_prompt_preview", 1024],
    ["last_user_prompt_preview", 1024],
    ["repo_name", 512],
    ["archived_at", 64],
    ["starred_at", 64],
  ] as const) {
    const normalized = boundedHistoryString(raw[field], max);
    if (normalized) projected[field] = normalized;
    else if (field === "repo_name" && raw[field] === null) projected[field] = null;
  }
  return projected;
}

// Runtime status vocabulary is external; the browser uses a small display contract.
function projectHistoryToolParts(value: unknown, includeOwner: boolean) {
  return normalizeHistoryToolParts(Array.isArray(value) ? value.slice(0, 256).map(part => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return null;
    const raw = part as Record<string, unknown>;
    const status = raw.kind === "tool_result"
      ? raw.is_error === true ? "error" : raw.is_error === false ? "ok" : undefined
      : raw.status === "completed" ? "ok" : raw.status === "failed" ? "error" : undefined;
    return { kind: raw.kind, id: raw.id, call_id: raw.call_id, name: raw.name,
      input_summary: raw.input_summary, summary: raw.summary,
      ...(includeOwner ? { owner_input_summary: raw.owner_input_summary, owner_summary: raw.owner_summary } : {}), truncated: raw.truncated, status };
  }) : []);
}

// Reasoning blocks ride assistant rows as text parts with presentation "summary";
// any other presentation value is dropped, and only text crosses the edge.
function projectHistoryTextParts(value: unknown) {
  return normalizeHistoryTextParts(Array.isArray(value) ? value.slice(0, 256).flatMap((part: unknown) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const raw = part as Record<string, unknown>;
    if (raw.kind !== "text" || typeof raw.text !== "string" || !raw.text) return [];
    return [{ text: raw.text, ...(raw.presentation === "summary" ? { presentation: "summary" } : {}) }];
  }) : []);
}

/**
 * nils-cli gives an Antigravity step that only calls tools the text `Tool call: <names>`, for readers
 * without typed parts. The text repeats the tool rows when they show every named call.
 */
function repeatsToolCalls(text: string, toolParts: readonly HistoryToolPart[], textParts: readonly HistoryTextPart[]): boolean {
  const names = toolParts.flatMap(part => part.kind === "tool_call" ? [part.name] : []);
  return names.length > 0 && !textParts.length && text === `Tool call: ${names.join(", ")}`;
}

function projectHistoryMessage(value: unknown, resolveIntent?: (binding: PromptRequestBinding) => string | undefined, includeOwner = false): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = boundedHistoryString(raw.id, 160);
  let role = raw.role === "user" || raw.role === "assistant" || raw.role === "goal" || raw.role === "notice" ? raw.role : undefined;
  const rowClass = normalizeHistoryRowClass(raw.row_class);
  const text = typeof raw.text === "string" && [...raw.text].length <= 64 * 1024 ? raw.text : undefined;
  const images = normalizeConversationImages(raw.images);
  const files = role === "user" ? normalizeConversationFiles(raw.parts) : [];
  // Claude 2.1 parts=v1 retains plain tool results in textless user envelopes.
  // Human text, attachments and classified rows keep their existing ownership.
  const toolParts = role === "assistant" ? projectHistoryToolParts(raw.parts, includeOwner)
    : role === "user" && text === "" && !rowClass && !images.length && !files.length
      ? projectHistoryToolParts(raw.parts, includeOwner).filter(part => part.kind === "tool_result") : [];
  if (role === "user" && toolParts.length) role = "assistant";
  const textParts = role === "assistant" ? projectHistoryTextParts(raw.parts) : [];
  // Only root and the exact owner may fetch audio on an assistant row, so no other reader sees its entry.
  const audio = role === "assistant" && !includeOwner ? [] : normalizeConversationAudio(raw.audio, role);
  const compaction = normalizeHistoryCompaction(raw.compaction, rowClass);
  // A shell-escape row carries its command or output in the closed object only.
  const shellCommand = normalizeHistoryShellCommand(raw);
  if (rowClass === "shell_command" && !shellCommand) return null;
  if (!id || !role || text === undefined || (!text && !images.length && !toolParts.length && rowClass !== "compaction" && !shellCommand)) return null;
  if (role === "notice" && (images.length || (!rowClass && !parseSessionNotice(text)))) return null;
  const projected: Record<string, unknown> = { id, role, text: repeatsToolCalls(text, toolParts, textParts) ? "" : text, ...(rowClass ? { row_class: rowClass } : {}), ...(shellCommand ? { shell_command: shellCommand } : {}), ...(compaction ? { compaction } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(audio.length ? { audio } : {}), ...(toolParts.length ? { tool_parts: toolParts } : {}), ...(textParts.length ? { text_parts: textParts } : {}) };
  const binding = role === "user" && !rowClass ? normalizePromptRequestBinding(raw.prompt_request) : undefined;
  if (binding) {
    // Never trust a producer-supplied local intent ID. Only the scoped durable
    // edge attempt can translate its native request key into a browser intent.
    const { request_id, session_id, session_incarnation } = binding;
    const outbox_intent_id = resolveIntent?.(binding);
    projected.prompt_request = { request_id, session_id, session_incarnation,
      ...(outbox_intent_id ? { outbox_intent_id } : {}) };
  }
  const timestamp = boundedHistoryString(raw.timestamp, 64);
  if (timestamp) projected.timestamp = timestamp;
  // A mailbox read event is a notice with display metadata; unknown or malformed metadata leaves a plain notice.
  const mailbox = role === "notice" ? normalizeMailboxEvent(raw.mailbox) : undefined;
  if (mailbox) projected.mailbox = mailbox;
  return projected;
}

/** The entry a history read grant shows: what a client needs to find the conversation, without its content. */
function projectHistoryTextSession(session: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { id, provider, provider_session_id, agent_profile, cwd, created_at, updated_at } = session;
  return { id, provider, provider_session_id, ...(agent_profile ? { agent_profile } : {}), cwd, created_at, updated_at,
    title: null, resumable: false };
}

// The composer sends an upload as its single-quoted host path (ui/src/attachmentPaths.ts). The match
// starts at the path itself, so another quote in the prompt cannot hide it. Its size limits bound the work.
// A quote right before a letter or digit is an apostrophe in the name, not the end of the path.
const quotedUpload = (quote: string, char: string) => {
  const name = `${char}{1,255}`;
  return `${quote}/(?:${name}/){0,64}?sessions/${name}/attachments/${name}${quote}(?![\\p{L}\\p{N}])`;
};
const QUOTED_UPLOAD = new RegExp(`${quotedUpload("'", "(?:[^'/\\0]|'\\\\'')")}|${quotedUpload('"', '[^"/\\0]')}`, "gu");
const UPLOAD_DIRECTORY = /\/sessions\/[^/\n]+\/attachments\//;

// The longest host path (Linux PATH_MAX).
const MAX_PATH = 4096;

/**
 * `text` without upload paths. Nothing shows where a path without closing quotes ends, such as the one
 * in Claude's `[Image: source: …]`, so its line is cut at the first slash. The daemon (agent-session
 * 1.47) shortens a longer text to 65,536 characters that end in "…". This can cut a path before its
 * `/attachments/`, so the last line is then cut at the first slash that such a path can start at.
 */
function withoutUploadPaths(text: string, mixedPart = false): string {
  const shortened = text.endsWith("…") && [...text].length === 64 * 1024;
  // A quote inside a complete upload can otherwise look like a second, unfinished path.
  const unquoted = text.replace(QUOTED_UPLOAD, "");
  const visible = mixedPart ? withoutCutQuotedPath(unquoted) : unquoted;
  return visible.split("\n").map((line, index, lines) => {
    const slash = UPLOAD_DIRECTORY.test(line) ? line.indexOf("/")
      : shortened && index === lines.length - 1 ? line.indexOf("/", line.length - MAX_PATH) : -1;
    return slash < 0 ? line : line.slice(0, slash).replace(/\[Image: source: $/, "");
  }).join("\n");
}

// agent-session v1.47.20 can cut a part without a flag or ellipsis. Track each
// open path once, including a cut anywhere in a shell-escaped apostrophe.
function withoutCutQuotedPath(part: string): string {
  const escape = "'\\''";
  let single = part.length;
  let double = part.length;
  for (let i = 0; i < part.length; i++) {
    if (part[i] === '"') double = part[i + 1] === "/" ? i : part.length;
    if (part[i] !== "'") continue;
    if (single < part.length && escape.startsWith(part.slice(i, i + escape.length))) {
      i += escape.length - 1;
    } else {
      single = part[i + 1] === "/" ? i : part.length;
    }
  }
  return part.slice(0, Math.min(single, double));
}

function withoutPartUploadPaths(part: string): string {
  const text = withoutUploadPaths(part, true);
  // A bare path can start after punctuation or next to non-ASCII prose.
  // Leave word pairs, fractions, relative paths and already checked quotes alone.
  const start = text.lastIndexOf("\n") + 1;
  for (const match of text.slice(start).matchAll(/(?<![A-Za-z0-9./'"])\/(?!\s)/gu)) {
    const slash = start + match.index;
    // Preserve a URL with a host, but cut a local file:/// path.
    if (text[slash - 1] === ":" && text[slash + 1] === "/" && /[^/\s]/.test(text[slash + 2] ?? "")) continue;
    if (/[\p{L}\p{N}]/u.test(text[slash - 1] ?? "") && /[^\x00-\x7f]/.test(text[slash + 1] ?? "")) continue;
    return text.slice(0, slash).replace(/\[Image: source: $/, "").trim();
  }
  return text === part ? part : text.trim();
}

// Providers add context to a user message below a tag or a fixed heading, in its own block or joined to
// the prompt. Any line with such an opening marks the text as added, although a person may have typed it.
const ADDED_OPENING = /^[ \t]*(?:<[A-Za-z][\w-]*(?=[\s/>])|<!-- agent-notice:|# AGENTS\.md instructions |\[Request interrupted by user)/m;
// These tags count even inside a paste.
const KNOWN_ADDED_TAG = /^[ \t]*<(?:system-reminder|task-notification|cross-session-message|agent-message|bash-|local-command-|command-|environment_context|user_instructions|INSTRUCTIONS|turn_aborted|subagent_notification|user_shell_command)/m;

/** `text` without its pastes. A paste whose closing tag does not match stays, so its tag counts as added. */
function outsidePastes(text: string): string {
  let outside = "";
  let from = 0;
  for (const open of text.matchAll(/<pasted_content id="([^"]*)">/g)) {
    if (open.index < from) continue;
    const close = `</pasted_content id="${open[1]}">`;
    const end = text.indexOf(close, open.index);
    if (end < 0) continue;
    outside += text.slice(from, open.index);
    from = end + close.length;
  }
  return outside + text.slice(from);
}

/** The text of an untouched typed part; a part with any `presentation`, such as reasoning, is left out. */
function plainTextParts(value: unknown, personOnly = false): string[] {
  return (Array.isArray(value) ? value.slice(0, 256) : []).flatMap((part: unknown) => {
    const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
    if (personOnly && item.author !== "person") return [];
    return item.kind === "text" && typeof item.text === "string" && item.text && (item.presentation === undefined || item.presentation === null)
      ? [item.text] : [];
  });
}

/** What the user typed, without the blocks that hold added text. Undefined when nothing else is left. */
function typedUserText(text: string, author: unknown, rawParts: unknown): string | undefined {
  if (author !== "person" && author !== "mixed") return undefined;
  const added = (value: string) => ADDED_OPENING.test(outsidePastes(value)) || KNOWN_ADDED_TAG.test(value);
  // A mixed row's joined text includes added context, even when the daemon omitted those parts.
  if (author === "mixed") {
    const parts = plainTextParts(rawParts, true).filter(part => !added(part));
    // Redaction can remove the closing tag of a pasted notice. Check the original wrapper first.
    if (parseSessionNotice(parts.join("\n"))) return undefined;
    return parts.map(withoutPartUploadPaths).filter(Boolean).join("\n") || undefined;
  }
  const parts = plainTextParts(rawParts);
  const compact = (value: string) => value.replace(/\s+/g, "");
  // Parts can be absent or cut off, and a slash command's part keeps markup that its text does not have.
  if (compact(parts.join("")) !== compact(text)) return added(text) ? undefined : text;
  const typed = parts.filter(part => !added(part));
  return typed.length === parts.length ? text : typed.length ? typed.join("\n") : undefined;
}

/**
 * The only row a history read grant shows: what the user typed or the assistant answered. Reasoning is
 * joined into an assistant row's `text`, so its text comes from the typed parts alone and a row
 * without them is left out.
 */
function projectHistoryTextMessage(value: unknown): Record<string, unknown> | null {
  const row = projectHistoryMessage(value);
  if (!row) return null;
  const raw = value as Record<string, unknown>;
  if (raw.role !== row.role || (raw.row_class !== undefined && raw.row_class !== null)) return null;
  let text: string;
  if (row.role === "user") {
    const own = typedUserText(row.text as string, raw.author, raw.parts);
    if (own === undefined || parseSessionNotice(own)) return null;
    const typed = raw.author === "mixed" ? own : withoutUploadPaths(own);
    text = typed === own ? own : typed.trim();
  } else if (row.role === "assistant") {
    text = plainTextParts(raw.parts).join("\n");
    if ([...text].length > 64 * 1024) return null;
  } else return null;
  if (!text.trim()) return null;
  return { id: row.id, role: row.role, text, ...(row.timestamp ? { timestamp: row.timestamp } : {}) };
}

/** A daemon page reduced to `projectHistoryTextMessage` rows; its cursors stay inside the edge. */
export function projectHistoryTextDaemonData(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.messages)) return null;
  const olderCursor = boundedHistoryString(raw.older_cursor, 256);
  return { messages: raw.messages.flatMap(message => projectHistoryTextMessage(message) ?? []),
    ...(olderCursor ? { older_cursor: olderCursor } : {}) };
}

/** `include` answers "text" for an entry only a history read grant opens. */
export function projectHistorySessionsDaemonData(
  value: unknown,
  include: (session: Readonly<Record<string, unknown>>) => boolean | "text" = () => true,
  annotate?: (session: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>> | undefined,
  textReader = false,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.sessions)) return null;
  const sessions = raw.sessions.slice(0, 100).flatMap((session) => {
    const projected = projectHistorySession(session);
    const access = projected && include(projected);
    if (!projected || !access) return [];
    if (access === "text") return [projectHistoryTextSession(projected)];
    const extra = annotate?.(projected);
    return [extra ? { ...projected, ...extra } : projected];
  });
  const projected: Record<string, unknown> = { sessions, truncated: raw.truncated === true };
  const nextCursor = boundedHistoryString(raw.next_cursor, 256);
  if (nextCursor) projected.next_cursor = nextCursor;
  if (raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities)) {
    const capabilities = raw.capabilities as Record<string, unknown>;
    const projectedCapabilities: Record<string, boolean> = {
      ...(capabilities.latest_message_paging === true ? { latest_message_paging: true } : {}),
      ...(capabilities.star === true && !textReader ? { star: true } : {}),
      ...(capabilities.resume === true && !textReader ? { resume: true } : {}),
    };
    if (Object.keys(projectedCapabilities).length > 0) projected.capabilities = projectedCapabilities;
  }
  return projected;
}

// Apply again at delivery: a principal-scoped watch may outlive its ownership grant.
export function stripOwnerHistoryFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripOwnerHistoryFields);
  if (!value || typeof value !== "object") return value;
  const assistantRow = (value as { role?: unknown }).role === "assistant";
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith("owner_") && !(assistantRow && key === "audio"))
    .map(([key, child]) => [key, stripOwnerHistoryFields(child)]));
}

/**
 * Provider rows a daemon page can hold: its requested limit of 100 plus up to 99 more when a notice
 * batch expands (`MAX_ITEMS - 1`). A page within that contract is never cut; above it the newest rows
 * survive, because the newest row is the final reply.
 */
const HISTORY_PAGE_ROW_CEILING = 199;

export function projectHistoryMessagesDaemonData(value: unknown, resolveIntent?: (binding: PromptRequestBinding) => string | undefined, includeOwner = false): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.messages)) return null;
  // Provider rows are bounded; mailbox read events ride in addition to them, so count rows apart from events.
  const projectedRows = raw.messages.flatMap((message) => {
    const projected = projectHistoryMessage(message, resolveIntent, includeOwner);
    return projected ? [projected] : [];
  });
  let skip = projectedRows.filter((message) => message.mailbox === undefined).length - HISTORY_PAGE_ROW_CEILING;
  const messages = projectedRows.filter((message) => message.mailbox !== undefined || skip-- <= 0);
  const projected: Record<string, unknown> = { messages };
  const nextCursor = boundedHistoryString(raw.next_cursor, 256);
  if (nextCursor) projected.next_cursor = nextCursor;
  const olderCursor = boundedHistoryString(raw.older_cursor, 256);
  if (olderCursor) projected.older_cursor = olderCursor;
  return projected;
}

function forwardProjectedHistoryDaemon(
  res: ServerResponse,
  r: DaemonResult,
  projector: (value: unknown) => Record<string, unknown> | null,
  fallback: string,
): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as { ok?: unknown; data?: unknown; error?: { code?: unknown; details?: { reason?: unknown } } } | undefined;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: safeDaemonError(body?.error?.code, fallback, body?.error?.details?.reason),
    });
    return;
  }
  const data = projector(body?.data);
  if (!data) {
    sendJson(res, 502, { ok: false, error: { message: `invalid ${fallback} response` } });
    return;
  }
  sendJson(res, r.status, { ok: true, data });
}

export function forwardHistorySessionsDaemon(
  res: ServerResponse,
  r: DaemonResult,
  include?: (session: Readonly<Record<string, unknown>>) => boolean | "text",
  annotate?: (session: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>> | undefined,
  textReader = false,
): void {
  forwardProjectedHistoryDaemon(
    res,
    r,
    (value) => projectHistorySessionsDaemonData(value, include, annotate, textReader),
    "session history",
  );
}

export function forwardHistoryMessagesDaemon(res: ServerResponse, r: DaemonResult,
  resolveIntent?: (binding: PromptRequestBinding) => string | undefined, includeOwner = false): void {
  forwardProjectedHistoryDaemon(res, r, value => projectHistoryMessagesDaemonData(value, resolveIntent, includeOwner), "history conversation");
}

export function projectHistoryStarDaemonData(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const historyId = boundedHistoryString(raw.id ?? raw.history_id, 80);
  if (!historyId) return null;
  const starredAt = boundedHistoryString(raw.starred_at, 64);
  return { history_id: historyId, starred_at: starredAt ?? null };
}

export function forwardHistoryStarDaemon(res: ServerResponse, r: DaemonResult): void {
  forwardProjectedHistoryDaemon(res, r, projectHistoryStarDaemonData, "history star");
}

// A managed session id as agent-session validates it, bounded for the wire.
const LIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function forwardHistoryResumeDaemon(res: ServerResponse, r: DaemonResult): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: unknown;
    data?: { session?: unknown; original_account_known?: unknown };
    error?: { code?: unknown; details?: { reason?: unknown; id?: unknown } };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    const error: { code?: string; message: string; live_session_id?: string } =
      safeDaemonError(body?.error?.code, "session history resume failed", body?.error?.details?.reason);
    // The conversation is already live: name that session so the client opens
    // it instead of leaving one conversation under two ids.
    const liveId = body?.error?.details?.id;
    if (error.code === "history-session-live" && typeof liveId === "string" && LIVE_SESSION_ID.test(liveId)) {
      error.live_session_id = liveId;
    }
    sendJson(res, ok2xx ? 502 : r.status, { ok: false, error });
    return;
  }
  const rawSession = body?.data?.session;
  const session = rawSession && typeof rawSession === "object" && !Array.isArray(rawSession)
    ? projectCreatedSession(rawSession as Record<string, unknown>)
    : null;
  if (!session) {
    sendJson(res, 502, { ok: false, error: { message: "invalid history resume daemon response" } });
    return;
  }
  sendJson(res, r.status, {
    ok: true,
    data: {
      session,
      // Only a boolean carries meaning: an older daemon omits the field and
      // anything else cannot be trusted as "the original account is unknown".
      ...(typeof body?.data?.original_account_known === "boolean"
        ? { original_account_known: body.data.original_account_known }
        : {}),
    },
  });
}

export function projectArchiveDaemonData(
  value: unknown,
  expectedId: string,
): { archived: Record<string, unknown>; deleted: ReturnType<typeof normalizePublicSessionDeleteResult> } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as { archived?: unknown; deleted?: unknown };
  const archived = projectHistorySession({
    ...(data.archived && typeof data.archived === "object" ? data.archived : {}),
    id: (data.archived as { history_id?: unknown } | undefined)?.history_id,
    resumable: false,
  });
  const deleted = normalizePublicSessionDeleteResult(data.deleted, expectedId);
  return archived && deleted ? { archived, deleted } : null;
}

export function forwardArchiveDaemon(res: ServerResponse, r: DaemonResult, expectedId: string): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: unknown;
    data?: unknown;
    error?: { code?: unknown; details?: { reason?: unknown } };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: safeDaemonError(body?.error?.code, "session archive failed", body?.error?.details?.reason),
    });
    return;
  }
  const data = projectArchiveDaemonData(body?.data, expectedId);
  if (!data) {
    sendJson(res, 502, { ok: false, error: { message: "invalid session archive acknowledgement" } });
    return;
  }
  sendJson(res, r.status, { ok: true, data });
}

export function forwardSessionDeleteDaemon(res: ServerResponse, r: DaemonResult, expectedId: string): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: unknown;
    data?: { deleted?: unknown };
    error?: { code?: unknown; details?: { reason?: unknown } };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: safeDaemonError(body?.error?.code, "session delete failed", body?.error?.details?.reason),
    });
    return;
  }
  const deleted = normalizePublicSessionDeleteResult(body?.data?.deleted, expectedId);
  if (!deleted) {
    sendJson(res, 502, { ok: false, error: { message: "invalid session delete acknowledgement" } });
    return;
  }
  sendJson(res, r.status, { ok: true, data: { deleted } });
}

const IDLE_PROMPT_REFUSALS = new Map([
  ["agent-blocked", "The agent is waiting for input."],
  ["busy", "The session is busy. Wait until it is idle to send the reply."],
  ["composer-not-empty", "The session already has pending input."],
  ["composer-unobservable", "The runtime cannot confirm the session is ready for input."],
  ["send-native-command-unsupported", "This session cannot run provider slash commands as replies."],
  ["session-incarnation-conflict", "The session changed. Refresh before sending a reply."],
  ["session-terminal-input-read-only", "The runtime refused the reply because terminal input is read-only."],
  ["structured-prompt-unavailable", "The runtime cannot safely submit a reply to this session."],
  ["structured-prompt-unsupported", "The runtime does not support structured replies for this session."],
]);

export function forwardFencedStructuredPromptDaemon(
  res: ServerResponse,
  r: DaemonResult,
  expectedSessionIncarnation: string,
  requireIdle = false,
): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: unknown;
    data?: { submitted?: unknown; queued?: unknown; session_incarnation?: unknown };
    error?: { code?: unknown; details?: { observation?: unknown } };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    const code = body?.error?.code;
    const guardedRefusal = requireIdle && typeof code === "string" ? IDLE_PROMPT_REFUSALS.get(code) : undefined;
    const publicCode = guardedRefusal || code === "composer-unobservable" || code === "structured-prompt-unavailable" ? code : undefined;
    const observation = code === "composer-unobservable" ? normalizePromptObservation(body?.error?.details?.observation) : undefined;
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: {
        message: guardedRefusal ?? "provider prompt submission failed",
        ...(publicCode ? { code: publicCode } : {}),
        ...(observation ? { details: { observation } } : {}),
      },
    });
    return;
  }
  if (
    body?.ok !== true
    || body.data?.submitted !== true
    || body.data.session_incarnation !== expectedSessionIncarnation
  ) {
    sendJson(res, 502, {
      ok: false,
      error: { message: "invalid provider prompt acknowledgement" },
    });
    return;
  }
  // `queued`: the provider accepted the prompt behind its running turn (a
  // busy Claude session); it is delivered, not pending.
  sendJson(res, r.status, {
    ok: true,
    data: {
      submitted: true,
      ...(body.data.queued === true ? { queued: true } : {}),
      session_incarnation: expectedSessionIncarnation,
    },
  });
}

// Auto-resume is a metadata-only boundary. Do not reuse the generic forwarder:
// it intentionally preserves arbitrary daemon data for older routes.
export function forwardAutoResumeDaemon(res: ServerResponse, r: DaemonResult): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as { ok?: boolean; data?: { auto_resume?: unknown } } | undefined;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: { message: "auto-resume daemon request failed" },
    });
    return;
  }
  const autoResume = normalizeAutoResumeStatus(body?.data?.auto_resume);
  if (!autoResume) {
    sendJson(res, 502, { ok: false, error: { message: "invalid auto-resume daemon response" } });
    return;
  }
  sendJson(res, r.status, { ok: true, data: { auto_resume: autoResume } });
}

// A host that predates the daemon route answers 404 or 405 without an error
// code, or 501. Unlike a coded 404 (an unknown session), that is not a failure
// of this session, so the caller gets a typed unsupported error and no fallback.
export function forwardSessionRefreshDaemon(
  res: ServerResponse,
  r: DaemonResult,
  expectedMachine: string,
  sessionId: string,
  ownerReadable: ConversationOwnerReadable,
): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as { ok?: unknown; data?: { machine?: unknown; refresh?: unknown }; error?: { code?: unknown } } | undefined;
  if (r.status === 405 || r.status === 501 || (r.status === 404 && safeErrorCode(body?.error?.code) === undefined)) {
    sendJson(res, 501, {
      ok: false,
      error: { code: "session-refresh-unsupported", message: "This host cannot refresh session info yet." },
    });
    return;
  }
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: safeDaemonError(body?.error?.code, "Session refresh failed."),
    });
    return;
  }
  const refresh = body?.data?.machine === expectedMachine ? normalizeSessionRefresh(body.data.refresh, sessionId) : null;
  if (!refresh) {
    sendJson(res, 502, {
      ok: false,
      error: { code: "invalid-session-refresh-response", message: "Invalid session refresh response." },
    });
    return;
  }
  sendJson(res, 200, { ok: true, data: { machine: expectedMachine,
    refresh: { ...refresh, session: withholdConversationOwner(refresh.session, ownerReadable) } } });
}

function maintenanceUnsupported(r: DaemonResult): boolean {
  if (r.status === 405 || r.status === 501) return true;
  if (r.status !== 404) return false;
  const body = r.body as { error?: unknown } | undefined;
  return normalizeSessionMaintenanceError(body?.error) === null;
}

export function maintenancePreviewFromDaemon(
  r: DaemonResult,
  expected?: SessionMaintenancePreviewExpectation,
): SessionMaintenancePreview | null {
  if (r.status < 200 || r.status >= 300) return null;
  const body = r.body as { ok?: boolean; data?: { maintenance?: unknown } } | undefined;
  if (body?.ok === false) return null;
  return normalizeSessionMaintenancePreview(body?.data?.maintenance, expected);
}

export function forwardMaintenancePreviewDaemon(
  res: ServerResponse,
  r: DaemonResult,
  expected: SessionMaintenancePreviewExpectation,
): void {
  if (maintenanceUnsupported(r)) {
    sendJson(res, 501, {
      ok: false,
      error: {
        code: "maintenance-unsupported",
        message: "Session maintenance is unavailable on this machine.",
      },
    });
    return;
  }
  const body = r.body as { ok?: boolean; data?: { maintenance?: unknown }; error?: unknown } | undefined;
  if (r.status < 200 || r.status >= 300 || body?.ok === false) {
    const error = normalizeSessionMaintenanceError(body?.error, expected) ?? {
      code: "session-maintenance-failed",
      message: "Session maintenance could not safely complete.",
    };
    sendJson(res, r.status >= 200 && r.status < 300 ? 502 : r.status, { ok: false, error });
    return;
  }
  const maintenance = maintenancePreviewFromDaemon(r, expected);
  if (!maintenance) {
    sendJson(res, 502, {
      ok: false,
      error: { code: "invalid-maintenance-response", message: "Invalid session maintenance response." },
    });
    return;
  }
  sendJson(res, r.status, { ok: true, data: { maintenance } });
}

export function forwardMaintenanceActionDaemon(
  res: ServerResponse,
  r: DaemonResult,
  expected: { readonly sessionId: string; readonly request: SessionMaintenanceActionRequest },
): void {
  if (maintenanceUnsupported(r)) {
    sendJson(res, 501, {
      ok: false,
      error: {
        code: "maintenance-unsupported",
        message: "Session maintenance is unavailable on this machine.",
      },
    });
    return;
  }
  const body = r.body as {
    ok?: boolean;
    data?: { maintenance_result?: unknown };
    error?: unknown;
  } | undefined;
  if (r.status < 200 || r.status >= 300 || body?.ok === false) {
    const error = normalizeSessionMaintenanceError(body?.error, {
      sessionId: expected.sessionId,
      operation: expected.request.operation,
    }) ?? {
      code: "session-maintenance-failed",
      message: "Session maintenance could not safely complete.",
    };
    sendJson(res, r.status >= 200 && r.status < 300 ? 502 : r.status, { ok: false, error });
    return;
  }
  const result = normalizeSessionMaintenanceActionResult(body?.data?.maintenance_result, {
    sessionId: expected.sessionId,
    operation: expected.request.operation,
    action: expected.request.action,
    // The daemon must answer under the contract this request was sent on.
    schemaVersion: expected.request.schema_version ?? MAINTENANCE_SCHEMA_VERSION,
  });
  if (!result) {
    sendJson(res, 502, {
      ok: false,
      error: { code: "invalid-maintenance-response", message: "Invalid session maintenance response." },
    });
    return;
  }
  sendJson(res, r.status, { ok: true, data: { maintenance_result: result } });
}

/**
 * A machine's broker accounts for one provider. Codex adds its app-server
 * readiness, which must parse when present.
 */
export function forwardAccountsDaemon(res: ServerResponse, r: DaemonResult, provider: AccountProvider): void {
  const label = ACCOUNT_PROVIDER_LABELS[provider];
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: boolean;
    data?: { accounts?: unknown; readiness?: unknown; selection_strategies?: unknown };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: { message: `${label} accounts are unavailable` },
    });
    return;
  }
  const rawReadiness = provider === "codex" ? body?.data?.readiness : undefined;
  const readiness = rawReadiness === undefined ? undefined : normalizeCodexAccountReadiness(rawReadiness);
  if (rawReadiness !== undefined && !readiness) {
    sendJson(res, 502, {
      ok: false,
      error: { code: "invalid-codex-account-readiness", message: "invalid Codex account readiness daemon response" },
    });
    return;
  }
  const rawStrategies = body?.data?.selection_strategies;
  sendJson(res, r.status, {
    ok: true,
    data: {
      accounts: normalizeAccountSummaries(body?.data?.accounts),
      ...(readiness ? { readiness } : {}),
      ...(rawStrategies === undefined ? {} : { selection_strategies: normalizeSelectionStrategies(rawStrategies) }),
    },
  });
}

// The daemon routes `PUT /sessions/{id}/account` by the session's provider and
// answers with that provider's view: `claude_account` for a Claude session,
// `codex_account` otherwise.
function switchedAccountProvider(data: Record<string, unknown> | undefined): AccountProvider {
  return data && Object.hasOwn(data, "claude_account") && !Object.hasOwn(data, "codex_account")
    ? "claude"
    : "codex";
}

// A refused Claude switch names its cause. Only these allow-listed scalars cross
// the edge; the daemon's other detail fields, paths and raw output stay private.
const REFUSED_SWITCH_LEFT_UNCHANGED = "; the running session was left unchanged";
const CLAUDE_SWITCH_REFUSED_CAUSES: Readonly<Record<string, { readonly message: string; readonly reasons?: Readonly<Record<string, string>> }>> = {
  "claude-account-broker-invalid-response": { message: "the Claude account broker returned an invalid response" },
  "claude-account-broker-rejected": { message: "the Claude account broker rejected the switch" },
  "claude-account-broker-unavailable": { message: "the Claude account broker is unavailable, try again later" },
  "claude-account-broker-timeout": { message: "the Claude account broker did not answer in time, try again later" },
  "claude-account-credentials-unverified": { message: "the new Claude account's credentials could not be verified" },
  "claude-account-dir-unsafe": {
    message: "the Claude account directory failed its safety check",
    reasons: {
      world_writable: "the directory is writable by other users",
      not_absolute: "the directory path is not absolute",
      missing: "the directory is missing",
      not_directory: "the path is not a directory",
      not_owned: "the directory is not owned by the service user",
      credentials_missing: "the credentials file is missing",
      credentials_not_regular: "the credentials entry is not a regular file",
      credentials_not_owned: "the credentials file is not owned by the service user",
    },
  },
  "claude-publication-unavailable": {
    message: "the new Claude account could not be published to the session",
    reasons: { invalid_response: "the response was invalid", capability_missing: "a required capability is missing" },
  },
};

function refusedClaudeSwitch(errorValue: { details?: unknown } | undefined): { code: string; message: string; details: { cause: string; reason?: string } } | undefined {
  const details = errorValue?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const { cause, reason } = details as { cause?: unknown; reason?: unknown };
  const known = typeof cause === "string" && Object.hasOwn(CLAUDE_SWITCH_REFUSED_CAUSES, cause) ? CLAUDE_SWITCH_REFUSED_CAUSES[cause] : undefined;
  if (!known || typeof cause !== "string") return undefined;
  const phrase = typeof reason === "string" && known.reasons && Object.hasOwn(known.reasons, reason) ? known.reasons[reason] : undefined;
  return {
    code: "claude-account-switch-refused",
    message: `${known.message}${phrase ? ` (${phrase})` : ""}${REFUSED_SWITCH_LEFT_UNCHANGED}`,
    details: { cause, ...(phrase && typeof reason === "string" ? { reason } : {}) },
  };
}

// A same-account Claude re-verify the daemon refuses leaves the quarantine in
// place. Only these allow-listed reasons cross the edge.
const RECHECK_LEFT_UNCHANGED = "; the authentication quarantine was left unchanged";
const CLAUDE_RECHECK_REFUSED_REASONS: Readonly<Record<string, string>> = {
  credentials_not_republished: "the account credentials have not been republished yet",
  recovery_in_progress: "an automatic recovery is still running",
};

// Reasons that are only named together with their additive recheck `state`; an
// older daemon that sends the reason alone keeps the generic message.
const CLAUDE_RECHECK_STATE_REASONS: Readonly<Partial<Record<AuthRecheckState, { reason: string; message: string }>>> = {
  restart_deferred: {
    reason: "runtime_adoption_required",
    message: "newer credentials are published; the session restarts with them once it is idle with an empty composer",
  },
  restart_failed: { reason: "same_account_restart_failed", message: "the restart with refreshed sign-in did not reach readiness" },
};
const CLAUDE_RECHECK_BLOCKING_REASONS: Readonly<Record<string, string>> = {
  turn_busy: "a turn is running",
  turn_needs_input: "the session is waiting for input",
  turn_starting: "a turn is starting",
  turn_state_unavailable: "the turn state is unavailable",
  session_status_unknown: "the session status is unknown",
  composer_not_empty: "the composer has a draft",
};

function refusedClaudeRecheck(errorValue: { details?: unknown }): { code: string; message: string; details?: { reason: string } & Partial<AuthRecheck> } {
  const details = errorValue.details as { reason?: unknown; blocking_reason?: unknown } | null | undefined;
  const reason = details?.reason;
  const recheck = normalizeAuthRecheck(details);
  const byState = recheck ? CLAUDE_RECHECK_STATE_REASONS[recheck.state] : undefined;
  let known: string | undefined;
  let text = "the account credentials could not be confirmed";
  if (byState && byState.reason === reason) {
    const blocking = recheck?.state === "restart_deferred" && typeof details?.blocking_reason === "string"
      && Object.hasOwn(CLAUDE_RECHECK_BLOCKING_REASONS, details.blocking_reason)
      ? CLAUDE_RECHECK_BLOCKING_REASONS[details.blocking_reason] : undefined;
    known = byState.reason;
    text = `${byState.message}${blocking ? ` (${blocking})` : ""}`;
  } else if (typeof reason === "string" && Object.hasOwn(CLAUDE_RECHECK_REFUSED_REASONS, reason)) {
    known = reason;
    text = CLAUDE_RECHECK_REFUSED_REASONS[reason] ?? text;
  }
  return {
    code: "claude-account-recheck-refused",
    message: `${text}${RECHECK_LEFT_UNCHANGED}`,
    ...(known ? { details: { reason: known, ...recheck } } : {}),
  };
}

/**
 * Forwards the provider-routed `PUT /sessions/{id}/account` answer once it
 * confirms the requested account: a Codex switch applied or queued behind the
 * running turn, or a Claude switch queued for the next resume or applied by a
 * restart, in which case `session_incarnation` names the new runtime.
 */
export function forwardSessionAccountDaemon(
  res: ServerResponse,
  r: DaemonResult,
  requestedAccount: string,
  expectedSessionIncarnation: string,
): void {
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: boolean;
    data?: Record<string, unknown>;
    error?: { code?: unknown; details?: unknown };
  } | undefined;
  if (!ok2xx || body?.ok === false) {
    const refused = r.status === 422 && body?.error?.code === "claude-account-switch-refused" ? refusedClaudeSwitch(body.error) : undefined;
    if (refused) {
      sendJson(res, 422, { ok: false, error: refused });
      return;
    }
    if (!ok2xx && body?.error?.code === "claude-account-recheck-refused") {
      sendJson(res, r.status, { ok: false, error: refusedClaudeRecheck(body.error) });
      return;
    }
    if (!ok2xx && body?.error?.code === CONVERSATION_SWITCH_UNFOLLOWED_CODE) {
      // The daemon answers 500, which clients read as an unknown outcome, but it refuses before it
      // stops or writes anything. The ids in its details stay out; the session list has them.
      // The details do not say whether the session is stopped, so the text covers both states.
      const details = body.error.details as { conversation_switch?: unknown } | null | undefined;
      const reason = normalizeConversationSwitch(details?.conversation_switch)?.reason ?? "unknown";
      sendJson(res, 409, { ok: false, error: { code: CONVERSATION_SWITCH_UNFOLLOWED_CODE,
        message: `The provider is in another conversation than the one this session is bound to. ${conversationSwitchExplanation(reason)} ${conversationSwitchWaysOut(reason)} If the session is stopped, use Recover instead; it opens the bound conversation.` } });
      return;
    }
    sendJson(res, ok2xx ? 502 : r.status, {
      ok: false,
      error: safeDaemonError(body?.error?.code, "account switch failed"),
    });
    return;
  }
  const provider = switchedAccountProvider(body?.data);
  const field = `${provider}_account` as const;
  const account = normalizeAccountStatus(provider, body?.data?.[field]);
  const responseSessionIncarnation = body?.data?.session_incarnation;
  if (
    !account
    || !confirmsAccountSwitch(
      provider,
      account,
      requestedAccount,
      expectedSessionIncarnation,
      responseSessionIncarnation,
    )
  ) {
    sendJson(res, 502, {
      ok: false,
      error: { message: `invalid ${ACCOUNT_PROVIDER_LABELS[provider]} account daemon response` },
    });
    return;
  }
  sendJson(res, r.status, {
    ok: true,
    data: {
      ...(typeof responseSessionIncarnation === "string" ? { session_incarnation: responseSessionIncarnation } : {}),
      [field]: account,
    },
  });
}

/** Why the host cannot run the requested or default mode; the client has the text for each code. */
function sessionModeRefusal(code: string | undefined, reasonCode: unknown): { reason_code: string } | undefined {
  const reason_code = code === "session-mode-unsupported" ? safeErrorCode(reasonCode) : undefined;
  return reason_code ? { reason_code } : undefined;
}

/** Startup refusal fields for the creating principal, excluding runtime diagnostics. */
export function createDaemonRefusal(r: DaemonResult): { code: string; reason: string; message: string } | undefined {
  const body = r.body as { error?: { code?: unknown; message?: unknown; details?: { reason?: unknown } } } | undefined;
  const error = body?.error;
  const reason = error?.code === "start-failed" ? safeErrorCode(error.details?.reason) : undefined;
  return reason && typeof error?.message === "string" && error.message
    ? { code: "start-failed", reason, message: error.message }
    : undefined;
}

export function forwardCreateDaemon(res: ServerResponse, requestBody: unknown, r: DaemonResult): void {
  const providerResumeId = providerResumeIdOf(requestBody);
  if (providerResumeId !== undefined && r.status >= 200 && r.status < 300 && !confirmsProviderResume(r.body, providerResumeId)) {
    sendJson(res, 502, {
      ok: false,
      error: {
        code: "provider-resume-unsupported-daemon",
        message: "machine daemon did not confirm provider resume import",
      },
    });
    return;
  }
  const requestedAgentProfile = agentProfileOf(requestBody);
  const requestedAgent = agentOf(requestBody);
  const ok2xx = r.status >= 200 && r.status < 300;
  const body = r.body as {
    ok?: boolean;
    data?: { session?: unknown };
    error?: {
      code?: unknown;
      details?: {
        reason?: unknown;
        reason_code?: unknown;
        max_active_sessions?: unknown;
        active_sessions?: unknown;
        unknown_sessions?: unknown;
        retryable?: unknown;
        recovery?: { safe_to_retry?: unknown };
      };
    };
  } | undefined;
  if (!ok2xx || body?.ok === false || !body?.data?.session || typeof body.data.session !== "object" || Array.isArray(body.data.session)) {
    const error = safeDaemonError(body?.error?.code, "session creation failed", body?.error?.details?.reason);
    const details = body?.error?.details;
    const refusal = createDaemonRefusal(r) ?? sessionModeRefusal(error.code, details?.reason_code);
    // A complete runtime capacity refusal proves that creation never started.
    // Project only its numeric counts and explicit safe-retry flags.
    const capacityProof = error.code === "session-capacity-exceeded"
      && typeof details?.max_active_sessions === "number" && Number.isFinite(details.max_active_sessions)
      && typeof details.active_sessions === "number" && Number.isFinite(details.active_sessions)
      && details.active_sessions >= details.max_active_sessions
      && details.retryable === true && details.recovery?.safe_to_retry === true
      ? {
          max_active_sessions: details.max_active_sessions,
          active_sessions: details.active_sessions,
          ...(Number.isSafeInteger(details.unknown_sessions) && (details.unknown_sessions as number) >= 0
            ? { unknown_sessions: details.unknown_sessions }
            : {}),
          retryable: true,
          recovery: { safe_to_retry: true },
        }
      : undefined;
    // The broker rejecting the account is a refused request, as it is for an account switch, not a server failure.
    const status = error.code === "claude-account-broker-rejected" ? 422 : r.status;
    sendJson(res, ok2xx ? 502 : status, {
      ok: false,
      error: { ...error, ...(capacityProof || refusal ? { details: capacityProof ?? refusal } : {}) },
    });
    return;
  }
  const session = body.data.session as Record<string, unknown>;
  const sanitizedSession = projectCreatedSession(session);
  if (!sanitizedSession) {
    sendJson(res, 502, { ok: false, error: { message: "invalid create-session daemon response" } });
    return;
  }
  const requestedId = typeof (requestBody as { id?: unknown }).id === "string"
    ? (requestBody as { id: string }).id
    : undefined;
  if (requestedId !== undefined && sanitizedSession.id !== requestedId) {
    sendJson(res, 502, { ok: false, error: { message: "daemon did not confirm the requested session id" } });
    return;
  }
  if (
    requestedAgentProfile !== undefined
    && (
      sanitizedSession.agent_profile !== requestedAgentProfile
      || sanitizedSession.agent !== requestedAgent
    )
  ) {
    sendJson(res, 502, {
      ok: false,
      error: {
        code: "agent-profile-unsupported-daemon",
        message: "machine daemon did not confirm the requested agent launch profile",
      },
    });
    return;
  }
  const sessionIncarnation = typeof sanitizedSession.session_incarnation === "string"
    ? sanitizedSession.session_incarnation
    : undefined;
  for (const provider of ACCOUNT_PROVIDERS) {
    const field = `${provider}_account` as const;
    const account = normalizeAccountStatus(provider, session[field]);
    const requestedAccount = requestAccountOf(requestBody, provider);
    if (
      requestedAccount !== undefined
      && (
        !account
        || !sessionIncarnation
        || !confirmsCreatedAccountBinding(account, requestedAccount, sessionIncarnation)
      )
    ) {
      sendJson(res, 502, {
        ok: false,
        error: {
          code: `${provider}-account-unsupported-daemon`,
          message: `machine daemon did not confirm the requested ${ACCOUNT_PROVIDER_LABELS[provider]} account`,
        },
      });
      return;
    }
    if (account) sanitizedSession[field] = account;
  }
  sendJson(res, r.status, {
    ok: true,
    data: { session: sanitizedSession },
  });
}

function agentProfileOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return normalizeAgentLaunchProfileId((value as { agent_profile?: unknown }).agent_profile);
}

function agentOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const agent = (value as { agent?: unknown }).agent;
  return typeof agent === "string" ? agent : undefined;
}

function requestAccountOf(value: unknown, provider: AccountProvider): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  const account = body.agent === provider ? body.account : undefined;
  return typeof account === "string" ? account : undefined;
}

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9._-]{1,64}$/.test(value) ? value : undefined;
}

// Account errors both providers report, as `<provider>-account-<suffix>` (and
// `invalid-<provider>-account`). Provider-only conditions are listed below.
function sharedAccountErrorMessages(): Record<string, string> {
  const messages: Record<string, string> = {};
  for (const provider of ACCOUNT_PROVIDERS) {
    const label = ACCOUNT_PROVIDER_LABELS[provider];
    messages[`invalid-${provider}-account`] = `${label} account nickname is invalid`;
    messages[`${provider}-account-unknown`] = `${label} account is not configured on this machine`;
    messages[`${provider}-account-unsupported`] = `${label} account selection is unavailable on this machine`;
    messages[`${provider}-account-agent-conflict`] = `${label} account selection requires a ${label} session`;
    messages[`${provider}-account-provider-resume-conflict`] =
      `${label} account selection cannot be combined with provider resume`;
    messages[`${provider}-account-session-incarnation-conflict`] = "session changed; refresh before switching accounts";
  }
  return messages;
}

const SAFE_DAEMON_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  "display-revision-conflict": "Session display metadata changed; refresh and retry.",
  "title-mode-pinned": "Automatic retitle is disabled for this session.",
  "invalid-json-body": "The request body is invalid.",
  "session-not-found": "Session not found.",
  "refresh-unsupported-agent": "Only Claude and Codex sessions can be refreshed.",
  ...sharedAccountErrorMessages(),
  "invalid-agent": "agent is invalid",
  "missing-cwd": "working directory is required",
  "cwd-unavailable": "working directory is unavailable",
  "cwd-not-directory": "working directory is not a directory",
  "invalid-session-id": "session id is invalid",
  "session-exists": "session already exists",
  "session-capacity-exceeded": "Host session limit reached.",
  "invalid-provider-resume-id": "provider resume id is invalid",
  "provider-resume-not-found": "provider resume session was not found",
  "provider-resume-ambiguous": "provider resume session is ambiguous",
  "provider-resume-agent-args-conflict": "provider resume cannot be combined with agent arguments",
  "provider-resume-cwd-conflict": "provider resume cannot be combined with a working directory",
  "provider-resume-prompt-conflict": "provider resume cannot be combined with an initial prompt",
  "invalid-session-mode": "session mode must be terminal or structured",
  "session-mode-not-selectable": "this agent has no choice of session mode",
  "session-mode-unsupported": "this machine cannot run the session in that mode",
  "session-mode-resume-unsupported": "a resumed conversation cannot start in structured mode",
  "session-mode-config-invalid": "the machine's default session mode cannot be read; choose a mode",
  "provider-session-unavailable": "this session has no provider history identity to archive",
  "session-has-live-children": "this session still has child sessions; close them before archiving or deleting it",
  "session-incarnation-conflict": "session changed; refresh before archiving",
  "history-archive-write-failed": "session history metadata could not be stored",
  "history-session-not-found": "session history was not found; refresh History and try again",
  "history-resume-not-supported": "this history session cannot be resumed",
  "history-resume-identity-mismatch": "session history identity changed; refresh History and try again",
  "history-resume-profile-unavailable": "history resume profile is unavailable; refresh History and try again",
  "history-resume-account-unavailable": "the account saved with this conversation is not available on this machine; no session was started",
  "claude-account-binding-invalid": "the session's account record is invalid; the session was not archived",
  "codex-account-binding-invalid": "the session's account record is invalid; the session was not archived",
  "provider-session-already-running": "this provider session is already running",
  "history-session-live": "this conversation is already open; switching to its live session",
  "history-read-failed": "session history could not be read; refresh History and try again",
  "reserved-agent-arg": "agent arguments contain a reserved option",
  "unsupported-run-agent": "agent is not supported",
  "unknown-agent-profile": "agent launch profile is unknown",
  "agent-profile-agent-conflict": "agent launch profile does not match the requested agent",
  "agent-profile-unavailable": "agent launch profile is unavailable",
  "agent-profile-metadata-unavailable": "agent launch profile resume metadata is unavailable",
  "agent-profile-context-mismatch": "agent launch profile resume context changed",
  // One code covers every refused setting, so the text names no single cause.
  "agy-account-invalid": "Antigravity account nickname is invalid",
  "agy-account-unavailable": "Antigravity account is unavailable",
  "agy-account-exhausted": "Antigravity account has no remaining quota for this request",
  "agy-account-usage-unverified": "Antigravity account usage could not be verified",
  "agy-account-root-unset": "Antigravity account directory is not configured",
  "agy-account-root-invalid": "Antigravity account directory is invalid",
  "agy-model-unsupported": "Antigravity model selection requires a fresh Antigravity session",
  "agy-model-unverified": "Selected Antigravity model could not be verified",
  "launch-env-key-duplicate": "A launch environment setting was specified more than once",
  "agy-not-logged-in": "Antigravity is not signed in on this machine",
  "agy-autonomous-config-unverified": "Antigravity can't start here. Use a folder inside a Git checkout, and check that no hooks, plugins or MCP servers are configured for it.",
  // A Codex switch applies live, between turns, to the running app-server.
  "codex-account-session-busy": "wait for the current Codex turn to finish before switching accounts",
  "codex-account-binding-superseded": "a newer Codex account switch replaced this request",
  "codex-account-not-bound": "the selected Codex account is not ready",
  "codex-account-runtime-changed": "session runtime changed; refresh before switching accounts",
  // A Claude launch profile owns its configuration directory, and a Claude
  // switch prepares that directory before it restarts the session.
  "claude-account-profile-conflict": "Claude account selection cannot be combined with a launch profile",
  "claude-account-switch-refused": "the new Claude account could not be prepared; the running session was left unchanged",
  "claude-account-dir-unsafe": "the Claude account directory failed its safety check",
  "claude-account-broker-rejected": "the Claude account broker rejected the account",
  "codex-app-server-capability-unavailable": "Installed Codex does not support account selection; update Codex or use the default account",
  "session-termination-failed": "the recorded session runtime could not be stopped safely; inspect Maintenance before retrying",
};

function safeDaemonError(codeValue: unknown, fallback: string, reasonValue?: unknown): { code?: string; message: string } {
  const code = safeErrorCode(codeValue);
  const reason = safeErrorCode(reasonValue);
  const terminationMessage = reason === "session-still-running" || reason === "process-still-running"
    ? "the recorded session runtime is still live; retry, or resolve the runtime from Maintenance"
    : reason === "verification-failed"
      ? "the recorded session runtime could not be verified; inspect Maintenance before retrying"
      : reason === "runtime-identity-mismatch" || reason === "runtime-identity-changed"
        ? "the recorded session runtime identity changed; refresh Maintenance before retrying"
        : undefined;
  const message = code === "session-termination-failed" && terminationMessage
    ? terminationMessage
    : code === undefined ? undefined : SAFE_DAEMON_ERROR_MESSAGES[code];
  if (message !== undefined) return { code, message };
  if (code === undefined) return { message: fallback };
  // A well-formed code without a safe message still names the cause; the
  // daemon's message and details stay private. Log the slugs so the edge
  // operator can diagnose it (#712).
  console.warn(`edge: daemon error without a safe message (${fallback}): code=${code} reason=${reason ?? "none"}`);
  return { code, message: fallback };
}

function projectCreatedSession(session: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof session.id !== "string" || typeof session.agent !== "string") return null;
  const projected: Record<string, unknown> = { id: session.id, agent: session.agent };
  const { model } = normalizeSessionModelSettings(session);
  if (model !== null) projected.model = model;
  if (session.launch_notice === "written" || session.launch_notice === "not-requested" || session.launch_notice === "unavailable") projected.launch_notice = session.launch_notice;
  if (Object.hasOwn(session, "workspace")) projected.workspace = normalizeSessionWorkspace(session.workspace);
  const origin = normalizeSessionOrigin(session.origin);
  if (origin) projected.origin = origin;
  const launchEnv = normalizeSessionLaunchEnv(session.launch_env);
  if (launchEnv !== undefined) projected.launch_env = launchEnv;
  const agentProfile = normalizeAgentLaunchProfileId(session.agent_profile);
  if (agentProfile) projected.agent_profile = agentProfile;
  for (const field of [
    "mode", "cwd", "status", "session_incarnation", "created_at", "updated_at",
    "last_terminal_activity_at", "runtime_started_at", "attach_command", "ssh_attach_command",
  ] as const) {
    if (typeof session[field] === "string") projected[field] = session[field];
  }
  for (const field of ["title", "repo_name"] as const) {
    if (typeof session[field] === "string" || session[field] === null) projected[field] = session[field];
  }
  // The same rules as a session row, so a new session opens in the right view at once.
  const row = projectPublicAgentSession(session);
  for (const field of ["session_mode", "session_controls", "terminal", "terminal_input"] as const) {
    if (row[field] !== undefined) projected[field] = row[field];
  }
  if (typeof session.title_revision === "number" && Number.isSafeInteger(session.title_revision)) {
    projected.title_revision = session.title_revision;
  }
  if (session.title_mode === "auto" || session.title_mode === "pinned") projected.title_mode = session.title_mode;
  if (Number.isSafeInteger(session.display_revision) && Number(session.display_revision) >= 0) {
    projected.display_revision = session.display_revision;
  }
  const titleState = normalizeSessionTitleState(session.title_state);
  if (titleState) projected.title_state = titleState;
  if (session.title_state_supported === true) projected.title_state_supported = true;
  if (typeof session.resumable === "boolean") projected.resumable = session.resumable;
  const providerResume = projectProviderResume(session.provider_resume);
  if (providerResume) projected.provider_resume = providerResume;
  const autoResume = normalizeAutoResumeStatus(session.auto_resume);
  if (autoResume) projected.auto_resume = autoResume;
  if (Object.hasOwn(session, "startup")) {
    projected.startup = normalizeStartupStatus(session.startup);
  }
  return projected;
}

function projectProviderResume(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const field of ["provider", "session_id", "captured_at", "capture_method"] as const) {
    if (typeof raw[field] === "string") projected[field] = raw[field];
  }
  if (Array.isArray(raw.resume_args) && raw.resume_args.every((item) => typeof item === "string")) {
    projected.resume_args = raw.resume_args;
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

export function forwardGlanceDaemon(res: ServerResponse, r: DaemonResult): void {
  forwardDaemon(res, { ...r, body: normalizeStartupProjection(r.body, "glance") });
}

function normalizeStartupProjection(body: unknown, projectionKey: "session" | "glance"): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const envelope = body as Record<string, unknown>;
  const data = envelope.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return body;
  const projection = (data as Record<string, unknown>)[projectionKey];
  if (!projection || typeof projection !== "object" || Array.isArray(projection) || !Object.hasOwn(projection, "startup")) {
    return body;
  }
  return {
    ...envelope,
    data: {
      ...data,
      [projectionKey]: {
        ...projection,
        startup: normalizeStartupStatus((projection as Record<string, unknown>).startup),
      },
    },
  };
}

function providerResumeIdOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const body = value as { provider_resume_id?: unknown; resume_id?: unknown };
  const id = body.provider_resume_id ?? body.resume_id;
  return typeof id === "string" ? id.trim() : undefined;
}

function confirmsProviderResume(body: unknown, providerResumeId: string): boolean {
  const response = body as { ok?: boolean; data?: { session?: { provider_resume?: { session_id?: unknown } } } } | undefined;
  if (response?.ok === false) {
    return true;
  }
  return response?.data?.session?.provider_resume?.session_id === providerResumeId;
}
