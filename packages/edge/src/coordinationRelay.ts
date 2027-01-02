import { acceptsAgentArgs } from "./agentArgs.ts";
import { ACCOUNT_UPDATE_MESSAGE, accountCapabilityError, hasLegacyAccount, projectAccount, refusedAccount, type SessionAccountCheck } from "./createAccount.ts";
import { createSessionTimeoutMs, isAccountProvider, isSessionMode, normalizeAccountNickname } from "@agent-console/shared/api";
import { normalizeSessionLineageRef, normalizeSessionRole, SESSION_LINEAGE_SCHEMA } from "@agent-console/shared/lineage";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { publicDispatchedBy, type AccessStore, type SessionDispatcher, type SessionStartMark, type ResumeMoveReceiptKey } from "./accessStore.ts";
import { singleBearerToken, timingSafeEqualStr } from "./auth.ts";
import type { ConsoleStartServiceConfig, CoordinationRelayConfig, CrossOwnerMessagingRule, EdgeConfig, MachineConfig, MessagingSelector, PrincipalConfig, ServiceCapability } from "./config.ts";
import { readJsonBody, readRawBody, RequestBodyTooLargeError, sendJson } from "./http.ts";
import { handleInboxRequest, readInboxJson } from "./companionInbox.ts";
import { InboxError, type CompanionInboxStore } from "./companionInboxStore.ts";
import { BoardQueryError, buildBoardView, parseBoardQuery, type BoardView } from "./board/query.ts";
import { boardViewForRequest } from "./board/routes.ts";
import type { BoardService } from "./board/service.ts";
import type { BoardSessionRef } from "./board/record.ts";
import type { OutboxStore } from "./outboxStore.ts";
import { handleSuccessionStop, handleSuccessionStopGrant, isSuccessionStopGrantPath, isSuccessionStopPath } from "./successionStop.ts";
import { projectWakeStatus, wakeUnavailable, type WakeStatus } from "./wakeStatus.ts";

import {
  moveRefusal, parseResumeMoveRead, parseResumeMoveRequest, projectResumeMoveReply, reconcileResumeMove, resumeMoveBindingHeader,
  resumeMoveDigest, startDecision, uniqueKeys, type ResumeMoveReply, type ResumeMoveRequest, type ResumeMoveRoute,
} from "./resumeMove.ts";

const EXCLUSION_SCHEMA = "agent-session.remote-exclusion.v1";
const EXCLUSION_RECEIPT_SCHEMA = "agent-session.remote-exclusion-receipt.v1";
const EXCLUDED = "excluded";
const RECIPIENT_RETIRED = "recipient-retired";
const RECIPIENT_UNKNOWN = "recipient-unknown";
const RECIPIENT_RESTARTED = "recipient-restarted";
const PRE_INGRESS = "pre-ingress";
const EXCLUSION_REFUSALS = new Map([
  ["idempotency-key-conflict", 409], ["invalid-json-body", 400], ["remote-message-invalid", 422],
  ["unauthorized", 401], ["coordination-unauthorized", 401], ["remote-messaging-unavailable", 503],
]);
const INELIGIBLE_REASONS = new Set(["coverage-gap", "evidence-storage-full", "expired", "recipient-active", RECIPIENT_RESTARTED]);
const MESSAGE_SCHEMA_V1 = "agent-session.remote-message.v1";
const MESSAGE_SCHEMA_V2 = "agent-session.remote-message.v2";
const MESSAGE_SCHEMA_V3 = "agent-session.remote-message.v3";
const TRANSFER_SCHEMA_V1 = "agent-session.remote-transfer.v1";
const SERVICE_MESSAGE_SCHEMA_V1 = "agent-session.remote-service-message.v1";
const SERVICE_MESSAGE_SCHEMA_V2 = "agent-session.remote-service-message.v2";
const SERVICE_SELECTOR = /^[A-Za-z0-9._-]{1,128}$/;
const CATEGORIES = new Set(["uncategorized", "progress", "handoff", "blocker", "decision", "report"]);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_FORWARD_HOPS = 8;
const MAX_RECIPIENT_TRANSFERS = 8;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TTL_SECONDS = 7 * 24 * 3600;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
interface Identity { machine: string; session_id: string; session_incarnation: string }
interface ServiceOrigin { machine: string; service_id: string; service_generation: string }
interface Envelope {
  schema_version: typeof MESSAGE_SCHEMA_V1 | typeof MESSAGE_SCHEMA_V2 | typeof MESSAGE_SCHEMA_V3 | typeof TRANSFER_SCHEMA_V1 | typeof SERVICE_MESSAGE_SCHEMA_V1 | typeof SERVICE_MESSAGE_SCHEMA_V2;
  message_id: string;
  from: Identity | ServiceOrigin;
  to: Identity;
  body: string;
  body_sha256: string;
  created_at_epoch: number;
  expires_at_epoch: number;
  reply_to?: string | null;
  reply_by_epoch?: number;
  reply_depth: number;
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function identity(value: unknown): Identity | null {
  const entry = object(value);
  // Machine labels are inventory identities, not session identifiers. Existing
  // configured labels such as user@host retain their exact spelling; routing
  // and authorization below require an exact configured inventory match.
  if (!entry || Object.keys(entry).length !== 3
    || typeof entry.machine !== "string" || entry.machine.length === 0 || Buffer.byteLength(entry.machine) > 128
    || ![entry.session_id, entry.session_incarnation].every(v => typeof v === "string" && SAFE_ID.test(v))) return null;
  return entry as unknown as Identity;
}
function exactKeys(entry: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(entry).length === keys.length && keys.every(key => Object.hasOwn(entry, key));
}
function sameIdentity(left: Identity, right: Identity): boolean {
  return left.machine === right.machine && left.session_id === right.session_id && left.session_incarnation === right.session_incarnation;
}
function epoch(value: unknown): value is number {
  return Number.isSafeInteger(value);
}
function serviceOrigin(value: unknown): value is ServiceOrigin {
  const origin = object(value);
  return !!origin && exactKeys(origin, ["machine", "service_id", "service_generation"])
    && typeof origin.machine === "string" && origin.machine.length > 0 && Buffer.byteLength(origin.machine) <= 128
    && [origin.service_id, origin.service_generation].every(value => typeof value === "string" && SERVICE_SELECTOR.test(value));
}
// Historical identities are untrusted daemon-attested provenance. Only the
// immediate envelope sender/recipient participate in ownership and live checks.
function validForwarding(value: unknown, entry: Record<string, unknown>, now: number, { collectedReply, returned }: { collectedReply: boolean; returned: boolean }): boolean {
  const root = object(value);
  if (!root || !exactKeys(root, ["attestation", "original_message_id", "original_sender", "original_recipient",
    "original_created_at_epoch", "original_expires_at_epoch", "body_sha256", "hops"])
    || root.attestation !== "forwarder" || typeof root.original_message_id !== "string" || !UUID.test(root.original_message_id)
    || root.body_sha256 !== entry.body_sha256
    || !epoch(root.original_created_at_epoch) || !epoch(root.original_expires_at_epoch)
    || root.original_created_at_epoch > now + 60 || root.original_expires_at_epoch <= root.original_created_at_epoch
    || root.original_expires_at_epoch - root.original_created_at_epoch > MAX_TTL_SECONDS
    || (entry.expires_at_epoch as number) > root.original_expires_at_epoch
    || !Array.isArray(root.hops) || root.hops.length === 0 || root.hops.length > MAX_FORWARD_HOPS) return false;
  const originalSender = identity(root.original_sender);
  const originalRecipient = identity(root.original_recipient);
  if ((!originalSender && !serviceOrigin(root.original_sender)) || !originalRecipient) return false;
  const participants: Identity[] = originalSender ? [originalSender, originalRecipient] : [originalRecipient];
  let previousRecipient = originalRecipient;
  let previousTime = root.original_created_at_epoch;
  const hops: readonly unknown[] = root.hops;
  let transferCount = 0;
  let lastTransfer: { messageId: string; revision: number } | null = null;
  for (const [index, value] of root.hops.entries()) {
    const hop = object(value);
    if (!hop || !exactKeys(hop, ["source_message_id", "source_revision", "forwarder", "recipient", "forwarded_at_epoch",
      ...(Object.hasOwn(hop, "recipient_transfers") ? ["recipient_transfers"] : [])])
      || typeof hop.source_message_id !== "string" || !UUID.test(hop.source_message_id)
      || (index === 0 && hop.source_message_id !== root.original_message_id)
      || !Number.isSafeInteger(hop.source_revision) || (hop.source_revision as number) < 1
      || !epoch(hop.forwarded_at_epoch) || hop.forwarded_at_epoch < previousTime || hop.forwarded_at_epoch > now + 60) return false;
    if (lastTransfer && (hop.source_message_id !== lastTransfer.messageId
      || (hop.source_revision as number) <= lastTransfer.revision)) return false;
    const forwarder = identity(hop.forwarder);
    const recipient = identity(hop.recipient);
    if (!forwarder || !recipient || !sameIdentity(forwarder, previousRecipient)
      || participants.some((prior, position) => prior.machine === recipient.machine && prior.session_id === recipient.session_id
        && !(collectedReply && originalSender && position === 0 && index === hops.length - 1))) return false;
    if (index === root.hops.length - 1 && !returned
      && (!sameIdentity(forwarder, entry.from as Identity) || !sameIdentity(recipient, entry.to as Identity))) return false;
    participants.push(recipient);
    previousRecipient = recipient;
    previousTime = hop.forwarded_at_epoch;
    lastTransfer = null;
    const transfers = Object.hasOwn(hop, "recipient_transfers") ? hop.recipient_transfers : [];
    if (!Array.isArray(transfers) || (transferCount += transfers.length) > MAX_RECIPIENT_TRANSFERS
      // Incoming claims cannot retarget the authenticated destination. Carry
      // evidence is appended locally by the receiving controller, then retained
      // on historical hops when the resumed recipient forwards a fresh hop.
      || (index === root.hops.length - 1 && !returned && transfers.length !== 0)) return false;
    for (const value of transfers) {
      const transfer = object(value);
      if (!transfer || !exactKeys(transfer, ["message_id", "from", "to", "controller", "source_revision", "transferred_at_epoch"])
        || typeof transfer.message_id !== "string" || !UUID.test(transfer.message_id)
        || !Number.isSafeInteger(transfer.source_revision) || (transfer.source_revision as number) < 1
        || !epoch(transfer.transferred_at_epoch) || transfer.transferred_at_epoch < previousTime
        || transfer.transferred_at_epoch > now + 60) return false;
      const from = identity(transfer.from);
      const to = identity(transfer.to);
      const controller = identity(transfer.controller);
      if (!from || !to || !controller || !sameIdentity(from, previousRecipient)
        || from.machine !== to.machine || from.session_id !== to.session_id
        || from.session_incarnation === to.session_incarnation
        // The controller is the hop's forwarder, or for a same-session resume
        // carry the transfer's own from address (agent-session >= 1.33.1).
        || (!sameIdentity(controller, forwarder) && !sameIdentity(controller, from))
        || controller.machine !== from.machine
        || (lastTransfer && (transfer.message_id !== lastTransfer.messageId
          || (transfer.source_revision as number) <= lastTransfer.revision))) return false;
      previousRecipient = to;
      previousTime = transfer.transferred_at_epoch;
      lastTransfer = { messageId: transfer.message_id, revision: transfer.source_revision as number };
    }
  }
  return !returned || sameIdentity(previousRecipient, entry.from as Identity);
}
/**
 * These options are only for a coordinator handover. With `collectedReply` the caller has proved the link of the
 * reply, so its original sender may be the final recipient. Every other repeated participant stays refused. With
 * `returned` the chain ends at the sender, because a return is no hop of it. The caller then checks the recipient.
 * With `withoutBody` the message stays on its host, and the envelope must not show it.
 */
export function envelope(value: unknown, { collectedReply = false, returned = false, withoutBody = false } = {}): Envelope | null {
  const entry = object(value);
  if (!entry) return null;
  const service = entry.schema_version === SERVICE_MESSAGE_SCHEMA_V1 || entry.schema_version === SERVICE_MESSAGE_SCHEMA_V2;
  const v3 = entry.schema_version === MESSAGE_SCHEMA_V3;
  const transfer = entry.schema_version === TRANSFER_SCHEMA_V1;
  // A transfer has the v2 fields and limits, but must carry its forwarding evidence.
  const v2 = transfer || entry.schema_version === MESSAGE_SCHEMA_V2 || entry.schema_version === SERVICE_MESSAGE_SCHEMA_V2;
  const keys = ["schema_version", "message_id", "from", "to", "body", "body_sha256", "created_at_epoch", "expires_at_epoch", "reply_to", "reply_depth", "reply_by_epoch"];
  if (v2 || v3) keys.push("category", "forwarding");
  if (v3) keys.push("expect_label");
  if (Object.keys(entry).some(key => !keys.includes(key))) return null;
  const now = Math.floor(Date.now() / 1000);
  if ((entry.schema_version !== MESSAGE_SCHEMA_V1 && !v2 && !v3 && !service) || typeof entry.message_id !== "string" || !UUID.test(entry.message_id)
    || !(service ? serviceOrigin(entry.from) : identity(entry.from)) || !identity(entry.to)
    || (transfer && entry.forwarding == null)
    || (service && (entry.reply_to != null || entry.reply_depth !== 0 || entry.forwarding != null))
    || typeof entry.body_sha256 !== "string" || (withoutBody ? Object.hasOwn(entry, "body") || !/^[a-f0-9]{64}$/.test(entry.body_sha256)
      : typeof entry.body !== "string" || Buffer.byteLength(entry.body) > MAX_BODY_BYTES || entry.body.length === 0
        || createHash("sha256").update(entry.body).digest("hex") !== entry.body_sha256)
    || !Number.isSafeInteger(entry.created_at_epoch) || !Number.isSafeInteger(entry.expires_at_epoch)
    || (entry.created_at_epoch as number) > now + 60 || (entry.created_at_epoch as number) < 0
    || (entry.expires_at_epoch as number) <= (entry.created_at_epoch as number)
    || (entry.expires_at_epoch as number) - (entry.created_at_epoch as number) > MAX_TTL_SECONDS
    || (Object.hasOwn(entry, "reply_by_epoch") && (!epoch(entry.reply_by_epoch)
      || entry.reply_by_epoch <= (entry.created_at_epoch as number)
      || entry.reply_by_epoch - (entry.created_at_epoch as number) > MAX_TTL_SECONDS))
    || !Number.isInteger(entry.reply_depth) || (entry.reply_depth as number) < 0 || (entry.reply_depth as number) > 16
    || (entry.reply_to !== undefined && entry.reply_to !== null && (typeof entry.reply_to !== "string" || !SAFE_ID.test(entry.reply_to)))) return null;
  if ((v2 || v3) && ((!v3 && entry.category == null && entry.forwarding == null)
    || (entry.category != null && (typeof entry.category !== "string" || !CATEGORIES.has(entry.category)))
    || (entry.forwarding != null && !validForwarding(entry.forwarding, entry, now, { collectedReply, returned })))) return null;
  if (v3) {
    const label = object(entry.expect_label);
    if (!label || !exactKeys(label, ["key", "value"])
      || typeof label.key !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(label.key)
      || typeof label.value !== "string" || label.value.length === 0 || Buffer.byteLength(label.value) > 256
      || /[\u0000-\u001f\u007f-\u009f]/u.test(label.value)
      || entry.reply_to != null || entry.forwarding != null) return null;
  }
  return entry as unknown as Envelope;
}
class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, string | number>;
  constructor(status: number, code: string, message: string, details?: Record<string, string | number>) {
    super(message); this.status = status; this.code = code; this.details = details;
  }
}
function fail(status: number, code: string, message: string, details?: Record<string, string | number>): never {
  throw new RelayError(status, code, message, details);
}

// The coordination create request bodies are read with this limit. An oversize
// body is a distinct typed refusal naming the limit, never the generic
// invalid-request, so a caller can tell it apart from a malformed request.
const CREATE_BODY_LIMIT_BYTES = 64 * 1024;
function createBodyTooLarge(limitBytes: number): never {
  return fail(413, "request-too-large", `request body exceeds the ${limitBytes}-byte limit`);
}

// Dedicated bounded transport: neither request/response content nor raw upstream
// errors enter the browser debug ring or the process logger. Redirects cannot
// export the operator/ingress credential to an unconfigured destination.
async function requestJson(machine: MachineConfig, path: string, body?: Envelope | Record<string, unknown>, ingressToken?: string, timeoutMs = 10_000, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${machine.url}${path}`, {
      method: body ? "POST" : "GET", redirect: "error", signal: controller.signal,
      headers: { authorization: `Bearer ${machine.token}`, ...(ingressToken ? { "x-agent-session-relay-token": ingressToken } : {}),
        ...(body ? { "content-type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (reader) for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error("response limit"); }
      chunks.push(chunk.value);
    }
    let responseBody: unknown = null;
    try { responseBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
    catch { /* Empty and non-JSON older endpoints remain unsupported. */ }
    return { status: response.status, body: responseBody };
  } finally { clearTimeout(timer); }
}
interface Snapshot { sessions: Record<string, unknown>[]; supported: boolean }
async function snapshot(machine: MachineConfig, timeoutMs = 10_000): Promise<Snapshot> {
  try {
    const result = await requestJson(machine, "/sessions", undefined, undefined, timeoutMs);
    const root = object(result.body);
    const data = object(root?.data);
    if (result.status !== 200 || root?.ok !== true || !data || !Array.isArray(data.sessions)) throw new Error("snapshot unavailable");
    return { sessions: data.sessions.map(object).filter((v): v is Record<string, unknown> => v !== null), supported: object(data.coordination)?.remote_messaging_supported === true };
  } catch { return fail(503, "remote-messaging-unavailable", "machine session snapshot is unavailable"); }
}
function messagingUnavailableReason(snapshot: Snapshot, session: Record<string, unknown>): string | null {
  if (!snapshot.supported) return "daemon-unsupported";
  if (!["advisory", "enforce"].includes(String(session.coordination_mode))) return "coordination-disabled";
  if (session.coordination_available !== true) return "coordination-unavailable";
  return null;
}
function supports(snapshot: Snapshot, session: Record<string, unknown>): boolean {
  return messagingUnavailableReason(snapshot, session) === null;
}
// Only native, fixed startup codes are public diagnostics. Never copy a raw
// upstream startup message, additional fields, or an arbitrary failure code.
const STARTUP_FAILURE_CODES = new Set([
  "runtime-helper-unavailable", "agent-binary-unavailable", "working-directory-unavailable",
  "terminal-runtime-create-failed", "app-server-start-failed", "proxy-start-failed",
  "provider-client-exited", "provider-configuration-rejected", "startup-timeout", "startup-exited",
]);
function peerDiagnostics(snapshot: Snapshot, session: Record<string, unknown>) {
  const runtime_status = session.status === "running" || session.status === "stopped" ? session.status : "unknown";
  const reason = messagingUnavailableReason(snapshot, session);
  const startup = object(session.startup);
  const code = startup?.state === "failed" && typeof startup.failure_code === "string"
    && STARTUP_FAILURE_CODES.has(startup.failure_code) ? startup.failure_code : undefined;
  return { runtime_status, messaging_supported: reason === null, messaging_unavailable_reason: reason,
    ...(code ? { startup_failure_code: code } : {}) };
}
const OWNERSHIP_RECOVERY = "refresh sessions; if the conflict persists, ask the maintainer to recover session ownership with scoped import-owner --repair-session";
// Kept within the 256 bytes a daemon forwards from an aggregator refusal.
const CONTINUITY_RECOVERY = "a board read, mailbox send or session refresh advances it once the machine reports provider continuity; otherwise ask the maintainer to recover session ownership with scoped import-owner --repair-session";
export function continuityConversation(session: Record<string, unknown>, provider: string, incarnation: string, conversation: string): string | null {
  const continuity = object(session.provider_continuity);
  const links = continuity?.links;
  if (continuity?.schema_version !== "agent-session.provider-continuity.v1" || continuity.provider !== provider
    || !Array.isArray(links) || links.length < 1 || links.length > 16) return null;
  let previous: Record<string, unknown> | null = null;
  let starts = false;
  const incarnations = new Set<unknown>();
  const conversations = new Set<unknown>();
  for (const value of links) {
    const link = object(value);
    if (!link || typeof link.kind !== "string" || !["clear", "restart", "resume"].includes(link.kind)
      || ![link.from_incarnation, link.to_incarnation, link.from_conversation, link.to_conversation].every(v =>
        typeof v === "string" && v.trim().length > 0 && Buffer.byteLength(v, "utf8") <= 256 && !/\p{Cc}/u.test(v))
      || !Number.isSafeInteger(link.at_epoch) || (link.at_epoch as number) < 0
      || (link.kind === "clear" ? link.from_conversation === link.to_conversation : link.from_conversation !== link.to_conversation)
      || (previous && (previous.to_incarnation !== link.from_incarnation || previous.to_conversation !== link.from_conversation
        || (previous.at_epoch as number) > (link.at_epoch as number)))) return null;
    if (!previous) { incarnations.add(link.from_incarnation); conversations.add(link.from_conversation); }
    const incarnationChanged = link.from_incarnation !== link.to_incarnation;
    const conversationChanged = link.from_conversation !== link.to_conversation;
    if ((!incarnationChanged && !conversationChanged)
      || (incarnationChanged && incarnations.has(link.to_incarnation))
      || (conversationChanged && conversations.has(link.to_conversation))) return null;
    // A resume can advance only the grant's incarnation after an unseen clear.
    // Check the chain through this source endpoint, before adding its successor.
    if (link.from_incarnation === incarnation && conversations.has(conversation)) starts = true;
    incarnations.add(link.to_incarnation);
    conversations.add(link.to_conversation);
    previous = link;
  }
  const resume = object(session.provider_resume);
  if (!starts || !previous || previous.to_incarnation !== session.session_incarnation
    || resume?.provider !== provider || resume.session_id !== previous.to_conversation) return null;
  return previous.to_conversation as string;
}
function grant(config: EdgeConfig, store: AccessStore, target: Identity, state?: Snapshot): string {
  const grant = store.sessionGrant(target.machine, target.session_id);
  if (!grant) return fail(403, "ownership-unknown", `session ownership is unknown; ${OWNERSHIP_RECOVERY}`);
  if (grant.incarnation !== target.session_incarnation && config.principals.some(p => p.id === grant.principalId && p.interactiveTest)) {
    return fail(409, "session-incarnation-conflict", "session incarnation changed");
  }
  const session = state?.sessions.find(s => s.id === target.session_id);
  const resume = object(session?.provider_resume);
  // Only the configured machine's live snapshot can prove a native resume.
  // Advance the existing owner's exact grant; never rebind identity.
  const live = session && session.status === "running" && session.session_incarnation === target.session_incarnation;
  const nextConversation = live && grant.provider && grant.providerSessionId
    ? continuityConversation(session, grant.provider, grant.incarnation, grant.providerSessionId) : null;
  const advanceContinuity = () => nextConversation !== null && store.advanceSessionContinuity(grant.principalId, target.machine, target.session_id,
    grant.incarnation, grant.providerSessionId!, target.session_incarnation, nextConversation);
  if (grant.incarnation === target.session_incarnation) {
    // A clear keeps the incarnation. Follow each proven one so the grant stays
    // inside the daemon's 16-link window; an unproven one is not a refusal.
    advanceContinuity();
  } else {
    const nativeResume = live && grant.provider && grant.providerSessionId
      && resume?.provider === grant.provider && resume.session_id === grant.providerSessionId;
    const advanced = nativeResume
      ? store.advanceSessionIncarnation(grant.principalId, target.machine, target.session_id, grant.incarnation, target.session_incarnation)
      : advanceContinuity();
    if (!advanced) {
      return fail(409, "session-incarnation-conflict", `session continuity is unproven; ${CONTINUITY_RECOVERY}`);
    }
  }
  return grant.principalId;
}
function current(snapshot: Snapshot, target: Identity): Record<string, unknown> {
  const session = snapshot.sessions.find(s => s.id === target.session_id);
  if (!session) return fail(404, "message-not-found", "session is unavailable");
  if (session.session_incarnation !== target.session_incarnation) return fail(409, "session-incarnation-conflict", "session incarnation changed");
  if (!supports(snapshot, session)) return fail(422, "remote-messaging-unsupported", "remote messaging is unsupported");
  return session;
}
function principalFor(config: EdgeConfig, store: AccessStore, target: Identity, state?: Snapshot): PrincipalConfig {
  const id = grant(config, store, target, state);
  const principal = config.principals.find(p => p.id === id);
  if (!principal || !principal.machines.includes(target.machine)) return fail(403, "machine-forbidden", "machine is not permitted");
  return principal;
}

async function ownedSnapshot(config: EdgeConfig, store: AccessStore, target: Identity, machine: MachineConfig): Promise<Snapshot> {
  const owner = store.sessionGrant(target.machine, target.session_id);
  if (!owner) return fail(403, "ownership-unknown", `session ownership is unknown; ${OWNERSHIP_RECOVERY}`);
  if (!config.principals.some(p => p.id === owner.principalId && p.machines.includes(machine.name))) {
    return fail(403, "machine-forbidden", "machine is not permitted");
  }
  return snapshot(machine);
}

async function ownedRelaySender(config: EdgeConfig, store: AccessStore, from: Identity, machine: MachineConfig) {
  const state = await ownedSnapshot(config, store, from, machine);
  return { from, state, principal: principalFor(config, store, from, state) };
}

// A stopped session has no ready broker, so a transfer proves its exact stopped
// incarnation instead. Without a snapshot, principalFor never advances the grant.
// The missing broker is the only messaging gap allowed.
async function stoppedRelaySender(config: EdgeConfig, store: AccessStore, from: Identity, machine: MachineConfig) {
  const principal = principalFor(config, store, from);
  const state = await snapshot(machine);
  const session = state.sessions.find(s => s.id === from.session_id);
  if (!session) return fail(404, "message-not-found", "session is unavailable");
  if (session.session_incarnation !== from.session_incarnation) return fail(409, "session-incarnation-conflict", "session incarnation changed");
  if (session.status !== "stopped" || session.coordination_available === true) return fail(409, "transfer-source-not-stopped", "transfer source is not proven stopped");
  if (messagingUnavailableReason(state, session) !== "coordination-unavailable") return fail(422, "remote-messaging-unsupported", "remote messaging is unsupported");
  return { from, state, principal };
}

// This policy belongs only to mailbox discovery/delivery. Never use it for
// browser access, board visibility, session creation, or transcript access.
function matchesMessagingSelectors(selectors: readonly MessagingSelector[], consoleRole: "coordinator" | null, session: Record<string, unknown>): boolean {
  return selectors.some(selector => "role" in selector
    ? consoleRole === selector.role
    : session.repo_name === selector.repo_name);
}
function rulesForSender(config: EdgeConfig, store: AccessStore, sender: PrincipalConfig, from: Identity, session: Record<string, unknown>): readonly CrossOwnerMessagingRule[] {
  const ownership = store.sessionGrant(from.machine, from.session_id);
  if (!ownership || ownership.incarnation !== from.session_incarnation || ownership.principalId !== sender.id) return [];
  return (config.crossOwnerMessaging ?? []).filter(rule => rule.from === sender.id
    && (!rule.senders || matchesMessagingSelectors(rule.senders, ownership.consoleRole, session)));
}
function mayMessage(config: EdgeConfig, store: AccessStore, sender: PrincipalConfig, from: Identity, sourceSession: Record<string, unknown>, target: Identity, session: Record<string, unknown>): boolean {
  const ownership = store.sessionGrant(target.machine, target.session_id);
  if (!ownership || ownership.incarnation !== target.session_incarnation) return false;
  const recipient = config.principals.find(p => p.id === ownership.principalId);
  if (!recipient || !recipient.machines.includes(target.machine)) return false;
  if (recipient.id === sender.id) return true;
  return rulesForSender(config, store, sender, from, sourceSession).some(rule => rule.to === recipient.id
    && matchesMessagingSelectors(rule.recipients, ownership.consoleRole, session));
}
const DESTINATION_ERRORS = new Set(["send-label-mismatch", "session-incarnation-conflict", "message-not-found", "remote-messaging-unsupported", "message-expired", "idempotency-key-conflict", "quota-exceeded", "rate-limited", "remote-message-invalid", "invalid-request", "unauthorized", "coordination-unauthorized", "remote-messaging-unavailable", "delivery-unknown"]);

// Match the daemon CLI's content-free quota projection. Raw destination error
// messages, bodies and additional diagnostics never cross the relay boundary.
function quotaDetails(value: unknown): Record<string, string | number> | undefined {
  const details = object(value);
  if (!details) return undefined;
  const kept: Record<string, string | number> = {};
  for (const key of ["quota", "count", "limit", "host", "side"]) {
    const field = details[key];
    if ((typeof field === "number" && Number.isSafeInteger(field) && field >= 0)
      || (typeof field === "string" && Buffer.byteLength(field) <= 128)) kept[key] = field;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

// Creates a fresh session on `machine` claimed for `principal`, recording the
// launch and messaging metadata from `startMark`. Writes the response or returns false without
// writing (and without starting the mark lookup) when `session` is not a valid
// create-session body. `lineage` holds the verified lineage, work, and role
// members to forward in the daemon create body. The lookup never rejects.
// `reserve`, called once the body is valid, supplies the session id, or answers
// the request itself and returns null when no create may follow.
export type OwnedSessionCreator = (principal: PrincipalConfig, machine: MachineConfig, session: Record<string, unknown>, startMark: () => Promise<SessionStartMark>, lineage: Record<string, unknown>, reserve?: () => string | null, recovery?: Identity & { operationId: string }, onClaimed?: (sessionId: string, incarnation: string) => void) => Promise<boolean>;
// Starter kinds whose lineage names a parent (session-lineage-work-v2).
// Legacy starter values still require exact-parent authentication.
const PARENTED_STARTERS = new Set(["session", "main-agent"]);

// The session-lineage-work-v2 members of a relayed start. The caller's daemon
// builds `lineage` and `work` from the caller's record; `role` is what the
// caller asked for, and only a root start (a lineage with no parent, from
// `--no-parent`) may declare a coordinator, so a session cannot make one inside
// its own tree. A lineage that names a parent, and every session or
// main-agent lineage, must name the exact calling session (relay machine,
// session id, and incarnation), which the relay bearer and the caller's grant
// have already authenticated, so a caller cannot attribute a session to
// another parent. The target daemon validates the rest of each member. Absent members (an older
// daemon) are not forwarded.
function relayedLineage(session: Record<string, unknown>, caller: Identity): Record<string, unknown> {
  const forwarded: Record<string, unknown> = {};
  if (session.origin !== undefined) {
    const origin = object(session.origin);
    const parent = object(origin?.parent);
    if (!origin || Object.keys(origin).some(key => key !== "parent") || !parent
      || Object.keys(parent).some(key => key !== "machine" && key !== "session_id")
      || parent.machine !== caller.machine || parent.session_id !== caller.session_id) {
      return fail(400, "origin-invalid", "the origin parent is not the calling session");
    }
    // Origin describes the launcher even for --no-parent starts; it never
    // supplies identity or lineage authority. Rebuild it from the relay caller.
    forwarded.origin = { parent: { machine: caller.machine, session_id: caller.session_id } };
  }
  if (session.lineage !== undefined && session.lineage !== null) {
    const lineage = object(session.lineage);
    const kind = object(lineage?.starter)?.kind;
    if (!lineage || typeof kind !== "string") return fail(400, "lineage-invalid", "invalid session lineage");
    if (PARENTED_STARTERS.has(kind) || (lineage.parent !== null && lineage.parent !== undefined)) {
      const parent = object(lineage.parent);
      if (parent?.machine !== caller.machine || parent.session_id !== caller.session_id
        || parent.session_incarnation !== caller.session_incarnation) {
        return fail(400, "lineage-parent-mismatch", "the lineage parent is not the calling session");
      }
    }
    forwarded.lineage = lineage;
  }
  if (session.work !== undefined && session.work !== null) {
    if (!object(session.work)) return fail(400, "work-ref-invalid", "invalid session work");
    forwarded.work = session.work;
  }
  if (session.role !== undefined) {
    if (session.role !== null && !normalizeSessionRole(session.role)) return fail(400, "role-invalid", "invalid session role");
    if ((session.role === "coordinator" || session.role === "domain-coordinator") && object(forwarded.lineage)?.parent !== null) {
      return fail(400, "role-requires-root", "only a root start may declare the coordinator role");
    }
    forwarded.role = session.role;
  }
  if (session.title_mode !== undefined) {
    if (session.title_mode !== "auto" && session.title_mode !== "pinned") return fail(400, "title-mode-invalid", "invalid title mode");
    forwarded.title_mode = session.title_mode;
  }
  return forwarded;
}
const CREATE_REQUEST_KEYS = ["source_session_id", "source_incarnation", "machine", "session"];
const SERVICE_CREATE_KEYS = ["source_service_id", "source_service_generation", "owner", "machine", "session"];
const SERVICE_BOARD_KEYS = ["source_service_id", "source_service_generation", "owner"];
const SERVICE_PEER_KEYS = ["source_service_id", "source_service_generation"];
// The daemon sets `lineage`; everything else a service may set in `session`.
const SERVICE_SESSION_KEYS = ["agent", "replaces", "cwd", "workspace", "launch_env", "title_mode", "title", "prompt", "agent_args",
  "agent_profile", "account", "lineage", "role", "session_mode", "notice_kind", "notice_source", "notice_id"];
const MACHINE_NAME = /^[\x21-\x7e]{1,128}$/;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
interface ServiceSelectors { serviceId: string; generation: string; owner: string; machine: string }

function serviceSelectors(serviceId: unknown, generation: unknown, owner: unknown, machine: unknown): ServiceSelectors | null {
  if (![serviceId, generation, owner].every(value => typeof value === "string" && SERVICE_SELECTOR.test(value))
    || typeof machine !== "string" || !MACHINE_NAME.test(machine)) return null;
  return { serviceId, generation, owner, machine } as ServiceSelectors;
}

function findServiceAdmission(config: EdgeConfig, relayMachine: string, serviceId: string, generation: string, capability: ServiceCapability): ConsoleStartServiceConfig | undefined {
  return config.consoleStartServices?.find(entry => entry.relay_machine === relayMachine
    && entry.service_id === serviceId && entry.service_generation === generation
    && entry.capabilities.includes(capability));
}

function serviceMachineAllowed(admission: ConsoleStartServiceConfig, principal: PrincipalConfig, machine: string): boolean {
  return admission.machines.includes(machine) && principal.machines.includes(machine);
}

// Binds the selectors to an explicit admission for the authenticated relay
// machine. Keep service refusals off 401, reserved for rejected relay credentials.
function serviceAdmission(config: EdgeConfig, relayMachine: string, selectors: ServiceSelectors): { principal: PrincipalConfig; machine: MachineConfig; admission: ConsoleStartServiceConfig } {
  const admission = findServiceAdmission(config, relayMachine, selectors.serviceId, selectors.generation, "console-start");
  if (!admission) return fail(403, "console-start-service-unauthorized", "the service is not admitted");
  const principal = config.principals.find(p => p.id === selectors.owner);
  if (!principal || !admission.owners.includes(principal.id)) return fail(422, "console-start-service-owner-denied", "the owner is not admitted for this service");
  const machine = config.machines.find(m => m.name === selectors.machine);
  if (!machine || !serviceMachineAllowed(admission, principal, machine.name)) return fail(422, "console-start-service-target-denied", "the machine is not admitted for this service");
  return { principal, machine, admission };
}

function relayServiceAdmission(config: EdgeConfig, origin: ServiceOrigin): ConsoleStartServiceConfig {
  return findServiceAdmission(config, origin.machine, origin.service_id, origin.service_generation, "message")
    ?? fail(403, "coordination-unauthorized", "the service is not admitted");
}

function serviceRecipientOwners(config: EdgeConfig, admission: ConsoleStartServiceConfig, machine: string): string[] {
  return config.principals.filter(principal => admission.owners.includes(principal.id)
    && serviceMachineAllowed(admission, principal, machine)).map(principal => principal.id);
}

// A console-start admission is the service's operator capability. It can
// name a parent, but it cannot impersonate a session opener or set console_role.
function serviceLineage(session: Record<string, unknown>, admittedRole?: string) {
  const lineage = object(session.lineage);
  const starter = object(lineage?.starter);
  const parent = lineage?.parent === null ? null : normalizeSessionLineageRef(lineage?.parent);
  if (!lineage || lineage.schema_version !== SESSION_LINEAGE_SCHEMA || lineage.opener !== null
    || starter?.kind !== "console" || starter.via !== "console" || parent === undefined) {
    return fail(400, "lineage-invalid", "invalid service start lineage");
  }
  if (session.role != null && (!normalizeSessionRole(session.role) || (admittedRole && session.role !== admittedRole))) {
    return fail(400, "role-invalid", "invalid service start role");
  }
  const role = admittedRole ?? session.role;
  if (lineage.parent !== null && (role === "coordinator" || role === "domain-coordinator")) {
    return fail(400, "role-requires-root", "only a root start may declare the coordinator role");
  }
  if (session.title_mode !== undefined && session.title_mode !== "auto" && session.title_mode !== "pinned") return fail(400, "title-mode-invalid", "invalid title mode");
  return { lineage: { ...lineage, parent }, ...(role ? { role } : {}), ...(session.title_mode !== undefined ? { title_mode: session.title_mode } : {}) };
}

function assertReplacementOwnership(store: AccessStore, owner: string, machine: string, replaces: unknown): void {
  if (replaces === undefined) return;
  if (typeof replaces !== "string" || !/^[A-Za-z0-9_-]+$/.test(replaces)) {
    return fail(400, "replaces-invalid", "replaces must be a full session ID using ASCII letters, digits, hyphens or underscores");
  }
  if (!store.ownsSession(owner, machine, replaces)) {
    return fail(403, "replaces-forbidden", "session replacement is not permitted");
  }
}

// The operation id is an idempotency key for the admitted service: a request
// reserves it durably before any daemon call, an identical retry answers from
// the recorded session, and the fingerprint excludes the generation, so a retry
// survives a rotation. A reservation without an ownership grant is in flight or
// failed, and is never recreated: the service submits a new operation id.
async function serviceCreate(config: EdgeConfig, store: AccessStore, relayMachine: string, request: Record<string, unknown>, operationId: unknown, res: ServerResponse, createSession: OwnedSessionCreator): Promise<void> {
  const selectors = serviceSelectors(request.source_service_id, request.source_service_generation, request.owner, request.machine);
  const session = object(request.session);
  const forbidden = session && [...RESUME_OR_IDENTITY_KEYS, "resume", "resume_account_explicit", "agy_account"]
    .find(key => Object.hasOwn(session, key));
  if (forbidden) return fail(400, "invalid-request", `invalid create-session field: ${forbidden}`);
  if (!exactKeys(request, SERVICE_CREATE_KEYS) || !selectors || typeof operationId !== "string" || !UUID_V7.test(operationId)
    || !session || Object.keys(session).some(key => !SERVICE_SESSION_KEYS.includes(key))) return fail(400, "invalid-request", "invalid service create request");
  const { principal, machine, admission } = serviceAdmission(config, relayMachine, selectors);
  const startOptions = serviceLineage(session, admission.session_role);
  const { parent } = startOptions.lineage;
  if (parent && (!serviceMachineAllowed(admission, principal, parent.machine)
    || !config.machines.some(m => m.name === parent.machine && m.active !== false)
    || !store.ownsSession(principal.id, parent.machine, parent.session_id, parent.session_incarnation))) {
    return fail(422, "console-start-service-target-denied", "the parent is not admitted for this service");
  }
  const fingerprint = createHash("sha256").update(JSON.stringify([selectors.owner, machine.name, session])).digest("hex");
  const reserve = (): string | null => {
    const sessionId = randomUUID();
    // The previous session may be gone on replay. Only a fresh operation needs its grant.
    const existing = session.replaces === undefined ? undefined
      : store.serviceStartOperation(relayMachine, selectors.serviceId, operationId);
    if (!existing) assertReplacementOwnership(store, principal.id, machine.name, session.replaces);
    const operation = existing ?? store.beginServiceStart({
      relayMachine, serviceId: selectors.serviceId, operationId, sessionId, machine: machine.name, agent: String(session.agent), fingerprint,
    });
    if (operation.fingerprint !== fingerprint) return fail(409, "console-start-operation-conflict", "the operation id belongs to a different request");
    if (operation.sessionId === sessionId) return sessionId;
    const grant = store.sessionGrant(operation.machine, operation.sessionId);
    if (!grant || !store.isConfirmedServiceRoot(relayMachine, selectors.serviceId, operation.machine, operation.sessionId, principal.id)) return fail(409, "console-start-unavailable", "the operation has no confirmed session; inspect Console before retrying");
    sendJson(res, 201, { ok: true, data: { session: { id: operation.sessionId, agent: operation.agent, session_incarnation: grant.incarnation } } });
    return null;
  };
  const ownership: SessionStartMark = admission.console_role ? { consoleRole: admission.console_role } : {};
  const confirm = (sessionId: string, incarnation: string) => {
    if (!store.confirmServiceStart(relayMachine, selectors.serviceId, operationId, machine.name, sessionId, principal.id, incarnation)) {
      throw new Error("service start confirmation failed");
    }
  };
  if (!await createSession(principal, machine, session, async () => ownership,
    startOptions, reserve, undefined, confirm)) return fail(400, "invalid-request", "invalid service create request");
}
const RESUME_OR_IDENTITY_KEYS = ["id", "provider_resume_id", "resume_id"];

const RESUME_SCHEMA = "cli.agent-session.resume-preflight.v1";
const RESUME_CHECK_KEYS = ["agent", "resume", "cwd", "account", "agent_profile", "agent_args"];
const RESUME_ERRORS: Readonly<Record<string, string>> = {
  "resume-history-missing": "the exact provider conversation is unavailable in the selected account history",
  "resume-account-mismatch": "the requested account does not match the original conversation account",
  "resume-source-live": "a managed source conversation still has a live or busy writer",
  "resume-account-transition-pending": "the source account transition requires recovery before resume",
  "resume-source-unknown": "source account, ownership or stopped-runtime evidence is incomplete",
  "resume-unsupported": "this resume request is not supported",
  "resume-preflight-unavailable": "the authenticated read-only resume check is unavailable",
};
export function resumeRefusal(value: unknown): Record<string, unknown> | null {
  const error = object(value);
  const details = object(error?.details);
  if (typeof error?.code !== "string" || !Object.hasOwn(RESUME_ERRORS, error.code)
    || details?.session_created !== false || details.safe_to_retry !== false) return null;
  return { code: error.code, message: RESUME_ERRORS[error.code], details: { session_created: false, safe_to_retry: false } };
}
export function resumeFailure(code: string): Record<string, unknown> {
  return { code, message: RESUME_ERRORS[code], details: { session_created: false, safe_to_retry: false } };
}
export async function resumePreflight(machine: MachineConfig, session: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  let result: { status: number; body: unknown };
  try { result = await requestJson(machine, "/resume-preflight/v1", session); }
  catch { return { status: 503, body: { schema_version: RESUME_SCHEMA, ok: false, error: resumeFailure("resume-preflight-unavailable") } }; }
  const body = object(result.body);
  const refusal = body?.schema_version === RESUME_SCHEMA && body.ok === false ? resumeRefusal(body.error) : null;
  if (refusal && result.status >= 400 && result.status !== 404 && result.status !== 405) {
    return { status: result.status, body: { schema_version: RESUME_SCHEMA, ok: false, error: refusal } };
  }
  const data = object(body?.data);
  if (result.status === 200 && body?.schema_version === RESUME_SCHEMA && body.ok === true
    && data && data.agent === session.agent && data.provider_session_id === session.resume && data.machine === machine.name
    && normalizeAccountNickname(data.account) !== null && typeof data.account === "string"
    && (session.account === undefined || session.account === data.account)
    && (data.history_scope === undefined || data.history_scope === "account" || data.history_scope === "shared")) {
    return { status: result.status, body: { schema_version: RESUME_SCHEMA, ok: true,
      data: { agent: data.agent, provider_session_id: data.provider_session_id, machine: data.machine, account: data.account,
        ...(data.history_scope !== undefined ? { history_scope: data.history_scope } : {}) } } };
  }
  return { status: 422, body: { schema_version: RESUME_SCHEMA, ok: false, error: resumeFailure("resume-unsupported") } };
}

export function assertResumeOwnership(store: AccessStore, principal: PrincipalConfig, machine: MachineConfig, session: Record<string, unknown>): void {
  if (typeof session.agent !== "string" || typeof session.resume !== "string") return fail(400, "invalid-request", "invalid resume request");
  // A conversation another principal's session grant holds is refused like a
  // conversation with a recorded provider owner; only the registered owner
  // short-circuits such a grant. The list uses the same shared decision.
  if (!store.ownsProvider(principal.id, machine.name, session.agent, session.resume)
    && (store.hasProviderOwner(machine.name, session.agent, session.resume)
      || store.heldByOtherSessionGrant(principal.id, machine.name, session.agent, session.resume)
      || !principal.permissions.includes("provider_import"))) {
    return fail(422, "resume-source-unknown", "source account, ownership or stopped-runtime evidence is incomplete");
  }
}

export function relayForRequest(config: EdgeConfig, req: IncomingMessage) {
  const token = singleBearerToken(req);
  return token ? config.coordinationRelays?.find(relay => timingSafeEqualStr(relay.token, token)) : undefined;
}

const INBOX_SUBMISSION_FIELDS = new Set(["source_session_id", "source_incarnation", "body", "color", "urgent"]);

export function handleCompanionIngress(config: EdgeConfig, access: AccessStore | null, inbox: CompanionInboxStore,
  req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  return handleInboxRequest(res, async () => {
    const relay = relayForRequest(config, req);
    if (!relay) throw new InboxError("unauthorized");
    if (!access || !config.multiUser || config.openAccess) throw new InboxError("source-unavailable");
    if (req.method !== "POST") throw new InboxError("method-not-allowed");
    if (url.search) throw new InboxError("invalid-request");
    const machine = config.machines.find(candidate => candidate.name === relay.machine);
    if (!machine || machine.active === false) throw new InboxError("source-forbidden");
    const input = await readInboxJson(req, res, 32 * 1024);
    const from = identity({ machine: machine.name, session_id: input.source_session_id,
      session_incarnation: input.source_incarnation });
    const { body, color, urgent } = input;
    if (!from || Object.keys(input).some(key => !INBOX_SUBMISSION_FIELDS.has(key)) || typeof body !== "string"
      || (color !== undefined && (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)))
      || (urgent !== undefined && typeof urgent !== "boolean")) throw new InboxError("invalid-request");
    if (Buffer.byteLength(body) > 4096) throw new InboxError("body-too-large");
    if (!body.trim() || /\p{Cs}/u.test(body)) throw new InboxError("invalid-request");

    // An exact existing grant is required. Inbox submission never claims or
    // advances ownership, even for a coordinator or an admitted service.
    const grantedOwner = (expectedOwner?: string) => {
      const grant = access.sessionGrant(from.machine, from.session_id);
      if (!grant || (expectedOwner !== undefined && grant.principalId !== expectedOwner)
        || !config.principals.some(principal => principal.id === grant.principalId && !principal.managedCredential
          && principal.machines.includes(from.machine))) throw new InboxError("source-forbidden");
      if (grant.incarnation !== from.session_incarnation) throw new InboxError("session-incarnation-conflict");
      return grant.principalId;
    };
    const owner = grantedOwner();
    const state = await snapshot(machine).catch(() => { throw new InboxError("source-unavailable"); });
    const session = state.sessions.find(candidate => candidate.id === from.session_id);
    if (!session) throw new InboxError("source-forbidden");
    if (session.session_incarnation !== from.session_incarnation) throw new InboxError("session-incarnation-conflict");
    if (session.status !== "running" || !supports(state, session)) throw new InboxError("source-forbidden");
    if (res.writableEnded || res.destroyed) return;
    const data = inbox.enqueue(owner, { body, color, urgent,
      target: { machine: from.machine, session_id: from.session_id, incarnation: from.session_incarnation } },
    () => { grantedOwner(owner); });
    sendJson(res, 201, { ok: true, data });
  });
}

const RESUME_MOVE_ROUTE = "/api/coordination/resume-move/v1";
// Only this relay builds the destination credentials and binding; a caller never supplies them.
const CALLER_FORBIDDEN_HEADERS = ["x-agent-session-relay-token", "x-agent-session-resume-move-binding"];

interface ResumeMoveBinding {
  readonly originMachine: string;
  readonly callerId: string;
  readonly callerIncarnation: string;
  readonly owner: string;
}

/**
 * Discover `resume-move-start/v1` on the pinned destination for this operation
 * only, then expose its status read and start POST. Both carry the machine
 * bearer, the relay ingress token and the relay-built binding. Nothing is
 * cached, no redirect is followed and no other route is ever tried.
 */
async function connectResumeMoveDestination(machine: MachineConfig, ingressToken: string, binding: ResumeMoveBinding,
  request: ResumeMoveRequest): Promise<ResumeMoveRoute | null> {
  const { move_id } = request.session;
  const read = resumeMoveBindingHeader(binding, machine.name, move_id, "read");
  const start = resumeMoveBindingHeader(binding, machine.name, move_id, "start", request.operation_id);
  if (!read || !start) return null;
  try {
    const result = await requestJson(machine, "/sessions");
    const root = object(result.body);
    const data = object(root?.data);
    if (result.status !== 200 || root?.ok !== true || data?.machine !== machine.name
      || object(data.capabilities)?.resume_move_start_v1 !== true) return null;
  } catch { return null; }
  const headers = (binding: string) => ({ "x-agent-session-resume-move-binding": binding });
  return {
    // The relay's only pin of the destination is its configured machine.
    signer: machine.name,
    async inspect(moveId) {
      try {
        return parseResumeMoveRead(await requestJson(machine, `/sessions/resume-move/${moveId}/status/v1`, undefined, ingressToken, 10_000, headers(read)),
          machine.name, moveId);
      } catch { return null; }
    },
    forward: body => requestJson(machine, "/sessions/resume-move/v1", body as unknown as Record<string, unknown>, ingressToken, 10_000, headers(start)),
  };
}

function resumeMoveRelay(config: EdgeConfig, store: AccessStore | null, req: IncomingMessage): { relay: CoordinationRelayConfig } | { refusal: ResumeMoveReply } {
  const relay = relayForRequest(config, req);
  if (!relay) return { refusal: moveRefusal(401, "resume-move-unavailable") };
  if (!store || !config.multiUser || !config.machines.some(machine => machine.name === relay.machine)) {
    return { refusal: moveRefusal(503, "resume-move-unavailable") };
  }
  if (CALLER_FORBIDDEN_HEADERS.some(name => req.headers[name] !== undefined)) return { refusal: moveRefusal(400, "resume-unsupported") };
  return { relay };
}

/** Origin capability handshake: the relay authenticates the origin machine and confirms relay support. */
async function handleResumeMoveCapability(config: EdgeConfig, store: AccessStore | null, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const admitted = resumeMoveRelay(config, store, req);
  if ("refusal" in admitted) return sendJson(res, admitted.refusal.status, admitted.refusal.body);
  const bodyless = await readRawBody(req, 0).then(() => true, () => false);
  if (url.search || !bodyless) return sendJson(res, 400, moveRefusal(400, "resume-unsupported").body);
  sendJson(res, 200, { schema_version: "agent-session.console-resume-move-capability.v1", ok: true,
    data: { machine: admitted.relay.machine, capability: "resume-move-start/v1" } });
}

async function handleResumeMoveStart(config: EdgeConfig, store: AccessStore | null, req: IncomingMessage, res: ServerResponse, checkSessionAccount?: SessionAccountCheck): Promise<void> {
  const send = ({ status, body }: ResumeMoveReply) => sendJson(res, status, body);
  const admitted = resumeMoveRelay(config, store, req);
  if ("refusal" in admitted) return send(admitted.refusal);
  if (!store) return send(moveRefusal(503, "resume-move-unavailable"));
  const { relay } = admitted;
  const request = await readRawBody(req, 64 * 1024).then(parseResumeMoveRequest, () => null);
  if (request === "resume-move-binding-mismatch") return send(moveRefusal(409, request));
  if (!request) return send(moveRefusal(400, "resume-unsupported"));
  const { move_id } = request.session;
  const caller = identity({ machine: relay.machine, session_id: request.caller.session_id, session_incarnation: request.caller.session_incarnation });
  if (!caller) return send(moveRefusal(400, "resume-unsupported"));
  const principal = (() => {
    try { return principalFor(config, store, caller); }
    catch { return null; }
  })();
  if (!principal) return send(moveRefusal(403, "resume-move-unavailable"));
  const machine = config.machines.find(machine => machine.name === request.machine && principal.machines.includes(machine.name));
  if (!machine) return send(moveRefusal(403, "resume-move-unavailable", move_id));

  // Without an intact receipt and destination evidence, unavailability
  // cannot establish that an earlier submission did not create a session.
  const unavailable = moveRefusal(503, "resume-move-unavailable", move_id, "unknown");
  const unknown = moveRefusal(502, "resume-move-outcome-unknown", move_id, "unknown");
  const binding = { originMachine: caller.machine, callerId: caller.session_id,
    callerIncarnation: caller.session_incarnation, owner: principal.id };
  const ingress = config.coordinationRelays?.find(entry => entry.machine === machine.name);
  const route = ingress ? await connectResumeMoveDestination(machine, ingress.ingress_token, binding, request).catch(() => null) : null;
  if (!route) return send(unavailable);
  const key: ResumeMoveReceiptKey = {
    ...binding, machine: machine.name, signer: route.signer, moveId: move_id,
    operationId: request.operation_id, digest: resumeMoveDigest(request),
  };
  let possibleDispatch = false;
  try {
    const receipt = store.claimResumeMove(key);
    if (receipt.kind === "repeat" && receipt.outcome) return send(receipt.outcome);
    if (receipt.kind === "conflict") return send(moveRefusal(409, "resume-move-binding-mismatch", move_id, "unknown"));
    if (receipt.kind !== "repeat" && receipt.kind !== "missing") return send(unavailable);
    possibleDispatch = receipt.kind === "repeat";
    const read = await route.inspect(move_id);
    const reconcile = (): ResumeMoveReply => {
      const reply = read && "status" in read ? reconcileResumeMove(read.status, request) : null;
      return reply ? store.completeResumeMove(key, reply) ?? unknown : unknown;
    };
    if (receipt.kind === "repeat") return send(reconcile());

    // Only a valid read of the pinned move can permit the first start. Every
    // refusal here precedes any dispatch, so it reserves nothing.
    if (!read) return send(unavailable);
    if ("refusal" in read) return send(read.refusal);
    const decision = startDecision(read.status, move_id);
    if ("refuse" in decision) return send(decision.refuse);
    // The first start only: a retry reads its stored outcome above, which a later policy change must not overwrite.
    // The destination starts a session with this account, so an extension may refuse it before the start is claimed.
    if (checkSessionAccount && isAccountProvider(request.session.agent)
      && await checkSessionAccount({ machine: machine.name, provider: request.session.agent, account: request.session.account }) !== undefined) {
      return send(moveRefusal(409, "resume-account-mismatch", move_id));
    }
    const admission = store.claimResumeMove(key, decision.forward);
    if (admission.kind === "repeat") {
      possibleDispatch = true;
      return send(admission.outcome ?? reconcile());
    }
    if (admission.kind === "conflict") return send(moveRefusal(409, "resume-move-binding-mismatch", move_id, "unknown"));
    if (admission.kind === "expired") return send(moveRefusal(409, "resume-move-proof-expired", move_id));
    if (admission.kind !== "claimed") return send(unavailable);

    possibleDispatch = true;
    const reply = projectResumeMoveReply(await route.forward(request), request);
    return send(reply ? store.completeResumeMove(key, reply) ?? unknown : unknown);
  } catch {
    return send(possibleDispatch ? unknown : unavailable);
  }
}

const ATTESTED_HEADERS = ["x-agent-session-attested-create-token", "x-agent-session-console-create-binding"];
const ATTESTED_MEDIA = "application/vnd.agent-session.console-attested-create.v1";
const attestedInFlight = new Set<string>();
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function attestedInvalid(): never { return fail(400, "console-create-invalid-body", "invalid attested create request"); }
function attestedUnavailable(): never { return fail(503, "console-create-attestation-unavailable", "attested create is unavailable"); }
function attestedForbidden(): never { return fail(403, "console-create-attestation-forbidden", "attested create is forbidden"); }
function containsIntent(value: unknown, root = true): boolean {
  if (Array.isArray(value)) return value.some(item => containsIntent(item, false));
  const entry = object(value); if (!entry) return false;
  return Object.entries(entry).some(([key, item]) => (key.toLowerCase() === "attest_role" && (!root || key !== "attest_role")) || containsIntent(item, false));
}
function identityKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(identityKeys);
  const entry = object(value); if (!entry) return false;
  return Object.entries(entry).some(([key, item]) => ["role", "forge_context", "initiator", "attested_role"].includes(key) || identityKeys(item));
}
function secureDestination(machine: MachineConfig): boolean {
  try { const url = new URL(machine.url); return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))); }
  catch { return false; }
}
function confirmedAttested(value: unknown, id: string): Record<string, unknown> | null {
  const session = object(value), lineage = object(session?.lineage), context = object(lineage?.forge_context);
  if (!session || session.id !== id || session.role !== "steward" || typeof session.session_incarnation !== "string" || !session.session_incarnation
    || context?.initiator !== "console-relay" || context.role !== "steward" || context.attested_role !== "steward") return null;
  return { id, session_incarnation: session.session_incarnation, role: "steward", lineage: { forge_context: { initiator: "console-relay", role: "steward", attested_role: "steward" } },
    ...(typeof session.agent === "string" ? { agent: session.agent } : {}), ...(typeof session.status === "string" ? { status: session.status } : {}),
    ...(isSessionMode(session.session_mode) ? { session_mode: session.session_mode } : {}) };
}
async function attestedCreate(config: EdgeConfig, store: AccessStore, source: MachineConfig, relay: CoordinationRelayConfig,
  request: Record<string, unknown>, req: IncomingMessage, res: ServerResponse, disabledMachines: (principal: PrincipalConfig) => ReadonlySet<string>,
  project: ((body: unknown) => Record<string, unknown> | string) | undefined, checkSessionAccount?: SessionAccountCheck): Promise<void> {
  if (!config.attestedCreateEnabled) return attestedUnavailable();
  if (ATTESTED_HEADERS.some(name => req.headers[name] !== undefined)) return fail(400, "identity_session_binding_untrusted", "caller attestation is untrusted");
  const session = object(request.session);
  if (!session || typeof session.id !== "string" || !SAFE_ID.test(session.id) || !project) return attestedInvalid();
  if (identityKeys(session) || ["role", "forge_context", "initiator", "attested_role"].some(key => Object.hasOwn(request, key))) return fail(400, "identity_session_binding_untrusted", "caller identity is untrusted");
  if (Object.keys(request).some(key => ![...CREATE_REQUEST_KEYS, "attest_role", "no_parent"].includes(key))) return attestedInvalid();
  if (request.no_parent !== true || (session.lineage != null && (!object(session.lineage) || Object.keys(object(session.lineage)!).length > 0))) return fail(400, "role-requires-root", "attested create requires a root");
  const resumeField = ["resume", "resume_id", "provider_resume_id", "resume_account_explicit"].find(key => Object.hasOwn(session, key));
  if (resumeField) return fail(400, "resume-unsupported", `attested create cannot use ${resumeField}`);
  if (Object.hasOwn(session, "replaces")) return fail(400, "replaces-unsupported", "attested create cannot replace a session");
  const body = project(session);
  if (typeof body === "string") return fail(400, "console-create-invalid-body", `invalid create-session field: ${body}`);
  if (session.work !== undefined && session.work !== null) { if (!object(session.work)) return attestedInvalid(); body.work = session.work; }
  if (session.title_mode !== undefined) { if (session.title_mode !== "auto" && session.title_mode !== "pinned") return attestedInvalid(); body.title_mode = session.title_mode; }
  const caller = identity({ machine: relay.machine, session_id: request.source_session_id, session_incarnation: request.source_incarnation });
  if (!caller || !LOWER_UUID.test(caller.session_incarnation) || caller.session_incarnation === "00000000-0000-0000-0000-000000000000") return attestedInvalid();
  const admitted = () => (config.attestedCreateGrants ?? []).some(grant => grant.machine === caller.machine && grant.session_id === caller.session_id && grant.role === "steward");
  if (!admitted()) return attestedForbidden();
  let state: Snapshot, principal: PrincipalConfig;
  try { state = await snapshot(source); } catch { return attestedUnavailable(); }
  try { principal = principalFor(config, store, caller, state); } catch { return attestedForbidden(); }
  if (!state.sessions.some(item => item.id === caller.session_id && item.session_incarnation === caller.session_incarnation && item.status === "running")) return attestedForbidden();
  const name = request.machine ?? relay.machine;
  const machine = config.machines.find(item => item.name === name && item.active !== false && principal.machines.includes(item.name) && !disabledMachines(principal).has(item.name));
  if (!machine) return attestedForbidden();
  const token = config.attestedCreateCredentials?.[machine.name];
  const allTokens = Object.values(config.attestedCreateCredentials ?? {});
  if (!token || allTokens.filter(value => value === token).length !== 1 || config.machines.some(item => item.token === token)
    || (config.coordinationRelays ?? []).some(item => item.token === token || item.ingress_token === token)
    || config.clientToken === token || config.principals.some(item => item.token === token) || !secureDestination(machine) || !secureDestination(source)) return attestedUnavailable();
  const op = req.headers["x-agent-session-operation-id"];
  if (typeof op !== "string" || !UUID_V7.test(op) || req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index]!.toLowerCase() === "x-agent-session-operation-id").length !== 1) return attestedInvalid();
  const timestamp = parseInt(op.replaceAll("-", "").slice(0, 12), 16);
  const fresh = timestamp <= Date.now() + 60_000 && timestamp >= Date.now() - 7 * 86400_000;
  const refusal = await refusedAccount(checkSessionAccount, machine, body);
  if (refusal !== undefined) return fail(409, "account-refused", refusal);
  body.id = session.id;
  const wire = JSON.stringify(body);
  const binding = Buffer.from(JSON.stringify({ schema_version: "agent-session.console-create-binding.v1", scope: "create", origin_machine: caller.machine,
    caller_session_id: caller.session_id, caller_session_incarnation: caller.session_incarnation, destination_machine: machine.name,
    attested_role: "steward", body_sha256: createHash("sha256").update(wire).digest("hex") })).toString("base64url");
  if (binding.length > 2048) return attestedUnavailable();
  const liveCaller = async (): Promise<boolean> => {
    let latest: Snapshot; try { latest = await snapshot(source); } catch { return attestedUnavailable(); }
    return admitted() && store.ownsSession(principal.id, caller.machine, caller.session_id, caller.session_incarnation)
      && latest.sessions.some(item => item.id === caller.session_id && item.session_incarnation === caller.session_incarnation && item.status === "running");
  };
  const key = { machine: machine.name, sessionId: session.id, operationId: op, originMachine: caller.machine, callerId: caller.session_id,
    incarnation: caller.session_incarnation, owner: principal.id, digest: createHash("sha256").update(JSON.stringify(request)).digest("hex"), fresh,
    operationEpoch: Math.floor(timestamp / 1000) };
  try {
    if (!await liveCaller()) return attestedForbidden();
    let claim = store.claimAttestedCreate(key, body.account === undefined ? "reserve" : "check");
    if (claim.kind === "available") {
      const unsupported = await accountCapabilityError(machine, body);
      if (!await liveCaller()) return attestedForbidden();
      // A concurrent request may have claimed the operation during discovery.
      claim = store.claimAttestedCreate(key, unsupported ? "check" : "reserve");
      if (claim.kind === "available" && unsupported) return fail(unsupported.status, unsupported.code, unsupported.message);
    }
    if (claim.kind === "conflict") return fail(409, "console-start-operation-conflict", "operation conflicts with a previous request");
    if (claim.kind === "expired") return fail(409, "console-start-operation-expired", "operation receipt expired; inspect the destination");
    if (claim.kind === "unproven" || claim.kind === "available") return attestedUnavailable();
    if (claim.kind === "fenced") return fail(409, "console-start-operation-conflict", "session id belongs to a previous operation");
    const dispatchKey = `${machine.url}\0${session.id}`;
    if (claim.kind === "repeat") {
      if (attestedInFlight.has(dispatchKey)) return attestedUnavailable();
      if (claim.outcome) {
        const recorded = object(JSON.parse(claim.outcome));
        if (typeof recorded?.status !== "number" || !object(recorded.body)) return attestedUnavailable();
        return sendJson(res, recorded.status, recorded.body);
      }
      // The durable destination-and-ID fence permits only this dispatch. The
      // destination reserves this context for its attested admission path.
      if (!claim.reconcilable) return attestedUnavailable();
      let found: Record<string, unknown> | undefined;
      try { found = (await snapshot(machine)).sessions.find(item => item.id === session.id); } catch { return attestedUnavailable(); }
      const confirmed = confirmedAttested(found, session.id);
      if (!confirmed) return attestedUnavailable();
      if (!await liveCaller()) return attestedForbidden();
      if (!store.completeAttestedCreate(key, confirmed)) return attestedUnavailable();
      return sendJson(res, 201, { ok: true, data: { session: confirmed } });
    }
    attestedInFlight.add(dispatchKey);
    try {
    const timeout = body.agent === "agy" && body.account !== undefined ? createSessionTimeoutMs(body) : undefined;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeout ?? 30_000);
    let response: Response, result: unknown;
    try {
      response = await fetch(`${machine.url}/sessions`, { method: "POST", redirect: "error", signal: controller.signal,
        headers: { authorization: `Bearer ${machine.token}`, "content-type": ATTESTED_MEDIA,
          "x-agent-session-attested-create-token": token, "x-agent-session-console-create-binding": binding }, body: wire });
      const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      if (reader) for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); return attestedUnavailable(); }
        chunks.push(chunk.value);
      }
      try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { result = null; }
    } finally { clearTimeout(timer); }
    if (response.status === 415) {
      if (!await liveCaller()) return attestedForbidden();
      if (!store.refuseAttestedCreate(key, 503, "console-create-attestation-unavailable")) return attestedUnavailable();
      return fail(503, "console-create-attestation-unavailable", "destination rejected attested create");
    }
    const root = object(result), data = object(root?.data), error = object(root?.error);
    if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status) && root?.ok === false && typeof error?.code === "string"
      && /^[a-z][a-z0-9_-]{0,127}$/.test(error.code)) {
      if (!await liveCaller()) return attestedForbidden();
      if (!store.refuseAttestedCreate(key, response.status, error.code)) return attestedUnavailable();
      return fail(response.status, error.code, "destination rejected attested create");
    }
    const confirmed = response.status === 201 && root?.ok === true ? confirmedAttested(data?.session, session.id) : null;
    if (!confirmed) return attestedUnavailable();
    if (!await liveCaller()) return attestedForbidden();
    if (!store.completeAttestedCreate(key, confirmed)) return attestedUnavailable();
    sendJson(res, 201, { ok: true, data: { session: confirmed } });
    } finally { attestedInFlight.delete(dispatchKey); }
  } catch (error) { if (error instanceof RelayError) throw error; return attestedUnavailable(); }
}

// A permitted sender's destination daemon did not answer its session snapshot.
class DestinationUnavailable extends RelayError {}

// The one admission for reaching an exact recipient. A send and a wake-status
// lookup share it, so both refuse with the same status, code and message.
// Only a transfer envelope replaces the sender's ready-broker check.
async function admitDelivery(config: EdgeConfig, store: AccessStore, source: MachineConfig, from: Identity | ServiceOrigin, to: Identity, operation: "send" | "transfer" | "wake"): Promise<{ destination: MachineConfig; ingress: CoordinationRelayConfig }> {
  const transfer = operation === "transfer";
  const sender = "service_id" in from
    ? { admission: relayServiceAdmission(config, from) }
    : transfer ? await stoppedRelaySender(config, store, from, source)
    : await ownedRelaySender(config, store, from, source);
  const destination = config.machines.find(m => m.name === to.machine);
  const ingress = config.coordinationRelays?.find(r => r.machine === to.machine);
  if (!destination || !ingress) return fail(403, "machine-forbidden", "destination machine is not permitted");

  let recipientOwners: ReadonlySet<string>;
  let recipientAllowed: (session: Record<string, unknown>) => boolean;
  let sourceStillOwned = () => true;
  if ("admission" in sender) {
    recipientOwners = new Set(serviceRecipientOwners(config, sender.admission, to.machine));
    recipientAllowed = () => recipientOwners.has(store.sessionGrant(to.machine, to.session_id)?.principalId ?? "");
  } else {
    const { from, state, principal } = sender;
    if (transfer) {
      // Cross-owner messaging rules never apply to a transfer.
      recipientOwners = new Set([principal.id]);
      recipientAllowed = () => store.sessionGrant(to.machine, to.session_id)?.principalId === principal.id;
    } else {
      const sourceSession = current(state, from);
      recipientOwners = new Set([principal.id, ...rulesForSender(config, store, principal, from, sourceSession).map(r => r.to)]);
      recipientAllowed = session => mayMessage(config, store, principal, from, sourceSession, to, session);
    }
    sourceStillOwned = () => principalFor(config, store, from).id === principal.id;
  }
  // Admit the sender before foreign incarnation diagnostics or destination
  // I/O. An unknown target is eligible only on an allowed owner's machine.
  const targetGrant = store.sessionGrant(to.machine, to.session_id);
  if (targetGrant ? !recipientOwners.has(targetGrant.principalId)
    : !config.principals.some(p => recipientOwners.has(p.id) && p.machines.includes(to.machine))) {
    return fail(403, "principal-forbidden", "recipient is not permitted");
  }
  const destinationState = destination.name === source.name && "state" in sender ? sender.state
    : await snapshot(destination).catch((error: RelayError) => { throw new DestinationUnavailable(error.status, error.code, error.message); });
  // Reject a changed service target owner before inspecting its live identity.
  const currentOwner = "admission" in sender ? store.sessionGrant(to.machine, to.session_id)?.principalId : undefined;
  if (currentOwner && !recipientOwners.has(currentOwner)) return fail(403, "principal-forbidden", "recipient is not permitted");
  const candidate = destinationState.sessions.find(s => s.id === to.session_id) ?? {};
  let recipientPrincipal: PrincipalConfig;
  let recipientSession: Record<string, unknown>;
  try {
    recipientPrincipal = principalFor(config, store, to, destinationState);
    // Check the selector before exposing foreign lifecycle diagnostics.
    if (!recipientAllowed(candidate)) return fail(403, "principal-forbidden", "recipient is not permitted");
    recipientSession = current(destinationState, to);
  } catch (error) {
    // A grant conflict can precede the cross-owner selector check.
    if (operation !== "wake" && "principal" in sender && error instanceof RelayError
      && store.ownsSession(sender.principal.id, sender.from.machine, sender.from.session_id, sender.from.session_incarnation)
      && store.sessionGrant(to.machine, to.session_id)?.principalId === sender.principal.id) {
      const reason = error.code === "message-not-found" ? RECIPIENT_UNKNOWN
        : error.code === "session-incarnation-conflict" ? RECIPIENT_RESTARTED
        : error.code === "remote-messaging-unsupported" && candidate.status === "stopped" ? RECIPIENT_RETIRED : null;
      if (reason) return fail(error.status, error.code, error.message, { stage: PRE_INGRESS, reason });
    }
    throw error;
  }
  // Ownership can change during asynchronous probes. Recheck immediately
  // before submission; destination independently fences its live incarnation.
  if (!sourceStillOwned() || grant(config, store, to) !== recipientPrincipal.id
    || !recipientAllowed(recipientSession)) return fail(403, "principal-forbidden", "recipient is not permitted");
  return { destination, ingress };
}

async function handleExclusion(config: EdgeConfig, store: AccessStore, source: MachineConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const request = object(await readJsonBody(req, 8 * 1024).catch(() => null));
  const from = identity(request?.from);
  const to = identity(request?.to);
  const now = Math.floor(Date.now() / 1000);
  if (!request || !exactKeys(request, ["schema_version", "message_id", "from", "to", "envelope_sha256", "created_at_epoch", "expires_at_epoch"])
    || request.schema_version !== EXCLUSION_SCHEMA || !from || !to
    || typeof request.message_id !== "string" || !UUID.test(request.message_id)
    || typeof request.envelope_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(request.envelope_sha256)
    || !epoch(request.created_at_epoch) || request.created_at_epoch < 0 || request.created_at_epoch > now + 60
    || !epoch(request.expires_at_epoch) || request.expires_at_epoch <= request.created_at_epoch
    || request.expires_at_epoch - request.created_at_epoch > MAX_TTL_SECONDS) {
    return fail(400, "invalid-request", "invalid exclusion request");
  }
  if (from.machine !== source.name) return fail(403, "origin-forbidden", "source machine does not match relay identity");
  const destination = config.machines.find(m => m.name === to.machine);
  const ingress = config.coordinationRelays?.find(r => r.machine === to.machine);
  if (!destination || !ingress) return fail(403, "machine-forbidden", "destination machine is not permitted");

  // Never pass a snapshot to principalFor here. Neither grant may advance,
  // and the original recipient may have disappeared from the session list.
  const owner = principalFor(config, store, from).id;
  const checkRecipient = () => {
    if (principalFor(config, store, to).id !== owner) return fail(403, "principal-forbidden", "recipient is not permitted");
  };
  checkRecipient();
  current(await snapshot(source), from);
  if (principalFor(config, store, from).id !== owner) return fail(403, "principal-forbidden", "sender ownership changed");
  checkRecipient();

  // The receiver replays retained receipts before deciding expiry under its lock.
  const unknown = () => fail(502, "exclusion-unknown", "remote exclusion result is unknown");
  let result: { status: number; body: unknown };
  try { result = await requestJson(destination, "/coordination/messages/exclude/v1", request, ingress.ingress_token); }
  catch { return unknown(); }
  const receipt = object(result.body);
  if (result.status === 404 || result.status === 405) return fail(422, "retarget-unsupported", "destination does not support exclusion");
  if (result.status !== 200) {
    const error = object(receipt?.error);
    const code = error?.code;
    if (receipt?.ok !== false || typeof code !== "string") return unknown();
    if (result.status === 409 && code === "remote-exclusion-ineligible") {
      const reason = object(error?.details)?.reason;
      if (typeof reason !== "string" || !INELIGIBLE_REASONS.has(reason)) return unknown();
      return fail(result.status, code, "destination refused exclusion", { reason });
    }
    if (EXCLUSION_REFUSALS.get(code) !== result.status) return unknown();
    return fail(result.status, code, "destination refused exclusion");
  }
  const sender = identity(receipt?.from);
  const recipient = identity(receipt?.to);
  if (receipt?.schema_version !== EXCLUSION_RECEIPT_SCHEMA
    || receipt.message_id !== request.message_id || receipt.envelope_sha256 !== request.envelope_sha256
    || !sender || !sameIdentity(sender, from) || !recipient || !sameIdentity(recipient, to)
    || receipt.created_at_epoch !== request.created_at_epoch || receipt.expires_at_epoch !== request.expires_at_epoch
    || !epoch(receipt.persisted_at_epoch) || receipt.persisted_at_epoch < 0 || receipt.persisted_at_epoch >= request.expires_at_epoch) return unknown();
  const excluded = receipt.state === EXCLUDED && (receipt.reason === RECIPIENT_RETIRED || receipt.reason === RECIPIENT_UNKNOWN)
    && receipt.retain_until_epoch === request.expires_at_epoch + 86400;
  const delivered = receipt.state === "delivered" && receipt.reason === "already-delivered" && receipt.retain_until_epoch === null;
  if (!excluded && !delivered) return unknown();
  sendJson(res, 200, { ...request, schema_version: receipt.schema_version, state: receipt.state, reason: receipt.reason,
    persisted_at_epoch: receipt.persisted_at_epoch, retain_until_epoch: receipt.retain_until_epoch });
}

const WAKE_STATUS_TIMEOUT_MS = 3_000;
async function handleWakeStatus(config: EdgeConfig, store: AccessStore, source: MachineConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const request = object(await readJsonBody(req, 8 * 1024).catch(() => null));
  const from = identity(request?.from);
  const to = identity(request?.to);
  const messageId = request?.message_id;
  if (!request || !exactKeys(request, ["message_id", "from", "to"]) || !from || !to
    || typeof messageId !== "string" || !UUID.test(messageId)) return fail(400, "invalid-request", "invalid wake status request");
  if (from.machine !== source.name) return fail(403, "origin-forbidden", "source machine does not match relay identity");
  const reply = (wake: WakeStatus) => sendJson(res, 200, { message_id: messageId, from, to, wake });
  let target: Awaited<ReturnType<typeof admitDelivery>>;
  try { target = await admitDelivery(config, store, source, from, to, "wake"); }
  catch (error) {
    if (error instanceof DestinationUnavailable) return reply(wakeUnavailable("wake-status-unavailable"));
    throw error;
  }
  let result: { status: number; body: unknown };
  try {
    result = await requestJson(target.destination, "/coordination/messages/wake-status/v1", { message_id: messageId, from, to },
      target.ingress.ingress_token, WAKE_STATUS_TIMEOUT_MS);
  } catch { return reply(wakeUnavailable("wake-status-unavailable")); }
  // The daemon answers 401, never 404, for an unknown message: 404 means it
  // predates this route.
  if (result.status === 404) return reply(wakeUnavailable("wake-status-unsupported"));
  const body = object(result.body);
  const echoedFrom = identity(body?.from);
  const echoedTo = identity(body?.to);
  const matches = result.status === 200 && body?.message_id === messageId
    && echoedFrom && sameIdentity(echoedFrom, from) && echoedTo && sameIdentity(echoedTo, to);
  return reply(matches ? projectWakeStatus(body?.wake) : wakeUnavailable("wake-status-unavailable"));
}

export function isCoordinationRoute(path: string): boolean { return path.startsWith("/api/coordination/"); }
export async function handleCoordinationRelay(config: EdgeConfig, store: AccessStore | null, req: IncomingMessage, res: ServerResponse, url: URL, board: BoardService | null = null, createSession: OwnedSessionCreator | null = null, disabledMachines: (principal: PrincipalConfig) => ReadonlySet<string> = () => new Set(), decorateBoard: (principal: PrincipalConfig, view: import("./board/query.ts").BoardView) => import("./board/query.ts").BoardView = (_principal, view) => view, projectCreate?: (body: unknown) => Record<string, unknown> | string, outbox: OutboxStore | null = null, sweepHolds?: (machine: string, sessionId: string) => void, checkSessionAccount?: SessionAccountCheck, callerListTimeoutMs = 1_000): Promise<void> {
  try {
    const successionStop = { config, store, outbox, disabledMachines, sweepHolds };
    // The grant routes authenticate their own service credential, never a relay or machine one.
    if (config.successionStopEnabled && isSuccessionStopGrantPath(url.pathname)) return await handleSuccessionStopGrant(successionStop, req, res, url);
    if (config.resumeMove && url.pathname === RESUME_MOVE_ROUTE) {
      if (req.method === "POST") return await handleResumeMoveStart(config, store, req, res, checkSessionAccount);
      if (req.method === "GET") return await handleResumeMoveCapability(config, store, req, res, url);
    }
    const relay = relayForRequest(config, req);
    if (config.successionStopEnabled && isSuccessionStopPath(url.pathname)) return await handleSuccessionStop(successionStop, relay ?? null, req, res, url);
    if (!relay) return fail(401, "unauthorized", "daemon relay authentication required");
    if (!store || !config.multiUser) return fail(503, "federation-disabled", "remote messaging is disabled");
    const source = config.machines.find(m => m.name === relay.machine);
    if (!source) return fail(403, "machine-forbidden", "machine is not permitted");
    if (config.attestedCreateEnabled && req.method === "GET" && url.pathname === "/api/coordination/attested-create/v1") {
      if (ATTESTED_HEADERS.some(name => req.headers[name] !== undefined)) return fail(400, "identity_session_binding_untrusted", "caller attestation is untrusted");
      if (url.search || !(await readRawBody(req, 0).then(() => true, () => false))) return attestedInvalid();
      sendJson(res, 200, { schema_version: "agent-session.console-attested-create-capability.v1", ok: true,
        data: { machine: relay.machine, capability: "console-attested-create/v1" } }); return;
    }
    if (req.method === "GET" && url.pathname === "/api/coordination/peers/v1") {
      const params = url.searchParams;
      let sourceSnapshot: Snapshot | undefined;
      let sessionOwners: ReadonlySet<string> | undefined;
      let ownersOnMachine: (machine: string) => readonly string[];
      let visible: (target: Identity, session: Record<string, unknown>) => boolean;
      if (SERVICE_PEER_KEYS.some(key => params.has(key))) {
        if ([...params.keys()].length !== SERVICE_PEER_KEYS.length) return fail(400, "invalid-request", "invalid peer query");
        const origin = { machine: relay.machine, service_id: params.get("source_service_id"), service_generation: params.get("source_service_generation") };
        if (!serviceOrigin(origin)) return fail(400, "invalid-request", "service identity required");
        const admission = relayServiceAdmission(config, origin);
        ownersOnMachine = machine => serviceRecipientOwners(config, admission, machine);
        visible = target => ownersOnMachine(target.machine).includes(store.sessionGrant(target.machine, target.session_id)?.principalId ?? "");
      } else {
        if ([...params.keys()].some(key => !["source_session_id", "source_incarnation"].includes(key))) return fail(400, "invalid-request", "invalid peer query");
        const from = identity({ machine: relay.machine, session_id: params.get("source_session_id"), session_incarnation: params.get("source_incarnation") });
        if (!from) return fail(400, "invalid-request", "source identity required");
        const { state, principal } = await ownedRelaySender(config, store, from, source);
        sourceSnapshot = state;
        const sourceSession = current(state, from);
        const recipientOwners = new Set([principal.id, ...rulesForSender(config, store, principal, from, sourceSession).map(r => r.to)]);
        sessionOwners = recipientOwners;
        ownersOnMachine = machine => config.principals.filter(p => recipientOwners.has(p.id) && p.machines.includes(machine)).map(p => p.id);
        visible = (target, session) => mayMessage(config, store, principal, from, sourceSession, target, session);
      }
      const candidates = config.machines.flatMap(machine => {
        if (!config.coordinationRelays?.some(r => r.machine === machine.name)) return [];
        const owners = ownersOnMachine(machine.name);
        return owners.length ? [{ machine, owners: sessionOwners ?? new Set(owners) }] : [];
      });
      let unknownOwnershipCount = 0;
      const excluded: Array<{ machine: string; session_id: string; reason: "ownership-binding-stale" }> = [];
      const peers = (await Promise.all(candidates.map(async ({ machine, owners }) => {
        let state: Snapshot;
        try { state = machine.name === source.name && sourceSnapshot ? sourceSnapshot : await snapshot(machine); }
        catch { return []; }
        return state.sessions.flatMap(session => {
          const target = identity({ machine: machine.name, session_id: session.id, session_incarnation: session.session_incarnation });
          if (!target) return [];
          const owner = store.sessionGrant(target.machine, target.session_id);
          if (!owner && session.status === "running") unknownOwnershipCount++;
          if (!owner || !owners.has(owner.principalId)) return [];
          try { grant(config, store, target, state); }
          catch (error) {
            if (!(error instanceof RelayError)) throw error;
            const ownership = store.sessionGrant(target.machine, target.session_id);
            const resume = object(session.provider_resume);
            if (error.code === "session-incarnation-conflict" && session.status === "running"
              && ownership && ownership.incarnation !== target.session_incarnation
              && ownership.provider && ownership.providerSessionId
              && typeof resume?.provider === "string" && resume.provider
              && typeof resume.session_id === "string" && resume.session_id
              && (resume.provider !== ownership.provider || resume.session_id !== ownership.providerSessionId)
              // Check visibility using the durable grant only. This never
              // authorizes the replacement incarnation or repairs its binding.
              && visible({ ...target, session_incarnation: ownership.incarnation }, session)) {
              excluded.push({ machine: target.machine, session_id: target.session_id, reason: "ownership-binding-stale" });
            }
            return [];
          }
          if (!visible(target, session)) return [];
          return [{ ...target, ...peerDiagnostics(state, session) }];
        });
      }))).flat();
      if (unknownOwnershipCount) console.warn(JSON.stringify({ code: "ownership-unknown", count: unknownOwnershipCount }));
      sendJson(res, 200, { schema_version: "agent-session.remote-peers.v1", peers, excluded });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/coordination/board/service/v1") {
      if (!board) return fail(404, "board-disabled", "the session board is not enabled");
      const id = url.searchParams.get("source_service_id");
      const generation = url.searchParams.get("source_service_generation");
      const grant = config.principals.flatMap(principal => principal.boardServiceGrants ?? []).find(entry =>
        entry.service_id === id && entry.service_generation === generation && entry.source_machines.includes(relay.machine));
      if (!grant) return fail(403, "board-service-denied", "the service board is not permitted");
      let query;
      try { query = parseBoardQuery(url.searchParams, ["source_service_id", "source_service_generation"]); }
      catch (error) { if (error instanceof BoardQueryError) return fail(error.status, error.code, error.message); throw error; }
      if ((query.machine && !grant.machines.includes(query.machine)) || query.machines?.some(machine => !grant.machines.includes(machine))) {
        return fail(403, "board-service-denied", "the service board is not permitted");
      }
      const machines = grant.machines.filter(name => config.machines.some(machine => machine.name === name && machine.active !== false));
      const permitted = (row: Pick<BoardSessionRef, "machine" | "session_id">): boolean => {
        const owner = store.sessionGrant(row.machine, row.session_id)?.principalId;
        return machines.includes(row.machine) && owner !== undefined && grant.owners.includes(owner);
      };
      // A start-mark ref is published only when its session is inside the grant.
      const markRef = (mark: SessionDispatcher | null | undefined) => {
        const ref = publicDispatchedBy(mark);
        return ref && permitted(ref) ? ref : null;
      };
      const view = buildBoardView({ store: board.store, retention: board.retention, machines,
        include: permitted,
        rootVisible: permitted,
        launcherOf: (machine, sessionId) => markRef(store.sessionGrant(machine, sessionId)?.launcher),
        dispatcherOf: (machine, sessionId) => markRef(store.sessionGrant(machine, sessionId)?.dispatcher),
        messagingMachines: new Set((config.coordinationRelays ?? []).map(entry => entry.machine)), nowMs: board.now(),
      }, query);
      const visibleRef = (ref: BoardSessionRef | null): BoardSessionRef | null => ref && permitted(ref) ? ref : null;
      // Among managed principals only interactive testers can own sessions.
      const excludedOwnerCount = config.principals.filter(principal => principal.id !== "root"
        && (!principal.managedCredential || principal.interactiveTest)
        && !grant.owners.includes(principal.id)).length;
      const grantComplete = excludedOwnerCount === 0 && config.machines.every(machine =>
        machine.active === false || machine.fixtureOffline || grant.machines.includes(machine.name));
      sendJson(res, 200, { ...view, grant_complete: grantComplete, excluded_owner_count: excludedOwnerCount, records: view.records.map(record => ({ ...record,
        lineage: record.lineage && { ...record.lineage, parent: visibleRef(record.lineage.parent),
          opener: visibleRef(record.lineage.opener) },
      })) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/coordination/board/v1") {
      // The view is scoped to the principal that owns the calling session, as
      // an exact grant for this relay machine, session, and incarnation. An
      // unattributable caller is refused (ownership-unknown), never served the
      // whole board.
      if (!board) return fail(404, "board-disabled", "the session board is not enabled");
      if (url.searchParams.has("source_service_id")) {
        // A service sees only the root sessions it started (no opener, even if
        // re-parented since) for this owner on this machine; the daemon's reconcile needs nothing else.
        const selectors = serviceSelectors(url.searchParams.get("source_service_id"), url.searchParams.get("source_service_generation"), url.searchParams.get("owner"), url.searchParams.get("machine"));
        if (!selectors) return fail(400, "board-query-invalid", "service selectors required");
        const { principal } = serviceAdmission(config, relay.machine, selectors);
        const started = store.serviceStartSessions(relay.machine, selectors.serviceId, selectors.machine);
        // A start-mark ref is published only when its session is inside the grant:
        // owned by the principal this service acts for, on the machine queried.
        const refVisible = (machine: string, sessionId: string): boolean =>
          machine === selectors.machine && store.sessionGrant(machine, sessionId)?.principalId === principal.id;
        // A re-parent lineage ref follows the same rule, mirroring the parent
        // filter of the service board route.
        const visibleParent = (parent: BoardSessionRef | null): BoardSessionRef | null =>
          parent && refVisible(parent.machine, parent.session_id) ? parent : null;
        let view: BoardView;
        try { view = boardViewForRequest(board, config, store, principal, url.searchParams, SERVICE_BOARD_KEYS, false, disabledMachines(principal), null, sessionId => started.has(sessionId), refVisible); }
        catch (error) { if (error instanceof BoardQueryError) return fail(error.status, error.code, error.message); throw error; }
        sendJson(res, 200, { ...view, machines: view.machines.filter(entry => entry.machine === selectors.machine),
          records: view.records.filter(record => record.lineage !== null && record.lineage.opener === null)
            .map(record => ({ ...record, lineage: record.lineage && { ...record.lineage, parent: visibleParent(record.lineage.parent) } })),
        });
        return;
      }
      const caller = identity({ machine: relay.machine, session_id: url.searchParams.get("source_session_id"), session_incarnation: url.searchParams.get("source_incarnation") });
      if (!caller) return fail(400, "board-query-invalid", "source identity required");
      // A grant for another incarnation can only advance from the caller's
      // own machine snapshot, as for the mailbox routes; an exact grant needs
      // no daemon round trip.
      const principal = store.sessionGrant(caller.machine, caller.session_id)?.incarnation === caller.session_incarnation
        ? principalFor(config, store, caller)
        : (await ownedRelaySender(config, store, caller, source)).principal;
      let view: unknown;
      try { view = decorateBoard(principal, boardViewForRequest(board, config, store, principal, url.searchParams, ["source_session_id", "source_incarnation"], false, disabledMachines(principal))); }
      catch (error) { if (error instanceof BoardQueryError) return fail(error.status, error.code, error.message); throw error; }
      sendJson(res, 200, view);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/coordination/resume-preflight/v1") {
      let request: Record<string, unknown> | null = null;
      try { request = object(await readJsonBody(req, CREATE_BODY_LIMIT_BYTES)); }
      catch (error) { if (error instanceof RequestBodyTooLargeError) return createBodyTooLarge(error.limitBytes); }
      if (!request || Object.keys(request).some(key => !CREATE_REQUEST_KEYS.includes(key))) return fail(400, "invalid-request", "invalid resume check request");
      const caller = identity({ machine: relay.machine, session_id: request.source_session_id, session_incarnation: request.source_incarnation });
      if (!caller) return fail(400, "invalid-request", "source identity required");
      const session = object(request.session);
      if (hasLegacyAccount(session)) return fail(400, "resume-unsupported", ACCOUNT_UPDATE_MESSAGE);
      if (!session || Object.keys(session).some(key => !RESUME_CHECK_KEYS.includes(key))
        || typeof session.agent !== "string" || !session.agent || typeof session.resume !== "string" || !session.resume
        || ["cwd", "account", "agent_profile"].some(key => session[key] !== undefined && typeof session[key] !== "string")
        || (session.agent_args !== undefined && (!Array.isArray(session.agent_args) || !session.agent_args.every(v => typeof v === "string")
          || !acceptsAgentArgs(session.agent, session.agent_args)))
        || (request.machine !== undefined && (typeof request.machine !== "string" || !request.machine))) return fail(400, "invalid-request", "invalid resume check request");
      const forwarded = { ...session };
      if (projectAccount(session, forwarded) !== true) return fail(400, "invalid-request", "invalid account");
      // Check the exact existing caller grant without snapshot-driven incarnation
      // advancement, start marks, or any ownership claim during a read-only check.
      const principal = principalFor(config, store, caller);
      const machine = config.machines.find(m => m.name === (request.machine ?? relay.machine));
      if (!machine || !principal.machines.includes(machine.name)) return fail(403, "machine-forbidden", "machine is not permitted");
      assertResumeOwnership(store, principal, machine, session);
      const unsupported = await accountCapabilityError(machine, forwarded);
      if (unsupported) return fail(unsupported.status, unsupported.code, unsupported.message);
      const result = await resumePreflight(machine, forwarded);
      const account = object(object(result.body)?.data)?.account;
      const refusal = checkSessionAccount && isAccountProvider(session.agent) && typeof account === "string"
        ? await checkSessionAccount({ machine: machine.name, provider: session.agent, account }) : undefined;
      if (refusal !== undefined) {
        // Callers accept a closed set of resume codes, so the refusal uses the account one, as a resume move does.
        sendJson(res, 409, { schema_version: RESUME_SCHEMA, ok: false, error: { ...resumeFailure("resume-account-mismatch"), message: refusal } });
        return;
      }
      sendJson(res, result.status, result.body);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/coordination/sessions/v1") {
      // A managed session starts a child session owned by the principal that
      // owns the caller, as an exact grant for this relay machine, session, and
      // incarnation. The request has no field that names a principal, and a
      // caller without a grant is refused (ownership-unknown). The edge assigns
      // a new managed id, including when the dedicated resume field selects
      // guarded provider history admission on the target daemon.
      if (!createSession) return fail(404, "route-not-found", "unknown coordination route");
      if (config.attestedCreateEnabled && ATTESTED_HEADERS.some(name => req.headers[name] !== undefined)) return fail(400, "identity_session_binding_untrusted", "caller attestation is untrusted");
      let request: Record<string, unknown> | null = null; let text = ""; let raw: Buffer = Buffer.alloc(0);
      if (config.attestedCreateEnabled) {
        try { raw = await readRawBody(req, CREATE_BODY_LIMIT_BYTES); }
        catch (error) { if (error instanceof RequestBodyTooLargeError) return createBodyTooLarge(error.limitBytes); raw = Buffer.alloc(0); }
        try { text = raw.toString("utf8"); request = object(JSON.parse(text)); } catch { /* invalid JSON */ }
      } else {
        try { request = object(await readJsonBody(req, CREATE_BODY_LIMIT_BYTES)); }
        catch (error) { if (error instanceof RequestBodyTooLargeError) return createBodyTooLarge(error.limitBytes); request = null; }
      }
      if (hasLegacyAccount(object(request?.session))) return fail(400, "invalid-request", ACCOUNT_UPDATE_MESSAGE);
      if (config.attestedCreateEnabled && request) {
        const suspicious = containsIntent(request);
        if (suspicious || (Object.hasOwn(request, "attest_role") && (typeof request.attest_role !== "boolean" || !uniqueKeys(text)))) return attestedInvalid();
        if (request.attest_role === true) {
          try { new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { return attestedInvalid(); }
          return await attestedCreate(config, store, source, relay, request, req, res, disabledMachines, projectCreate, checkSessionAccount);
        }
        if (request.attest_role === false) delete request.attest_role;
      }
      if (request && Object.hasOwn(request, "source_service_id")) {
        return await serviceCreate(config, store, relay.machine, request, req.headers["x-agent-session-operation-id"], res, createSession);
      }
      if (!request || Object.keys(request).some(key => !CREATE_REQUEST_KEYS.includes(key))) return fail(400, "invalid-request", "invalid session create request");
      const caller = identity({ machine: relay.machine, session_id: request.source_session_id, session_incarnation: request.source_incarnation });
      if (!caller) return fail(400, "invalid-request", "source identity required");
      const session = object(request.session);
      const forbidden = session && RESUME_OR_IDENTITY_KEYS.find(key => Object.hasOwn(session, key));
      if (forbidden) return fail(400, "invalid-request", `invalid create-session field: ${forbidden}`);
      if (!session) return fail(400, "invalid-request", "invalid create-session field: session");
      if (request.machine !== undefined && (typeof request.machine !== "string" || !request.machine)) {
        return fail(400, "invalid-request", "invalid create-session field: machine");
      }
      const lineage = relayedLineage(session, caller);
      const principal = principalFor(config, store, caller);
      const machineName = request.machine ?? relay.machine;
      const machine = config.machines.find(m => m.name === machineName);
      if (!machine || !principal.machines.includes(machine.name)) return fail(403, "machine-forbidden", "machine is not permitted");
      assertReplacementOwnership(store, principal.id, machine.name, session.replaces);
      // The caller launches a root and dispatches a child. Keep these
      // immutable grant facts separate from the current lineage parent.
      const rootStart = object(session.lineage)?.parent === null;
      const startMark = async (): Promise<SessionStartMark> => {
        let repoName: string | undefined;
        try {
          // This display-only lookup runs alongside create, but must settle
          // before its response allows the access database to be closed.
          const name = (await snapshot(source, callerListTimeoutMs)).sessions.find(s => s.id === caller.session_id)?.repo_name;
          if (typeof name === "string" && name.length > 0 && name.length <= 256) repoName = name;
        } catch { /* best effort */ }
        const launcher = { machine: caller.machine, sessionId: caller.session_id, ...(repoName ? { repoName } : {}) };
        if (rootStart) {
          return (lineage.role === "coordinator" || lineage.role === "domain-coordinator")
            ? { launcher, consoleRole: "coordinator" }
            : { launcher };
        }
        return { launcher, dispatcher: launcher };
      };
      const starter = object(object(lineage.lineage)?.starter);
      const recoverable = !rootStart && starter?.via === "console" && object(object(lineage.lineage)?.parent);
      const operationId = typeof req.headers["x-agent-session-operation-id"] === "string"
        ? req.headers["x-agent-session-operation-id"] : randomUUID();
      if (!await createSession(principal, machine, session, startMark, lineage, undefined, recoverable ? { ...caller, operationId } : undefined)) return fail(400, "invalid-request", "invalid session create request");
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/coordination/exclude/v1") return await handleExclusion(config, store, source, req, res);
    if (req.method === "POST" && url.pathname === "/api/coordination/wake-status/v1") return await handleWakeStatus(config, store, source, req, res);
    if (req.method !== "POST" || url.pathname !== "/api/coordination/relay/v1") return fail(404, "route-not-found", "unknown coordination route");
    const payload = envelope(await readJsonBody(req, 128 * 1024).catch(() => null));
    if (!payload) return fail(400, "remote-message-invalid", "invalid remote message envelope");
    if (payload.from.machine !== relay.machine) return fail(403, "origin-forbidden", "source machine does not match relay identity");
    if (payload.expires_at_epoch <= Math.floor(Date.now() / 1000)) return fail(410, "message-expired", "remote message expired");
    const from = payload.from;
    const to = payload.to;
    const { destination, ingress } = await admitDelivery(config, store, source, from, to, payload.schema_version === TRANSFER_SCHEMA_V1 ? "transfer" : "send");
    let result: { status: number; body: unknown };
    try { result = await requestJson(destination, "/coordination/messages/receive/v1", payload, ingress.ingress_token); }
    catch { return fail(502, "delivery-unknown", "remote delivery result is unknown"); }
    const body = object(result.body);
    if (result.status >= 200 && result.status < 300) {
      const recipient = identity(body?.recipient);
      if (body?.schema_version !== "agent-session.remote-delivery.v1" || body.message_id !== payload.message_id || body.state !== "delivered" || !recipient || recipient.machine !== payload.to.machine || recipient.session_id !== payload.to.session_id || recipient.session_incarnation !== payload.to.session_incarnation || !Number.isSafeInteger(body.persisted_at_epoch)) return fail(502, "delivery-unknown", "remote delivery result is unknown");
      sendJson(res, 200, { schema_version: body.schema_version, message_id: body.message_id, state: body.state, recipient, persisted_at_epoch: body.persisted_at_epoch });
      return;
    }
    const destinationError = object(body?.error);
    const code = destinationError?.code;
    if (typeof code === "string" && DESTINATION_ERRORS.has(code)) {
      return fail(result.status, code, "destination rejected remote message",
        code === "quota-exceeded" ? quotaDetails(destinationError?.details) : undefined);
    }
    return fail(502, "delivery-unknown", "remote delivery result is unknown");
  } catch (error) {
    const failure = error instanceof RelayError ? error : new RelayError(500, "relay-error", "remote messaging service error");
    const preflight = url.pathname === "/api/coordination/resume-preflight/v1";
    if (failure.code === "resume-source-unknown") {
      sendJson(res, failure.status, { ...(preflight ? { schema_version: RESUME_SCHEMA } : {}), ok: false, error: resumeFailure(failure.code) });
      return;
    }
    sendJson(res, failure.status, { ...(preflight ? { schema_version: RESUME_SCHEMA } : {}), ok: false, error: { code: failure.code, message: failure.message,
      ...(preflight ? { details: { session_created: false, safe_to_retry: false } } : failure.details ? { details: failure.details } : {}) } });
  }
}
