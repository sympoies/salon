import { isPromptRequestId } from "@agent-console/shared/prompt-receipt";
import { defaults as remoteImageDefaults, type RemoteImageConfig } from "./remoteImage/service.ts";
import { parseAllowList } from "./remoteImage/address.ts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { join } from "node:path";
import { isAbsolute, resolve } from "node:path";
import {
  AGENT_CONSOLE_PERMISSIONS,
  type AgentConsolePermission,
} from "@agent-console/shared/api";
import type { SpeechSynthesisCapabilities, SpeechSynthesisVoice } from "@agent-console/shared/speech";
import { parseBoardRetention, type BoardRetention } from "./board/record.ts";
import { parseHostReader, parseHostReaderWithPath, type HostReader } from "./hostReader.ts";
import { requireAuthorityKey, requireStage, type HandoverConfig } from "./handover/evidence.ts";

// One configured `agent-session serve` endpoint. The array keeps machine
// selection data-driven: adding a daemon is a configuration change, not a code
// path.
export interface MachineConfig {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  /** An explicit machine retirement/maintenance switch; never inferred from reachability. */
  readonly active?: boolean;
  /** Test-only fixture host that is never contacted and always reports offline. */
  readonly fixtureOffline?: true;
}

export interface CoordinationRelayConfig {
  readonly machine: string;
  readonly token: string;
  readonly ingress_token: string;
}

export type MessagingSelector = { readonly role: "coordinator" } | { readonly repo_name: string };
export type MessagingRecipient = MessagingSelector;
export interface CrossOwnerMessagingRule {
  readonly from: string;
  readonly to: string;
  readonly recipients: readonly MessagingRecipient[];
  readonly senders?: readonly MessagingSelector[];
}

export interface CrossOwnerSessionSelector {
  readonly machine: string;
  readonly relay_machine: string;
  readonly service_id: string;
}
// Lets `viewer` see and message the `owner`'s selected sessions and every
// session they dispatched or launched. Ownership never changes.
export interface CrossOwnerSessionAccessRule {
  readonly owner: string;
  readonly viewer: string;
  readonly services: readonly CrossOwnerSessionSelector[];
}

// Lets `service_id` at `service_generation`, submitted through the relay of
// `relay_machine`, use its declared capabilities for admitted owners and
// machines. The service has its own origin identity and receives no session,
// delegation, or browser authority.
// The optional roles are independent and apply to the sessions the service starts:
// - `console_role` records the messaging identity that cross-owner messaging
//   rules match. Only the admission can grant it, never the start request.
// - `session_role` pins the native role sent to the daemon. A request that names
//   a different role is refused. It grants no messaging authority.
export interface ConsoleStartServiceConfig {
  readonly relay_machine: string;
  readonly service_id: string;
  readonly service_generation: string;
  readonly capabilities: readonly ServiceCapability[];
  readonly owners: readonly string[];
  readonly machines: readonly string[];
  readonly console_role?: "coordinator";
  readonly session_role?: "coordinator" | "domain-coordinator";
}

export type ServiceCapability = "message" | "console-start";

export type SpeechSynthesisVoiceConfig = Pick<SpeechSynthesisCapabilities, "voices" | "default_voice">;

export interface SpeechProviderConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly token: string;
  readonly machine?: string;
  readonly synthesis?: SpeechSynthesisVoiceConfig;
}

export const PRINCIPAL_PERMISSIONS = AGENT_CONSOLE_PERMISSIONS;
export type PrincipalPermission = AgentConsolePermission;

export interface BoardServiceGrant {
  readonly service_id: string;
  readonly service_generation: string;
  readonly source_machines: readonly string[];
  readonly owners: readonly string[];
  readonly machines: readonly string[];
}

export interface PrincipalConfig {
  readonly boardServiceGrants?: readonly BoardServiceGrant[];
  readonly id: string;
  readonly token: string;
  /** A credential issued/revoked through the owner-local SQLite tool: a tester or a sender. */
  readonly managedCredential?: boolean;
  readonly interactiveTest?: true;
  /**
   * A managed sender: it may only upload attachments, queue messages and read their status on
   * sessions a stored grant or an edge extension allows, and transcribe speech. Every other route is refused.
   */
  readonly sendOnly?: true;
  /**
   * Read-only global view: lists sessions and reads history and the board on
   * every machine, like root. Grants no write, control or terminal power.
   */
  readonly globalRead?: true;
  readonly machines: readonly string[];
  /** Machines available only for extension owner dispatch. */
  readonly dispatchMachines?: readonly string[];
  /** Core permissions (PrincipalPermission) and permissions declared by edge extensions. */
  readonly permissions: readonly string[];
  /** Secondary machines enabled by default on a browser/device with no saved choice. */
  readonly defaultVisibleMachines?: readonly string[];
  /** Machine preselected by New session; must also be visible by default or primary. */
  readonly defaultCreateMachine?: string;
}

export function isSendOnlyPrincipal(principal: PrincipalConfig): boolean {
  return principal.sendOnly === true;
}

// Root is a distinct credential identity, never an elevation of an ordinary
// principal. Its session scope follows every registered daemon automatically.
export function isRootPrincipal(principal: PrincipalConfig): boolean {
  return principal.id === "root";
}

export function principalCanAccessMachine(principal: PrincipalConfig, machine: string): boolean {
  return isRootPrincipal(principal) || principal.machines.includes(machine);
}

// Read sites only. Write, control and ownership checks keep isRootPrincipal
// and principalCanAccessMachine, so globalRead never widens them.
export function principalHasGlobalRead(principal: PrincipalConfig): boolean {
  return isRootPrincipal(principal) || principal.globalRead === true;
}

export function principalCanReadMachine(principal: PrincipalConfig, machine: string): boolean {
  return principalHasGlobalRead(principal) || principal.machines.includes(machine);
}

// Global session visibility does not grant an interactive terminal. Ordinary
// principals retain their existing machine and session-owner authorization.
export function principalCanUseTerminal(principal: PrincipalConfig): boolean {
  return !principal.managedCredential
    && (!isRootPrincipal(principal) || principal.permissions.includes("terminal"));
}

export interface EdgeConfig {
  /** Consumer-owned Android signing identity. No document is served when absent. */
  readonly androidAppLinks?: readonly {
    readonly packageName: string;
    readonly sha256CertFingerprints: readonly string[];
  }[];
  readonly pairingTtlMs?: number;
  readonly pairingTrustedProxyPeers?: readonly string[];
  readonly remoteImage?: RemoteImageConfig;
  readonly host: string;
  readonly port: number;
  readonly serverVersion?: string;
  readonly serverBuild?: string;
  // The legacy client-facing bearer token. The browser trades it for an httpOnly
  // session cookie; the per-machine tokens above never reach the client.
  // May be empty only in open-access mode; open-access may still carry a token
  // (open mode wins the auth gate, but a set token still works for device auth).
  readonly clientToken: string;
  // Multi-user mode replaces the legacy process-wide client token with stable
  // principals. Tokens are credentials only; durable ownership uses `id`.
  readonly principals: readonly PrincipalConfig[];
  readonly multiUser: boolean;
  readonly accessDbPath: string | null;
  /** Coordinator handover evidence (AGENT_CONSOLE_HANDOVER). Off unless set. */
  readonly handover?: HandoverConfig | null;
  // Skip the client-facing auth gate entirely (AGENT_CONSOLE_NO_AUTH). For a
  // private-network deploy where network access is already the trust boundary and the
  // login token is just friction. The edge still injects each machine's bearer
  // token upstream; only the browser/device gate is removed.
  readonly openAccess: boolean;
  readonly machines: readonly MachineConfig[];
  readonly coordinationRelays?: readonly CoordinationRelayConfig[];
  readonly attestedCreateEnabled?: boolean;
  readonly successionStopEnabled?: boolean;
  // The coordinating service's bearer, scoped to the succession stop grant routes only.
  readonly successionStopIssuerToken?: string;
  // Machines whose operator asserts a v1 succession stop destination runtime; only these may receive a retransmit.
  readonly successionStopDestinations?: readonly string[];
  readonly attestedCreateGrants?: readonly { readonly machine: string; readonly session_id: string; readonly role: "steward" }[];
  readonly attestedCreateCredentials?: Readonly<Record<string, string>>;
  // Operator opt-in (AGENT_CONSOLE_RESUME_MOVE) for the resume-move start relay
  // routes under /api/coordination/resume-move/v1. Off unless set.
  readonly resumeMove?: boolean;
  // Test-only (AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND), off unless set: report the first
  // delivered send to this exact session as refused. Never reachable over HTTP.
  readonly testRefuseDeliveredSend?: { readonly machine: string; readonly session_id: string } | null;
  readonly crossOwnerMessaging?: readonly CrossOwnerMessagingRule[];
  readonly crossOwnerSessionAccess?: readonly CrossOwnerSessionAccessRule[];
  readonly consoleStartServices?: readonly ConsoleStartServiceConfig[];
  // Edge-reachable ASR services. Host URLs and bearer tokens never reach the UI.
  readonly speechProviders: readonly SpeechProviderConfig[];
  readonly uiDir: string;
  readonly secureCookie: boolean;
  readonly maxAttachmentBytes: number;
  // The host-local usage reader the edge proxies to (`/api/usage`). `null`
  // disables the codex/claude usage panel: the hardened edge container cannot
  // read the host home (where the usage files + API keys live), so unset means
  // "report unreachable", never "read host files". Set via
  // AGENT_CONSOLE_USAGE_URL (+ optional AGENT_CONSOLE_USAGE_TOKEN).
  // AGENT_CONSOLE_USAGE_PATH selects the route: `/usage` (default, a host
  // helper) or `/usage/v1` on `agent-session serve`.
  readonly usage: HostReader | null;
  // Dedicated host-local mutation boundary for earned Codex rate-limit resets.
  // It accepts only an account nickname plus an idempotency UUID; provider
  // credentials remain outside the edge container. AGENT_CONSOLE_CODEX_RESET_PATH
  // selects `/reset` (default, a host helper) or `/codex/reset/v1` on serve.
  readonly codexReset: HostReader | null;
  // The same mutation boundary for Claude limit resets on `agent-session serve`
  // (`/claude/reset/v1`, AGENT_CONSOLE_CLAUDE_RESET_URL/TOKEN/PATH). It accepts
  // only a token-authority profile nickname, a program, and an idempotency UUID;
  // the account's credentials stay on the host that owns them.
  readonly claudeReset: HostReader | null;
  // Guarded restart controller for exactly one configured machine. The host
  // controller owns the fixed systemd target and tmux-preservation checks; the
  // edge forwards only the machine identity and an empty request object.
  // Optional host session-layout store that `GET/PUT /api/layout` proxies to
  // outside multi-user mode; multi-user mode persists layout per principal in
  // access.sqlite and ignores it. `null` disables single-user cross-device
  // order persistence: the route reports unreachable and the UI falls back to
  // per-device localStorage. Set via AGENT_CONSOLE_LAYOUT_URL (+ optional
  // AGENT_CONSOLE_LAYOUT_TOKEN). This is the first read-write member of the
  // host-reader pattern.
  readonly layout: HostReader | null;
  // Session board aggregation (board.sqlite). Unset keeps the board off.
  readonly board?: BoardConfig | null;
}

export interface BoardConfig {
  readonly dbPath: string;
  readonly retention: BoardRetention;
}

type Env = Record<string, string | undefined>;

export function parseCrossOwnerMessaging(raw: string | undefined, principals: readonly PrincipalConfig[]): CrossOwnerMessagingRule[] {
  if (!raw?.trim()) return [];
  const invalid = (): never => { throw new Error("AGENT_CONSOLE_CROSS_OWNER_MESSAGING must contain unique configured owner pairs, explicit recipient selectors and optional nonempty sender selectors"); };
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { return invalid(); }
  if (!Array.isArray(entries)) return invalid();
  const owners = new Set(principals.filter(p => !p.interactiveTest).map(p => p.id));
  const pairs = new Set<string>();
  return entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return invalid();
    const v = entry as Record<string, unknown>;
    if (Object.keys(v).some(key => !["from", "to", "recipients", "senders"].includes(key)) || typeof v.from !== "string" || typeof v.to !== "string"
      || !owners.has(v.from) || !owners.has(v.to) || v.from === v.to
      || !Array.isArray(v.recipients) || !v.recipients.length) return invalid();
    const pair = JSON.stringify([v.from, v.to]);
    if (pairs.has(pair)) return invalid();
    pairs.add(pair);
    const selectors = (values: unknown): MessagingSelector[] => {
      if (!Array.isArray(values) || !values.length) return invalid();
      return values.map((value): MessagingSelector => {
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1) return invalid();
        const selector = value as Record<string, unknown>;
        if (selector.role === "coordinator") return { role: "coordinator" };
        if (typeof selector.repo_name === "string" && selector.repo_name.trim().length > 0
          && selector.repo_name.length <= 256) return { repo_name: selector.repo_name };
        return invalid();
      });
    };
    const recipients = selectors(v.recipients);
    return { from: v.from, to: v.to, recipients,
      ...("senders" in v ? { senders: selectors(v.senders) } : {}) };
  });
}

export function parseTestRefuseDeliveredSend(raw: string | undefined, machines: readonly MachineConfig[]): { machine: string; session_id: string } | null {
  if (!raw?.trim()) return null;
  const invalid = (): never => { throw new Error("AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND must be a JSON object with exactly a configured machine and a session_id"); };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 2 || typeof v.machine !== "string" || !machines.some(m => m.name === v.machine) || !isPromptRequestId(v.session_id)) return invalid();
  return { machine: v.machine, session_id: v.session_id };
}

export function parseCrossOwnerSessionAccess(
  raw: string | undefined, machines: readonly MachineConfig[], principals: readonly PrincipalConfig[],
  services: readonly ConsoleStartServiceConfig[],
): CrossOwnerSessionAccessRule[] {
  if (!raw?.trim()) return [];
  const invalid = (): never => { throw new Error("AGENT_CONSOLE_CROSS_OWNER_SESSION_ACCESS must contain unique configured owner and viewer pairs and admitted service selectors"); };
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { return invalid(); }
  if (!Array.isArray(entries)) return invalid();
  const owners = new Set(principals.filter(p => !p.interactiveTest).map(p => p.id));
  // A send grant is the only session access a sender has; no rule can widen it or act for it.
  const senders = new Set(principals.filter(isSendOnlyPrincipal).map(p => p.id));
  const pairs = new Set<string>();
  return entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return invalid();
    const v = entry as Record<string, unknown>;
    if (Object.keys(v).some(key => !["owner", "viewer", "services"].includes(key)) || typeof v.owner !== "string" || typeof v.viewer !== "string"
      || !owners.has(v.owner) || !owners.has(v.viewer) || v.owner === v.viewer || senders.has(v.owner) || senders.has(v.viewer) || !Array.isArray(v.services) || !v.services.length) return invalid();
    const pair = JSON.stringify([v.owner, v.viewer]);
    if (pairs.has(pair)) return invalid();
    pairs.add(pair);
    const seen = new Set<string>();
    const selectors = v.services.map((value): CrossOwnerSessionSelector => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
      const selector = value as Record<string, unknown>;
      if (Object.keys(selector).length !== 3 || typeof selector.relay_machine !== "string" || typeof selector.service_id !== "string"
        || typeof selector.machine !== "string" || !machines.some(m => m.name === selector.machine)
        || !services.some(service => service.relay_machine === selector.relay_machine && service.service_id === selector.service_id
          && service.capabilities.includes("console-start") && service.owners.includes(v.owner as string) && service.machines.includes(selector.machine as string))) return invalid();
      const key = JSON.stringify([selector.relay_machine, selector.service_id, selector.machine]);
      if (seen.has(key)) return invalid();
      seen.add(key);
      return { relay_machine: selector.relay_machine, service_id: selector.service_id, machine: selector.machine };
    });
    return { owner: v.owner, viewer: v.viewer, services: selectors };
  });
}

export function parseCoordinationRelays(raw: string | undefined, machines: readonly MachineConfig[], principals: readonly PrincipalConfig[]): CoordinationRelayConfig[] {
  if (!raw?.trim()) return [];
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { throw new Error("AGENT_CONSOLE_COORDINATION_RELAYS must be a JSON array"); }
  if (!Array.isArray(entries)) throw new Error("AGENT_CONSOLE_COORDINATION_RELAYS must be a JSON array");
  if (entries.length && !principals.length) throw new Error("coordination relay requires multi-user ownership");
  const names = new Set(machines.map(m => m.name));
  const seen = new Set<string>();
  const tokens = new Set([...machines.map(m => m.token), ...principals.map(p => p.token)]);
  return entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid coordination relay entry");
    const value = entry as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || typeof value.machine !== "string" || !names.has(value.machine) || seen.has(value.machine)
      || !isNonEmptyString(value.token) || !isNonEmptyString(value.ingress_token)
      || Buffer.byteLength(value.token) < 32 || Buffer.byteLength(value.ingress_token) < 32
      || tokens.has(value.token) || tokens.has(value.ingress_token) || value.token === value.ingress_token) throw new Error("coordination relay needs unique machine and dedicated credentials");
    seen.add(value.machine); tokens.add(value.token); tokens.add(value.ingress_token);
    return { machine: value.machine, token: value.token, ingress_token: value.ingress_token };
  });
}

const SERVICE_SELECTOR = /^[A-Za-z0-9._-]{1,128}$/;
const SERVICE_ADMISSION_KEYS = ["relay_machine", "service_id", "service_generation", "capabilities", "owners", "machines"];
const SERVICE_ADMISSION_OPTIONAL_KEYS = ["console_role", "session_role"];

export function parseConsoleStartServices(raw: string | undefined, machines: readonly MachineConfig[], principals: readonly PrincipalConfig[], relays: readonly CoordinationRelayConfig[]): ConsoleStartServiceConfig[] {
  if (!raw?.trim()) return [];
  const invalid = (): never => {
    throw new Error("AGENT_CONSOLE_CONSOLE_START_SERVICES must contain unique service admissions for a configured relay machine, "
      + "a nonempty capabilities array containing only message or console-start, nonempty configured non-root owners, "
      + "nonempty configured machines and an optional coordinator role");
  };
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { return invalid(); }
  if (!Array.isArray(entries)) return invalid();
  const admitted = new Set<string>();
  return entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return invalid();
    const v = entry as Record<string, unknown>;
    if (!SERVICE_ADMISSION_KEYS.every(key => Object.hasOwn(v, key))
      || !Object.keys(v).every(key => SERVICE_ADMISSION_KEYS.includes(key) || SERVICE_ADMISSION_OPTIONAL_KEYS.includes(key))
      || (Object.hasOwn(v, "console_role") && v.console_role !== "coordinator")
      || (Object.hasOwn(v, "session_role") && v.session_role !== "coordinator" && v.session_role !== "domain-coordinator")
      || !relays.some(relay => relay.machine === v.relay_machine)
      || typeof v.service_id !== "string" || !SERVICE_SELECTOR.test(v.service_id)
      || typeof v.service_generation !== "string" || !SERVICE_SELECTOR.test(v.service_generation)
      || !Array.isArray(v.capabilities) || !v.capabilities.length
      || !v.capabilities.every(capability => capability === "message" || capability === "console-start")
      || !Array.isArray(v.owners) || !v.owners.length
      || !v.owners.every(owner => principals.some(p => p.id === owner && !p.interactiveTest && !isRootPrincipal(p)))
      || !Array.isArray(v.machines) || !v.machines.length
      || !v.machines.every(name => machines.some(m => m.name === name))) return invalid();
    const key = JSON.stringify([v.relay_machine, v.service_id, v.service_generation]);
    if (admitted.has(key)) return invalid();
    admitted.add(key);
    return v as unknown as ConsoleStartServiceConfig;
  });
}

const DEFAULT_MAX_ATTACHMENT_BYTES = 1024 * 1024 * 1024;
const MAX_CONFIGURED_ATTACHMENT_BYTES = 16 * 1024 * 1024 * 1024;

function parseMaxAttachmentBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_ATTACHMENT_BYTES;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONFIGURED_ATTACHMENT_BYTES) {
    throw new Error(
      `AGENT_CONSOLE_MAX_ATTACHMENT_BYTES must be an integer from 1 to ${MAX_CONFIGURED_ATTACHMENT_BYTES}`,
    );
  }
  return value;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

export function parseMachines(raw: string | undefined): MachineConfig[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`AGENT_CONSOLE_MACHINES is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("AGENT_CONSOLE_MACHINES must be a JSON array of {name,url,token}");
  }
  const seen = new Set<string>();
  return parsed.map((entry, idx) => {
    const e = entry as Record<string, unknown>;
    if (!isNonEmptyString(e.name) || !isNonEmptyString(e.url) || !isNonEmptyString(e.token)) {
      throw new Error(`AGENT_CONSOLE_MACHINES[${idx}] must have non-empty name, url, token`);
    }
    if (seen.has(e.name)) {
      throw new Error(`AGENT_CONSOLE_MACHINES has a duplicate machine name: ${e.name}`);
    }
    seen.add(e.name);
    if (e.active !== undefined && typeof e.active !== "boolean") throw new Error(`AGENT_CONSOLE_MACHINES[${idx}].active must be a boolean`);
    return { name: e.name, url: e.url.replace(/\/+$/, ""), token: e.token,
      ...(e.active === undefined ? {} : { active: e.active as boolean }) };
  });
}

const SYNTHESIS_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseSpeechSynthesis(value: unknown, path: string): SpeechSynthesisVoiceConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const { voices, default_voice } = value as Record<string, unknown>;
  if (!Array.isArray(voices) || voices.length === 0) {
    throw new Error(`${path}.voices must be a non-empty array`);
  }
  const ids = new Set<string>();
  const parsedVoices = voices.map((voice: unknown, index): SpeechSynthesisVoice => {
    const voicePath = `${path}.voices[${index}]`;
    if (!voice || typeof voice !== "object" || Array.isArray(voice)) {
      throw new Error(`${voicePath} must be an object`);
    }
    const { id, label } = voice as Record<string, unknown>;
    if (typeof id !== "string" || !SYNTHESIS_VOICE_ID.test(id) || ids.has(id)) {
      throw new Error(`${voicePath}.id is invalid or duplicate`);
    }
    if (label !== undefined && (!isNonEmptyString(label) || label.length > 80)) {
      throw new Error(`${voicePath}.label must be a non-empty string of at most 80 code units`);
    }
    ids.add(id);
    return { id, ...(label === undefined ? {} : { label }) };
  });
  if (typeof default_voice !== "string" || !ids.has(default_voice)) {
    throw new Error(`${path}.default_voice must match a configured voice ID`);
  }
  return { voices: parsedVoices, default_voice };
}

export function parseSpeechProviders(raw: string | undefined, machines: readonly MachineConfig[]): SpeechProviderConfig[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("AGENT_CONSOLE_SPEECH_PROVIDERS must be a JSON array");
  }
  if (!Array.isArray(parsed)) throw new Error("AGENT_CONSOLE_SPEECH_PROVIDERS must be a JSON array");
  const ids = new Set<string>();
  const machineNames = new Set(machines.map((machine) => machine.name));
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}] must be an object`);
    }
    const value = entry as Record<string, unknown>;
    if (typeof value.id !== "string" || !SAFE_PRINCIPAL_ID.test(value.id) || ids.has(value.id)) {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].id is invalid or duplicate`);
    }
    if (!isNonEmptyString(value.label) || value.label.length > 80 || !isNonEmptyString(value.token)) {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}] needs a label and token`);
    }
    if (typeof value.url !== "string") throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].url is invalid`);
    let url: URL;
    try {
      url = new URL(value.url);
    } catch {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].url is invalid`);
    }
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    ) {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].url must be HTTPS or loopback HTTP origin`);
    }
    if (value.machine !== undefined && (typeof value.machine !== "string" || !machineNames.has(value.machine))) {
      throw new Error(`AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].machine is unknown`);
    }
    const synthesis = value.synthesis === undefined
      ? undefined
      : parseSpeechSynthesis(value.synthesis, `AGENT_CONSOLE_SPEECH_PROVIDERS[${index}].synthesis`);
    ids.add(value.id);
    return {
      id: value.id,
      label: value.label,
      url: url.origin,
      token: value.token,
      ...(value.machine === undefined ? {} : { machine: value.machine }),
      ...(synthesis === undefined ? {} : { synthesis }),
    };
  });
}

const SAFE_PRINCIPAL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TESTER_ID = /^tester-[a-z0-9][a-z0-9._-]{0,56}$/;
const SENDER_ID = /^sender-[a-z0-9][a-z0-9._-]{0,56}$/;
const PRINCIPAL_PERMISSION_SET = new Set<string>(PRINCIPAL_PERMISSIONS);

export function parsePrincipals(
  raw: string | undefined,
  machines: readonly MachineConfig[],
  extraPermissions: readonly string[] = [],
): PrincipalConfig[] {
  const knownPermissions = new Set<string>([...PRINCIPAL_PERMISSION_SET, ...extraPermissions]);
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`AGENT_CONSOLE_PRINCIPALS is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("AGENT_CONSOLE_PRINCIPALS must be a non-empty JSON array");
  }
  const configuredMachines = new Set(machines.map((machine) => machine.name));
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}] must be an object`);
    }
    const value = entry as Record<string, unknown>;
    const allowedKeys = ["id", "token", "managedCredential", "interactiveTest", "sendOnly", "machines", "dispatchMachines", "permissions", "defaultVisibleMachines", "defaultCreateMachine", "boardServiceGrants", "globalRead"];
    if (Object.keys(value).some(key => !allowedKeys.includes(key))) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}] contains unknown fields`);
    }
    if (typeof value.id !== "string" || !SAFE_PRINCIPAL_ID.test(value.id)) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].id is invalid`);
    }
    if (value.managedCredential !== undefined && typeof value.managedCredential !== "boolean") {
      throw new Error("managedCredential must be boolean");
    }
    const managed = value.managedCredential === true;
    if (value.sendOnly !== undefined && value.sendOnly !== true) throw new Error("sendOnly must be true when present");
    const sendOnly = value.sendOnly === true;
    if (value.interactiveTest !== undefined && (value.interactiveTest !== true || !managed || sendOnly
      || value.globalRead !== undefined || !Array.isArray(value.machines) || !value.machines.length)) {
      throw new Error("interactiveTest requires a managed tester with machines and no globalRead");
    }
    if (sendOnly && (!managed || value.globalRead !== undefined
      || !Array.isArray(value.machines) || value.machines.length === 0)) {
      throw new Error("send-only principals must be managed credentials with machines and no globalRead");
    }
    if (value.globalRead !== undefined && typeof value.globalRead !== "boolean") {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].globalRead must be boolean`);
    }
    if (value.globalRead !== undefined && value.id === "root") {
      throw new Error("root already has the global view and cannot configure globalRead");
    }
    if (value.boardServiceGrants !== undefined) {
      if (managed || value.id === "root" || !Array.isArray(value.boardServiceGrants)) throw new Error("invalid boardServiceGrants");
      for (const entry of value.boardServiceGrants) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid boardServiceGrants");
        const grant = entry as Record<string, unknown>;
        if (Object.keys(grant).length !== 5 || !["service_id", "service_generation", "source_machines", "owners", "machines"].every(key => Object.hasOwn(grant, key))
          || typeof grant.service_id !== "string" || !SERVICE_SELECTOR.test(grant.service_id)
          || typeof grant.service_generation !== "string" || !SERVICE_SELECTOR.test(grant.service_generation)
          || ![grant.source_machines, grant.owners, grant.machines].every(list => Array.isArray(list) && list.length > 0 && list.every(isNonEmptyString) && new Set(list).size === list.length)
          || !(grant.source_machines as string[]).every(name => configuredMachines.has(name))
          || !(grant.machines as string[]).every(name => configuredMachines.has(name))) throw new Error("invalid boardServiceGrants");
      }
    }
    if (managed && (!(sendOnly ? SENDER_ID : TESTER_ID).test(value.id) || value.token !== undefined)) {
      throw new Error("managed credentials require a tester- or, when send-only, a sender- principal and no configured token");
    }
    if (!sendOnly && value.id.startsWith("sender-")) throw new Error("sender- principals must be send-only");
    if (!managed && !isNonEmptyString(value.token)) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].token must be non-empty`);
    }
    const token = managed ? "" : value.token as string;
    if (seenIds.has(value.id)) throw new Error(`duplicate principal id: ${value.id}`);
    if (!managed && seenTokens.has(token)) throw new Error("principal access tokens must be unique");
    if (!Array.isArray(value.machines) || !value.machines.every(isNonEmptyString)) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].machines must be a string array`);
    }
    if (!Array.isArray(value.permissions) || !value.permissions.every(isNonEmptyString)) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].permissions must be a string array`);
    }
    if (value.dispatchMachines !== undefined && (!Array.isArray(value.dispatchMachines) || !value.dispatchMachines.every(isNonEmptyString))) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].dispatchMachines must be a string array`);
    }
    if (value.dispatchMachines !== undefined && (managed || value.id === "root")) {
      throw new Error(`principal ${value.id} cannot configure dispatchMachines`);
    }
    const dispatchMachines = value.dispatchMachines as string[] | undefined;
    if (dispatchMachines && (new Set(dispatchMachines).size !== dispatchMachines.length
      || dispatchMachines.some(name => !configuredMachines.has(name) || (value.machines as string[]).includes(name)))) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].dispatchMachines must contain distinct configured machines outside machines`);
    }
    const allowedMachines = [...new Set(value.machines)];
    const permissions = [...new Set(value.permissions)];
    if (managed && permissions.length !== 0) {
      throw new Error(value.interactiveTest ? "interactive testers require empty permissions"
        : "managed tester and sender principals are read-only and require empty permissions");
    }
    if (allowedMachines.length !== value.machines.length) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].machines contains duplicates`);
    }
    if (permissions.length !== value.permissions.length) {
      throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].permissions contains duplicates`);
    }
    for (const name of allowedMachines) {
      if (!configuredMachines.has(name)) {
        throw new Error(`principal ${value.id} references unknown machine: ${name}`);
      }
    }
    let defaultVisibleMachines: string[] | undefined;
    if (value.defaultVisibleMachines !== undefined) {
      if (!Array.isArray(value.defaultVisibleMachines) || !value.defaultVisibleMachines.every(isNonEmptyString)) {
        throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].defaultVisibleMachines must be a string array`);
      }
      defaultVisibleMachines = [...new Set(value.defaultVisibleMachines)];
      if (defaultVisibleMachines.length !== value.defaultVisibleMachines.length) {
        throw new Error(`AGENT_CONSOLE_PRINCIPALS[${index}].defaultVisibleMachines contains duplicates`);
      }
      if (defaultVisibleMachines.some((name) => !allowedMachines.includes(name))) {
        throw new Error(`principal ${value.id} defaultVisibleMachines must be in its machine grants`);
      }
    }
    let defaultCreateMachine: string | undefined;
    if (value.defaultCreateMachine !== undefined) {
      if (!isNonEmptyString(value.defaultCreateMachine) || !allowedMachines.includes(value.defaultCreateMachine)) {
        throw new Error(`principal ${value.id} defaultCreateMachine must be in its machine grants`);
      }
      const primaryMachine = machines.find((machine) => allowedMachines.includes(machine.name))?.name;
      if (value.defaultCreateMachine !== primaryMachine && !defaultVisibleMachines?.includes(value.defaultCreateMachine)) {
        throw new Error(`principal ${value.id} defaultCreateMachine must be visible by default`);
      }
      defaultCreateMachine = value.defaultCreateMachine;
    }
    for (const permission of permissions) {
      if (!knownPermissions.has(permission)) {
        throw new Error(`principal ${value.id} has unknown permission: ${permission}`);
      }
    }
    seenIds.add(value.id);
    if (!managed) seenTokens.add(token);
    return {
      id: value.id,
      token,
      ...(value.boardServiceGrants === undefined ? {} : { boardServiceGrants: value.boardServiceGrants as BoardServiceGrant[] }),
      ...(managed ? { managedCredential: true } : {}),
      ...(value.interactiveTest ? { interactiveTest: true as const } : {}),
      ...(sendOnly ? { sendOnly: true as const } : {}),
      ...(value.globalRead === true ? { globalRead: true as const } : {}),
      machines: allowedMachines,
      ...(dispatchMachines === undefined ? {} : { dispatchMachines }),
      permissions,
      ...(defaultVisibleMachines === undefined ? {} : { defaultVisibleMachines }),
      ...(defaultCreateMachine === undefined ? {} : { defaultCreateMachine }),
    };
  });
}

// Narrow the configured machines to a client-supplied allowlist (the
// `?machines=` query on /api/sessions). A null param (absent) means "all
// machines" — backward compatible. A present param (even empty) is an explicit
// allowlist: only configured machines whose name appears are kept, in config
// order, so a client that has disabled a spoke (e.g. a laptop) simply omits it and the
// edge never connects to it. Unknown names are ignored.
export function selectMachines(all: readonly MachineConfig[], param: string | null): MachineConfig[] {
  if (param === null) {
    return [...all];
  }
  const wanted = new Set(
    param
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  return all.filter((m) => wanted.has(m.name));
}

function truthy(v: string | undefined): boolean {
  return v === "1" || v === "true" || v === "yes";
}

// Opt-in: the board aggregator runs only when AGENT_CONSOLE_BOARD_DB names an
// absolute board.sqlite path. The retention is validated even when it is off so
// a typo fails at startup rather than when the board is enabled.
export function parseBoard(env: Env): BoardConfig | null {
  const retention = parseBoardRetention(env.AGENT_CONSOLE_BOARD_RETENTION);
  const dbPath = (env.AGENT_CONSOLE_BOARD_DB ?? "").trim();
  if (!dbPath) return null;
  if (!isAbsolute(dbPath)) throw new Error("AGENT_CONSOLE_BOARD_DB must be an absolute path");
  return { dbPath, retention };
}

function parseAttestedCreateConfig(env: Env, machines: readonly MachineConfig[], relays: readonly CoordinationRelayConfig[], principals: readonly PrincipalConfig[], clientToken: string): Pick<EdgeConfig, "attestedCreateGrants" | "attestedCreateCredentials"> {
  let grants: unknown, credentials: unknown;
  try {
    grants = JSON.parse(env.AGENT_CONSOLE_ATTESTED_CREATE_GRANTS ?? "[]");
    credentials = JSON.parse(env.AGENT_CONSOLE_ATTESTED_CREATE_CREDENTIALS ?? "{}");
  } catch { throw new Error("attested create configuration must be valid JSON"); }
  if (!Array.isArray(grants) || !grants.every(value => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === "machine,role,session_id" && value.role === "steward"
    && typeof value.session_id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.session_id)
    && relays.some(relay => relay.machine === value.machine))) throw new Error("invalid attested create grants");
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) throw new Error("invalid attested create credentials");
  const entries = Object.entries(credentials);
  const reserved = new Set([...machines.map(machine => machine.token), ...relays.flatMap(relay => [relay.token, relay.ingress_token]), ...principals.map(principal => principal.token), clientToken]);
  if (entries.some(([name, token]) => !machines.some(machine => machine.name === name)
    || typeof token !== "string" || token.length === 0 || reserved.has(token))
    || new Set(entries.map(([, token]) => token)).size !== entries.length) throw new Error("invalid attested create credentials");
  return { attestedCreateGrants: grants, attestedCreateCredentials: credentials as Record<string, string> };
}

function parseSuccessionStop(env: Env, reserved: readonly string[], machines: readonly MachineConfig[]): Pick<EdgeConfig, "successionStopEnabled" | "successionStopIssuerToken" | "successionStopDestinations"> {
  let destinations: unknown;
  try { destinations = JSON.parse(env.AGENT_CONSOLE_SUCCESSION_STOP_DESTINATIONS ?? "[]"); } catch { throw new Error("succession stop destinations must be valid JSON"); }
  if (!Array.isArray(destinations) || !destinations.every(name => typeof name === "string" && machines.some(machine => machine.name === name)) || new Set(destinations).size !== destinations.length) {
    throw new Error("succession stop destinations must list distinct configured machines");
  }
  if (!truthy(env.AGENT_CONSOLE_SUCCESSION_STOP)) return { successionStopEnabled: false, successionStopDestinations: destinations };
  const token = env.AGENT_CONSOLE_SUCCESSION_STOP_ISSUER_TOKEN;
  if (!isNonEmptyString(token) || Buffer.byteLength(token) < 32 || reserved.includes(token)) throw new Error("succession stop needs a dedicated issuer credential");
  return { successionStopEnabled: true, successionStopIssuerToken: token, successionStopDestinations: destinations };
}

// Opt-in. While the switch is off, the other values are not read or validated.
function parseHandover(env: Env, multiUser: boolean): HandoverConfig | null {
  if (!truthy(env.AGENT_CONSOLE_HANDOVER)) return null;
  const journal = (env.AGENT_CONSOLE_HANDOVER_JOURNAL_DIR ?? "").trim();
  const witness = (env.AGENT_CONSOLE_HANDOVER_WITNESS_DIR ?? "").trim();
  if (!multiUser) throw new Error("AGENT_CONSOLE_HANDOVER requires AGENT_CONSOLE_PRINCIPALS");
  if (!isAbsolute(journal) || !isAbsolute(witness)) {
    throw new Error("AGENT_CONSOLE_HANDOVER_JOURNAL_DIR and AGENT_CONSOLE_HANDOVER_WITNESS_DIR must be absolute paths");
  }
  return { journal, witness, authorityKey: requireAuthorityKey((env.AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY ?? "").trim()),
    stage: requireStage((env.AGENT_CONSOLE_HANDOVER_STAGE ?? "").trim()) };
}

export interface LoadConfigOptions {
  /** Permissions declared by the distribution's edge extensions. */
  readonly extraPermissions?: readonly string[];
}

export const TEST_OFFLINE_HOST_NAME = "fixture-offline-host";

// Test-only switch (AGENT_CONSOLE_TEST_OFFLINE_HOST=<principal id>): gives that one
// principal a fixture host that the session status path always reports offline, so
// the header host-offline notice can be checked without stopping a real host. The
// fixture is never contacted; unset the variable and restart to remove it.
function applyTestOfflineHost(
  raw: string | undefined, machines: MachineConfig[], principals: PrincipalConfig[],
): { machines: MachineConfig[]; principals: PrincipalConfig[] } {
  const id = raw?.trim();
  if (!id) return { machines, principals };
  const target = principals.find(principal => principal.id === id);
  if (!target || isRootPrincipal(target)) {
    throw new Error("AGENT_CONSOLE_TEST_OFFLINE_HOST must name a configured non-root principal");
  }
  if (machines.some(machine => machine.name === TEST_OFFLINE_HOST_NAME)) {
    throw new Error(`AGENT_CONSOLE_TEST_OFFLINE_HOST conflicts with a configured machine named ${TEST_OFFLINE_HOST_NAME}`);
  }
  const fixture: MachineConfig = { name: TEST_OFFLINE_HOST_NAME, url: "http://127.0.0.1:0", token: randomUUID(), fixtureOffline: true };
  return {
    machines: [...machines, fixture],
    principals: principals.map(principal => principal !== target ? principal : {
      ...principal,
      machines: [...principal.machines, TEST_OFFLINE_HOST_NAME],
      ...(principal.defaultVisibleMachines ? { defaultVisibleMachines: [...principal.defaultVisibleMachines, TEST_OFFLINE_HOST_NAME] } : {}),
    }),
  };
}

export function loadConfig(env: Env, options: LoadConfigOptions = {}): EdgeConfig {
  const pairingTrustedProxyPeers = env.AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS === undefined
    ? [] : env.AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS.split(",").map(value => value.trim());
  if (pairingTrustedProxyPeers.some(value => isIP(value) === 0)) {
    throw new Error("AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS must contain comma-separated IP literals");
  }
  const pairingTtlSeconds = Number(env.AGENT_CONSOLE_PAIRING_TTL_SECONDS ?? "300");
  if (!Number.isInteger(pairingTtlSeconds) || pairingTtlSeconds < 60 || pairingTtlSeconds > 600) {
    throw new Error("AGENT_CONSOLE_PAIRING_TTL_SECONDS must be an integer from 60 to 600");
  }
  const openAccess = truthy(env.AGENT_CONSOLE_NO_AUTH);
  const clientToken = env.AGENT_CONSOLE_TOKEN ?? "";
  const configuredMachines = parseMachines(env.AGENT_CONSOLE_MACHINES);
  const configuredPrincipals = parsePrincipals(env.AGENT_CONSOLE_PRINCIPALS, configuredMachines, options.extraPermissions);
  const { machines, principals } = applyTestOfflineHost(env.AGENT_CONSOLE_TEST_OFFLINE_HOST, configuredMachines, configuredPrincipals);
  const multiUser = principals.length > 0;
  const accessDbPath = (env.AGENT_CONSOLE_STATE_DB ?? "").trim();
  if (multiUser && openAccess) {
    throw new Error("AGENT_CONSOLE_NO_AUTH cannot be enabled with AGENT_CONSOLE_PRINCIPALS");
  }
  if (multiUser && clientToken !== "") {
    throw new Error("AGENT_CONSOLE_TOKEN cannot be combined with AGENT_CONSOLE_PRINCIPALS");
  }
  if ((multiUser && !accessDbPath) || (accessDbPath && !isAbsolute(accessDbPath))) {
    throw new Error("AGENT_CONSOLE_STATE_DB must be an absolute path (required in multi-user mode)");
  }
  // The client token is required unless open-access mode is explicitly enabled.
  if (!multiUser && !openAccess && !isNonEmptyString(clientToken)) {
    throw new Error("AGENT_CONSOLE_TOKEN is required (or set AGENT_CONSOLE_NO_AUTH=1 for a private-network open deploy)");
  }
  const defaultUiDir = resolve(import.meta.dirname, "../../ui/dist");
  const coordinationRelays = parseCoordinationRelays(env.AGENT_CONSOLE_COORDINATION_RELAYS, machines, principals);
  const consoleStartServices = parseConsoleStartServices(env.AGENT_CONSOLE_CONSOLE_START_SERVICES, machines, principals, coordinationRelays);
  const boardGrantKeys = new Set<string>();
  for (const principal of principals) for (const grant of principal.boardServiceGrants ?? []) {
    if (!grant.owners.every(owner => principals.some(p => p.id === owner && !isRootPrincipal(p)))
      || !grant.source_machines.every(machine => coordinationRelays.some(relay => relay.machine === machine))) throw new Error("invalid boardServiceGrants scope");
    for (const machine of grant.source_machines) {
      const key = JSON.stringify([machine, grant.service_id, grant.service_generation]);
      if (boardGrantKeys.has(key)) throw new Error("duplicate boardServiceGrants identity");
      boardGrantKeys.add(key);
    }
  }
  const positive = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined) return fallback;
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) throw new Error(`${key} must be a positive integer`);
    return Number(raw);
  };
  let allowList;
  try { allowList = parseAllowList(env.AGENT_CONSOLE_REMOTE_IMAGE_ALLOW_LIST ? env.AGENT_CONSOLE_REMOTE_IMAGE_ALLOW_LIST.split(",") : []); }
  catch { throw new Error("AGENT_CONSOLE_REMOTE_IMAGE_ALLOW_LIST is invalid"); }
  const remoteImage: RemoteImageConfig = {
    stateDir: join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "salon"), allowList,
    maxBytes: positive("AGENT_CONSOLE_REMOTE_IMAGE_MAX_BYTES", remoteImageDefaults.maxBytes),
    timeoutMs: positive("AGENT_CONSOLE_REMOTE_IMAGE_TIMEOUT_MS", remoteImageDefaults.timeoutMs),
    cacheBytes: positive("AGENT_CONSOLE_REMOTE_IMAGE_CACHE_BYTES", remoteImageDefaults.cacheBytes),
    cacheTtlMs: positive("AGENT_CONSOLE_REMOTE_IMAGE_CACHE_TTL_MS", remoteImageDefaults.cacheTtlMs),
    globalConcurrency: positive("AGENT_CONSOLE_REMOTE_IMAGE_GLOBAL_CONCURRENCY", remoteImageDefaults.globalConcurrency),
    principalConcurrency: positive("AGENT_CONSOLE_REMOTE_IMAGE_PRINCIPAL_CONCURRENCY", remoteImageDefaults.principalConcurrency),
  };
  const attestedCreate = parseAttestedCreateConfig(env, machines, coordinationRelays, principals, clientToken);
  return {
    remoteImage,
    host: env.AGENT_CONSOLE_EDGE_HOST ?? "127.0.0.1",
    port: Number(env.AGENT_CONSOLE_EDGE_PORT ?? "8790"),
    serverVersion: env.AGENT_CONSOLE_SERVER_VERSION?.trim() || undefined,
    serverBuild: env.AGENT_CONSOLE_SERVER_BUILD?.trim() || undefined,
    pairingTtlMs: pairingTtlSeconds * 1000,
    pairingTrustedProxyPeers,
    clientToken,
    principals,
    multiUser,
    accessDbPath: accessDbPath || null,
    handover: parseHandover(env, multiUser),
    openAccess,
    machines,
    coordinationRelays,
    resumeMove: truthy(env.AGENT_CONSOLE_RESUME_MOVE),
    testRefuseDeliveredSend: parseTestRefuseDeliveredSend(env.AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND, machines),
    attestedCreateEnabled: truthy(env.AGENT_CONSOLE_ATTESTED_CREATE),
    ...attestedCreate,
    ...parseSuccessionStop(env, [...machines.map(machine => machine.token), ...coordinationRelays.flatMap(relay => [relay.token, relay.ingress_token]),
      ...principals.map(principal => principal.token), clientToken, ...Object.values(attestedCreate.attestedCreateCredentials ?? {})], machines),
    consoleStartServices,
    crossOwnerMessaging: parseCrossOwnerMessaging(env.AGENT_CONSOLE_CROSS_OWNER_MESSAGING, principals),
    crossOwnerSessionAccess: parseCrossOwnerSessionAccess(env.AGENT_CONSOLE_CROSS_OWNER_SESSION_ACCESS, machines, principals, consoleStartServices),
    speechProviders: parseSpeechProviders(env.AGENT_CONSOLE_SPEECH_PROVIDERS, machines),
    uiDir: env.AGENT_CONSOLE_UI_DIR ?? defaultUiDir,
    // Fail closed on cookie security: the deploy is HTTPS-only behind
    // a TLS reverse proxy, so the session cookie carries `Secure` by default.
    // Local http dev must opt out with AGENT_CONSOLE_INSECURE_COOKIE=1.
    secureCookie: !truthy(env.AGENT_CONSOLE_INSECURE_COOKIE),
    maxAttachmentBytes: parseMaxAttachmentBytes(env.AGENT_CONSOLE_MAX_ATTACHMENT_BYTES),
    usage: parseHostReaderWithPath(env, "USAGE"),
    codexReset: parseHostReaderWithPath(env, "CODEX_RESET"),
    claudeReset: parseHostReaderWithPath(env, "CLAUDE_RESET"),
    layout: parseHostReader(env, "LAYOUT"),
    board: parseBoard(env),
  };
}
