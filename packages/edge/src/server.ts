import { createRemoteImageService, defaults as remoteImageDefaults } from "./remoteImage/service.ts";
import { fetchRemoteImage } from "./remoteImage/fetch.ts";
import { homedir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { daemonFetch as unguardedDaemonFetch } from "./upstream.ts";
import { DeviceCredentialStore, credentialHash, type DeviceIdentity } from "./deviceCredentials.ts";
import { handleDeviceAuth, deviceCookie } from "./deviceAuthRoutes.ts";
import { join } from "node:path";
import { acceptsAgentArgs } from "./agentArgs.ts";
import { ACCOUNT_UPDATE_MESSAGE, accountCapabilityError, hasLegacyAccount, accountRefusal, projectAccount, refusedAccount, refusedStoredAccount } from "./createAccount.ts";
import { sanitizeAttachmentName } from "@agent-console/shared/conversation-images";
import { normalizeSavedDraft } from "@agent-console/shared";
import { forwardHistoryAudio, historyNotFound, setHistoryAudioHeaders } from "./historyAudio.ts";
import { forwardHistoryImage } from "./historyImages.ts";
import {isPromptRequestId,isPromptIncarnation,type PromptRequestBinding} from "@agent-console/shared/prompt-receipt";
import {forwardPromptReceipt} from "./promptReceipts.ts";
import { SHARED_OUTBOX_MAX_ITEMS, SHARED_OUTBOX_MAX_TEXT_BYTES, isShellReply, normalizeOutboxAdmission, normalizeOutboxTransfer, normalizeQueueOutboxAction, normalizeRefusedOutboxAction, normalizeSubmittedOutboxAction, normalizeUnconfirmedResendAction } from "@agent-console/shared/shared-outbox";
import { OUTBOX_MAINTENANCE, OutboxError, OutboxStore, type ExtensionOutboxGrant, type OutboxTarget } from "./outboxStore.ts";
import { DeliveredSendRefusal } from "./outboxTestRefusal.ts";
import { outboxCredentialGeneration, outboxReceipt, queueSessions, SharedOutboxDispatcher } from "./sharedOutbox.ts";
import { TestCredentialStore, testCredentialHash } from "./testCredentials.ts";
import { normalizeEmergencyShell } from "@agent-console/shared/shell";
import { SharedActivityStreams } from "./sharedActivity.ts";
import { ResourceWatchRegistry, resourceFingerprint } from "./resourceWatch.ts";
import { followHistoryChanges } from "./historyChangeStream.ts";
import { normalizeConversationSnapshot, resourceKey, type ResourceSubscription } from "@agent-console/shared/resources";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { EdgeConfig, MachineConfig, PrincipalConfig, PrincipalPermission, SpeechProviderConfig } from "./config.ts";
import { PRINCIPAL_PERMISSIONS, isRootPrincipal, isSendOnlyPrincipal, principalCanAccessMachine, principalCanReadMachine, principalCanUseTerminal, principalHasGlobalRead, selectMachines } from "./config.ts";
import {
  SESSION_COOKIE,
  SessionStore,
  SESSION_MAX_AGE,
  WsTicketStore,
  parseCookies,
  serializeSetCookie,
  timingSafeEqualStr,
  bearerToken,
  wsProtocolToken,
} from "./auth.ts";
import { debugFailureClass, matchPath, notedFailureClass, readJsonBody, requireParams, sendJson, sentErrorEnvelope, streamRequestBody } from "./http.ts";
import { serveStatic } from "./static.ts";
import {
  aggregateSessions,
  daemonFetch,
  daemonFetchBytes,
  DaemonUnreachableError,
  DEFAULT_DAEMON_TIMEOUT_MS,
  SESSION_REMOVAL_TIMEOUT_MS,
  listedProviderContinuity,
  machineAdvertisesAgentLaunchProfile,
  reportDaemonUnreachable,
  type DaemonDebugContext,
  type DaemonResult,
} from "./upstream.ts";
import { MachineHealth } from "./machineHealth.ts";
import { projectRuntimeHealth } from "./runtimeHealth.ts";
import { proxyUpgrade } from "./wsproxy.ts";
import { fetchUsage, scopeProviderHosts } from "./usage.ts";
import {
  normalizeCodexResetAccount,
  normalizeCodexResetIdempotencyKey,
  resetCodexRateLimit,
} from "./codexReset.ts";
import { normalizeClaudeResetRequest, resetClaudeLimit } from "./claudeReset.ts";
import { fetchLayoutOrder, normalizeOrder, normalizeRevision, writeLayoutOrder } from "./layout.ts";
import {
  USAGE_PROVIDERS,
  isUsageProvider,
  isOutboxProvider,
  ACCOUNT_SWITCH_TIMEOUT_MS,
  SESSION_LIST_REVISION_HEADER,
  createSessionTimeoutMs,
  isAccountProvider,
  normalizeAccountNickname,
  normalizeAgentLaunchProfileId,
  normalizeSessionLaunchEnv,
  normalizeSessionWorkspace,
  type UsageProvider,
} from "@agent-console/shared/api";
import { normalizeSessionTitleState } from "@agent-console/shared/title";
import { projectPublicAgentSession, type SessionDispatchedBy, type StartupStatus } from "@agent-console/shared/api";
import { SESSION_LINEAGE_SCHEMA, type SessionLineage, type SessionLineageRef } from "@agent-console/shared/lineage";
import {
  MAINTENANCE_SCHEMA_VERSION,
  MAINTENANCE_SCHEMA_VERSION_V2,
  maintenanceActionRequiresSuccessorContract,
  maintenanceContractVersion,
  normalizeSessionMaintenanceActionRequest,
  normalizeSessionMaintenanceActionResult,
  normalizeSessionMaintenanceError,
  type MaintenanceContractVersion,
  type MaintenanceOperation,
  type SessionMaintenanceActionRequest,
} from "@agent-console/shared/maintenance";
import { DebugEventBuffer, isDebugRoute, requestIdFromHeader } from "./debugEvents.ts";
import { matchApiRoute, routeParam } from "./apiRoutes.ts";
import { repairUnownedSession } from "./scopedSessionClaim.ts";
import { createEdgeExtensionRegistry, type EdgeExtension, type EdgeManagedSessionAccessKind, type EdgeOutboxError, type EdgeRouteMethod } from "./extensions.ts";
import { createExtensionConversation } from "./extensionConversation.ts";
import { createExtensionOutbox, type ExtensionOutboxOptions } from "./extensionOutbox.ts";
import { createCsrfExempt, forbidCrossOrigin, sameOrigin, sameOriginOrNativeApp } from "./csrf.ts";
import { endEarlierSignIns } from "./mainTokenChange.ts";
import { secureStateDatabase } from "./stateDatabase.ts";
import { HandoverAudit } from "./handover/audit.ts";
import { openHandoverAuthority } from "./handover/authority.ts";
import { LIMITS, type Limits } from "./handover/clock.ts";
import { requireAuthorityKey, sameDirectory } from "./handover/evidence.ts";
import type { ProtectedRecords } from "./handover/protectedRecord.ts";
import { handleHandover, handoverOperation } from "./handover/routes.ts";
import { MachinePreferenceInitializedError, MachinePreferencesStore, applyMachinePreferences, validPreferenceReason } from "./machinePreferences.ts";
import {
  forwardAutoResumeDaemon,
  forwardArchiveDaemon,
  projectArchiveDaemonData,
  forwardAccountsDaemon,
  forwardSessionAccountDaemon,
  forwardCreateDaemon,
  createDaemonRefusal,
  forwardDaemon,
  forwardDisplayMetadataDaemon,
  forwardFencedStructuredPromptDaemon,
  forwardGlanceDaemon,
  forwardHistoryMessagesDaemon,
  projectHistoryMessagesDaemonData,
  stripOwnerHistoryFields,
  forwardHistoryResumeDaemon,
  forwardHistoryStarDaemon,
  forwardHistorySessionsDaemon,
  projectHistoryTextDaemonData,
  forwardMaintenanceActionDaemon,
  forwardMaintenancePreviewDaemon,
  forwardSessionDeleteDaemon,
  forwardSessionDaemon,
  forwardSessionRefreshDaemon,
  withholdConversationOwner,
  maintenancePreviewFromDaemon,
} from "./daemonEnvelope.ts";
import type { HostReader } from "./hostReader.ts";
import { asNonNegativeInt, asString, objectProp } from "./normalize.ts";
import { waitForDrainOrAbort } from "./activityStream.ts";
import { SessionMutationCoordinator } from "./sessionMutationCoordinator.ts";
import {
  AccessStore,
  publicDispatchedBy,
  type SessionStartMark,
  type PendingSessionClaim,
} from "./accessStore.ts";
import { startSuccessionStopReconciler } from "./successionStop.ts";
import { handleCompanionIngress, handleCoordinationRelay, isCoordinationRoute, assertResumeOwnership, continuityConversation, resumeFailure, resumePreflight, resumeRefusal } from "./coordinationRelay.ts";
import { COMPANION_INGRESS_PATH, handleDeviceInbox, handleInboxRequest, isDeviceInboxRoute } from "./companionInbox.ts";
import { CompanionInboxStore, InboxError } from "./companionInboxStore.ts";
import { BoardQueryError } from "./board/query.ts";
import { BoardTree, coordinatorTree, type BoardTreeNode } from "./board/tree.ts";
import { BOARD_RETENTIONS, BOARD_RECORD_SCHEMA, BOARD_SNAPSHOT_SCHEMA } from "./board/record.ts";
import { boardViewForRequest } from "./board/routes.ts";
import { sessionViewerAccess } from "./crossOwnerSessionAccess.ts";
import { openBoardService, type BoardServiceOptions } from "./board/service.ts";
import { normalizeActivityTurnState, type ActivityTurnState } from "@agent-console/shared/activity";
import {
  listSpeechEngines, MAX_SPEECH_BYTES, MAX_SPEECH_DURATION_SECONDS, readSpeechAudio, readSpeechEngine,
  logSpeechSynthesis, logSpeechTranscription, readSpeechSynthesis, SPEECH_SYNTHESIS_CAPABILITIES, SPEECH_SYNTHESIS_CONTENT_TYPE, SpeechRequestError,
  SpeechSynthesisError, synthesisAudioSeconds, synthesizeSpeech, transcribeSpeech,
} from "./speech.ts";

/**
 * A daemon that predates the successor maintenance contract rejects
 * `schema_version` as an unknown field. The rejection happens while decoding the
 * request, so nothing ran and the same request can be replayed under v1.
 */
function daemonRejectedContract(r: DaemonResult, code: string): boolean {
  if (r.status < 400 || r.status >= 500) return false;
  const error = (r.body as { error?: { code?: unknown } } | undefined)?.error;
  return error?.code === code;
}

function maintenanceQuerySuffix(contract: MaintenanceContractVersion): string {
  return contract === MAINTENANCE_SCHEMA_VERSION_V2
    ? `&schema_version=${encodeURIComponent(contract)}`
    : "";
}

function maintenanceRequestUnderV1(
  request: SessionMaintenanceActionRequest,
): SessionMaintenanceActionRequest {
  const { schema_version: _successorOnly, ...v1Request } = request;
  return v1Request;
}

const ORDINARY_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const INTERACTIVE_TEST_ROUTES = new Set([
  "GET /api/machines",
  "GET /api/sessions",
  "GET /api/board",
  "GET /api/history/sessions",
  "GET /api/history/sessions/:machine/:id/messages",
  "GET /api/history/sessions/:machine/:id/remote-image/:image",
  "GET /api/history/sessions/:machine/:id/images/:image",
  "GET /api/history/sessions/:machine/:id/audio/:audio",
  "GET /api/resources/events",
  "GET /api/activity/events",
  "GET /api/sessions/:machine/:id/drafts",
  "GET /api/sessions/:machine/:id/drafts/:draft",
  "GET /api/sessions/:machine/:id/glance",
  "GET /api/sessions/:machine/:id/buffer",
  "GET /api/sessions/:machine/:id/outbox",
  "GET /api/sessions/:machine/:id/outbox/:intent",
  "PUT /api/sessions/:machine/:id/outbox/:intent",
  "PATCH /api/sessions/:machine/:id/outbox/:intent",
  "POST /api/sessions/:machine",
]);
// The whole core API of a send-only principal: send into a granted session, read the status of
// its own queued item for acknowledgement and retry, and transcribe push-to-talk audio.
const SEND_ONLY_ROUTES = new Set(["POST attachments", "PUT outbox-item", "GET outbox-item", "POST speech-transcription"]);
// The lookup after a thrown create fits inside the callers' margins past the
// create budget: the browser's 10 s and the agent-session CLI's 120 s total.
const FAILED_CREATE_LOOKUP_MS = 5_000;
const FAILED_CREATE_LOOKUP_INTERVAL_MS = 1_000;
const SESSION_SNAPSHOT_TIMEOUT_MS = 2_000;
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
// Let the daemon return its partial-result history contract instead of
// aborting at the ordinary ten-second upstream default.
const HISTORY_DAEMON_TIMEOUT_MS = 25_000;
const MAX_PROVIDER_PROMPT_BYTES = 16 * 1024;
const MAX_SESSION_INCARNATION_BYTES = 128;

interface FencedStructuredPromptBody {
  readonly request_id?: string;
  readonly require_idle?: boolean;
  readonly text: string;
  readonly expected_session_incarnation: string;
}

function hasUnsafePromptControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 9 || (code >= 11 && code <= 31) || code === 127) return true;
  }
  return false;
}

function hasUnsafeIncarnationControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

// The daemon normalizes a provider resume id (it strips surrounding
// whitespace) before it resolves the conversation. The ownership checks must
// see the same canonical string the daemon uses, so a resume id with
// surrounding whitespace or any control character is refused before the
// checks. trim() alone is not a sufficient guard because whitespace coverage
// differs between runtimes; the explicit ranges below include the C1 controls
// such as U+0085.
function hasNonCanonicalResumeId(value: string): boolean {
  if (value !== value.trim()) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127 || (code >= 128 && code <= 159)) return true;
  }
  return false;
}

function fencedStructuredPromptBody(value: unknown): FencedStructuredPromptBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).some(key => !["text", "expected_session_incarnation", "request_id", "require_idle"].includes(key))
    || (Object.hasOwn(body, "request_id") && !isPromptRequestId(body.request_id))
    || (Object.hasOwn(body, "require_idle") && typeof body.require_idle !== "boolean")
    || !Object.hasOwn(body, "text")
    || !Object.hasOwn(body, "expected_session_incarnation")
  ) {
    return null;
  }
  const text = body.text;
  const expectedSessionIncarnation = body.expected_session_incarnation;
  if (
    typeof text !== "string"
    || !text.trim()
    || Buffer.byteLength(text, "utf8") > MAX_PROVIDER_PROMPT_BYTES
    || hasUnsafePromptControl(text)
    || typeof expectedSessionIncarnation !== "string"
    || !expectedSessionIncarnation.trim()
    || Buffer.byteLength(expectedSessionIncarnation, "utf8") > MAX_SESSION_INCARNATION_BYTES
    || hasUnsafeIncarnationControl(expectedSessionIncarnation)
  ) {
    return null;
  }
  return { text, expected_session_incarnation: expectedSessionIncarnation,
    ...(Object.hasOwn(body,"request_id") ? {request_id:body.request_id as string} : {}),
    ...(Object.hasOwn(body,"require_idle") ? {require_idle:body.require_idle as boolean} : {}),
  };
}



class RequestAuthorizationError extends Error {}

// The status of a request that throws, for both its response and its debug event.
function failureStatus(err: unknown): number {
  if (err instanceof RequestAuthorizationError) return 401;
  if (err instanceof OutboxError) return err.status;
  if (err instanceof DaemonUnreachableError) return err.timedOut ? 504 : 502;
  return 500;
}

export interface EdgeServerOptions {
  readonly authNow?: () => number;
  readonly remoteImageFetch?: typeof fetchRemoteImage;
  readonly outboxPollIntervalMs?: number;
  readonly successionStopReconcileIntervalMs?: number;
  readonly attachmentUploadTimeoutMs?: number;
  readonly ordinaryRequestTimeoutMs?: number;
  /** Upload deadline for a transcription request before the provider call; default 15 seconds. */
  readonly speechTranscriptionUploadTimeoutMs?: number;
  /** Default deadline for a daemon call whose route sets none. */
  readonly daemonTimeoutMs?: number;
  /** Limit on the caller's session list read that names a relayed create's repository. */
  readonly callerListTimeoutMs?: number;
  readonly failedCreateLookupMs?: number;
  readonly failedCreateLookupIntervalMs?: number;
  readonly pendingRecoveryIntervalMs?: number;
  readonly attachHealth?: MachineHealth;
  readonly board?: BoardServiceOptions;
  /** Tests only: another root for the protected handover files, and shorter deadlines. */
  readonly handoverRecords?: ProtectedRecords;
  readonly handoverLimits?: Limits;
  /** Edge extensions from the distribution entry; core passes none. */
  readonly extensions?: readonly EdgeExtension[];
}

const HISTORY_TEXT_LIMIT = 50;
// How often an open stream rechecks access to its conversations. An idle conversation may not be read for 30 s.
const HISTORY_GRANT_RECHECK_MS = 2000;

// Read a small, bounded number of pages when tool-only records consume the page.
// `textOnly` keeps the rows a history read grant shows and drops the others before they are counted.
async function readConversationWindow(machine: MachineConfig, id: string, query: URLSearchParams, signal?: AbortSignal, resolveIntent?: (binding: PromptRequestBinding) => string | undefined, includeOwner: () => boolean = () => false, textOnly = false): Promise<DaemonResult> {
  const messages: unknown[] = [];
  const seenCursors = new Set<string>();
  let nextCursor: unknown;
  let olderCursor: unknown;
  const started = Date.now();
  let bytes = 0;
  const initialCursor = query.get("cursor");
  if (initialCursor) seenCursors.add(initialCursor);
  for (let page = 0; page < 3; page += 1) {
    query.set("limit", "100");
    query.set("parts", "v1");
    const remaining = HISTORY_DAEMON_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) break;
    let result: DaemonResult;
    try {
      result = await daemonFetch(machine, `/history/sessions/${encodeURIComponent(id)}/messages?${query}`, { timeoutMs: remaining, signal });
    } catch (error) {
      // Only the internal deadline on a supplemental page may return the
      // accepted window. A first-page failure or caller abort still propagates.
      const timedOut = error instanceof DaemonUnreachableError
        ? error.timedOut
        : error instanceof Error && error.name === "AbortError";
      if (page > 0 && !signal?.aborted && timedOut) break;
      throw error;
    }
    const envelope = objectProp(result.body);
    const data = result.status === 200 && envelope?.ok !== false
      ? textOnly ? projectHistoryTextDaemonData(envelope?.data) : projectHistoryMessagesDaemonData(envelope?.data, resolveIntent, includeOwner()) : null;
    if (!data) return result.status === 200 && envelope?.ok !== false
      ? { status: 502, body: { ok: false, error: { message: "invalid history conversation response" } } }
      : result;
    const pageBytes = Buffer.byteLength(JSON.stringify(data.messages));
    if (page > 0 && bytes + pageBytes > 1024 * 1024) break;
    bytes += pageBytes;
    if (page === 0) nextCursor = data.next_cursor;
    const held = new Set(messages.map(message => objectProp(message)?.id));
    messages.unshift(...(data.messages as unknown[]).filter(message => !held.has(objectProp(message)?.id)));
    olderCursor = data.older_cursor;
    if (messages.length >= 50 || typeof olderCursor !== "string" || seenCursors.has(olderCursor)) break;
    seenCursors.add(olderCursor);
    query.set("direction", "older");
    query.set("cursor", olderCursor);
  }
  if (textOnly) return { status: 200, body: { ok: true, data: { messages: messages.slice(-HISTORY_TEXT_LIMIT) } } };
  return { status: 200, body: { ok: true, data: { messages, ...(nextCursor ? { next_cursor: nextCursor } : {}), ...(olderCursor ? { older_cursor: olderCursor } : {}) } } };
}

export type EdgeServer = Server & { shutdown(): Promise<void> };

export function createEdgeServer(config: EdgeConfig, options: EdgeServerOptions = {}): EdgeServer {
  if (config.androidAppLinks?.some(app => !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(app.packageName)
    || !app.sha256CertFingerprints.length || app.sha256CertFingerprints.some(value => !/^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(value))))
    throw new Error("Invalid Android app association configuration.");
  const androidAssetLinks = config.androidAppLinks?.length ? JSON.stringify(config.androidAppLinks.map(app => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: app.packageName, sha256_cert_fingerprints: app.sha256CertFingerprints },
  }))) : undefined;
  const remoteImage = createRemoteImageService(config.remoteImage ?? { ...remoteImageDefaults, stateDir: join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "salon") }, options.remoteImageFetch);
  const attachmentUploadTimeoutMs = options.attachmentUploadTimeoutMs ?? ATTACHMENT_UPLOAD_TIMEOUT_MS;
  const ordinaryRequestTimeoutMs = options.ordinaryRequestTimeoutMs ?? ORDINARY_REQUEST_TIMEOUT_MS;
  const speechTranscriptionUploadTimeoutMs = options.speechTranscriptionUploadTimeoutMs ?? 15_000;
  const failedCreateLookupMs = options.failedCreateLookupMs ?? FAILED_CREATE_LOOKUP_MS;
  const failedCreateLookupIntervalMs = options.failedCreateLookupIntervalMs ?? FAILED_CREATE_LOOKUP_INTERVAL_MS;
  // Validated before anything starts, so a bad extension fails startup.
  const extensions = createEdgeExtensionRegistry(options.extensions ?? []);
  if (config.handover) {
    requireAuthorityKey(config.handover.authorityKey);
    if (sameDirectory(config.handover)) {
      throw new Error("AGENT_CONSOLE_HANDOVER_JOURNAL_DIR and AGENT_CONSOLE_HANDOVER_WITNESS_DIR must be different directories");
    }
  }
  if (config.accessDbPath) secureStateDatabase(config.accessDbPath);
  const store = new SessionStore(config.accessDbPath ?? ":memory:", options.authNow);
  const devicePrincipals = new WeakMap<PrincipalConfig, DeviceIdentity>();
  const deviceCredentials = new DeviceCredentialStore(config.accessDbPath ?? ":memory:", id => {
    const principal = config.multiUser ? principalById(id) : id === "legacy" ? legacyPrincipal : undefined;
    return principal && !principal.managedCredential ? principal.token : undefined;
  }, (hash, owner) => store.activeReference(hash, owner), options.authNow);
  const companionInbox = new CompanionInboxStore(config.accessDbPath ?? ":memory:", options.authNow);
  // Preserve the authenticating credential across awaited body parsing and upstream writes.
  const requestAuthorization = new AsyncLocalStorage<() => boolean>();
  const assertRequestAuthorized = (): void => {
    if (requestAuthorization.getStore()?.() === false) throw new RequestAuthorizationError();
  };
  const daemonTimeoutMs = options.daemonTimeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS;
  const daemonFetch: typeof unguardedDaemonFetch = async (machine, path, init) => {
    if (requestAuthorization.getStore()?.() === false)
      return { status: 401, body: { ok: false, error: { message: "unauthorized" } } };
    // A route that sets no deadline of its own gets the server default, so a
    // shorter default can be configured without touching each route.
    return unguardedDaemonFetch(machine, path,
      init?.timeoutMs === undefined ? { ...init, timeoutMs: daemonTimeoutMs } : init);
  };
  const testCredentials = config.multiUser && config.accessDbPath
    && config.principals.some(principal => principal.managedCredential)
    ? new TestCredentialStore(config.accessDbPath) : null;
  const wsTickets = new WsTicketStore();
  const byName = new Map<string, MachineConfig>(config.machines.map((m) => [m.name, m]));
  const debugEvents = new DebugEventBuffer();
  const sessionMutations = new SessionMutationCoordinator<DaemonResult>();
  const accountSwitches = new Set<string>();
  const requestDeadlines = new WeakMap<IncomingMessage, NodeJS.Timeout>();
  const requestPrincipals = new WeakMap<ServerResponse, PrincipalConfig>();
  const accessStore = config.multiUser && config.accessDbPath
    ? new AccessStore(config.accessDbPath)
    : null;
  const machinePreferences = config.accessDbPath ? new MachinePreferencesStore(config.accessDbPath) : null;
  const outboxStore = config.accessDbPath && config.accessDbPath !== ":memory:" ? new OutboxStore(config.accessDbPath) : null;
  const revokeDevice = (id: string, principal: string): void => {
    deviceCredentials.revoke(id, principal);
    outboxStore?.refuseDevice(id);
  };
  const historyIntentResolver = (principal: PrincipalConfig, machine: string) => (binding: PromptRequestBinding) =>
    outboxStore?.intentForRequest({ principalId: principal.id, machine, sessionId: binding.session_id,
      incarnation: binding.session_incarnation }, binding.request_id);

  const sessionMachinesForReader = (principal: PrincipalConfig, machines: EdgeConfig["machines"]) =>
    machinePreferences ? applyMachinePreferences(machines, machinePreferences.disabled(principal.id)) : machines;
  // Reachability breaker shared across polls so a sleeping/moved spoke (e.g. a laptop)
  // is skipped fast instead of stalling every session-list fan-out.
  const machineHealth = new MachineHealth();
  // Attach has its own breaker: a slow session list must not refuse attaches
  // that would connect, and only a stalled attach connect opens this one.
  const attachHealth = options.attachHealth ?? new MachineHealth();
  // Share only concurrent observations for the same reader and selection. Fresh
  // requests bypass this map, and one watcher cannot abort another reader's work.
  const sessionObservations = new Map<string, ReturnType<typeof aggregateSessions>>();
  const observeSessions = (principal: PrincipalConfig, machines: EdgeConfig["machines"]) => {
    const key = JSON.stringify([principal.id, machines.map(machine => [machine.name, machine.active])]);
    const existing = sessionObservations.get(key);
    if (existing) return existing;
    const pending = aggregateSessions(machines, machineHealth);
    sessionObservations.set(key, pending);
    const clear = () => {
      if (sessionObservations.get(key) === pending) sessionObservations.delete(key);
    };
    void pending.then(clear, clear);
    return pending;
  };
  const resourceWatches = new ResourceWatchRegistry();
  const activityStreams = new SharedActivityStreams();
  // A board read must never add latency to the frequently polled session list.
  const savedDraftBoards = new Map<string, { nextRefresh: number; inFlight: boolean; records: Map<string, import("@agent-console/shared").SavedDraft> }>();
  const refreshSavedDraftBoard = (machine: MachineConfig): Map<string, import("@agent-console/shared").SavedDraft> => {
    const now = Date.now();
    const current = savedDraftBoards.get(machine.name);
    if (current && (now < current.nextRefresh || current.inFlight)) return current.records;
    const entry = current ?? { nextRefresh: 0, inFlight: false, records: new Map<string, import("@agent-console/shared").SavedDraft>() };
    entry.nextRefresh = now + 30_000;
    entry.inFlight = true;
    savedDraftBoards.set(machine.name, entry);
    void daemonFetch(machine, "/board/v1", { timeoutMs: 750 }).then(result => {
      const body = result.body as { ok?: unknown; data?: { machine?: unknown; board?: { machine?: unknown; schema_version?: unknown; record_schema?: unknown; skipped_count?: unknown; records?: unknown } } } | undefined;
      if (result.status !== 200 || body?.ok !== true || body.data?.machine !== machine.name
        || body.data.board?.machine !== machine.name || body.data.board.schema_version !== BOARD_SNAPSHOT_SCHEMA
        || body.data.board.record_schema !== BOARD_RECORD_SCHEMA || body.data.board.skipped_count !== 0
        || !Array.isArray(body.data.board.records)) return;
      const records = new Map<string, import("@agent-console/shared").SavedDraft>();
      for (const value of body.data.board.records) {
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const row = value as Record<string, unknown>;
        if (row.machine !== machine.name || typeof row.session_id !== "string" || typeof row.created_at !== "string") return;
        if (!Object.hasOwn(row, "stale_draft")) continue;
        const event = normalizeSavedDraft(row.stale_draft, row.session_id);
        if (!event) return;
        records.set(JSON.stringify([row.session_id, row.created_at]), event);
      }
      entry.records = records;
    }).catch(() => {}).finally(() => { entry.inFlight = false; });
    return entry.records;
  };

  const allMachineNames = config.machines.map((machine) => machine.name);
  // The root-only terminal opt-in must not change legacy/open identity payloads.
  const clientPermissions = new Set<string>([...PRINCIPAL_PERMISSIONS, ...extensions.extensions.flatMap(extension => extension.clientPermissions ?? [])]);
  const allPermissions = [...clientPermissions].filter((permission) => permission !== "terminal");
  const configuredPrincipals = new Map(config.principals.map((principal) => [principal.id, principal]));
  const principalById = (id: string): PrincipalConfig | undefined => {
    const principal = configuredPrincipals.get(id);
    if (!principal?.managedCredential) return principal;
    const fingerprint = testCredentials?.fingerprint(id);
    return fingerprint ? { ...principal, token: fingerprint } : undefined;
  };
  const revocableCredential = (principal: PrincipalConfig): boolean =>
    principal.managedCredential === true || devicePrincipals.has(principal);
  const credentialStillActive = (principal: PrincipalConfig): boolean => {
    const device = devicePrincipals.get(principal);
    if (device) return deviceCredentials.authenticate(device.credential, false)?.id === device.id;
    return !principal.managedCredential || testCredentials?.fingerprint(principal.id) === principal.token;
  };
  const managedResponses = new Map<ServerResponse, PrincipalConfig>();
  const guardCredentialResponse = (res: ServerResponse, principal: PrincipalConfig): void => {
    if (!revocableCredential(principal)) return;
    managedResponses.set(res, principal);
    res.once("close", () => managedResponses.delete(res));
    const write = res.write.bind(res);
    res.write = ((...args: Parameters<typeof res.write>) => {
      if (!credentialStillActive(principal)) { res.destroy(); return false; }
      return write(...args);
    }) as typeof res.write;
    const end = res.end.bind(res);
    res.end = ((...args: Parameters<typeof res.end>) => {
      if (!credentialStillActive(principal)) { res.destroy(); return res; }
      return end(...args);
    }) as typeof res.end;
  };
  // New operations and stream chunks check synchronously; idle streams are
  // disconnected within one poll, including when the owner CLI is a process
  // outside this edge. No restart or cache refresh is needed.
  const credentialRevocationTimer = testCredentials || !config.openAccess ? setInterval(() => {
    for (const [res, principal] of managedResponses) if (!credentialStillActive(principal)) res.destroy();
  }, 250) : undefined;
  credentialRevocationTimer?.unref();
  const legacyPrincipal: PrincipalConfig = {
    id: "legacy",
    token: config.clientToken,
    machines: allMachineNames,
    permissions: allPermissions,
  };
  if (config.accessDbPath && config.accessDbPath !== ":memory:") {
    endEarlierSignIns(config.accessDbPath, config.multiUser ? [...configuredPrincipals.keys()] : [legacyPrincipal.id],
      deviceCredentials.mainFor, options.authNow?.() ?? Date.now());
  }
  const openPrincipal: PrincipalConfig = {
    id: "open-access",
    token: "",
    machines: allMachineNames,
    permissions: allPermissions,
  };
  // A cross-owner viewer acts with the rule owner's rights on the selected
  // sessions. Every ownership write is made for that owner, so the viewer never
  // becomes an owner and the owner keeps full access.
  const viewerAccessFor = (principal: PrincipalConfig) =>
    isRootPrincipal(principal) ? null : sessionViewerAccess(config.crossOwnerSessionAccess, accessStore, principal.id);
  // The principal whose grant authorizes this principal on the session.
  const actingOwnerOf = (principal: PrincipalConfig, machine: string, sessionId: string): string | undefined => {
    if (!accessStore) return undefined;
    if (accessStore.ownsSession(principal.id, machine, sessionId)) return principal.id;
    return viewerAccessFor(principal)?.(machine, sessionId) ? accessStore.sessionGrant(machine, sessionId)?.principalId : undefined;
  };
  const actsForAnotherOwner = (principal: PrincipalConfig, machine: string, sessionId: string) =>
    isRootPrincipal(principal) || actingOwnerOf(principal, machine, sessionId) !== principal.id;
  // Managed access needs an active machine that both sides may use and an owner that is a
  // configured ordinary principal: never root, another managed principal or an unknown one.
  const managedAccessOwner = (principal: PrincipalConfig, machine: string, ownerId: string | undefined) => {
    const owner = ownerId === undefined ? undefined : principalById(ownerId);
    return owner && !isRootPrincipal(owner) && !owner.managedCredential && byName.get(machine)?.active !== false
      && principalCanAccessMachine(principal, machine) && principalCanAccessMachine(owner, machine) ? owner : undefined;
  };
  // A send-only principal reaches a session only through its owner-local send grant. The grant
  // names the owner recorded when it was given; that owner must still own the session (and the
  // incarnation, when given) and be a configured ordinary principal on an active machine. It
  // never goes through actingOwnerOf, so no read, listing or ownership check widens.
  const sendGrantOwner = (principal: PrincipalConfig, machine: string, sessionId: string, incarnation?: string) => {
    const owner = managedAccessOwner(principal, machine, accessStore?.managedGrantOwner(principal.id, machine, sessionId));
    return owner && accessStore?.ownsSession(owner.id, machine, sessionId, incarnation) ? owner : undefined;
  };
  // `observedCreatedAt` comes from the live daemon row whose incarnation the caller compared. Without
  // it only a stored grant can allow a sender, because the extension hook needs the exact identity.
  const principalMayUseSession = (principal: PrincipalConfig, machine: string, sessionId: string, incarnation?: string, observedCreatedAt?: string) => {
    if (isSendOnlyPrincipal(principal)) {
      return sendGrantOwner(principal, machine, sessionId, incarnation) !== undefined
        || (incarnation !== undefined && accessStore?.sessionGrant(machine, sessionId)?.incarnation === incarnation
          && extensionAllowsSession(principal, "send", { machine, id: sessionId, session_incarnation: incarnation, created_at: observedCreatedAt }));
    }
    const owner = actingOwnerOf(principal, machine, sessionId);
    return owner !== undefined && Boolean(accessStore?.ownsSession(owner, machine, sessionId, incarnation));
  };
  // Machine access permits a read-only observation after an ownership change.
  // Dispatch and admission still require ownership of the exact incarnation, or for a
  // send-only principal a current send grant or extension answer for it. Interactive testers need exact ownership even for observation.
  const outboxAccess = (target: OutboxTarget, purpose: "observe" | "dispatch", observedCreatedAt?: string) => {
    const principal = config.openAccess ? (target.principalId === openPrincipal.id ? openPrincipal : undefined)
      : config.multiUser ? principalById(target.principalId)
      : target.principalId === legacyPrincipal.id ? legacyPrincipal : undefined;
    const machine = byName.get(target.machine);
    if (!principal || (principal.managedCredential && !principal.interactiveTest && !isSendOnlyPrincipal(principal)) || !machine || machine.active === false
      || !principalCanAccessMachine(principal, target.machine)
      || machinePreferences?.disabled(principal.id).has(target.machine)
      || (principal.interactiveTest && !accessStore?.ownsSession(principal.id, target.machine, target.sessionId, target.incarnation))
      || (purpose === "dispatch" && config.multiUser && !isRootPrincipal(principal)
        && !principalMayUseSession(principal, target.machine, target.sessionId, target.incarnation, observedCreatedAt))) return null;
    return { principal, machine };
  };
  // Whether only the extension hook could allow this sender, so its receipt lookup needs the live row.
  const outboxAccessNeedsObservation = (target: OutboxTarget): boolean => {
    const principal = principalById(target.principalId);
    return principal !== undefined && extensionEligibleOwner(principal, "send", target.machine, target.sessionId) !== undefined
      && sendGrantOwner(principal, target.machine, target.sessionId, target.incarnation) === undefined;
  };
  // A shell reply needs more than dispatch access: a send grant or a cross-owner view never runs commands.
  const outboxShellAllowed = (target: OutboxTarget, principal: PrincipalConfig): boolean =>
    !config.multiUser || isRootPrincipal(principal)
      || (!principal.interactiveTest && accessStore?.ownsSession(principal.id, target.machine, target.sessionId, target.incarnation) === true);
  // `principal` is the target principal. An on-behalf grant needs the route capability, the caller still
  // holding the route permission and machine access, and the owner exactly owning the incarnation (root owns nothing here).
  const extensionGrantActive = (target: OutboxTarget, grant: ExtensionOutboxGrant, principal: PrincipalConfig): boolean => {
    const route = extensions.routes.find(route => route.key === grant.routeKey && route.permission === grant.permission
      && route.methods.some(method => method !== "GET"));
    if (!route || principal.interactiveTest) return false;
    if (grant.callerPrincipalId !== undefined) {
      const caller = principalById(grant.callerPrincipalId);
      return route.outboxOwnerDispatch === true && config.multiUser && caller !== undefined && !caller.managedCredential
        && caller.permissions.includes(grant.permission)
        && (principalCanAccessMachine(caller, target.machine) || caller.dispatchMachines?.includes(target.machine) === true)
        && accessStore?.ownsSession(principal.id, target.machine, target.sessionId, target.incarnation) === true;
    }
    return !config.multiUser || (principal.permissions.includes(grant.permission)
      && principalMayUseSession(principal, target.machine, target.sessionId, target.incarnation));
  };
  // The identity extensions key their data by. Without multi-user mode everyone is the operator.
  const mappedPrincipalId = (principalId: string): string => config.multiUser ? principalId : "operator";
  // Opt-in dynamic submission scope for an installed extension's owned intents. Authorization
  // stays server-side: only the extension's own hook decides, only a strict true authorizes, and
  // a missing, false, throwing or slow scope refuses the work. An extension without the hook is
  // never gated, so non-opt-in consumers keep the static grant checks alone.
  // The lookup is bounded like every other await in this path: a never-settling hook fails
  // closed instead of suspending the dispatcher or the admission request.
  const SUBMISSION_SCOPE_TIMEOUT_MS = 3_000;
  const submissionScopeActive = async (target: OutboxTarget, grant: ExtensionOutboxGrant, principalId: string): Promise<boolean> => {
    const extension = extensions.extensions.find(candidate => grant.routeKey.split(":")[0] === candidate.id);
    // A scope-bound intent (admitted under a hook) must keep resolving one: an absent resolver
    // after a restart refuses it. A non-opt-in intent keeps the static grant checks alone.
    if (!extension?.submissionScope) return grant.scopeRequired !== true;
    // Capture the hook before the bounded await: the closure cannot rely on the guard's
    // property narrowing.
    const scopeHook = extension.submissionScope;
    const pending = (async () => {
      try {
        return (await scopeHook({ principalId, mappedPrincipalId: mappedPrincipalId(principalId),
          accessMode: config.openAccess ? "open-access" : config.multiUser ? "multi-user" : "single-user",
          target: { machine: target.machine, sessionId: target.sessionId, sessionIncarnation: target.incarnation },
          grant: grant.callerPrincipalId === undefined
            ? { routeKey: grant.routeKey, permission: grant.permission }
            : { routeKey: grant.routeKey, permission: grant.permission, callerPrincipalId: grant.callerPrincipalId },
        })) === true;
      } catch {
        return false;
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([pending,
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), SUBMISSION_SCOPE_TIMEOUT_MS); })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  // Reply posts that bypass the outbox. Without a durable store there is no pause to respect.
  const directSend = async <T>(post: () => Promise<T>): Promise<T> => {
    const id = outboxStore?.beginSend(DEFAULT_DAEMON_TIMEOUT_MS);
    try { return await post(); } finally { if (id) outboxStore!.endSend(id); }
  };
  const outboxDispatcher = outboxStore ? new SharedOutboxDispatcher({
    store: outboxStore, access: outboxAccess, accessNeedsObservation: outboxAccessNeedsObservation,
    shellAllowed: outboxShellAllowed, intervalMs: options.outboxPollIntervalMs,
    deviceActive: (id, principal) => deviceCredentials.activeDevice(id, principal),
    extensionGrantActive,
    extensionScopeActive: (target, grant, principal) => submissionScopeActive(target, grant, principal.id),
    deliveredSendRefusal: config.testRefuseDeliveredSend ? new DeliveredSendRefusal(config.testRefuseDeliveredSend) : undefined,
  }) : null;
  const stopSuccessionStopReconciler = config.successionStopEnabled && outboxStore
    ? startSuccessionStopReconciler(config, outboxStore, options.successionStopReconcileIntervalMs ?? 60_000) : undefined;
  const protectOutboxLifecycle = async (machine: MachineConfig, sessionId: string, incarnation: string | null,
    operation: "archive" | "delete" | "maintenance-delete", action: () => Promise<DaemonResult>) => {
    // Capture before observation: a replacement operation must never inherit
    // another owner's stale asynchronous proof.
    const previous = outboxStore?.lifecycle(machine.name, sessionId);
    if (previous) {
      const observed = await aggregateSessions([machine]);
      assertRequestAuthorized();
      const session = observed.sessions.find(s => s.id === sessionId);
      if (observed.machines.some(m => m.ok) && session?.status === "running" && isPromptIncarnation(session.session_incarnation)) {
        outboxStore?.releaseObsoleteLifecycle(previous, session.session_incarnation);
      }
    }
    assertRequestAuthorized();
    const outboxTargets = (outboxStore?.targets() ?? []).filter(target => target.machine === machine.name && target.sessionId === sessionId);
    if (incarnation === null && outboxTargets.some(target => outboxStore?.snapshot(target).items.some(item => item.state === "sending" || item.state === "unknown"))) {
      const observed = await aggregateSessions([machine]);
      assertRequestAuthorized();
      const sessions = observed.sessions.filter(session => session.id === sessionId);
      const current = sessions.length === 1 ? sessions[0]?.session_incarnation : undefined;
      if (observed.machines.some(entry => entry.ok) && isPromptIncarnation(current)) {
        for (const target of outboxTargets) if (target.incarnation !== current) outboxStore?.cancelUnconfirmed(target, true);
      }
    }
    for (const target of outboxTargets) {
      if (target.machine === machine.name && target.sessionId === sessionId) outboxDispatcher?.sweepHolds(target);
    }
    const fence = outboxStore?.beginLifecycle(machine.name, sessionId, incarnation, operation);
    const result = await action();
    const envelope = objectProp(result.body);
    const code = objectProp(envelope?.error)?.code;
    // These daemon errors are returned after its synchronous lifecycle attempt
    // has ended, including termination or lock failure after stopping a runtime.
    // The session may need recovery, but no late record deletion remains.
    const completedRefusal = envelope?.ok === false && result.status >= 400 && result.status <= 500
      && (operation === "maintenance-delete"
        // Maintenance sanitizes termination errors; require its retained-record
        // contract for this session and operation before releasing the owner.
        ? code === "session-maintenance-failed" && normalizeSessionMaintenanceError(envelope.error, { sessionId, operation: "delete" }) !== null
        : ["session-termination-failed", "session-has-live-children", "coordination-lock-timeout", "session-record-lock-timeout"].includes(String(code)));
    // Unrecognized, malformed and transport failures retain the fence; a later
    // admission must not race an uncertain deletion of receipts.
    if (completedRefusal || result.status === 401 || result.status === 403
      || (result.status === 404 && code === "session-not-found")
      || (result.status >= 400 && result.status < 500 && [
        "invalid-json-body", "invalid-maintenance-action-request", "session-incarnation-mismatch",
      ].includes(String(code)))
      || (operation === "archive" && daemonSucceeded(result) && projectArchiveDaemonData(
        (result.body as { data?: unknown } | undefined)?.data, sessionId,
      ))) {
      if (fence) outboxStore?.releaseLifecycle(fence);
    }
    return result;
  };

  // Root lists every session, so it reads every owner's history too (#935).
  // History writes (star, resume) stay with the owner.
  // A viewer reaches a history through the provider session of a selected session.
  const viewerHistoryOwner = (principal: PrincipalConfig, machine: string, provider: string, providerSessionId: string) => {
    const access = viewerAccessFor(principal);
    return access ? accessStore?.providerSessions(machine, provider, providerSessionId)
      .find(row => access(machine, row.sessionId)) : undefined;
  };
  // Whose provider claim covers a history entry for this principal, or undefined.
  const historyClaimant = (principal: PrincipalConfig, machine: string, provider: string, providerSessionId: string) => {
    if (accessStore?.ownsProvider(principal.id, machine, provider, providerSessionId)) return principal.id;
    const owner = viewerHistoryOwner(principal, machine, provider, providerSessionId)?.principalId;
    return owner !== undefined && accessStore?.ownsProvider(owner, machine, provider, providerSessionId) ? owner : undefined;
  };
  const historyActor = (principal: PrincipalConfig, machine: string, historyId: string): string | undefined => {
    if (accessStore?.ownsHistory(principal.id, machine, historyId)) return principal.id;
    const grant = accessStore?.historyGrant(machine, historyId);
    return grant && viewerHistoryOwner(principal, machine, grant.provider, grant.providerSessionId)?.principalId === grant.principalId
      ? grant.principalId : undefined;
  };
  // Shared session access permits reading, but does not confer ownership.
  const canReadOwnerHistory = (principal: PrincipalConfig, machine: string, historyId: string) =>
    !config.multiUser || isRootPrincipal(principal) || Boolean(accessStore?.ownsHistory(principal.id, machine, historyId));
  const canReadHistory = (principal: PrincipalConfig, machine: string, historyId: string) =>
    principalHasGlobalRead(principal) || historyActor(principal, machine, historyId) !== undefined;

  // A read grant with the history opt-in shows the text of its session's current conversation and
  // nothing else. It never passes through the checks above, so no other history route widens.
  const historyTextGrants = (principal: PrincipalConfig, machine: string) =>
    principal.managedCredential && !principal.interactiveTest && !isSendOnlyPrincipal(principal) && !principal.permissions.length
      && principalCanAccessMachine(principal, machine) && byName.get(machine)?.active !== false
      ? accessStore?.historyReadGrants(principal.id, machine) ?? [] : [];
  const canReadHistoryText = (principal: PrincipalConfig, machine: string, historyId: string) => {
    const entry = accessStore?.historyGrant(machine, historyId);
    return entry !== undefined && historyTextGrants(principal, machine).some(grant => grant.ownerId === entry.principalId
      && grant.provider === entry.provider && grant.providerSessionId === entry.providerSessionId);
  };

  const decorationContext = (principal: PrincipalConfig) => ({
    principal: { id: mappedPrincipalId(principal.id), permissions: principal.permissions },
    global: config.multiUser && principalHasGlobalRead(principal), multiUser: config.multiUser,
    machines: principal.machines,
    can: (permission: string) => !principal.managedCredential && (!config.multiUser || (principal.permissions as readonly string[]).includes(permission)),
    ownerOf: (machine: string, sessionId: string) => accessStore?.sessionGrant(machine, sessionId)?.principalId,
  });
  const decorateBoard = (principal: PrincipalConfig | null, view: import("./board/query.ts").BoardView) => {
    const metadata = Object.assign({}, ...extensions.extensions.map(extension => extension.decorateBoard?.(decorationContext(principal ?? legacyPrincipal), view)));
    return { ...metadata, ...view };
  };

  // The session's current owner when the extension hook may be asked about it at all.
  const extensionEligibleOwner = (principal: PrincipalConfig, access: EdgeManagedSessionAccessKind, machine: string, sessionId: string): PrincipalConfig | undefined =>
    extensions.checksManagedSessionAccess && !principal.interactiveTest && principal.managedCredential === true && isSendOnlyPrincipal(principal) === (access === "send")
      ? managedAccessOwner(principal, machine, accessStore?.sessionGrant(machine, sessionId)?.principalId) : undefined;
  // The only caller of the hook. The identity comes from one observed daemon row, never from the
  // ownership table or the request, so without a complete row the answer is no.
  const extensionAllowsSession = (principal: PrincipalConfig, access: EdgeManagedSessionAccessKind, session: Record<string, unknown> | undefined): boolean => {
    const { machine, id: sessionId, session_incarnation: sessionIncarnation, created_at: sessionCreatedAt } = session ?? {};
    if (typeof machine !== "string" || typeof sessionId !== "string" || typeof sessionIncarnation !== "string" || !sessionIncarnation
      || typeof sessionCreatedAt !== "string" || !sessionCreatedAt) return false;
    return extensionEligibleOwner(principal, access, machine, sessionId) !== undefined
      && extensions.managedSessionAccess({ principalId: principal.id, access, target: { machine, sessionId, sessionIncarnation, sessionCreatedAt } });
  };

  // Only the session list and allowlisted session GETs use read grants and the extension hook.
  // Keep actingOwnerOf, history, events and dispatch independent of them.
  // The session list alone passes `listOnly`. It then also admits a session that the hook allows only
  // as `list`, and collects its key here, so that its row is reduced before anything else uses it.
  const readAccessFor = (principal: PrincipalConfig, listOnly?: Set<string>) => {
    const viewer = viewerAccessFor(principal);
    if (!principal.managedCredential || principal.interactiveTest || isSendOnlyPrincipal(principal) || principal.permissions.length) return viewer;
    return (machine: string, sessionId: string, session?: Record<string, unknown>) => {
      if (viewer?.(machine, sessionId)) return true;
      const owner = accessStore?.managedGrantOwner(principal.id, machine, sessionId);
      if ((owner !== undefined && principalCanAccessMachine(principal, machine)
        && byName.get(machine)?.active !== false && accessStore?.ownsSession(owner, machine, sessionId) === true
        // A reader must not repair the tester's ownership when it observes a replacement.
        && (!session || !configuredPrincipals.get(owner)?.interactiveTest
          || (typeof session.session_incarnation === "string" && accessStore.ownsSession(owner, machine, sessionId, session.session_incarnation))))
        || extensionAllowsSession(principal, "read", session)) return true;
      if (!listOnly || !session || !extensionAllowsSession(principal, "list", session)) return false;
      listOnly.add(sessionRowKey(session));
      return true;
    };
  };
  // A filtered session list may omit a stopped or remote ancestor. Use only
  // retained board rows in the reader's scope, without another daemon request.
  const retainedTreeRows = (principal: PrincipalConfig) => {
    if (!board) return [];
    const now = board.now();
    const configuredMachines = sessionMachinesForReader(principal, config.machines)
      .filter(machine => machine.active !== false && (!config.multiUser || principalCanReadMachine(principal, machine.name)))
      .map(machine => machine.name);
    const availableMachines = board.store.machineStatuses(configuredMachines, now)
      .filter(machine => machine.available).map(machine => machine.machine);
    const rows = board.store.treeRows({ configuredMachines, availableMachines, closedSinceMs: now - BOARD_RETENTIONS[board.retention] });
    if (!config.multiUser || principalHasGlobalRead(principal)) return rows;
    // List-only managed grants do not extend board visibility.
    const access = viewerAccessFor(principal);
    return rows.filter(row => principal.interactiveTest
      ? row.session_incarnation && accessStore?.ownsSession(principal.id, row.machine, row.session_id, row.session_incarnation)
      : accessStore?.ownsSession(principal.id, row.machine, row.session_id)
      || access?.(row.machine, row.session_id));
  };
  const decoratedSessionsForReader = (principal: PrincipalConfig, sessions: Array<Record<string, unknown>>, access: SessionAccess | null = viewerAccessFor(principal), listOnly?: ReadonlySet<string>) => {
    assertRequestAuthorized();
    const visible = config.multiUser ? visibleSessions(principal, sessions, accessStore, access, principalHasGlobalRead(principal)) : sessions;
    const scoped = markSessionTree(visible, () => retainedTreeRows(principal))
      .map(session => listOnly?.has(sessionRowKey(session)) ? listOnlySession(session) : session);
    const readable = new Set(scoped.filter(session => !listOnly?.has(sessionRowKey(session)))
      .map(session => JSON.stringify([session.machine, session.id])));
    const rows = !config.multiUser ? scoped : scoped.map(session =>
      withholdConversationOwner(session, owner => readable.has(JSON.stringify([session.machine, owner]))));
    const metadata = Object.assign({}, ...extensions.extensions.map(extension => extension.decorateSessions?.(decorationContext(principal), rows)));
    return { sessions: rows, metadata };
  };
  // An answer about one session has no current row of another one to check, so with several
  // principals it never names the owner. The session list does, for a reader of that session.
  const singleAnswerNamesOwner = () => !config.multiUser;
  const displaySessionsForReader = (principal: PrincipalConfig, sessions: Array<Record<string, unknown>>) =>
    decoratedSessionsForReader(principal, sessions).sessions;

  const principalForDevice = (token: string): PrincipalConfig | undefined => {
    const device = deviceCredentials.authenticate(token);
    if (!device) return undefined;
    const base = config.multiUser ? principalById(device.principal)
      : device.principal === legacyPrincipal.id ? legacyPrincipal : undefined;
    if (!base || base.managedCredential) return undefined;
    const principal = { ...base };
    devicePrincipals.set(principal, device);
    return principal;
  };
  const principalForToken = (token: string | undefined): PrincipalConfig | undefined => {
    if (!token) return undefined;
    if (!config.multiUser && timingSafeEqualStr(token, config.clientToken)) return legacyPrincipal;
    let match: PrincipalConfig | undefined;
    for (const principal of config.principals) {
      if (!principal.managedCredential && timingSafeEqualStr(token, principal.token)) match = principal;
    }
    if (match) return match;
    const device = principalForDevice(token);
    if (device) return device;
    const managedId = testCredentials?.authenticate(token);
    const managedPrincipal = managedId ? configuredPrincipals.get(managedId) : undefined;
    return managedPrincipal?.managedCredential
      ? { ...managedPrincipal, token: testCredentialHash(token) } : undefined;
  };

  // Native Tauri auth: the client token directly — as a bearer header on HTTP,
  // or as a legacy Sec-WebSocket-Protocol value on the WS upgrade (WebViews
  // can't set WS headers). Same trust as holding the token and trading it for a
  // cookie. A token-bearing request is NOT CSRF-able (the token isn't ambient
  // like a cookie), so it is also exempt from the same-origin gate below.
  const explicitToken = (req: IncomingMessage): string | undefined => (
    bearerToken(req.headers.authorization)
    ?? wsProtocolToken(req.headers["sec-websocket-protocol"])
  );

  const tokenPrincipal = (req: IncomingMessage): PrincipalConfig | undefined => (
    principalForToken(explicitToken(req))
  );

  const principalForRequest = (req: IncomingMessage): PrincipalConfig | undefined => {
    if (config.openAccess) return openPrincipal;
    // An explicit credential is the authoritative identity for this request.
    // Never let an ambient cookie from another principal supply broader access
    // while a bearer/subprotocol token supplies the CSRF exemption.
    const credential = explicitToken(req);
    if (credential !== undefined) return principalForToken(credential);
    const cookie = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (cookie?.startsWith("salon_device_")) return principalForDevice(cookie);
    let sessionPrincipal: PrincipalConfig | undefined;
    const sessionPrincipalId = store.get(cookie, id => {
      sessionPrincipal = config.multiUser ? principalById(id)
        : id === legacyPrincipal.id ? legacyPrincipal : undefined;
      return sessionPrincipal?.token;
    });
    // Return the same snapshot whose fingerprint validated this cookie. A
    // second lookup could upgrade the request to a reissued credential.
    return sessionPrincipalId ? sessionPrincipal : undefined;
  };

  const csrfExempt = createCsrfExempt(config, (req) => tokenPrincipal(req) !== undefined);
  const canAccessSpeechProvider = (provider: SpeechProviderConfig, principal: PrincipalConfig): boolean =>
    !provider.machine || !config.multiUser || principalCanAccessMachine(principal, provider.machine);

  const serializeSessionMutation = <T>(
    key: string,
    action: () => Promise<T>,
  ): Promise<T> => sessionMutations.serializeMutation(key, action);

  const coalesceMaintenancePreview = (
    cacheKey: string,
    sessionKey: string,
    action: () => Promise<DaemonResult>,
  ): Promise<DaemonResult> => sessionMutations.coalescePreview(cacheKey, sessionKey, action);

  const clearRequestDeadline = (req: IncomingMessage): void => {
    const timer = requestDeadlines.get(req);
    if (timer) clearTimeout(timer);
    requestDeadlines.delete(req);
  };

  const armRequestDeadline = (req: IncomingMessage, res: ServerResponse, timeoutMs: number): void => {
    clearRequestDeadline(req);
    const timer = setTimeout(() => {
      requestDeadlines.delete(req);
      if (res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        req.destroy();
        return;
      }
      res.setHeader("connection", "close");
      const payload = JSON.stringify({ ok: false, error: { message: "request timed out" } });
      res.writeHead(408, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(payload, () => req.destroy());
    }, timeoutMs);
    timer.unref();
    requestDeadlines.set(req, timer);
  };

  const server = createServer((req, res) => {
    armRequestDeadline(req, res, ordinaryRequestTimeoutMs);
    res.once("finish", () => clearRequestDeadline(req));
    res.once("close", () => clearRequestDeadline(req));
    handle(req, res).catch((err) => {
      if (err instanceof RequestAuthorizationError) {
        if (!res.headersSent) sendJson(res, failureStatus(err), { ok: false, error: { message: "unauthorized" } });
        else res.destroy();
        return;
      }
      if (err instanceof OutboxError && !res.headersSent) {
        sendJson(res, failureStatus(err), { ok: false, error: { code: err.code, message: err.code } });
        return;
      }
      // The machine could not be answered at all: a gateway error, never the
      // bare internal-error line. The once-per-outage log names the machine
      // and the route here, where the request ends with the gateway error
      // (#1300); a failure a route swallows never reaches this branch.
      if (err instanceof DaemonUnreachableError) {
        reportDaemonUnreachable(err);
        if (!res.headersSent) {
          sendJson(res, failureStatus(err), {
            ok: false,
            error: { code: "machine-unreachable", message: "the machine cannot be reached" },
          });
        } else {
          res.end();
        }
        return;
      }
      // Log the real cause server-side; never leak internals to the client.
      // A daemon transport failure's text can name the machine's address, so
      // the log keeps its class.
      console.error("edge request error:", notedFailureClass(err) ?? (err as Error).message);
      if (!res.headersSent) {
        sendJson(res, failureStatus(err), { ok: false, error: { message: "internal error" } });
      } else {
        res.end();
      }
    });
  }) as EdgeServer;
  let recoveryStopped = false;
  let recoveryRunning = false;
  const recoverPendingSessions = async (): Promise<void> => {
    if (!accessStore || recoveryStopped || recoveryRunning) return;
    recoveryRunning = true;
    try {
      const snapshots = new Map<string, Promise<DaemonResult | null>>();
      let failures = 0;
      for (const pending of accessStore.pendingSessionClaims()) {
        if (recoveryStopped) return;
        try {
          const owned = accessStore.sessionGrant(pending.machine, pending.sessionId);
          if (owned && owned.principalId !== pending.principalId) {
            accessStore.removeForeignOwnedPendingSessionClaim(pending);
            continue;
          }
          const machine = byName.get(pending.machine);
          const principal = config.principals.find(item => item.id === pending.principalId);
          if (!machine || machine.active === false || !principal || !principal.machines.includes(machine.name)
            || machinePreferences?.disabled(principal.id).has(machine.name)
            || !accessStore.ownsSession(pending.principalId, pending.parentMachine, pending.parentId, pending.parentIncarnation)) continue;
          let snapshot = snapshots.get(machine.name);
          if (!snapshot) {
            snapshot = daemonFetch(machine, "/sessions", { timeoutMs: SESSION_SNAPSHOT_TIMEOUT_MS }).catch(() => null);
            snapshots.set(machine.name, snapshot);
          }
          const result = await snapshot;
          if (recoveryStopped) return;
          const sessions = (result?.body as { data?: { sessions?: unknown } } | undefined)?.data?.sessions;
          const session = result && daemonSucceeded(result) && Array.isArray(sessions)
            ? sessions.map(objectProp).find(item => item?.id === pending.sessionId) : undefined;
          if (owned) {
            if (session && session.session_incarnation === owned.incarnation) accessStore.removeMatchingPendingSessionClaim(pending, owned.incarnation);
            continue;
          }
          if (result && daemonSucceeded(result) && Array.isArray(sessions) && !session) {
            accessStore.shortenPendingSessionClaim(pending, Date.now() + 5 * 60_000);
            continue;
          }
          const lineage = objectProp(session?.lineage);
          // The opener is the creator and never changes; `parent` moves on a later parent change.
          const opener = objectProp(lineage?.opener);
          const starter = objectProp(lineage?.starter);
          if (!session || session.status !== "running" || opener?.machine !== pending.parentMachine
            || opener.session_id !== pending.parentId || opener.session_incarnation !== pending.parentIncarnation
            || starter?.via !== "console") continue;
          claimCreatedDaemonSession(accessStore, pending.principalId, pending.machine,
            { status: 200, body: { ok: true, data: { session } } }, pending.sessionId, undefined, pending.startMark, pending);
        } catch { failures++; }
      }
      if (failures) console.warn(JSON.stringify({ code: "pending-session-recovery-failed", count: failures }));
    } catch { console.warn(JSON.stringify({ code: "pending-session-recovery-failed", count: 1 })); }
    finally { recoveryRunning = false; }
  };
  const recoveryTimer = accessStore ? setInterval(() => { void recoverPendingSessions(); }, options.pendingRecoveryIntervalMs ?? 60_000) : undefined;
  recoveryTimer?.unref();
  server.once("listening", () => { void recoverPendingSessions(); });
  server.once("close", () => { recoveryStopped = true; if (recoveryTimer) clearInterval(recoveryTimer); });
  server.once("close", () => {
    stopSuccessionStopReconciler?.(); outboxDispatcher?.stop(); outboxStore?.close();
    if (credentialRevocationTimer) clearInterval(credentialRevocationTimer);
    store.close(); testCredentials?.close(); deviceCredentials.close(); companionInbox.close();
  });
  if (accessStore) server.once("close", () => accessStore.close());
  const handoverAuthority = openHandoverAuthority(config, accessStore, options.handoverRecords);
  const handover = handoverAuthority && accessStore ? {
    config, store: accessStore, authority: handoverAuthority, authorityKey: config.handover!.authorityKey, audit: new HandoverAudit(config.accessDbPath!),
    disabledMachines: (principal: PrincipalConfig) => machinePreferences?.disabled(principal.id) ?? new Set<string>(), limits: options.handoverLimits ?? LIMITS,
  } : null;
  if (handover) server.once("close", () => { handover.authority.close(); handover.audit.close(); });
  if (machinePreferences) server.once("close", () => machinePreferences.close());
  const board = openBoardService(config, { ...options.board, removeExpiredLayoutKeys: keys => accessStore?.removeLayoutKeys(keys) });
  let boardClose: Promise<void> | undefined;
  const closeBoard = () => boardClose ??= board ? board.close() : Promise.resolve();
  server.once("close", () => { void closeBoard(); });
  const upgrades = new Set<Duplex>();
  const established = new Set<Duplex>();
  const eventResponses = new Set<ServerResponse>();
  let shuttingDown = false;
  const trackEventResponse = (res: ServerResponse): boolean => {
    if (shuttingDown) { res.writeHead(503); res.end(); return false; }
    eventResponses.add(res);
    res.once("close", () => eventResponses.delete(res));
    return true;
  };
  let shutdownPromise: Promise<void> | undefined;
  server.shutdown = () => shutdownPromise ??= (async () => {
    shuttingDown = true;
    outboxDispatcher?.stop();
    const ingestionStopped = board?.aggregator.stop();
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    resourceWatches.close();
    activityStreams.close();
    for (const response of eventResponses) if (!response.writableEnded) {
      const socket = response.socket;
      response.once("finish", () => socket?.end());
      response.end();
    }
    for (const socket of upgrades) {
      if (established.has(socket)) socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe9]));
      else socket.destroy();
    }
    await ingestionStopped;
    await closed;
    await closeBoard();
  })();
  server.requestTimeout = 0;
  server.once("listening", () => outboxDispatcher?.start());

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://edge.local");
    const path = url.pathname;
    if (path === "/.well-known/assetlinks.json") {
      res.setHeader("cache-control", "no-store");
      if (method !== "GET" && method !== "HEAD") { sendJson(res, 405, { ok: false, error: { message: "method not allowed" } }); return; }
      if (!androidAssetLinks) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(method === "HEAD" ? undefined : androidAssetLinks);
      return;
    }
    // Association aliases must not fall through to the SPA document.
    if (path.startsWith("/.well-known/assetlinks.json")) { res.writeHead(404); res.end(); return; }
    const requestId = requestIdFromHeader(req.headers["x-agent-console-request-id"]);
    if (path.startsWith("/api/")) {
      res.setHeader("x-agent-console-request-id", requestId);
    }

    if (method === "GET" && path === "/healthz") {
      sendJson(res, 200, { ok: true, service: "agent-console-edge" });
      return;
    }

    if (path === COMPANION_INGRESS_PATH) {
      await handleCompanionIngress(config, accessStore, companionInbox, req, res, url);
      return;
    }
    if (isDeviceInboxRoute(path)) {
      await handleInboxRequest(res, async () => {
        const hasExplicitHeaders = req.headers.authorization !== undefined
          || req.headers["sec-websocket-protocol"] !== undefined;
        const principal = hasExplicitHeaders && !config.openAccess
          ? principalForToken(bearerToken(req.headers.authorization)) : principalForRequest(req);
        const device = principal && devicePrincipals.get(principal);
        await handleDeviceInbox(req, res, url, companionInbox, {
          authenticated: principal !== undefined,
          owner: device?.principal,
          live: () => principal !== undefined && credentialStillActive(principal),
          csrfExempt: () => csrfExempt(req),
          replyMachine: (target, purpose) => {
            const machine = byName.get(target.machine);
            if (!principal || !device || !machine || machine.active === false
              || !principalCanAccessMachine(principal, machine.name)
              || machinePreferences?.disabled(device.principal).has(machine.name)
              || (purpose === "dispatch"
                && !accessStore?.ownsSession(device.principal, machine.name, target.session_id, target.incarnation))) {
              return undefined;
            }
            return machine;
          },
          beginSend: timeoutMs => {
            try {
              const id = outboxStore?.beginSend(timeoutMs);
              return () => { if (id) outboxStore!.endSend(id); };
            } catch (error) {
              throw error instanceof OutboxError && error.code === OUTBOX_MAINTENANCE ? new InboxError(OUTBOX_MAINTENANCE) : error;
            }
          },
        });
      });
      return;
    }

    // Daemon-only authentication is separate from browser/device auth, including
    // open-access mode. Relay traffic bypasses browser debug projections.
    if (isCoordinationRoute(path)) {
      const handoverRoute = handover && handoverOperation(path);
      if (handoverRoute) { await handleHandover(handover, handoverRoute, req, res, url); return; }
      await handleCoordinationRelay(config, accessStore, req, res, url, board, async (principal, machine, body, startMark, lineage, reserve, recovery, onClaimed) => {
        const projectedBody = projectCreateSessionBody(body);
        const invalidField = (field: string) => {
          sendJson(res, 400, { ok: false, error: { code: "invalid-request", message: `invalid create-session field: ${field}` } });
          return true;
        };
        if (typeof projectedBody === "string") return invalidField(projectedBody);
        if (body.replaces !== undefined) projectedBody.replaces = body.replaces;
        if (body.resume !== undefined) {
          if (typeof body.resume !== "string" || !body.resume) return invalidField("resume");
          projectedBody.resume = body.resume;
        }
        if (Object.hasOwn(body, "resume_account_explicit")) {
          if (typeof body.resume_account_explicit !== "boolean" || typeof projectedBody.resume !== "string") return invalidField("resume_account_explicit");
          // The resolved account pin is not evidence of explicit cancellation
          // consent. Carry the origin's original-request decision unchanged.
          projectedBody.resume_account_explicit = body.resume_account_explicit;
        }
        Object.assign(projectedBody, lineage);
        const sessionId = reserve?.();
        if (sessionId === null) return true;
        // The dispatcher lookup runs alongside the create and is awaited only
        // when the grant is recorded; it never rejects.
        const create = async () => {
          if (typeof projectedBody.resume === "string" && accessStore) assertResumeOwnership(accessStore, principal, machine, projectedBody);
          await createClaimedSession(res, principal, machine, projectedBody, typeof projectedBody.resume === "string" ? projectedBody.resume : undefined, undefined, startMark(), sessionId, recovery, onClaimed);
        };
        if (typeof projectedBody.resume === "string") {
          await serializeSessionMutation(`${machine.name}\u0000provider\u0000${String(projectedBody.agent)}\u0000${projectedBody.resume}`, create);
        } else {
          await create();
        }
        return true;
      }, principal => machinePreferences?.disabled(principal.id) ?? new Set(), decorateBoard, projectCreateSessionBody, outboxStore,
      (machine, sessionId) => {
        for (const target of outboxStore?.targets() ?? []) {
          if (target.machine === machine && target.sessionId === sessionId) outboxDispatcher?.sweepHolds(target);
        }
      }, extensions.checkSessionAccount, options.callerListTimeoutMs);
      return;
    }

    if (/^\/api\/auth\/(pairings|devices)(\/|$)/.test(path)) {
      const principal = principalForRequest(req);
      const cookie = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
      if (await handleDeviceAuth(req, res, url, { config, store: deviceCredentials, principal,
        device: principal && devicePrincipals.get(principal),
        sourceSession: principal && !explicitToken(req) && !devicePrincipals.has(principal) && cookie
          ? credentialHash(cookie) : undefined,
        live: () => !principal || (credentialStillActive(principal) && principalForRequest(req)?.id === principal.id), csrfExempt: () => csrfExempt(req),
        revoke: revokeDevice,
      })) return;
    }

    if (method === "POST" && path === "/api/auth/login") {
      if (!sameOrigin(req, res)) return;
      const body = (await readJsonBody(req).catch(() => undefined)) as { token?: unknown; rememberBrowser?: unknown } | undefined;
      const token = typeof body?.token === "string" ? body.token : "";
      const principal = principalForToken(token);
      const remember = body?.rememberBrowser === true;
      // Only a main token can enroll a device. Send-only credentials are always bearer-only.
      if (!principal || isSendOnlyPrincipal(principal)
        || (remember && (principal.managedCredential || devicePrincipals.has(principal)))) {
        sendJson(res, 401, { ok: false, error: { message: "invalid token" } });
        return;
      }
      const device = remember
        ? deviceCredentials.issue(principal.id, browserDeviceName(req.headers["user-agent"]))
        : devicePrincipals.get(principal);
      if (device) res.setHeader("set-cookie", deviceCookie(device.credential, config.secureCookie));
      else {
        const id = store.create(principal.id, principal.token);
        if (principal.managedCredential) testCredentials?.signIn(principal.id);
        res.setHeader("set-cookie", sessionCookie(id, SESSION_MAX_AGE, config.secureCookie));
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/auth/logout") {
      if (!sameOrigin(req, res)) return;
      const id = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
      if (id) {
        const device = deviceCredentials.authenticate(id, false);
        if (device) revokeDevice(device.id, device.principal);
        store.delete(id);
      }
      res.setHeader("set-cookie", sessionCookie("", 0, config.secureCookie));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && path === "/api/auth/status") {
      // openAccess lets the UI hide the "Sign out" control in open mode (there is
      // no session to end; signing out would just drop to a dead login screen).
      const principal = principalForRequest(req);
      const device = principal && devicePrincipals.get(principal);
      if (device && !explicitToken(req)) res.setHeader("set-cookie", deviceCookie(device.credential, config.secureCookie));
      if (principal?.managedCredential && explicitToken(req)) testCredentials?.signIn(principal.id);
      sendJson(res, 200, {
        ok: true,
        authenticated: principal !== undefined,
        openAccess: config.openAccess,
        principal: principal
          ? {
            id: principal.id,
            // Only explicitly client-visible extension permissions leave the server.
            permissions: principal.permissions.filter((permission) => permission !== "provider_import"
              && clientPermissions.has(permission)),
            ...(principal.defaultVisibleMachines === undefined ? {} : { defaultVisibleMachines: principal.defaultVisibleMachines }),
            ...(principal.defaultCreateMachine === undefined ? {} : { defaultCreateMachine: principal.defaultCreateMachine }),
            // Display only: lets the UI label the read-only global view. Root
            // also reads everything but may write everywhere, so it is not
            // marked. No route reads this back as an authorization input.
            ...(config.multiUser && principal.globalRead === true ? { globalRead: true } : {}),
          }
          : null,
      });
      return;
    }

    // Everything below /api requires auth.
    if (path.startsWith("/api/")) {
      if (matchApiRoute(path, method)?.id === "history-audio") setHistoryAudioHeaders(res);
      const principal = principalForRequest(req);
      if (!principal) {
        const transcription = matchApiRoute(path, method);
        if (transcription?.id === "speech-transcription" && transcription.methodAllowed) {
          logSpeechTranscription({ provider: "unknown", status: 401, code: "unauthorized", audioBytes: null, latencyMs: 0 });
        }
        sendJson(res, 401, { ok: false, error: { message: "unauthorized" } });
        if (!isDebugRoute(path)) {
          debugEvents.record({
            source: "edge",
            request_id: requestId,
            method,
            route: path,
            status: 401,
            ok: false,
            duration_ms: 0,
            error: "unauthorized",
          });
        }
        return;
      }
      guardCredentialResponse(res, principal);
      const device = devicePrincipals.get(principal);
      if (device && !explicitToken(req)) res.setHeader("set-cookie", deviceCookie(device.credential, config.secureCookie));
      requestPrincipals.set(res, principal);
      if (isDebugRoute(path)) {
        await requestAuthorization.run(() => credentialStillActive(principal),
          () => handleApi(req, res, method, path, url, requestId, principal));
        return;
      }
      const started = performance.now();
      try {
        await requestAuthorization.run(() => credentialStillActive(principal),
          () => handleApi(req, res, method, path, url, requestId, principal));
        const envelope = sentErrorEnvelope(res);
        debugEvents.record({
          source: "edge",
          request_id: requestId,
          method,
          route: path,
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 400 && envelope === undefined,
          duration_ms: performance.now() - started,
          errorEnvelope: envelope,
        });
      } catch (err) {
        debugEvents.record({
          source: "edge",
          request_id: requestId,
          method,
          route: path,
          status: res.headersSent ? res.statusCode : failureStatus(err),
          ok: false,
          duration_ms: performance.now() - started,
          error: debugFailureClass(err, "internal"),
        });
        throw err;
      }
      return;
    }

    // Static UI (GET/HEAD only).
    if (method === "GET" || method === "HEAD") {
      res.setHeader("referrer-policy", "no-referrer");
      serveStatic(res, config.uiDir, path, method === "HEAD");
      return;
    }
    sendJson(res, 405, { ok: false, error: { message: "method not allowed" } });
  }

  // Extension routes get the same gates as core routes: the caller is already
  // authenticated; managed testers are refused, as for core routes outside
  // their read-only allowlist; multi-user principals need the route's permission; :machine
  // and :machine + :id are scoped as in withMachine and handleApi; writes need
  // a same-origin or token-authenticated request.
  async function handleExtensionRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
    requestId: string,
    principal: PrincipalConfig,
  ): Promise<void> {
    const match = extensions.match(url.pathname, method);
    if (!match) {
      sendJson(res, 404, { ok: false, error: { message: "not found" } });
      return;
    }
    const route = match.route;
    if (!route) {
      methodNotAllowed(res);
      return;
    }
    if (principal.managedCredential || (config.multiUser && !principal.permissions.includes(route.permission))) {
      sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
      return;
    }
    const params = Object.freeze({ ...match.params });
    const { machine, id: sessionId } = params;
    if (machine !== undefined) {
      if (!byName.has(machine) || (config.multiUser && !principalCanAccessMachine(principal, machine))) {
        sendJson(res, 404, { ok: false, error: { message: `unknown machine: ${machine}` } });
        return;
      }
      if (config.multiUser && sessionId !== undefined && !(isRootPrincipal(principal)
        ? await currentSessionIncarnation(principal, machine, sessionId, requestId)
        : await ownsCurrentSession(principal, machine, sessionId, requestId))) {
        sendJson(res, 404, { ok: false, error: { message: "session not found" } });
        return;
      }
    }
    if (method !== "GET" && !csrfExempt(req)) return forbidCrossOrigin(res);
    // Extensions retain the exact credential check across their own awaits.
    const assertAuthorized = (): void => {
      if (!credentialStillActive(principal)) throw new RequestAuthorizationError();
    };
    assertAuthorized();
    let active = true;
    const authorizeRequest = (write: boolean): EdgeOutboxError | undefined => {
      const current = principalForRequest(req);
      if (config.openAccess || !current || current.id !== principal.id || current.token !== principal.token
        || devicePrincipals.get(current)?.id !== devicePrincipals.get(principal)?.id) {
        return { status: 401, code: "unauthenticated" };
      }
      if (!active || res.writableEnded || res.destroyed || current.managedCredential
        || (config.multiUser && !current.permissions.includes(route.permission))
        || (write && (method === "GET" || !csrfExempt(req)))) return { status: 403, code: "forbidden" };
      // A browser pane asserts the principal its journal belongs to, so an account change in
      // another tab cannot admit under a different principal than the one the user sees. The
      // assertion is a client identity check, never an authorization source: it is enforced when
      // the client makes it, and a server-side adapter that calls the outbox directly sends no
      // such header and keeps its existing behavior.
      const expectedPrincipal = req.headers["x-console-expected-principal"];
      if (write && expectedPrincipal !== undefined && expectedPrincipal !== principal.id)
        return { status: 409, code: "outbox-principal-changed" };
      return undefined;
    };
    const inPathScope = (target: OutboxTarget): boolean =>
      (machine === undefined || machine === target.machine) && (sessionId === undefined || sessionId === target.sessionId);
    const outboxOptions: ExtensionOutboxOptions = {
      store: outboxStore, principalId: principal.id, extensionId: route.key.split(":")[0]!,
      // A route whose extension declares a submissionScope hook admits scope-bound intents; the
      // flag persists so a restart without the resolver refuses that work instead of accepting it.
      // Non-opt-in routes keep the grant shape unchanged by omitting the flag.
      grant: { routeKey: route.key, permission: route.permission,
        ...(extensions.extensions.some(candidate => candidate.id === route.key.split(":")[0]
          && candidate.submissionScope !== undefined) ? { scopeRequired: true } : {}) },
      ownerDispatch: route.outboxOwnerDispatch === true,
      submissionScopeActive,
      authorizeRequest,
      authorizeTarget(target, grant) {
        const allowed = outboxAccess(target, "dispatch");
        if (!allowed || !extensionGrantActive(target, grant, allowed.principal) || !inPathScope(target)) {
          return { status: 403, code: "forbidden" } as const;
        }
        return { machine: allowed.machine, credentialGeneration: outboxCredentialGeneration(allowed.principal, allowed.machine),
          // A device identity belongs to the caller, not to the owner the item is dispatched as.
          deviceId: grant.callerPrincipalId === undefined ? devicePrincipals.get(principal)?.id ?? null : null };
      },
      mayUseTarget: target => inPathScope(target) && outboxAccess(target, "dispatch") !== null,
      dispatch: () => { void outboxDispatcher?.tick(); },
    };
    const outbox = createExtensionOutbox(outboxOptions);
    const conversation = createExtensionConversation({
      ...outboxOptions,
      ownerReplyRead: route.outboxOwnerReplyRead === true,
      canReadHistory(machineName, historyId, provider, providerSessionId, ownerPrincipalId) {
        // An on-behalf read is judged as the owner, who is never root (the grant check refuses a root owner).
        const subject = ownerPrincipalId === undefined ? principal : principalById(ownerPrincipalId);
        if (!subject) return false;
        if (!config.multiUser || isRootPrincipal(subject)) return true;
        const grant = accessStore?.historyGrant(machineName, historyId);
        // canReadHistory accepts any globalRead subject. That opens nothing here:
        // authorizeTarget has already required access to the exact session.
        // For an unlisted history, require the same provider claim that
        // authorizes its discovery. The facade never creates a history grant.
        return grant
          ? grant.provider === provider && grant.providerSessionId === providerSessionId
            && canReadHistory(subject, machineName, historyId)
          : historyClaimant(subject, machineName, provider, providerSessionId) !== undefined;
      },
    });
    try {
      await route.handle({
        req,
        res,
        method: method as EdgeRouteMethod,
        url,
        params,
        principal: { id: principal.id, permissions: Object.freeze([...principal.permissions]) },
        requestId,
        outbox,
        conversation,
        sendJson: (status, body) => sendJson(res, status, body),
        assertAuthorized,
        readJsonBody: async (limitBytes) => {
          const body = await readJsonBody(req, limitBytes);
          assertAuthorized();
          return body;
        },
      });
    } finally { active = false; }
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    path: string,
    url: URL,
    requestId: string,
    _principal: PrincipalConfig,
  ): Promise<void> {
    const route = matchApiRoute(path, method);
    if (!route) {
      // Core routes always win; extensions only see paths core does not own.
      await handleExtensionRoute(req, res, method, url, requestId, _principal);
      return;
    }
    if (!route.methodAllowed) {
      methodNotAllowed(res);
      return;
    }

    // Managed testers and senders have no ordinary-principal base powers. These
    // allowlists fail closed for new routes, including GET endpoints for shells/settings.
    const interactive = _principal.interactiveTest;
    if (interactive ? !INTERACTIVE_TEST_ROUTES.has(method + " " + route.pattern)
      : isSendOnlyPrincipal(_principal) ? !SEND_ONLY_ROUTES.has(`${method} ${route.id}`) : _principal.managedCredential && (method !== "GET" || ![
      "machines", "sessions", "board", "history-sessions", "history-messages", "history-image", "history-audio", "remote-image",
      "resource-events", "activity-events", "glance", "buffer", "saved-drafts", "saved-draft",
    ].includes(route.id))) {
      // Only a sender can be here with an audio read: it learns no more than any other excluded caller.
      if (route.id === "history-audio") return historyNotFound(res);
      sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
      return;
    }

    if (config.multiUser && ["shell", "shell-ticket", "attach-ticket"].includes(route.id)
      && !principalCanUseTerminal(_principal)) {
      sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
      return;
    }

    const scopedMachine = route.params.machine;
    if (config.multiUser && scopedMachine && (interactive || _principal.dispatchMachines?.includes(scopedMachine))
      && !principalCanAccessMachine(_principal, scopedMachine)) {
      sendJson(res, 403, { ok: false, error: { message: "machine is not granted" } }); return;
    }

    let rootSessionIncarnation: string | undefined;
    const isHistoryItem = ["history-messages", "history-star", "history-resume", "history-image", "history-audio", "remote-image"].includes(route.id);
    // Interactive queue requests validate the body and exact local grant before live observation.
    const interactiveQueue = interactive && (route.id === "outbox" || route.id === "outbox-item");
    if (config.multiUser && route.params.machine && route.params.id && !isHistoryItem && !interactiveQueue) {
      const machine = routeParam(route, "machine");
      const sessionId = routeParam(route, "id");
      if (isSendOnlyPrincipal(_principal)) {
        // An ungranted session answers 403: the grant, not the session's existence, is missing.
        // The live check runs as the session's owner, so the sender gains no listing of its own.
        // Without a stored grant, the extension hook decides about the exact row that check found.
        const granted = sendGrantOwner(_principal, machine, sessionId);
        const owner = granted ?? extensionEligibleOwner(_principal, "send", machine, sessionId);
        const session = owner && (await currentOwnedSessions(owner, machine, requestId)).find(row => row.id === sessionId);
        if (!session || !(granted || extensionAllowsSession(_principal, "send", session))) {
          sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
          return;
        }
      } else {
        if (isRootPrincipal(_principal)) {
          rootSessionIncarnation = await currentSessionIncarnation(_principal, machine, sessionId, requestId);
        }
        // The session-info handler looks the session up in a global reader's own list.
        const handlerDecides = route.id === "session-info" && principalHasGlobalRead(_principal);
        if (isRootPrincipal(_principal) ? !rootSessionIncarnation
          : !handlerDecides && !await ownsCurrentSession(_principal, machine, sessionId, requestId,
            method === "GET" ? readAccessFor : viewerAccessFor)) {
          sendJson(res, 404, { ok: false, error: { message: "session not found" } });
          return;
        }
      }
    }
    if (config.multiUser && isHistoryItem) {
      const machine = routeParam(route, "machine");
      const historyId = routeParam(route, "id");
      if (["history-messages", "history-image", "history-audio", "remote-image"].includes(route.id)
        ? !canReadHistory(_principal, machine, historyId) && !(route.id === "history-messages" && canReadHistoryText(_principal, machine, historyId))
        : historyActor(_principal, machine, historyId) === undefined) {
        return historyNotFound(res);
      }
    }
    const permissionByRoute: Readonly<Record<string, PrincipalPermission | undefined>> = {
      debug: "debug",
      "runtime-health": "debug",
      usage: "usage",
      // Named for Codex, the permission guards every provider's limit reset.
      "codex-rate-limit-reset": "codex_reset",
      "claude-limit-reset": "codex_reset",
    };
    const requiredPermission = permissionByRoute[route.id];
    if (
      config.multiUser
      && requiredPermission
      && !_principal.permissions.includes(requiredPermission)
    ) {
      sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
      return;
    }

    switch (route.id) {
      case "outbox-blockers":
      case "outbox-blocker": {
        if (!outboxStore) throw new OutboxError("outbox-durability-unavailable", 503);
        if (req.headers["x-console-expected-principal"] !== _principal.id) throw new OutboxError("outbox-principal-changed", 409);
        if (method !== "GET" && !csrfExempt(req)) return forbidCrossOrigin(res);
        const body = method !== "GET" ? objectProp(await readJsonBody(req).catch(() => undefined)) : undefined;
        const incarnation = method === "GET" ? url.searchParams.get("expected_session_incarnation") : body?.expected_session_incarnation;
        if (!isPromptIncarnation(incarnation) || (method === "GET" && (url.searchParams.getAll("expected_session_incarnation").length !== 1
          || [...url.searchParams.keys()].some(key => key !== "expected_session_incarnation")))
          || (method !== "GET" && (!body || Object.keys(body).some(key => !["expected_session_incarnation", "base_revision"].includes(key))
            || !Number.isSafeInteger(body.base_revision) || Number(body.base_revision) < 1))) throw new OutboxError("outbox-invalid-request", 400);
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async machine => {
          const target: OutboxTarget = { principalId: _principal.id, machine: machine.name, sessionId, incarnation };
          assertRequestAuthorized();
          if (!outboxAccess(target, "dispatch")) throw new OutboxError("outbox-authorization-changed", 403);
          const ownsSession = !config.multiUser || Boolean(accessStore?.ownsSession(_principal.id, machine.name, sessionId, incarnation));
          const canReleaseForeign = ownsSession || isRootPrincipal(_principal);
          if (method === "GET") {
            const blockers = outboxStore.queueBlockers(target).map(blocker => ({ id: blocker.id, kind: blocker.kind, since: blocker.since,
              revision: blocker.item.revision, own: blocker.target.principalId === _principal.id,
              can_release: canReleaseForeign || blocker.target.principalId === _principal.id }));
            const retirements = outboxStore.queueRetirements(target, ownsSession);
            sendJson(res, 200, { ok: true, data: { blockers, retirements } }); return;
          }
          const blockerId = routeParam(route, "blocker");
          if (!/^[a-f0-9]{64}$/.test(blockerId)) throw new OutboxError("outbox-invalid-request", 400);
          if (method === "DELETE") {
            outboxStore.retireAttempt(target, blockerId, Number(body!.base_revision), ownsSession);
            void outboxDispatcher?.tick();
            sendJson(res, 200, { ok: true, data: { retired: true } }); return;
          }
          outboxStore.releaseBlocker(target, blockerId, Number(body!.base_revision), canReleaseForeign);
          void outboxDispatcher?.tick();
          sendJson(res, 200, { ok: true, data: { released: true } });
        });
        return;
      }
      case "outbox":
      case "outbox-transfer":
      case "outbox-item": {
        if (method !== "GET" && !csrfExempt(req)) return forbidCrossOrigin(res);
        if (!outboxStore) throw new OutboxError("outbox-durability-unavailable", 503);
        // This is a client identity assertion, never an authorization source.
        // Another tab can replace the shared cookie without updating this tab.
        if (req.headers["x-console-expected-principal"] !== _principal.id) {
          throw new OutboxError("outbox-principal-changed", 409);
        }
        const raw = method === "GET" ? undefined : await readJsonBody(req, route.id === "outbox-transfer"
          ? SHARED_OUTBOX_MAX_ITEMS * (2 * SHARED_OUTBOX_MAX_TEXT_BYTES + 512) : undefined).catch(() => undefined);
        const admission = method === "PUT" ? normalizeOutboxAdmission(raw) : null;
        const transfer = route.id === "outbox-transfer" ? normalizeOutboxTransfer(raw) : null;
        const action = method === "PATCH" && route.id === "outbox-item"
          ? normalizeRefusedOutboxAction(raw) ?? normalizeUnconfirmedResendAction(raw) : null;
        // Both resends admit new work, so they pass the same fences. Discard sends nothing.
        const isResend = action !== null && action.operation !== "discard_refused";
        const queueAction = method === "PATCH" && route.id === "outbox-item" ? normalizeQueueOutboxAction(raw) : null;
        const retire = method === "PATCH" && route.id === "outbox-item" ? normalizeSubmittedOutboxAction(raw) : null;
        if (method === "PATCH" && !action && !queueAction && !retire) throw new OutboxError("outbox-invalid-request", 400);
        const incarnation = method === "GET" ? url.searchParams.get("expected_session_incarnation")
          : (admission ?? transfer ?? action ?? queueAction ?? retire)?.expected_session_incarnation;
        if (!isPromptIncarnation(incarnation)
          || (method === "GET" && (url.searchParams.getAll("expected_session_incarnation").length !== 1
            || [...url.searchParams.keys()].some(key => key !== "expected_session_incarnation")))
          || (method === "PUT" && !admission) || (route.id === "outbox-transfer" && !transfer)) {
          throw new OutboxError("outbox-invalid-request", 400);
        }
        const sessionId = routeParam(route, "id");
        const intent = route.id === "outbox-item" ? routeParam(route, "intent") : null;
        if (intent !== null && !isPromptRequestId(intent)) throw new OutboxError("outbox-invalid-request", 400);
        await withMachine(res, routeParam(route, "machine"), async machine => {
          const target: OutboxTarget = { principalId: _principal.id, machine: machine.name, sessionId, incarnation };
          if (interactive) {
            if ((admission && isShellReply(admission.text)) || (method === "PATCH" && queueAction?.operation !== "cancel")
              || !outboxAccess(target, "dispatch")) throw new OutboxError("outbox-authorization-changed", 403);
            const item = intent ? outboxStore.get(target, intent) : undefined;
            if (admission && item && item.text !== admission.text) {
              throw new OutboxError("outbox-intent-conflict", 409);
            }
            if (!admission) {
              if (intent && !item) throw new OutboxError("outbox-intent-not-found", 404);
              if (queueAction && item?.revision !== queueAction.base_revision) throw new OutboxError("outbox-revision-conflict", 409);
              const live = await aggregateSessions([machine]);
              assertRequestAuthorized();
              if (!live.sessions.some(row => row.id === sessionId && row.session_incarnation === incarnation)
                || !outboxAccess(target, "dispatch")) throw new OutboxError("outbox-session-changed", 409);
            }
          }
          if (method === "GET") {
            if (intent) {
              const item = outboxStore.get(target, intent);
              if (!item) throw new OutboxError("outbox-intent-not-found", 404);
              sendJson(res, 200, { ok: true, data: { item } });
            } else {
              sendJson(res, 200, { ok: true, data: outboxStore.queueSnapshot(target, interactive) });
            }
            return;
          }
          let observedCreatedAt: string | undefined;
          if (admission || transfer || isResend) {
            const fence = outboxStore.lifecycle(machine.name, sessionId);
            const observed = await aggregateSessions([machine]);
            assertRequestAuthorized();
            if (!observed.machines.some(m => m.ok)) throw new OutboxError("outbox-target-unavailable", 503);
            const session = observed.sessions.find(s => s.id === sessionId);
            if (!session || session.session_incarnation !== incarnation) throw new OutboxError("outbox-session-changed", 409);
            const provider = (session.provider_resume as { provider?: unknown } | undefined)?.provider ?? session.agent;
            if (!isOutboxProvider(provider)) {
              throw new OutboxError("outbox-provider-unsupported", 409);
            }
            observedCreatedAt = asString(session.created_at) ?? undefined;
            if (!outboxAccess(target, "dispatch", observedCreatedAt)) throw new OutboxError("outbox-authorization-changed", 403);
            if (fence && session.status === "running") outboxStore.releaseObsoleteLifecycle(fence, incarnation);
          }
          if (transfer) {
            assertRequestAuthorized();
            const allowed = outboxAccess(target, "dispatch");
            if (!allowed) throw new OutboxError("outbox-authorization-changed", 403);
            outboxStore.transfer(target, transfer.items, outboxCredentialGeneration(allowed.principal, allowed.machine),
              devicePrincipals.get(_principal)?.id ?? null);
            void outboxDispatcher?.tick();
            sendJson(res, 200, { ok: true, data: { transferred: transfer.items.length } }); return;
          }
          if (queueAction && intent) {
            assertRequestAuthorized();
            if (!outboxAccess(target, "dispatch")) throw new OutboxError("outbox-authorization-changed", 403);
            const revision = queueAction.base_revision;
            let item;
            switch (queueAction.operation) {
              case "hold": item = outboxStore.holdQueueItem(target, intent, revision, queueAction.hold); break;
              case "release_hold": item = outboxStore.releaseQueueHold(target, intent, revision, queueAction.hold); break;
              case "edit": item = outboxStore.editQueueItem(target, intent, revision, queueAction.hold, queueAction.text); break;
              case "cancel": item = outboxStore.cancelQueueItem(target, intent, revision, queueAction.hold); break;
              case "move_before":
                outboxStore.reorderQueueItem(target, intent, revision, queueAction.queue_revision, queueAction.before_id);
                item = outboxStore.get(target, intent); break;
            }
            void outboxDispatcher?.tick();
            sendJson(res, 200, { ok: true, data: { item } }); return;
          }
          if (retire && intent) {
            // Sends nothing: it only retires the caller's own unproven submitted reply.
            assertRequestAuthorized();
            if (!outboxAccess(target, "dispatch")) throw new OutboxError("outbox-authorization-changed", 403);
            const item = outboxStore.retireSubmitted(target, intent, retire.base_revision);
            sendJson(res, 200, { ok: true, data: { item } }); return;
          }
          if (action && intent) {
            assertRequestAuthorized();
            // Route authorization and the principal-scoped target already fence
            // discard. It sends nothing and may retire an earlier incarnation.
            let allowed = isResend ? outboxAccess(target, "dispatch") : null;
            if (isResend && !allowed) throw new OutboxError("outbox-authorization-changed", 403);
            if (isResend) {
              // A resent scoped intent is unattempted work: resolve the owning
              // extension's opt-in scope before requeuing it. A lost scope refuses without
              // dispatching or requeuing; a core-admitted intent has no grant and is unchanged.
              const grant = outboxStore.extensionGrantFor(target, intent);
              if (grant) {
                if (!await submissionScopeActive(target, grant, target.principalId))
                  throw new OutboxError("outbox-authorization-changed", 403);
                // The scope await is an asynchronous boundary: re-verify the request credential,
                // the dispatch fence, the credential generation and the saved route grant before
                // the durable requeue, as every other await in this path does. The saved-grant
                // recheck validates the persisted route permission and session ownership, not
                // only the dynamic scope, so a requeue cannot ride a stale route grant.
                assertRequestAuthorized();
                const rechecked = outboxAccess(target, "dispatch");
                const previous = allowed ? outboxCredentialGeneration(allowed.principal, allowed.machine) : undefined;
                if (!rechecked || outboxCredentialGeneration(rechecked.principal, rechecked.machine) !== previous
                  || !extensionGrantActive(target, grant, rechecked.principal))
                  throw new OutboxError("outbox-authorization-changed", 403);
                allowed = rechecked;
              }
            }
            const generation = allowed ? outboxCredentialGeneration(allowed.principal, allowed.machine) : undefined;
            const deviceId = devicePrincipals.get(_principal)?.id ?? null;
            const item = action.operation === "resend_unconfirmed"
              ? outboxStore.resendUnconfirmed(target, intent, action, generation, deviceId)
              : outboxStore.actOnRefused(target, intent, action, generation, deviceId);
            if (isResend) void outboxDispatcher?.tick();
            sendJson(res, 200, { ok: true, data: { item } }); return;
          }
          if (admission && intent) {
            assertRequestAuthorized();
            const allowed = outboxAccess(target, "dispatch", observedCreatedAt);
            if (!allowed) throw new OutboxError("outbox-authorization-changed", 403);
            const result = outboxStore.admit(target, intent, admission.text, outboxCredentialGeneration(allowed.principal, allowed.machine),
              devicePrincipals.get(_principal)?.id ?? null);
            void outboxDispatcher?.tick();
            sendJson(res, result.created ? 201 : 200, { ok: true, data: { item: result.item } }); return;
          }
        });
        return;
      }
      case "shell":
      case "shell-ticket": {
        if (method !== "GET" && !csrfExempt(req)) return forbidCrossOrigin(res);
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const owner = _principal.id;
          const daemonPath = `/shells/${encodeURIComponent(owner)}`;
          let body: unknown;
          if (method !== "GET") {
            body = await readJsonBody(req).catch(() => undefined);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || (method === "DELETE"
                ? Object.keys(body).length !== 1 || typeof (body as { incarnation?: unknown }).incarnation !== "string"
                : Object.keys(body).length !== 0)) {
              sendJson(res, 422, { ok: false, error: { message: "invalid shell request" } });
              return;
            }
          }
          if (route.id === "shell-ticket") {
            const incarnation = routeParam(route, "incarnation");
            const result = await daemonFetch(machine, daemonPath);
            const shell = normalizeEmergencyShell((result.body as { data?: { shell?: unknown } })?.data?.shell);
            if (!daemonSucceeded(result) || !shell || shell.owner !== owner || shell.incarnation !== incarnation) {
              sendJson(res, 409, { ok: false, error: { message: "Shell runtime changed or is unavailable" } });
              return;
            }
            const ticket = wsTickets.create(machine.name, `shell:${incarnation}`, 30_000,
              { principalId: owner, incarnation,
                ...(_principal.managedCredential ? { credentialFingerprint: _principal.token } : {}),
                ...(revocableCredential(_principal) ? { isAuthorized: () => credentialStillActive(_principal) } : {}) });
            sendJson(res, 200, { ok: true, data: { ticket, expiresInMs: 30_000 } });
            return;
          }
          const result = await daemonFetch(machine, daemonPath, {
            method, ...(method !== "GET" ? { body } : {}), debug: daemonDebug(requestId),
          });
          if (!daemonSucceeded(result)) { forwardDaemon(res, result); return; }
          const shell = normalizeEmergencyShell((result.body as { data?: { shell?: unknown } })?.data?.shell);
          if (!shell || shell.owner !== owner) {
            sendJson(res, 502, { ok: false, error: { message: "Invalid shell response" } });
            return;
          }
          sendJson(res, 200, { ok: true, data: { shell } });
        });
        return;
      }

      case "debug":
        sendJson(res, 200, {
          ok: true,
          data: {
            events: debugEvents.snapshot(),
            generated_at: new Date().toISOString(),
            max_events: debugEvents.maxEvents,
            max_signal_events: debugEvents.maxSignalEvents,
          },
        });
        return;

      case "server-version":
        sendJson(res, 200, { ...(config.serverVersion ? { version: config.serverVersion } : {}), ...(config.serverBuild ? { build: config.serverBuild } : {}) });
        return;

      case "machines":
        sendJson(res, 200, {
          ok: true,
          data: {
            machines: config.machines
              .filter((machine) => !config.multiUser || principalCanReadMachine(_principal, machine.name))
              .map((machine) => ({ name: machine.name })),
          },
        });
        return;

      case "machine-preferences": {
        if (!machinePreferences) { sendJson(res, 503, { ok: false, error: { message: "durable machine preferences are not configured" } }); return; }
        const permitted = config.machines.filter(machine => !config.multiUser || principalCanAccessMachine(_principal, machine.name));
        sendJson(res, 200, { ok: true, data: { machines: machinePreferences.snapshot(_principal.id, permitted) } });
        return;
      }
      case "machine-preference": {
        // The native apps send their token with the app-shell Origin (#1003).
        if (!sameOriginOrNativeApp(req, res, tokenPrincipal(req) !== undefined)) return;
        if (!machinePreferences) { sendJson(res, 503, { ok: false, error: { message: "durable machine preferences are not configured" } }); return; }
        const name = routeParam(route, "machine");
        const machine = config.machines.find(candidate => candidate.name === name);
        if (!machine || (config.multiUser && !principalCanAccessMachine(_principal, name))) {
          sendJson(res, 403, { ok: false, error: { message: "machine is not granted" } }); return;
        }
        const body = objectProp(await readJsonBody(req).catch(() => undefined));
        if (!body || Object.keys(body).some(key => !["enabled", "reason", "initialize_only"].includes(key))
          || ("initialize_only" in body && body.initialize_only !== true)
          || typeof body.enabled !== "boolean" || !validPreferenceReason(body.reason)) {
          sendJson(res, 400, { ok: false, error: { message: "enabled and a non-empty reason are required" } }); return;
        }
        // Initialization fills in a value the account never chose, so it must not
        // hide a host. Installed apps can still send this from their old import (#1307).
        if (body.initialize_only === true && !body.enabled) {
          sendJson(res, 400, { ok: false, error: { message: "initialize_only cannot disable a host" } }); return;
        }
        try {
          assertRequestAuthorized();
          machinePreferences.write(_principal.id, name, body.enabled, body.reason, `principal:${_principal.id}`, body.initialize_only === true);
        } catch (error) {
          if (!(error instanceof MachinePreferenceInitializedError)) throw error;
          sendJson(res, 409, { ok: false, error: { message: "machine preference is already initialized" } }); return;
        }
        sendJson(res, 200, { ok: true, data: { machine: machinePreferences.snapshot(_principal.id, [machine])[0] } });
        return;
      }

      case "runtime-health": {
        const machineName = routeParam(route, "machine");
        await withMachine(res, machineName, async (machine) => {
          const result = await daemonFetch(machine, "/healthz", { timeoutMs: 5_000, debug: daemonDebug(requestId) });
          const runtime = result.status === 200 ? projectRuntimeHealth(result.body) : null;
          if (!runtime) {
            sendJson(res, 502, { ok: false, error: { message: "machine runtime health unavailable" } });
            return;
          }
          sendJson(res, 200, { ok: true, data: { machine: machineName, runtime } });
        });
        return;
      }

      case "speech-providers":
        sendJson(res, 200, {
          ok: true,
          data: {
            providers: config.speechProviders
              .filter((provider) => canAccessSpeechProvider(provider, _principal))
              .map((provider) => ({
                id: provider.id,
                label: provider.label,
                max_duration_seconds: MAX_SPEECH_DURATION_SECONDS,
                max_bytes: MAX_SPEECH_BYTES,
                ...(provider.synthesis && !config.openAccess ? {
                  synthesis: {
                    ...SPEECH_SYNTHESIS_CAPABILITIES,
                    voices: provider.synthesis.voices,
                    default_voice: provider.synthesis.default_voice,
                  },
                } : {}),
              })),
          },
        });
        return;

      case "speech-engines": {
        const provider = config.speechProviders.find((candidate) => candidate.id === routeParam(route, "provider"));
        if (!provider || !canAccessSpeechProvider(provider, _principal)) {
          sendJson(res, 404, { ok: false, error: { message: "speech provider not found" } });
          return;
        }
        try {
          const engines = await listSpeechEngines(provider);
          if (engines) sendJson(res, 200, { ok: true, data: engines });
          else sendJson(res, 404, { ok: false, error: { message: "speech engines are not offered" } });
        } catch (error) {
          if (!(error instanceof SpeechRequestError)) throw error;
          sendJson(res, error.status, { ok: false, error: { message: error.message } });
        }
        return;
      }

      case "speech-transcription": {
        const startedAt = performance.now();
        const provider = config.speechProviders.find((candidate) => candidate.id === routeParam(route, "provider"));
        if (!csrfExempt(req)) {
          logSpeechTranscription({
            provider: provider && canAccessSpeechProvider(provider, _principal) ? provider.id : "unknown",
            status: 403, code: "cross-origin-forbidden", audioBytes: null, latencyMs: performance.now() - startedAt,
          });
          return forbidCrossOrigin(res);
        }
        if (!provider || !canAccessSpeechProvider(provider, _principal)) {
          logSpeechTranscription({ provider: "unknown", status: 404, code: "speech-provider-not-found", audioBytes: null, latencyMs: performance.now() - startedAt });
          sendJson(res, 404, { ok: false, error: { message: "speech provider not found" } });
          return;
        }
        const disconnect = new AbortController();
        const abortOnClose = () => {
          if (!res.writableEnded) disconnect.abort();
        };
        res.once("close", abortOnClose);
        let audioBytes: number | null = null;
        try {
          armRequestDeadline(req, res, speechTranscriptionUploadTimeoutMs);
          const engine = readSpeechEngine(req);
          const { audio, contentType } = await readSpeechAudio(req);
          audioBytes = audio.length;
          armRequestDeadline(req, res, 125_000);
          assertRequestAuthorized();
          const result = await transcribeSpeech(provider, audio, contentType, engine, disconnect.signal);
          logSpeechTranscription({ provider: provider.id, status: 200, code: null, audioBytes, latencyMs: performance.now() - startedAt });
          if (!res.destroyed) sendJson(res, 200, { ok: true, data: { ...result, provider: provider.id } });
        } catch (error) {
          // The deadline answers 408 itself; log the status actually sent.
          if (res.headersSent) {
            logSpeechTranscription({ provider: provider.id, status: 408, code: "request-timed-out", audioBytes, latencyMs: performance.now() - startedAt });
            return;
          }
          if (error instanceof SpeechRequestError) {
            logSpeechTranscription({
              provider: provider.id, status: error.status,
              code: disconnect.signal.aborted ? "client-disconnected" : error.code,
              audioBytes: error.receivedBytes ?? audioBytes, latencyMs: performance.now() - startedAt,
            });
            if (!res.destroyed) sendJson(res, error.status, { ok: false, error: { message: error.message } });
          } else if (error instanceof RequestAuthorizationError) {
            logSpeechTranscription({ provider: provider.id, status: 401, code: "unauthorized", audioBytes, latencyMs: performance.now() - startedAt });
            throw error;
          } else {
            // Fixed code only: the error text never reaches the log.
            logSpeechTranscription({ provider: provider.id, status: 500, code: "internal-error", audioBytes, latencyMs: performance.now() - startedAt });
            throw error;
          }
        } finally {
          res.off("close", abortOnClose);
        }
        return;
      }

      case "speech-synthesis": {
        if (config.openAccess) {
          sendJson(res, 401, { ok: false, error: { message: "unauthorized" } });
          return;
        }
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const provider = config.speechProviders.find((candidate) => candidate.id === routeParam(route, "provider"));
        const startedAt = performance.now();
        let textLength: number | null = null;
        try {
          if (!provider || !canAccessSpeechProvider(provider, _principal)) {
            throw new SpeechSynthesisError("speech-provider-not-found");
          }
          if (!provider.synthesis) throw new SpeechSynthesisError("synthesis-not-offered");
          armRequestDeadline(req, res, 15_000);
          const input = await readSpeechSynthesis(req, provider.synthesis);
          textLength = input.text.length;
          assertRequestAuthorized();
          armRequestDeadline(req, res, 35_000);
          const disconnect = new AbortController();
          res.once("close", () => {
            if (!res.writableEnded) disconnect.abort();
          });
          const audio = await synthesizeSpeech(provider, input, disconnect.signal);
          logSpeechSynthesis({
            provider: provider.id, status: 200, code: null, textLength,
            audioSeconds: synthesisAudioSeconds(audio), latencyMs: performance.now() - startedAt,
          });
          if (res.destroyed) return;
          res.writeHead(200, {
            "content-type": SPEECH_SYNTHESIS_CONTENT_TYPE,
            "content-length": audio.length,
            "cache-control": "no-store",
          });
          res.end(audio);
        } catch (error) {
          if (!(error instanceof SpeechSynthesisError)) throw error;
          logSpeechSynthesis({
            provider: provider?.id ?? "unknown", status: error.status, code: error.code, textLength,
            audioSeconds: null, latencyMs: performance.now() - startedAt,
          });
          if (!res.destroyed && !res.writableEnded) {
            if (error.status === 413 && !req.complete) res.setHeader("connection", "close");
            // Forward only a Retry-After the upstream provider actually sent.
            if (error.retryAfterSeconds !== null) res.setHeader("retry-after", String(error.retryAfterSeconds));
            sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
          }
        }
        return;
      }

      case "workdirs": {
        const machineName = routeParam(route, "machine");
        await withMachine(res, machineName, async (machine) => {
          const qs = new URLSearchParams();
          const q = url.searchParams.get("q");
          const limit = url.searchParams.get("limit");
          const gitOnly = url.searchParams.get("git_only");
          const excludeWorktrees = url.searchParams.get("exclude_worktrees");
          if (q !== null) qs.set("q", q);
          if (limit !== null) qs.set("limit", limit);
          if (gitOnly !== null) qs.set("git_only", gitOnly);
          if (excludeWorktrees !== null) qs.set("exclude_worktrees", excludeWorktrees);
          const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
          forwardDaemon(res, await daemonFetch(machine, `/workdirs${suffix}`, { debug: daemonDebug(requestId) }));
        });
        return;
      }

      case "repo-url": {
        const cwd = url.searchParams.get("cwd")?.trim();
        if (!cwd) {
          sendJson(res, 400, { ok: false, error: { message: "missing cwd query parameter" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const qs = new URLSearchParams();
          qs.set("cwd", cwd);
          forwardDaemon(
            res,
            await daemonFetch(machine, `/repos/remote-url?${qs.toString()}`, { debug: daemonDebug(requestId) }),
          );
        });
        return;
      }

      case "accounts": {
        const provider = routeParam(route, "provider");
        if (!isAccountProvider(provider)) {
          sendJson(res, 404, { ok: false, error: { message: "not found" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          forwardAccountsDaemon(
            res,
            await daemonFetch(machine, `/${provider}/accounts`, { debug: daemonDebug(requestId) }),
            provider,
          );
        });
        return;
      }

      case "sessions": {
        // Optional `?machines=` allowlist keeps excluded hosts out of this
        // aggregate read (absent param = all permitted machines).
        const permitted = config.multiUser
          ? config.machines.filter((machine) => principalCanReadMachine(_principal, machine.name))
          : config.machines;
        const only = selectMachines(permitted, url.searchParams.get("machines"));
        const readableMachines = sessionMachinesForReader(_principal, only);
        const aggregate = typeof req.headers[SESSION_LIST_REVISION_HEADER] === "string"
          ? await observeSessions(_principal, readableMachines)
          : await aggregateSessions(readableMachines, machineHealth, daemonDebug(requestId));
        const snapshots = new Map(readableMachines.filter(machine =>
          aggregate.machines.some(status => status.name === machine.name && status.ok)
          && aggregate.sessions.some(session => session.machine === machine.name && typeof session.created_at === "string"))
          .map(machine => [machine.name, refreshSavedDraftBoard(machine)]));
        // A global reader already sees every full row, so list-only access has nothing to add for it.
        const listOnly = principalHasGlobalRead(_principal) ? undefined : new Set<string>();
        const decorated = decoratedSessionsForReader(_principal, aggregate.sessions, readAccessFor(_principal, listOnly), listOnly);
        const { metadata } = decorated;
        const sessions = decorated.sessions.map(session => {
          if (typeof session.machine !== "string" || typeof session.id !== "string" || typeof session.created_at !== "string"
            || listOnly?.has(sessionRowKey(session))) return session;
          const event = snapshots.get(session.machine)?.get(JSON.stringify([session.id, session.created_at]));
          return event ? { ...session, stale_draft: event } : session;
        });
        const data = {
          ...metadata,
          ...aggregate,
          sessions,
          capabilities: {
            // Extension flags first, so a core flag of the same name wins.
            ...extensions.sessionCapabilities({
              principal: { id: _principal.id, permissions: _principal.permissions },
              can: (permission) => !_principal.managedCredential
                && (!config.multiUser || (_principal.permissions as readonly string[]).includes(permission)),
            }),
            auto_resume_control: true,
            profile_resume_import: true,
            managed_resume_command: true,
            resume_blocked_reason: true,
            last_prompt: true,
            last_message: true,
            history: true,
            extension_first_reply: Boolean(outboxStore && !config.openAccess && !_principal.managedCredential),
            archive: true,
            ...(board ? { session_board: true } : {}),
          },
        };
        const knownRevision = req.headers[SESSION_LIST_REVISION_HEADER];
        if (typeof knownRevision !== "string") {
          sendJson(res, 200, { ok: true, data });
          return;
        }
        const revision = resourceFingerprint({ ...data,
          machines: aggregate.machines.map(machine => ({ ...machine, observed_at: undefined })),
          sessions: sessions.map(session => ({ ...session, activity_observed_at: undefined })),
        });
        // A poll can re-anchor the daemon clock without retransmitting any
        // session rows. The revision covers the full authorized projection.
        const response = knownRevision === revision ? { machines: aggregate.machines } : data;
        res.setHeader(SESSION_LIST_REVISION_HEADER, revision);
        sendJson(res, 200, { ok: true, data: response });
        return;
      }

      case "board": {
        // Principal-scoped like the session list: the caller's machines and
        // its own sessions only (board/routes.ts).
        if (!board) {
          sendJson(res, 404, { ok: false, error: { code: "board-disabled", message: "the session board is not enabled" } });
          return;
        }
        try {
          sendJson(res, 200, { ok: true, data: { board: decorateBoard(_principal, boardViewForRequest(board, config, accessStore, config.multiUser ? _principal : null, url.searchParams, [], true, machinePreferences?.disabled(_principal.id) ?? new Set(), viewerAccessFor(_principal))) } });
        } catch (error) {
          if (!(error instanceof BoardQueryError)) throw error;
          sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
        }
        return;
      }

      case "history-sessions": {
        const machineName = url.searchParams.get("machine")?.trim();
        if (!machineName) {
          sendJson(res, 400, { ok: false, error: { message: "machine is required" } });
          return;
        }
        await withReadMachine(res, machineName, async (machine) => {
          const qs = new URLSearchParams();
          for (const key of ["q", "provider", "cursor", "limit"] as const) {
            const value = url.searchParams.get(key);
            if (value !== null) qs.set(key, value);
          }
          // A search matches inside every conversation, so a history grant may only look up its own
          // provider session. A reader with another way in keeps its search without the granted rows.
          const q = qs.get("q");
          const textGrants = config.multiUser ? historyTextGrants(_principal, machine.name) : [];
          const textReader = textGrants.length > 0 && !principalHasGlobalRead(_principal) && !viewerAccessFor(_principal);
          if (textReader && q !== null && !textGrants.some(grant => grant.providerSessionId === q)) {
            sendJson(res, 400, { ok: false, error: { code: "history-search-not-granted", message: "history search is limited to a granted provider session" } });
            return;
          }
          const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
          const history = await daemonFetch(machine, `/history/sessions${suffix}`, {
            timeoutMs: HISTORY_DAEMON_TIMEOUT_MS,
            debug: daemonDebug(requestId),
          });
          const rows = config.multiUser ? retainedTreeRows(_principal) : [];
          const tree = new BoardTree(rows);
          const byIncarnation = new Map(rows.filter(row => row.machine === machine.name)
            .map(row => [JSON.stringify([row.session_id, row.session_incarnation]), row]));
          forwardHistorySessionsDaemon(
            res, history,
            config.multiUser
              ? (session) => {
                  const historyId = session.id;
                  const provider = session.provider;
                  const providerSessionId = session.provider_session_id;
                  if (
                    typeof historyId !== "string"
                    || typeof provider !== "string"
                    || typeof providerSessionId !== "string"
                    || !accessStore
                  ) return false;
                  if (accessStore.ownsHistory(_principal.id, machine.name, historyId)) return true;
                  // Claim before root's read-only access, so root still owns its own history (#936 F1).
                  // A global reader claims nothing on a machine outside its grant.
                  const claimant = principalCanAccessMachine(_principal, machine.name)
                    ? historyClaimant(_principal, machine.name, provider, providerSessionId) : undefined;
                  if (claimant === undefined) {
                    if (principalHasGlobalRead(_principal)) return true;
                    if (q !== null && q !== providerSessionId) return false;
                    const owner = historyTextGrants(_principal, machine.name)
                      .find(grant => grant.provider === provider && grant.providerSessionId === providerSessionId)?.ownerId;
                    // The claim stays with the session's owner. An entry another principal holds is left out.
                    if (owner === undefined || !accessStore.ownsProvider(owner, machine.name, provider, providerSessionId)
                      || (accessStore.historyGrant(machine.name, historyId)?.principalId ?? owner) !== owner) return false;
                    assertRequestAuthorized();
                    accessStore.claimHistory(owner, machine.name, historyId, provider, providerSessionId);
                    return "text";
                  }
                  assertRequestAuthorized();
                  accessStore.claimHistory(
                    claimant,
                    machine.name,
                    historyId,
                    provider,
                    providerSessionId,
                  );
                  return true;
                }
              : undefined,
            config.multiUser && accessStore
              ? (session) => {
                  const provider = session.provider;
                  const providerSessionId = session.provider_session_id;
                  if (typeof provider !== "string" || typeof providerSessionId !== "string") return undefined;
                  const claimant = historyClaimant(_principal, machine.name, provider, providerSessionId) ?? _principal.id;
                  const dispatchedBy = publicDispatchedBy(
                    accessStore.providerDispatcher(claimant, machine.name, provider, providerSessionId),
                  );
                  const liveSession = accessStore.providerSession(claimant, machine.name, provider, providerSessionId);
                  const row = liveSession && byIncarnation.get(JSON.stringify([liveSession.session_id, liveSession.incarnation]));
                  const marks = {
                    ...(dispatchedBy ? { dispatched_by: dispatchedBy } : {}),
                    ...(row && coordinatorTree(tree.chain(row))),
                  };
                  return Object.keys(marks).length > 0 ? marks : undefined;
                }
              : undefined,
            textReader,
          );
        });
        return;
      }

      case "remote-image": {
        const tokenAuthed = tokenPrincipal(req) !== undefined;
        if (!sameOriginOrNativeApp(req, res, tokenAuthed)) return;
        if (!tokenAuthed && req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin" && req.headers["sec-fetch-site"] !== "none") return forbidCrossOrigin(res);
        await withReadMachine(res, routeParam(route, "machine"), async (machine) => {
          await forwardHistoryImage(res, machine, routeParam(route, "id"), routeParam(route, "image"), async imageUrl => {
            const result = await remoteImage(_principal.id, imageUrl);
            if (!result.ok) { sendJson(res, result.reason === "busy" ? 429 : 422, { ok: false, error: { code: "remote-image-unavailable", reason: result.reason } }); return; }
            res.writeHead(200, { "content-type": result.contentType, "cache-control": "private, no-store" });
            res.end(result.bytes);
          });
        });
        return;
      }

      case "history-image": {
        await withReadMachine(res, routeParam(route, "machine"), (machine) =>
          forwardHistoryImage(res, machine, routeParam(route, "id"), routeParam(route, "image")));
        return;
      }

      case "history-audio": {
        await withReadMachine(res, routeParam(route, "machine"), (machine) =>
          forwardHistoryAudio(res, machine, routeParam(route, "id"), routeParam(route, "audio"),
            () => canReadOwnerHistory(_principal, machine.name, routeParam(route, "id"))));
        return;
      }

      case "history-messages": {
        const historyId = routeParam(route, "id");
        await withReadMachine(res, routeParam(route, "machine"), async (machine) => {
          if (config.multiUser && !canReadHistory(_principal, machine.name, historyId)) {
            // Only a history read grant reaches this point: the latest text, never an older page.
            if (url.searchParams.has("cursor") || (url.searchParams.get("direction") ?? "latest") !== "latest") {
              sendJson(res, 400, { ok: false, error: { message: "only the latest messages are available" } });
              return;
            }
            const result = await readConversationWindow(machine, historyId, new URLSearchParams({ direction: "latest" }), undefined, undefined, undefined, true);
            // The grant can end while the daemon reads.
            assertRequestAuthorized();
            if (!canReadHistoryText(_principal, machine.name, historyId)) {
              sendJson(res, 404, { ok: false, error: { message: "history session not found" } });
              return;
            }
            const data = result.status === 200 ? objectProp(objectProp(result.body)?.data) : undefined;
            if (!data) { forwardHistoryMessagesDaemon(res, result); return; }
            const limit = Number(url.searchParams.get("limit"));
            const messages = data.messages as unknown[];
            sendJson(res, 200, { ok: true, data: { messages: Number.isSafeInteger(limit) && limit > 0 ? messages.slice(-limit) : messages } });
            return;
          }
          const qs = new URLSearchParams({ parts: "v1" });
          for (const key of ["cursor", "limit", "direction"] as const) {
            const value = url.searchParams.get(key);
            if (value !== null) qs.set(key, value);
          }
          const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
          if (qs.get("direction") === "latest" || qs.get("direction") === "older") {
            const result = await readConversationWindow(machine, historyId, qs, undefined, historyIntentResolver(_principal, machine.name), () => canReadOwnerHistory(_principal, machine.name, historyId));
            if (result.status === 200 && objectProp(result.body)?.ok === true) sendJson(res, 200, canReadOwnerHistory(_principal, machine.name, historyId) ? result.body : stripOwnerHistoryFields(result.body));
            else forwardHistoryMessagesDaemon(res, result, historyIntentResolver(_principal, machine.name), canReadOwnerHistory(_principal, machine.name, historyId));
          } else {
            forwardHistoryMessagesDaemon(res, await daemonFetch(machine,
              `/history/sessions/${encodeURIComponent(historyId)}/messages${suffix}`,
              { timeoutMs: HISTORY_DAEMON_TIMEOUT_MS, debug: daemonDebug(requestId) }), historyIntentResolver(_principal, machine.name), canReadOwnerHistory(_principal, machine.name, historyId));
          }
        });
        return;
      }

      case "history-star": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const historyId = routeParam(route, "id");
        const starred = objectProp(await readJsonBody(req).catch(() => undefined))?.starred;
        if (typeof starred !== "boolean") {
          sendJson(res, 422, { ok: false, error: { message: "starred must be a boolean" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          forwardHistoryStarDaemon(
            res,
            await daemonFetch(machine, `/history/sessions/${encodeURIComponent(historyId)}/star`, {
              method: "POST",
              body: { starred },
              timeoutMs: HISTORY_DAEMON_TIMEOUT_MS,
              debug: daemonDebug(requestId),
            }),
          );
        });
        return;
      }

      case "history-resume": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const body = await readJsonBody(req).catch(() => Symbol("invalid-history-resume-body"));
        if (body !== undefined) {
          sendJson(res, 422, { ok: false, error: { message: "history resume body must be empty" } });
          return;
        }
        const historyId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const daemonResult = await daemonFetch(machine, `/history/sessions/${encodeURIComponent(historyId)}/resume`, {
            method: "POST",
            timeoutMs: HISTORY_DAEMON_TIMEOUT_MS,
            debug: daemonDebug(requestId),
          });
          if (config.multiUser && accessStore && daemonSucceeded(daemonResult)) {
            assertRequestAuthorized();
            // A viewer resumes through the owner's history; the new session stays with
            // the owner and descends from the selected session so the viewer keeps it.
            const actor = historyActor(_principal, machine.name, historyId) ?? _principal.id;
            const grant = actor === _principal.id ? undefined : accessStore.historyGrant(machine.name, historyId);
            const source = grant && viewerHistoryOwner(_principal, machine.name, grant.provider, grant.providerSessionId)?.sessionId;
            if (!claimCreatedDaemonSession(accessStore, actor, machine.name, daemonResult, undefined, undefined,
              source ? { launcher: { machine: machine.name, sessionId: source } } : undefined)) {
              sendJson(res, 502, { ok: false, error: { message: "history resume did not confirm an owned session" } });
              return;
            }
          }
          forwardHistoryResumeDaemon(
            res,
            daemonResult,
          );
        });
        return;
      }

      case "resource-events": {
        const permitted = config.machines.filter((machine) => !config.multiUser || principalCanReadMachine(_principal, machine.name));
        const only = selectMachines(permitted, url.searchParams.get("machines"));
        const resources = [...new Set((url.searchParams.get("resources") ?? "").split(",").filter(Boolean))];
        if (_principal.managedCredential && resources.some(resource => resource !== "sessions")) {
          sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
          return;
        }
        let conversations: unknown;
        try { conversations = JSON.parse(url.searchParams.get("conversations") ?? "[]"); }
        catch { conversations = null; }
        if (resources.some((resource) => !["sessions", "layout"].includes(resource))
          || !Array.isArray(conversations) || conversations.length > 8) {
          sendJson(res, 400, { ok: false, error: { message: "invalid resource subscriptions" } });
          return;
        }
        // Conversations this stream may show only as granted text. Each one keeps that mode for its lifetime.
        const textOnly = new Set<ResourceSubscription>();
        const watchKey = (subscription: ResourceSubscription) =>
          JSON.stringify([_principal.id, subscription, ...(textOnly.has(subscription) ? ["text"] : [])]);
        const subscriptions: ResourceSubscription[] = resources.map((resource) => resource === "sessions"
          ? { resource: "sessions", machines: only.map((machine) => machine.name) }
          : { resource: "layout" });
        for (const row of conversations) {
          const item = objectProp(row);
          const known = typeof item?.machine === "string" && typeof item.id === "string" && item.id && item.id.length <= 256
            && permitted.some((machine) => machine.name === item.machine);
          const full = known && (!config.multiUser || canReadHistory(_principal, item.machine as string, item.id as string));
          if (!known || (!full && !canReadHistoryText(_principal, item.machine as string, item.id as string))) {
            sendJson(res, 404, { ok: false, error: { message: "history session not found" } });
            return;
          }
          const subscription: ResourceSubscription = { resource: "conversation", machine: item.machine as string, id: item.id as string };
          if (!full) textOnly.add(subscription);
          subscriptions.push(subscription);
        }
        if (!resourceWatches.hasCapacity(subscriptions.map(watchKey))) {
          sendJson(res, 503, { ok: false, error: { message: "resource watch capacity reached" } });
          return;
        }
        if (!trackEventResponse(res)) return;
        clearRequestDeadline(req);
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
          connection: "keep-alive", "x-accel-buffering": "no" });
        res.write(": agent-console.resources.v1\n\n");
        const dispose: Array<() => void> = [];
        const closed = new Promise<void>((resolve) => res.once("close", resolve));
        const canFollow = (subscription: ResourceSubscription) => subscription.resource !== "conversation" || !config.multiUser
          || (textOnly.has(subscription) ? canReadHistoryText : canReadHistory)(_principal, subscription.machine, subscription.id);
        const authorized = () => principalForRequest(req)?.id === _principal.id && subscriptions.every(canFollow);
        if (config.multiUser && conversations.length) {
          const recheck = setInterval(() => {
            let allowed = false;
            // A failed check ends the stream; thrown from a timer it would end the process.
            try { allowed = authorized(); } catch { /* treated as refused */ }
            if (!allowed) res.end();
          }, HISTORY_GRANT_RECHECK_MS);
          recheck.unref();
          dispose.push(() => clearInterval(recheck));
        }
        try {
          for (const subscription of subscriptions) {
            const resource = resourceKey(subscription);
            const key = watchKey(subscription);
            const textMode = textOnly.has(subscription);
            const load = async (signal: AbortSignal): Promise<unknown> => {
              if (subscription.resource === "sessions") {
                const aggregate = await observeSessions(_principal, sessionMachinesForReader(_principal, only));
                const sessions = displaySessionsForReader(_principal, aggregate.sessions);
                return { machines: aggregate.machines.map((machine) => ({ ...machine, observed_at: undefined })),
                  sessions: sessions.map((session) => ({ ...session, activity_observed_at: undefined })) };
              }
              if (subscription.resource === "layout") {
                if (config.multiUser && accessStore) return accessStore.readLayout(_principal.id);
                if (!config.layout) throw new Error("layout disabled");
                return fetchLayoutOrder(config.layout);
              }
              if (!canFollow(subscription)) throw new Error("history unavailable");
              const machine = byName.get(subscription.machine)!;
              const result = await readConversationWindow(machine, subscription.id, new URLSearchParams({ direction: "latest" }), signal, historyIntentResolver(_principal, machine.name), () => canReadOwnerHistory(_principal, machine.name, subscription.id), textMode);
              const data = result.status === 200 && objectProp(result.body)?.ok !== false ? objectProp(objectProp(result.body)?.data) : null;
              if (!data) throw new Error("conversation unavailable");
              return data;
            };
            let lastAvailable: boolean | undefined;
            let lastWriteAt = 0;
            let conversationBase: { revision: number; rows: readonly string[] } | undefined;
            dispose.push(resourceWatches.subscribe(key, load,
              subscription.resource === "conversation" ? 3000 : subscription.resource === "sessions" ? 4000 : 5000,
              (observation) => {
                if (res.destroyed || res.writableEnded) return;
                // Credentials and history grants can end while the shared source
                // read is pending. Authorize this response at delivery, never
                // bind the principal-scoped producer to one subscriber's cookie.
                if (!authorized()) { res.end(); return; }
                const now = performance.now();
                if (!observation.changed && observation.available === lastAvailable && now - lastWriteAt < 15_000) return;
                lastAvailable = observation.available;
                lastWriteAt = now;
                // Never let a slow subscriber stall another principal or build
                // an unbounded queue. Reconnect obtains a fresh observation.
                if (res.writableLength > 64 * 1024) { res.destroy(); return; }
                const type = !observation.available ? "unavailable" : observation.changed ? "changed" : "heartbeat";
                const event = { schema_version: "agent-console.resource-event.v1", type, resource, revision: observation.revision };
                const metadata = `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
                const snapshot = subscription.resource === "conversation" && observation.value
                  && !canReadOwnerHistory(_principal, subscription.machine, subscription.id)
                  ? normalizeConversationSnapshot(stripOwnerHistoryFields(observation.value)) : observation.value;
                let frame = metadata;
                if (snapshot) {
                  const rows = snapshot.messages.map(resourceFingerprint);
                  const previous = conversationBase;
                  let retained = 0;
                  if (previous && previous.revision < observation.revision) {
                    while (retained < rows.length && rows[retained] === previous.rows[retained]) retained += 1;
                  }
                  const payload = previous && retained > 0
                    ? { ...event, conversation: { ...snapshot, messages: snapshot.messages.slice(retained) },
                      conversation_delta: { base_revision: previous.revision, retained } }
                    : { ...event, conversation: snapshot };
                  const page = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
                  // A subscriber that missed a page may reconcile through HTTP.
                  // Only a page actually sent on this stream can seed a delta.
                  if (res.writableLength + Buffer.byteLength(page) <= 64 * 1024) {
                    frame = page;
                    conversationBase = { revision: observation.revision, rows };
                  }
                }
                if (frame === metadata && type !== "heartbeat") conversationBase = undefined;
                if (res.writableLength + Buffer.byteLength(frame) > 64 * 1024) { res.destroy(); return; }
                res.write(frame);
              }, subscription.resource === "conversation" && url.searchParams.get("conversation_snapshots") === "1",
              // A daemon without the history change stream answers 422 and the
              // watch keeps polling; the stream only wakes the same authorized read.
              subscription.resource === "conversation"
                ? (wake) => { void followHistoryChanges(byName.get(subscription.machine)!, subscription.id, wake).catch(() => {}); }
                : undefined));
          }
          await closed;
        } finally { for (const stop of dispose) stop(); }
        return;
      }

      case "activity-events": {
        if (!trackEventResponse(res)) return;
        clearRequestDeadline(req);
        const permitted = config.multiUser
          ? config.machines.filter((machine) => principalCanReadMachine(_principal, machine.name))
          : config.machines;
        // The test-only fixture host has no activity stream and is never contacted.
        const only = selectMachines(permitted, url.searchParams.get("machines")).filter(machine => machine.active !== false && !machine.fixtureOffline);
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.on("close", abort);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(": agent-console.activity-stream.v1\n\n");
        // The daemon stream may be unsupported. Keep the edge stream open in
        // polling mode instead of replaying its initial list on each idle timeout.
        const keepAlive = setInterval(() => {
          if (principalForRequest(req)?.id !== _principal.id) { res.end(); return; }
          if (res.writableNeedDrain) return;
          res.write(": keep-alive\n\n");
        }, 15_000);
        keepAlive.unref();
        const running = new Map<string, { controller: AbortController; promise: Promise<void> }>();
        const enabledForReader = (machine: MachineConfig) =>
          sessionMachinesForReader(_principal, [machine]).some(candidate => candidate.active !== false);
        const reconcile = () => {
          if (controller.signal.aborted) return;
          const enabled = new Set(sessionMachinesForReader(_principal, only)
            .filter(machine => machine.active !== false).map(machine => machine.name));
          for (const [name, stream] of running) if (!enabled.has(name)) {
            running.delete(name); stream.controller.abort();
          }
          for (const machine of only) {
            if (!enabled.has(machine.name) || running.has(machine.name) || controller.signal.aborted) continue;
            const stream = { controller: new AbortController(), promise: Promise.resolve() };
            running.set(machine.name, stream);
            const disconnect = () => {
              if (stream.controller.signal.aborted) return;
              controller.abort(); if (!res.writableEnded) res.end();
            };
            stream.promise = activityStreams.stream([machine], {
              onDisconnect: disconnect,
              initialEvent: async () => {
                // Recheck immediately before the source read; a preference can
                // change while this subscriber's initial projection is pending.
                const aggregate = await aggregateSessions(sessionMachinesForReader(_principal, [machine]),
                  machineHealth, daemonDebug(requestId), stream.controller.signal);
                const sessions = config.multiUser ? visibleSessions(_principal, aggregate.sessions, accessStore, viewerAccessFor(_principal), principalHasGlobalRead(_principal)) : aggregate.sessions;
                return { schema_version: "agent-session.activity-stream.event.v1", type: "snapshot",
                  stream_id: `edge-initial-${randomUUID()}`, sequence: 0, machine: machine.name,
                  observed_at: new Date().toISOString(), sessions: sessions.flatMap(session => typeof session.id !== "string" ? [] : [{
                    id: session.id, turn_state: normalizeActivityTurnState(session.turn_state),
                  }]) };
              },
              signal: stream.controller.signal,
              write: chunk => {
                // Delivery metadata bypasses filterEvent in the shared layer.
                // This guard also blocks queued frames immediately after disable.
                if (controller.signal.aborted || !enabledForReader(machine)) { stream.controller.abort(); return true; }
                return res.write(chunk);
              },
              waitForDrain: () => waitForDrainOrAbort(res, stream.controller.signal),
              filterEvent: async event => {
                if (!enabledForReader(machine)) { stream.controller.abort(); return event; }
                if (!config.multiUser || !accessStore || event.type === "heartbeat" || !event.sessions) return event;
                // Activity visibility is checked before this ownership read.
                // The helper also authorizes writes and terminals, so only this
                // read asks for the global-read scope.
                const currentOwned = await currentOwnedSessionIds(_principal, event.machine, requestId, principalHasGlobalRead(_principal));
                // The list proves current ownership, but its turn state can lag
                // behind the authoritative activity projection.
                return { ...event, sessions: event.sessions.filter(session => currentOwned.has(session.id)) };
              },
            }).catch(disconnect).finally(() => { if (running.get(machine.name) === stream) running.delete(machine.name); });
          }
        };
        // Owner-local CLI writes have no HTTP notification. A bounded local
        // preference read cancels/restarts only this reader's subscriptions;
        // other principals keep the reference-counted shared upstream producer.
        const preferenceTimer = machinePreferences ? setInterval(reconcile, 1000) : undefined;
        preferenceTimer?.unref();
        try {
          reconcile();
          if (!controller.signal.aborted) {
            await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
          }
        } finally {
          clearInterval(keepAlive);
          if (preferenceTimer) clearInterval(preferenceTimer);
          const pending = [...running.values()];
          for (const stream of pending) stream.controller.abort();
          await Promise.allSettled(pending.map(stream => stream.promise));
          res.off("close", abort);
          if (!res.destroyed && !res.writableEnded) res.end();
        }
        return;
      }

      case "usage": {
        const forceUsageRefresh = url.searchParams.get("refresh") === "1";
        await sendReachableData(res, config.usage, { providers: [] }, async (reader) => {
          const ctx = decorationContext(_principal);
          let selected: readonly UsageProvider[] = USAGE_PROVIDERS;
          for (const extension of extensions.extensions) {
            const requested = extension.usageProviders?.(ctx, forceUsageRefresh);
            if (requested) selected = selected.filter(provider => requested.includes(provider));
          }
          // nils-cli v1.47.4 omits Agy from an unfiltered /usage/v1 read.
          const filter = reader.path === "/usage/v1" || selected.length < USAGE_PROVIDERS.length;
          let pending = fetchUsage(reader, forceUsageRefresh, filter ? selected : undefined);
          for (const extension of extensions.extensions) {
            if (extension.decorateUsage) pending = extension.decorateUsage(ctx, pending, forceUsageRefresh);
          }
          const providers = (await pending).filter(entry => isUsageProvider(entry.provider));
          return {
            data: {
              providers: config.multiUser && !principalHasGlobalRead(_principal)
                ? scopeProviderHosts(providers, _principal.machines)
                : providers,
            },
          };
        });
        return;
      }

      case "codex-rate-limit-reset": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const body = objectProp(await readJsonBody(req).catch(() => undefined));
        const account = normalizeCodexResetAccount(body?.account);
        const idempotencyKey = normalizeCodexResetIdempotencyKey(body?.idempotency_key);
        if (
          !body
          || !account
          || !idempotencyKey
          || Object.keys(body).some((key) => key !== "account" && key !== "idempotency_key")
        ) {
          sendJson(res, 422, {
            ok: false,
            error: { message: "body must contain only a safe account and canonical idempotency_key UUID" },
          });
          return;
        }
        if (!config.codexReset) {
          sendJson(res, 503, { ok: false, error: { message: "Codex reset controller not configured" } });
          return;
        }
        try {
          assertRequestAuthorized();
          sendJson(res, 200, {
            ok: true,
            data: await resetCodexRateLimit(config.codexReset, account, idempotencyKey),
          });
        } catch (error) {
          sendJson(res, 502, {
            ok: false,
            error: { message: error instanceof Error ? error.message : "Codex reset controller unavailable" },
          });
        }
        return;
      }

      case "claude-limit-reset": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const request = normalizeClaudeResetRequest(await readJsonBody(req).catch(() => undefined));
        if (!request) {
          sendJson(res, 422, {
            ok: false,
            error: { message: "body must contain only a safe account, a reset program, and a canonical idempotency_key UUID" },
          });
          return;
        }
        if (!config.claudeReset) {
          sendJson(res, 503, { ok: false, error: { message: "Claude reset controller not configured" } });
          return;
        }
        try {
          assertRequestAuthorized();
          sendJson(res, 200, { ok: true, data: await resetClaudeLimit(config.claudeReset, request) });
        } catch (error) {
          sendJson(res, 502, {
            ok: false,
            error: { message: error instanceof Error ? error.message : "Claude reset controller unavailable" },
          });
        }
        return;
      }

      case "layout":
        {
        const configured = new Set(config.machines.map(machine => machine.name));
        const cleanOrder = (order: readonly string[]) => order.filter(key => configured.has(key.split("/", 1)[0]!));
        if (config.multiUser && accessStore) {
          if (method === "GET") {
            const current = accessStore.readLayout(_principal.id);
            const order = cleanOrder(current.order);
            const layout = order.length === current.order.length ? current : accessStore.writeLayout(_principal.id, order, current.revision);
            sendJson(res, 200, { ok: true, data: { order: layout.order, revision: layout.revision, reachable: true } });
            return;
          }
          if (!csrfExempt(req)) return forbidCrossOrigin(res);
          const body = objectProp(await readJsonBody(req).catch(() => undefined));
          const order = normalizeOrder(cleanOrder(Array.isArray(body?.order) ? body.order.filter((key): key is string => typeof key === "string") : []));
          const baseRevision = normalizeRevision(body?.base_revision);
          if (!Array.isArray(body?.order) || baseRevision === null) {
            sendJson(res, 422, { ok: false, error: { message: "layout body must include order and base_revision" } });
            return;
          }
          assertRequestAuthorized();
          const result = accessStore.writeLayout(_principal.id, order, baseRevision);
          sendJson(res, result.ok ? 200 : 409, {
            ok: result.ok,
            ...(!result.ok ? { error: { message: "layout revision conflict" } } : {}),
            data: { order: result.order, revision: result.revision, reachable: true },
          });
          return;
        }
        if (method === "GET") {
          await sendReachableData(res, config.layout, { order: [] }, async (reader) => {
            const layout = await fetchLayoutOrder(reader);
            const order = cleanOrder(layout.order);
            if (order.length !== layout.order.length && layout.revision !== null) {
              const result = await writeLayoutOrder(reader, { order, baseRevision: layout.revision });
              return { data: { order: result.order, revision: result.revision } };
            }
            return { data: { order: layout.order, revision: layout.revision } };
          });
          return;
        }
        if (method === "PUT") {
          if (!csrfExempt(req)) return forbidCrossOrigin(res);
          const body = await readJsonBody(req).catch(() => undefined);
          const rawBodyObject = objectProp(body);
          const rawOrder = Array.isArray(body)
            ? body
            : Array.isArray(rawBodyObject?.order)
              ? rawBodyObject.order
              : undefined;
          if (rawOrder === undefined) {
            sendJson(res, 422, { ok: false, error: { message: "layout body must be { order: string[] }" } });
            return;
          }
          const order = normalizeOrder(cleanOrder(rawOrder.filter((key): key is string => typeof key === "string")));
          if (normalizeOrder(rawOrder).length === 0 && rawOrder.length > 0) {
            sendJson(res, 422, { ok: false, error: { message: "layout order has no valid session keys" } });
            return;
          }
          const baseRevision = normalizeRevision(rawBodyObject?.base_revision);
          const reason = asString(rawBodyObject?.reason)?.slice(0, 64);
          await sendReachableData(res, config.layout, {}, async (reader) => {
            assertRequestAuthorized();
            const result = await writeLayoutOrder(reader, { order, baseRevision, reason });
            if (result.conflict) {
              return {
                status: 409,
                ok: false,
                error: { message: result.error ?? "layout revision conflict" },
                data: {
                  order: result.order,
                  revision: result.revision,
                  conflict: true,
                  error: result.error,
                },
              };
            }
            return { data: { order: result.order, revision: result.revision } };
          });
          return;
        }
        return;
        }

      case "discard-saved-draft": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const draftId = routeParam(route, "draft");
        if (!/^[a-zA-Z0-9_-]{1,256}$/.test(draftId)) {
          sendJson(res, 400, { ok: false, error: { code: "invalid-draft-id", message: "Invalid draft identifier." } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async machine => {
          const result = await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/drafts/${encodeURIComponent(draftId)}/discard`, { method: "POST", debug: daemonDebug(requestId) });
          const body = result.body as { ok?: boolean; data?: { machine?: unknown; discarded?: unknown; remaining?: unknown; stale_draft?: unknown } } | undefined;
          if (result.status === 200 && body?.ok === true && body.data?.machine === machine.name && body.data.discarded === draftId
            && Number.isSafeInteger(body.data.remaining) && Number(body.data.remaining) >= 0) {
            const stale = body.data.stale_draft === null ? null : normalizeSavedDraft(body.data.stale_draft, sessionId);
            if (stale !== undefined && (Number(body.data.remaining) === 0) === (stale === null)) {
              const old = savedDraftBoards.get(machine.name);
              if (old) {
                const records = new Map(old.records);
                for (const key of records.keys()) {
                  if ((JSON.parse(key) as string[])[0] === sessionId) {
                    if (stale) records.set(key, stale); else records.delete(key);
                  }
                }
                savedDraftBoards.set(machine.name, { nextRefresh: 0, inFlight: false, records });
              }
              sendJson(res, 200, { ok: true, data: { machine: machine.name, discarded: draftId, remaining: Number(body.data.remaining), stale_draft: stale } });
              return;
            }
          } else if (result.status !== 200) {
            const error = (result.body as { error?: { code?: unknown } } | undefined)?.error;
            const messages: Readonly<Record<string, string>> = {
              "draft-not-found": "Saved draft not found.",
              "invalid-draft-id": "Invalid draft identifier.",
              "session-not-found": "Session not found.",
              "draft-store-unavailable": "Saved drafts are unavailable.",
            };
            const code = typeof error?.code === "string" && Object.hasOwn(messages, error.code) ? error.code : undefined;
            sendJson(res, result.status, { ok: false, error: { ...(code ? { code } : {}), message: code ? messages[code] : "Could not discard saved draft." } });
            return;
          }
          sendJson(res, 502, { ok: false, error: { message: "Invalid discard response." } });
        });
        return;
      }

      case "saved-drafts":
      case "saved-draft": {
        const sessionId = routeParam(route, "id");
        const draftId = route.id === "saved-draft" ? routeParam(route, "draft") : undefined;
        await withMachine(res, routeParam(route, "machine"), async machine => {
          const path = `/sessions/${encodeURIComponent(sessionId)}/drafts${draftId ? `/${encodeURIComponent(draftId)}` : ""}`;
          if (!draftId) {
            forwardDaemon(res, await daemonFetch(machine, path, { debug: daemonDebug(requestId) }));
          } else {
            const result = await daemonFetchBytes(machine, path);
            res.writeHead(result.status, { "content-type": result.contentType, "cache-control": "no-store" });
            res.end(result.body);
          }
        });
        return;
      }

      case "glance": {
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const tail = url.searchParams.get("tail");
          const q = tail ? `?tail=${encodeURIComponent(tail)}` : "";
          forwardGlanceDaemon(
            res,
            await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/glance${q}`, {
              debug: daemonDebug(requestId),
            }),
          );
        });
        return;
      }

      case "buffer": {
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          forwardDaemon(
            res,
            await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/buffer`, {
              debug: daemonDebug(requestId),
            }),
          );
        });
        return;
      }

      case "attach-ticket": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const machineName = routeParam(route, "machine");
        const sessionId = routeParam(route, "id");
        await withMachine(res, machineName, async () => {
          const incarnation = config.multiUser
            ? rootSessionIncarnation ?? accessStore?.sessionIncarnation(actingOwnerOf(_principal, machineName, sessionId) ?? _principal.id, machineName, sessionId)
            : undefined;
          if (config.multiUser && !incarnation) {
            sendJson(res, 404, { ok: false, error: { message: "session not found" } });
            return;
          }
          const ticket = wsTickets.create(
            machineName,
            sessionId,
            30_000,
            { principalId: _principal.id, ...(incarnation ? { incarnation } : {}),
              ...(_principal.managedCredential ? { credentialFingerprint: _principal.token } : {}),
              ...(revocableCredential(_principal) ? { isAuthorized: () => credentialStillActive(_principal) } : {}) },
          );
          sendJson(res, 200, { ok: true, data: { ticket, expiresInMs: 30_000 } });
        });
        return;
      }

      case "send": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const body = await readJsonBody(req).catch(() => undefined);
          forwardDaemon(
            res,
            await directSend(() => daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/send`, {
              method: "POST",
              body: body ?? {},
              debug: daemonDebug(requestId),
            })),
          );
        });
        return;
      }

      case "prompt-settle":
      case "prompt-receipt": {
        if (method === "POST" && !csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId=routeParam(route,"id"), promptRequestId=routeParam(route,"requestId");
        const incarnation=url.searchParams.get("expected_session_incarnation");
        if(!isPromptRequestId(promptRequestId)||!isPromptIncarnation(incarnation)
          ||url.searchParams.getAll("expected_session_incarnation").length!==1
          ||[...url.searchParams.keys()].some(key=>key!=="expected_session_incarnation")){
          sendJson(res,400,{ok:false,error:{message:"Invalid queued prompt receipt identity."}});return;
        }
        await withMachine(res,routeParam(route,"machine"),async machine=>{
          if (route.id === "prompt-settle") {
            if (!outboxStore) throw new OutboxError("outbox-durability-unavailable", 503);
            if (req.headers["x-console-expected-principal"] !== _principal.id) throw new OutboxError("outbox-principal-changed", 409);
            const target = { principalId: _principal.id, machine: machine.name, sessionId, incarnation };
            const attempt = outboxStore.unknownAttempt(target, promptRequestId);
            const grant = attempt && outboxStore.extensionGrantFor(target, attempt.item.id);
            const authorize = () => {
              assertRequestAuthorized();
              const access = outboxAccess(target, "dispatch");
              if (!access || (grant && !extensionGrantActive(target, grant, access.principal))
                || (attempt && attempt.credentialGeneration !== outboxCredentialGeneration(access.principal, access.machine))
                || (attempt?.deviceId && !deviceCredentials.activeDevice(attempt.deviceId, target.principalId)))
                throw new OutboxError("outbox-authorization-changed", 403);
            };
            authorize();
            if (!attempt) throw new OutboxError("outbox-not-unknown", 409);
            // Settle can submit the prompt. A refusal here must keep the earlier inconclusive result.
            const { check, result } = await directSend(async () => {
              const check = outboxStore.beginSettle(attempt);
              return { check, result: await daemonFetch(machine,
                `/sessions/${encodeURIComponent(sessionId)}/prompt/v2/${encodeURIComponent(promptRequestId)}/settle?expected_session_incarnation=${encodeURIComponent(incarnation)}`,
                { method: "POST", debug: daemonDebug(requestId) }) };
            });
            authorize();
            const code = (result.body as { error?: { code?: unknown } } | undefined)?.error?.code;
            if (result.status === 404) {
              outboxStore.finishInconclusiveSettle(attempt, check);
              throw new OutboxError(code === "prompt-receipt-not-found" ? code : "outbox-settle-unsupported", 404);
            }
            if (result.status === 409 && code === "session-incarnation-conflict") throw new OutboxError(code, 409);
            const receipt = outboxReceipt(result, attempt, false);
            if (!receipt) throw new OutboxError("outbox-settle-unconfirmed", 502);
            outboxStore.settle(attempt, receipt);
            outboxStore.finishInconclusiveSettle(attempt, check);
            if (receipt.outcome === "unknown" && result.status === 409 && code === "composer-not-empty") {
              sendJson(res, 409, { ok: false, error: { code, details: { receipt } } }); return;
            }
            forwardPromptReceipt(res, result, receipt);
            return;
          }
          forwardPromptReceipt(res,await daemonFetch(machine,`/sessions/${encodeURIComponent(sessionId)}/prompt/v2/receipts/${encodeURIComponent(promptRequestId)}?expected_session_incarnation=${encodeURIComponent(incarnation)}`,{debug:daemonDebug(requestId)}),{session_id:sessionId,session_incarnation:incarnation,request_id:promptRequestId},true);
        });
        return;
      }
      case "fenced-structured-prompt": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const rawBody = await readJsonBody(req).catch(() => undefined);
        const body = fencedStructuredPromptBody(rawBody);
        if (!body) {
          sendJson(res, 400, {
            ok: false,
            error: { message: "invalid fenced provider prompt request" },
          });
          return;
        }
        if (body.request_id !== undefined) {
          sendJson(res, 409, { ok: false, error: { code: "outbox-sender-retired", message: "Reload to transfer queued replies before sending." } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          if (await refuseCodexShellPrompt(res, machine, sessionId, body.text)) return;
          const result=await directSend(() => daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/prompt/v2`, {
            method:"POST",body,debug:daemonDebug(requestId),
          }));
          forwardFencedStructuredPromptDaemon(res, result, body.expected_session_incarnation, body.require_idle);
        });
        return;
      }

      case "structured-prompt": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const body = await readJsonBody(req).catch(() => undefined);
          if (await refuseCodexShellPrompt(res, machine, sessionId, (body as { text?: unknown } | undefined)?.text)) return;
          forwardDaemon(
            res,
            await directSend(() => daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/prompt`, {
              method: "POST",
              body: body ?? {},
              debug: daemonDebug(requestId),
            })),
          );
        });
        return;
      }

      case "resume": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            if (await refuseStoredAccount(res, machine, sessionId)) return;
            const previousIncarnation = await currentSessionIncarnation(_principal, machine.name, sessionId, requestId);
            if (config.multiUser && accessStore) {
              const previewResult = await daemonFetch(
                machine,
                `/sessions/${encodeURIComponent(sessionId)}/maintenance?operation=resume`,
                { debug: daemonDebug(requestId) },
              );
              if (!daemonSucceeded(previewResult)) {
                forwardMaintenancePreviewDaemon(res, previewResult, {
                  sessionId, operation: "resume", schemaVersion: MAINTENANCE_SCHEMA_VERSION,
                });
                return;
              }
              const preview = maintenancePreviewFromDaemon(previewResult, {
                sessionId, operation: "resume", schemaVersion: MAINTENANCE_SCHEMA_VERSION,
              });
              if (!preview || !preview.actions.some((action) => action.id === "retry_resume")) {
                sendJson(res, 502, { ok: false, error: { message: "resume preview is invalid" } });
                return;
              }
              if (
                !previousIncarnation
                || preview.session_incarnation !== previousIncarnation
                || preview.session_generation === null
              ) {
                sendJson(res, 409, { ok: false, error: { message: "session ownership changed; refresh before resuming" } });
                return;
              }
              const request: SessionMaintenanceActionRequest = {
                operation: "resume",
                action: "retry_resume",
                expected_session_incarnation: preview.session_incarnation,
                expected_session_generation: preview.session_generation,
                expected_preview_digest: preview.preview_digest,
              };
              const result = await daemonFetch(
                machine,
                `/sessions/${encodeURIComponent(sessionId)}/maintenance/actions`,
                { method: "POST", body: request, debug: daemonDebug(requestId) },
              );
              if (daemonSucceeded(result)) {
                const actionResult = normalizeSessionMaintenanceActionResult(
                  (result.body as { data?: { maintenance_result?: unknown } } | undefined)?.data?.maintenance_result,
                  { sessionId, operation: "resume", action: "retry_resume", schemaVersion: MAINTENANCE_SCHEMA_VERSION },
                );
                assertRequestAuthorized();
                if (actionResult?.outcome !== "resumed" || !advanceResumedSessionOwnership(
                  accessStore, _principal, actsForAnotherOwner(_principal, machine.name, sessionId), machine.name, sessionId,
                  previousIncarnation, actionResult.session_incarnation,
                )) {
                  sendJson(res, 502, { ok: false, error: { message: "resume did not confirm current ownership" } });
                  return;
                }
                const session = await confirmedResumedSession(
                  machine, sessionId, actionResult.session_incarnation, requestId,
                );
                if (!session) {
                  sendJson(res, 502, { ok: false, error: { message: "resumed session snapshot is unavailable; refresh sessions" } });
                  return;
                }
                sendJson(res, 200, { ok: true, data: { machine: machine.name, session } });
                return;
              }
              forwardMaintenanceActionDaemon(res, result, { sessionId, request });
              return;
            }
            const result = await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/resume`, {
              method: "POST",
              body: {},
              debug: daemonDebug(requestId),
            });
            forwardSessionDaemon(res, result, singleAnswerNamesOwner);
          });
        });
        return;
      }

      case "archive-session": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const raw = await readJsonBody(req).catch(() => undefined);
        const expected = objectProp(raw)?.expected_session_incarnation;
        if (typeof expected !== "string" || expected.length < 1 || expected.length > 256) {
          sendJson(res, 422, {
            ok: false,
            error: { message: "expected_session_incarnation is required" },
          });
          return;
        }
        // Starring on archive is optional; anything but an explicit boolean is a
        // malformed request rather than a silently dropped intent.
        const starred = objectProp(raw)?.starred;
        if (starred !== undefined && typeof starred !== "boolean") {
          sendJson(res, 422, { ok: false, error: { message: "starred must be a boolean" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            const archiveGrant = accessStore?.sessionGrant(machine.name, sessionId);
            const archiveOwner = actsForAnotherOwner(_principal, machine.name, sessionId)
              ? archiveGrant?.incarnation === expected ? archiveGrant.principalId : undefined
              : _principal.id;
            const daemonResult = await protectOutboxLifecycle(machine, sessionId, expected, "archive", () => daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/archive`, {
              method: "POST",
              body: {
                expected_session_incarnation: expected,
                ...(starred === true ? { starred: true } : {}),
              },
              timeoutMs: SESSION_REMOVAL_TIMEOUT_MS,
              debug: daemonDebug(requestId),
            }));
            if (config.multiUser && accessStore) {
              const archived = (daemonResult.body as {
                ok?: unknown;
                data?: { archived?: Record<string, unknown> };
              } | undefined)?.data?.archived;
              if (
                daemonResult.status >= 200 && daemonResult.status < 300
                && archiveOwner
                && archived
                && typeof archived.history_id === "string"
                && typeof archived.provider === "string"
                && typeof archived.provider_session_id === "string"
              ) {
                assertRequestAuthorized();
                accessStore.claimHistory(
                  archiveOwner,
                  machine.name,
                  archived.history_id,
                  archived.provider,
                  archived.provider_session_id,
                );
              }
            }
            forwardArchiveDaemon(
              res,
              daemonResult,
              sessionId,
            );
          });
        });
        return;
      }

      case "session-claim": {
        // Root-only repair surface for a running session the edge observes but
        // no ownership row covers (#881). The generic gate above already
        // refused every non-root caller that does not own the session.
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        if (!config.multiUser || !accessStore || !isRootPrincipal(_principal)) {
          sendJson(res, 403, { ok: false, error: { message: "forbidden" } });
          return;
        }
        const sessionId = routeParam(route, "id");
        const raw = await readJsonBody(req).catch(() => undefined);
        const expected = objectProp(raw)?.expected_session_incarnation;
        if (typeof expected !== "string" || expected.length < 1 || expected.length > 256) {
          sendJson(res, 422, {
            ok: false,
            error: { message: "expected_session_incarnation is required" },
          });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          // The audited repair verifies the exact live incarnation against the
          // daemon and refuses any session with an owner or pending intent;
          // nothing here transfers an existing ownership row.
          const refused = new Set([
            "exact daemon session was not found",
            "daemon session runtime changed",
            "session is already owned by another principal",
            "provider is already owned by another principal",
            "session is already owned or has pending intent",
          ]);
          const unavailable = new Set([
            "daemon inventory request failed",
            "daemon session inventory is invalid",
          ]);
          try {
            await repairUnownedSession(config, _principal.id, {
              machine: machine.name,
              sessionId,
              expectedIncarnation: expected,
              operator: _principal.id,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (refused.has(message)) {
              sendJson(res, 409, { ok: false, error: { code: "session-claim-refused", message } });
            } else if (unavailable.has(message)) {
              sendJson(res, 502, { ok: false, error: { code: "session-claim-unavailable", message } });
            } else {
              throw error;
            }
            return;
          }
          assertRequestAuthorized();
          sendJson(res, 200, { ok: true, data: { machine: machine.name, session_id: sessionId, session_incarnation: expected } });
        });
        return;
      }

      case "maintenance-preview": {
        const sessionId = routeParam(route, "id");
        const operation = url.searchParams.get("operation") as MaintenanceOperation | null;
        if (!operation || !["resume", "delete", "attach", "inspect"].includes(operation)) {
          sendJson(res, 422, { ok: false, error: { message: "maintenance operation is invalid" } });
          return;
        }
        const requestedContract = maintenanceContractVersion(url.searchParams.get("schema_version"));
        if (!requestedContract) {
          sendJson(res, 422, { ok: false, error: { message: "maintenance schema version is invalid" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const key = `${machine.name}\u0000${sessionId}`;
          // Coalescing is keyed by the contract as well: two clients negotiating
          // different contracts must never share one upstream preview.
          const previewUnder = (contract: MaintenanceContractVersion) => coalesceMaintenancePreview(
            `${key}|${operation}|${contract}`,
            key,
            () => daemonFetch(
              machine,
              `/sessions/${encodeURIComponent(sessionId)}/maintenance?operation=${operation}`
                + maintenanceQuerySuffix(contract),
              { debug: daemonDebug(requestId) },
            ),
          );
          let contract = requestedContract;
          let result = await previewUnder(contract);
          if (
            contract === MAINTENANCE_SCHEMA_VERSION_V2
            && daemonRejectedContract(result, "invalid-maintenance-query")
          ) {
            // The daemon is v1-only. Degrade to the contract it does speak; the
            // echoed version tells the client which actions it may render.
            contract = MAINTENANCE_SCHEMA_VERSION;
            result = await previewUnder(contract);
          }
          forwardMaintenancePreviewDaemon(res, result, {
            sessionId,
            operation,
            schemaVersion: contract,
          });
        });
        return;
      }

      case "maintenance-actions": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const body = normalizeSessionMaintenanceActionRequest(
          await readJsonBody(req).catch(() => undefined),
        );
        if (!body) {
          sendJson(res, 422, { ok: false, error: { message: "maintenance action body is invalid" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            const resumes = body.action === "retry_resume" || body.action === "terminate_runtime_then_resume";
            if (resumes && await refuseStoredAccount(res, machine, sessionId)) return;
            const previousIncarnation = await currentSessionIncarnation(_principal, machine.name, sessionId, requestId);
            if (
              config.multiUser && accessStore
              && resumes
              && (body.expected_session_incarnation !== previousIncarnation
                || body.expected_session_generation === null)
            ) {
              sendJson(res, 409, { ok: false, error: { message: "session ownership changed; refresh before recovering" } });
              return;
            }
            // Tracks what was actually sent, so the echoed contract is checked
            // against the negotiated one even after a fallback.
            let outgoing = body;
            const timeoutMs = body.operation === "delete" ? SESSION_REMOVAL_TIMEOUT_MS : undefined;
            try {
              const perform = async (): Promise<DaemonResult> => {
                let result = await daemonFetch(
                  machine,
                  `/sessions/${encodeURIComponent(sessionId)}/maintenance/actions`,
                  { method: "POST", body: outgoing, timeoutMs, debug: daemonDebug(requestId) },
                );
                if (
                  outgoing.schema_version !== undefined
                  && daemonRejectedContract(result, "invalid-maintenance-action-request")
                ) {
                  if (maintenanceActionRequiresSuccessorContract(outgoing.action)) {
                    // The action does not exist under v1, so there is nothing safe
                    // to retry: report it as unavailable on this machine.
                    return result;
                  }
                  // The daemon rejected the body while decoding it, so nothing ran
                  // and the same action can be replayed under the contract it speaks.
                  outgoing = maintenanceRequestUnderV1(outgoing);
                  result = await daemonFetch(
                    machine,
                    `/sessions/${encodeURIComponent(sessionId)}/maintenance/actions`,
                    { method: "POST", body: outgoing, timeoutMs, debug: daemonDebug(requestId) },
                  );
                }
                return result;
              };
              const result = body.operation === "delete"
                ? await protectOutboxLifecycle(machine, sessionId, body.expected_session_incarnation, "maintenance-delete", perform)
                : await perform();
              if (outgoing.schema_version !== undefined
                && maintenanceActionRequiresSuccessorContract(outgoing.action)
                && daemonRejectedContract(result, "invalid-maintenance-action-request")) {
                sendJson(res, 501, { ok: false, error: { code: "maintenance-unsupported",
                  message: "Session maintenance is unavailable on this machine." } });
                return;
              }
              if (config.multiUser && accessStore && daemonSucceeded(result)) {
                const actionResult = normalizeSessionMaintenanceActionResult(
                  (result.body as { data?: { maintenance_result?: unknown } } | undefined)
                    ?.data?.maintenance_result,
                  {
                    sessionId,
                    operation: outgoing.operation,
                    action: outgoing.action,
                    schemaVersion: outgoing.schema_version ?? MAINTENANCE_SCHEMA_VERSION,
                  },
                );
                if (actionResult?.outcome === "resumed") {
                  assertRequestAuthorized();
                  if (!advanceResumedSessionOwnership(
                    accessStore, _principal, actsForAnotherOwner(_principal, machine.name, sessionId), machine.name, sessionId,
                    previousIncarnation, actionResult.session_incarnation,
                  )) {
                    sendJson(res, 502, { ok: false, error: { message: "recovery did not confirm current ownership" } });
                    return;
                  }
                }
              }
              forwardMaintenanceActionDaemon(res, result, { sessionId, request: outgoing });
            } catch (err) {
              if (err instanceof OutboxError) throw err;
              const contract = outgoing.schema_version ?? MAINTENANCE_SCHEMA_VERSION;
              let maintenance = null;
              try {
                maintenance = maintenancePreviewFromDaemon(
                  await daemonFetch(
                    machine,
                    `/sessions/${encodeURIComponent(sessionId)}/maintenance?operation=${body.operation}`
                      + maintenanceQuerySuffix(contract),
                    { debug: daemonDebug(requestId) },
                  ),
                  { sessionId, operation: body.operation, schemaVersion: contract },
                );
              } catch {
                // The typed indeterminate response remains sufficient when
                // reconciliation is also unavailable.
              }
              sendJson(res, 504, {
                ok: false,
                error: {
                  code: "maintenance-outcome-unknown",
                  message: "The maintenance outcome is unknown. Inspect the session before retrying.",
                },
                ...(maintenance ? { data: { maintenance } } : {}),
              });
            }
          });
        });
        return;
      }

      case "auto-resume": {
        const sessionId = routeParam(route, "id");
        if (method !== "GET" && !csrfExempt(req)) return forbidCrossOrigin(res);
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          let body: {
            enabled: boolean;
            recovery_policy?: "wait_for_reset" | "next_account_then_resume";
          } | undefined;
          if (method === "PUT") {
            const raw = await readJsonBody(req).catch(() => undefined);
            if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as { enabled?: unknown }).enabled !== "boolean") {
              sendJson(res, 422, { ok: false, error: { message: "auto-resume body must be { enabled: boolean }" } });
              return;
            }
            const recoveryPolicy = (raw as { recovery_policy?: unknown }).recovery_policy;
            if (
              recoveryPolicy !== undefined
              && recoveryPolicy !== "wait_for_reset"
              && recoveryPolicy !== "next_account_then_resume"
            ) {
              sendJson(res, 422, { ok: false, error: { message: "auto-resume recovery policy is invalid" } });
              return;
            }
            body = {
              enabled: (raw as { enabled: boolean }).enabled,
              ...(recoveryPolicy ? { recovery_policy: recoveryPolicy } : {}),
            };
          }
          let daemonResult: Awaited<ReturnType<typeof daemonFetch>>;
          try {
            daemonResult = await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/auto-resume`, {
              method,
              ...(body ? { body } : {}),
              debug: daemonDebug(requestId),
            });
          } catch {
            sendJson(res, 504, {
              ok: false,
              error: {
                code: "auto-resume-outcome-unknown",
                message: method === "GET" ? "auto-resume status is unavailable" : "auto-resume outcome is unknown",
              },
            });
            return;
          }
          forwardAutoResumeDaemon(res, daemonResult);
        });
        return;
      }

      case "session-account": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const raw = await readJsonBody(req).catch(() => undefined);
        const account = normalizeAccountNickname(
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as { account?: unknown }).account
            : undefined,
        );
        const expectedSessionIncarnation = raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as { expected_session_incarnation?: unknown }).expected_session_incarnation
          : undefined;
        if (
          account === null
          || typeof expectedSessionIncarnation !== "string"
          || expectedSessionIncarnation.length === 0
          || expectedSessionIncarnation.length > 128
        ) {
          sendJson(res, 422, { ok: false, error: { message: "account body requires nickname and session incarnation" } });
          return;
        }
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          if (extensions.checksSessionAccount) {
            // The provider comes from the existing session. An unreadable session cannot be checked, so it refuses.
            const snapshot = await aggregateSessions([machine]).catch(() => undefined);
            const provider = snapshot?.sessions.find((session) => session.id === sessionId)?.agent;
            const refusal = isAccountProvider(provider)
              ? await extensions.checkSessionAccount({ machine: machine.name, provider, account })
              : "account check unavailable";
            if (refusal !== undefined) { sendJson(res, 409, accountRefusal(refusal)); return; }
          }
          const mutationKey = `${machine.name}\u0000${sessionId}`;
          if (accountSwitches.has(mutationKey)) {
            sendJson(res, 409, { ok: false, error: { message: "an account switch is already in progress" } });
            return;
          }
          accountSwitches.add(mutationKey);
          try {
            await serializeSessionMutation(mutationKey, async () => {
            let daemonResult: Awaited<ReturnType<typeof daemonFetch>>;
            try {
              daemonResult = await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/account`, {
                method: "PUT",
                body: {
                  account,
                  expected_session_incarnation: expectedSessionIncarnation,
                  supports_unbound_account_queue: true,
                },
                timeoutMs: ACCOUNT_SWITCH_TIMEOUT_MS,
                debug: daemonDebug(requestId),
              });
            } catch {
              sendJson(res, 504, {
                ok: false,
                error: {
                  code: "account-switch-outcome-unknown",
                  message: "account switch outcome is unknown",
                },
              });
              return;
            }
              forwardSessionAccountDaemon(res, daemonResult, account, expectedSessionIncarnation);
            });
          } finally {
            accountSwitches.delete(mutationKey);
          }
        });
        return;
      }

      case "attachments": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        // Give the daemon timeout a short grace period to propagate an error
        // response before the outer request deadline tears down the socket.
        armRequestDeadline(req, res, attachmentUploadTimeoutMs + 1_000);
        const closeIncompleteUpload = (): void => {
          if (req.complete || req.destroyed) return;
          if (!res.headersSent) res.setHeader("connection", "close");
          const closeRequest = (): void => {
            res.off("finish", closeRequest);
            res.off("close", closeRequest);
            if (!req.destroyed) req.destroy();
          };
          res.once("finish", closeRequest);
          res.once("close", closeRequest);
        };
        const machineName = routeParam(route, "machine");
        const machine = byName.get(machineName);
        if (!machine) {
          closeIncompleteUpload();
          sendJson(res, 404, { ok: false, error: { message: `unknown machine: ${machineName}` } });
          return;
        }
        const declaredBytes = Number(req.headers["content-length"]);
        if (Number.isFinite(declaredBytes) && declaredBytes > config.maxAttachmentBytes) {
          closeIncompleteUpload();
          sendJson(res, 413, { ok: false, error: { message: "attachment exceeds the maximum allowed size" } });
          return;
        }
        const sessionId = routeParam(route, "id");
        const filename = sanitizeAttachmentName(url.searchParams.get("filename"));
        const suffix = filename ? `?filename=${encodeURIComponent(filename)}` : "";
        const rawType = req.headers["content-type"];
        const uploadContentType = Array.isArray(rawType) ? rawType[0] : rawType;
        let uploadBody: ReturnType<typeof streamRequestBody> | undefined;
        try {
          const snapshot = await daemonFetch(machine, "/sessions", {
            timeoutMs: Math.min(attachmentUploadTimeoutMs, SESSION_SNAPSHOT_TIMEOUT_MS),
            debug: daemonDebug(requestId),
          }).catch(() => undefined);
          if (req.destroyed || res.destroyed) return;
          assertRequestAuthorized();
          const sessions = objectProp(objectProp(snapshot?.body)?.data)?.sessions;
          const targets = snapshot && daemonSucceeded(snapshot) && Array.isArray(sessions)
            ? sessions.map(objectProp).filter((session) => session?.id === sessionId)
            : undefined;
          const target = targets?.length === 1 ? targets[0] : undefined;
          if (targets?.length === 0) {
            closeIncompleteUpload();
            sendJson(res, 404, { ok: false, error: { message: "session not found" } });
            return;
          }
          const agent = asString(target?.agent);
          if (!agent) {
            closeIncompleteUpload();
            sendJson(res, 503, { ok: false, error: {
              code: "attachment-target-unavailable",
              message: "The session provider could not be verified. Try again.",
            } });
            return;
          }
          if (config.multiUser) {
            // The provider lookup can observe a replacement after the route's initial access check.
            const incarnation = asString(target?.session_incarnation);
            const authorizedTarget = incarnation && (isRootPrincipal(_principal)
              ? incarnation === rootSessionIncarnation
              : principalMayUseSession(_principal, machineName, sessionId, incarnation, asString(target?.created_at) ?? undefined));
            if (!authorizedTarget) {
              closeIncompleteUpload();
              sendJson(res, 404, { ok: false, error: { message: "session not found" } });
              return;
            }
          }
          if (agent === "agy") {
            closeIncompleteUpload();
            sendJson(res, 409, { ok: false, error: {
              code: "attachment-provider-unsupported",
              message: "This session does not support file attachments.",
            } });
            return;
          }
          uploadBody = streamRequestBody(req, config.maxAttachmentBytes);
          const daemonResult = await daemonFetch(
            machine,
            `/sessions/${encodeURIComponent(sessionId)}/attachments${suffix}`,
            {
              method: "POST",
              bodyStream: uploadBody,
              contentType: uploadContentType,
              timeoutMs: attachmentUploadTimeoutMs,
              debug: daemonDebug(requestId),
              // The upload stream owns its deadline and teardown, and a
              // stalled transfer is not a machine outage: the failure keeps
              // the route's previous internal-error handling.
              reportUnreachable: false,
            },
          );
          closeIncompleteUpload();
          const envelope = objectProp(daemonResult.body);
          const data = objectProp(envelope?.data);
          const attachment = objectProp(data?.attachment);
          if (daemonResult.status >= 200 && daemonResult.status < 300 && envelope?.ok !== false && attachment) {
            forwardDaemon(res, { ...daemonResult, body: { ...envelope, data: { ...data,
              attachment: { ...attachment, original_name: filename },
            } } });
          } else forwardDaemon(res, daemonResult);
        } catch (err) {
          closeIncompleteUpload();
          if (uploadBody?.limitExceeded()) {
            sendJson(res, 413, { ok: false, error: { message: "attachment exceeds the maximum allowed size" } });
            return;
          }
          throw err;
        }
        return;
      }

      case "display-metadata": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const raw = objectProp(await readJsonBody(req).catch(() => undefined));
        if (!raw || (raw.title_mode !== "auto" && raw.title_mode !== "pinned") ||
          !Number.isSafeInteger(raw.expected_revision) || Number(raw.expected_revision) < 0 ||
          typeof raw.expected_session_created_at !== "string" || raw.expected_session_created_at.length === 0 || raw.expected_session_created_at.length > 128) {
          sendJson(res, 422, {ok:false,error:{message:"Invalid title mode update."}});
          return;
        }
        // Browser clients can change title mode; role backfill is an operator action.
        const body = {title_mode:raw.title_mode,expected_revision:raw.expected_revision,expected_session_created_at:raw.expected_session_created_at};
        await withMachine(res, routeParam(route,"machine"), async machine => {
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            forwardDisplayMetadataDaemon(res, machine.name, sessionId, await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/display-metadata`, {method:"POST",body,debug:daemonDebug(requestId)}), singleAnswerNamesOwner);
          });
        });
        return;
      }

      case "session-item": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const body = method === "PATCH" ? await readJsonBody(req).catch(() => undefined) : undefined;
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            if (method === "PATCH") {
              forwardSessionDaemon(
                res,
                await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}`, {
                  method: "PATCH",
                  body: body ?? {},
                  debug: daemonDebug(requestId),
                }),
                singleAnswerNamesOwner,
              );
              return;
            }
            forwardSessionDeleteDaemon(
              res,
              await protectOutboxLifecycle(machine, sessionId, rootSessionIncarnation ?? null, "delete", () => daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}`, {
                method: "DELETE",
                timeoutMs: SESSION_REMOVAL_TIMEOUT_MS,
                debug: daemonDebug(requestId),
              })),
              sessionId,
            );
          });
        });
        return;
      }

      case "session-info": {
        const id = routeParam(route, "id");
        const createdAt = url.searchParams.get("created_at");
        await withReadMachine(res, routeParam(route, "machine"), async machine => {
          const aggregate = await observeSessions(_principal, [machine]);
          const access = readAccessFor(_principal);
          const { sessions } = decoratedSessionsForReader(_principal, aggregate.sessions, access);
          const session = sessions.find(row => row.id === id && (createdAt === null || row.created_at === createdAt));
          if (!session) {
            sendJson(res, 404, { ok: false, error: { message: "session not found" } });
            return;
          }
          // Reading the child does not grant access to its parent or opener.
          const visibleRef = (ref: SessionLineageRef) => {
            const target = byName.get(ref.machine);
            if (!target || target.active === false) return false;
            return !config.multiUser || principalHasGlobalRead(_principal)
              || (principalCanReadMachine(_principal, ref.machine) && actingOwnerOf(_principal, ref.machine, ref.session_id) !== undefined);
          };
          sendJson(res, 200, { ok: true, data: sessionInfo(session, visibleRef) });
        });
        return;
      }

      case "session-refresh": {
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        const sessionId = routeParam(route, "id");
        const machineName = routeParam(route, "machine");
        await withMachine(res, machineName, async (machine) => {
          await serializeSessionMutation(`${machine.name}\u0000${sessionId}`, async () => {
            let daemonResult: DaemonResult;
            try {
              daemonResult = await daemonFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/refresh`, {
                method: "POST",
                debug: daemonDebug(requestId),
              });
            } catch {
              sendJson(res, 504, {
                ok: false,
                error: { code: "session-refresh-unavailable", message: "Session info could not be refreshed. Try again." },
              });
              return;
            }
            forwardSessionRefreshDaemon(res, daemonResult, machineName, sessionId, singleAnswerNamesOwner);
          });
        });
        return;
      }

      case "create-session":
        if (!csrfExempt(req)) return forbidCrossOrigin(res);
        await withMachine(res, routeParam(route, "machine"), async (machine) => {
          const body = await readJsonBody(req).catch(() => undefined);
          if (hasLegacyAccount(objectProp(body))) {
            sendJson(res, 400, { ok: false, error: { code: "invalid-request", message: ACCOUNT_UPDATE_MESSAGE } }); return;
          }
          const projectedBody = projectCreateSessionBody(body);
          if (typeof projectedBody === "string") {
            sendJson(res, 422, { ok: false, error: { message: `invalid create-session field: ${projectedBody}` } });
            return;
          }
          if (interactive && (Object.keys(body as object).some(key => !["agent", "cwd", "title", "prompt"].includes(key))
            || !isOutboxProvider(projectedBody.agent)
            || (typeof projectedBody.prompt === "string" && isShellReply(projectedBody.prompt)))) {
            sendJson(res, 422, { ok: false, error: { message: "invalid create-session body" } });
            return;
          }
          if (config.multiUser && projectedBody.id !== undefined) {
            sendJson(res, 422, { ok: false, error: { message: "session id is assigned by the edge" } });
            return;
          }
          // A browser create is a console root: the browser cannot name a
          // parent or a role (session-lineage-work-v2).
          projectedBody.lineage = CONSOLE_ROOT_LINEAGE;
          const providerResumeId = typeof projectedBody.provider_resume_id === "string"
            ? projectedBody.provider_resume_id
            : typeof projectedBody.resume_id === "string" ? projectedBody.resume_id : undefined;
          const create = async () => {
            if (config.multiUser && accessStore) {
              if (
                providerResumeId
                && (
                  typeof projectedBody.agent !== "string"
                  || hasNonCanonicalResumeId(providerResumeId)
                  || !accessStore.ownsProvider(
                    _principal.id,
                    machine.name,
                    projectedBody.agent,
                    providerResumeId,
                  )
                  && (
                    accessStore.hasProviderOwner(machine.name, projectedBody.agent, providerResumeId)
                    || accessStore.heldByOtherSessionGrant(
                      _principal.id,
                      machine.name,
                      projectedBody.agent,
                      providerResumeId,
                    )
                    || !_principal.permissions.includes("provider_import")
                  )
                )
              ) {
                sendJson(res, 404, { ok: false, error: { message: "provider session not found" } });
                return;
              }
            }
            await createClaimedSession(res, _principal, machine, projectedBody, providerResumeId, requestId);
          };
          if (config.multiUser && providerResumeId) {
            await serializeSessionMutation(
              `${machine.name}\u0000provider\u0000${String(projectedBody.agent)}\u0000${providerResumeId}`,
              create,
            );
          } else {
            await create();
          }
        });
        return;
    }
  }

  function daemonDebug(requestId: string) {
    return { requestId, record: debugEvents.record };
  }

  // `globalRead` is for read callers only. Write, control and terminal checks
  // (ownsCurrentSession) keep the default, which is root-only.
  async function currentOwnedSessions(
    principal: PrincipalConfig,
    machineName: string,
    requestId?: string,
    globalRead = isRootPrincipal(principal),
    accessFor: (principal: PrincipalConfig) => SessionAccess | null = viewerAccessFor,
  ): Promise<Array<Record<string, unknown>>> {
    const machine = byName.get(machineName);
    if (!machine || !(globalRead ? principalCanReadMachine : principalCanAccessMachine)(principal, machineName) || !accessStore) return [];
    const aggregate = await aggregateSessions(
      [machine],
      machineHealth,
      requestId ? daemonDebug(requestId) : undefined,
    );
    assertRequestAuthorized();
    // Rebuild the viewer lookup after daemon I/O so cached ownership cannot outlive a transfer.
    return visibleSessions(principal, aggregate.sessions, accessStore, accessFor(principal), globalRead);
  }

  async function confirmedResumedSession(
    machine: MachineConfig,
    sessionId: string,
    resultIncarnation: string | null,
    requestId: string,
  ): Promise<Record<string, unknown> | null> {
    const snapshot = await daemonFetch(machine, "/sessions", { debug: daemonDebug(requestId) });
    if (!daemonSucceeded(snapshot)) return null;
    const sessions = (snapshot.body as { data?: { sessions?: unknown } } | undefined)?.data?.sessions;
    if (!Array.isArray(sessions)) return null;
    const matches = sessions.filter((entry) => {
      const session = objectProp(entry);
      return session?.id === sessionId
        && session.status === "running"
        && typeof session.session_incarnation === "string"
        && session.session_incarnation.length > 0
        && (resultIncarnation === null || session.session_incarnation === resultIncarnation);
    });
    return matches.length === 1 ? withholdConversationOwner(projectPublicAgentSession(matches[0]), singleAnswerNamesOwner) : null;
  }

  async function currentOwnedSessionIds(
    principal: PrincipalConfig,
    machineName: string,
    requestId?: string,
    globalRead = isRootPrincipal(principal),
  ): Promise<Set<string>> {
    return new Set((await currentOwnedSessions(principal, machineName, requestId, globalRead)).flatMap((session) => (
      typeof session.id === "string" ? [session.id] : []
    )));
  }

  /** The direct prompt routes skip the outbox, so they refuse a Codex "!" prompt here (#991). */
  async function refuseCodexShellPrompt(res: ServerResponse, machine: MachineConfig, sessionId: string, text: unknown): Promise<boolean> {
    if (typeof text !== "string" || !isShellReply(text)) return false;
    const session = (await queueSessions(machine).catch(() => null))?.find(entry => entry.id === sessionId);
    const provider = (session?.provider_resume as { provider?: unknown } | undefined)?.provider ?? session?.agent;
    if (typeof provider !== "string" || !provider) {
      sendJson(res, 503, { ok: false, error: { code: "outbox-target-unavailable", message: "The session could not be checked, so nothing was sent." } });
      return true;
    }
    if (provider !== "codex") return false;
    sendJson(res, 409, { ok: false, error: { code: "outbox-shell-unavailable",
      message: "Codex cannot run shell commands from a reply. Shell commands are available in the terminal view." } });
    return true;
  }

  async function currentSessionIncarnation(
    principal: PrincipalConfig, machine: string, sessionId: string, requestId?: string,
  ): Promise<string | undefined> {
    if (!isRootPrincipal(principal)) {
      const owner = actingOwnerOf(principal, machine, sessionId);
      return owner === undefined ? undefined : accessStore?.sessionIncarnation(owner, machine, sessionId);
    }
    const target = byName.get(machine);
    if (!target) return undefined;
    // One authoritative daemon snapshot is enough to authorize a root session
    // operation. Do not build a global owner projection for a single target.
    const aggregate = await aggregateSessions([target], machineHealth,
      requestId ? daemonDebug(requestId) : undefined);
    const session = aggregate.sessions.find((entry) => entry.id === sessionId);
    return typeof session?.session_incarnation === "string" ? session.session_incarnation : undefined;
  }

  async function ownsCurrentSession(
    principal: PrincipalConfig,
    machineName: string,
    sessionId: string,
    requestId?: string,
    accessFor: (principal: PrincipalConfig) => SessionAccess | null = viewerAccessFor,
  ): Promise<boolean> {
    // The extension hook needs the live row, so a reader it may allow passes on to the list below, which decides.
    if (!isRootPrincipal(principal) && !accessStore?.ownsSession(principal.id, machineName, sessionId)
      && !accessFor(principal)?.(machineName, sessionId)
      && !(accessFor === readAccessFor && extensionEligibleOwner(principal, "read", machineName, sessionId))) return false;
    const sessions = await currentOwnedSessions(principal, machineName, requestId, isRootPrincipal(principal), accessFor);
    return sessions.some(session => session.id === sessionId);
  }

  async function refuseStoredAccount(res: ServerResponse, machine: MachineConfig, sessionId: string): Promise<boolean> {
    if (!extensions.checksSessionAccount) return false;
    const refusal = await refusedStoredAccount(extensions.checkSessionAccount, machine, sessionId);
    if (refusal === undefined) return false;
    sendJson(res, 409, accountRefusal(refusal));
    return true;
  }

  // Creates a session on a machine the principal may use and, in multi-user
  // mode, claims it for that principal before answering. The coordination relay
  // passes no request id, so its creates stay out of the browser debug ring.
  async function createClaimedSession(
    res: ServerResponse,
    principal: PrincipalConfig,
    machine: MachineConfig,
    projectedBody: Record<string, unknown>,
    providerResumeId: string | undefined,
    requestId?: string,
    startMark?: Promise<SessionStartMark>,
    sessionId: string = randomUUID(),
    recovery?: { machine: string; session_id: string; session_incarnation: string; operationId: string },
    onClaimed?: (sessionId: string, incarnation: string) => void,
  ): Promise<void> {
    const debug = requestId ? daemonDebug(requestId) : undefined;
    const requestBody = projectedBody;
    const { agent, resume, cwd, agent_profile, agent_args } = requestBody;
    let checkedBody = requestBody;
    if (extensions.checksSessionAccount && typeof resume === "string" && isAccountProvider(agent)
      && requestBody.account === undefined) {
      // Only the daemon knows the account the conversation is stored with. Its refusal here is the one the resume would get.
      const stored = await resumePreflight(machine, { agent, resume, cwd, agent_profile, agent_args });
      const body = objectProp(stored.body);
      const account = objectProp(body?.data)?.account;
      if (typeof account !== "string") {
        await startMark;
        sendJson(res, stored.status, { ok: false, error: body?.error });
        return;
      }
      checkedBody = { ...requestBody, account };
    }
    const accountRefused = await refusedAccount(extensions.checkSessionAccount, machine, checkedBody);
    if (accountRefused !== undefined) {
      await startMark;
      sendJson(res, 409, accountRefusal(accountRefused));
      return;
    }
    const unsupported = await accountCapabilityError(machine, requestBody);
    if (unsupported) {
      await startMark;
      const { status, code, message } = unsupported;
      sendJson(res, status, { ok: false, error: { ...(resume ? resumeFailure(code) : { code }), message } });
      return;
    }
    if (config.multiUser) requestBody.id = sessionId;
    const requestedAgentProfile = requestBody.agent_profile;
    if (typeof requestedAgentProfile === "string") {
      let advertised = false;
      try {
        advertised = await machineAdvertisesAgentLaunchProfile(
          machine,
          requestedAgentProfile,
          String(requestBody.agent),
          typeof requestBody.provider_resume_id === "string"
            || typeof requestBody.resume_id === "string",
          debug,
        );
      } catch {
        await startMark;
        sendJson(res, 503, {
          ok: false,
          error: {
            code: "agent-profile-unavailable",
            message: "agent launch profile is unavailable on this machine",
          },
        });
        return;
      }
      if (!advertised) {
        await startMark;
        sendJson(res, 409, {
          ok: false,
          error: {
            code: "agent-profile-unavailable",
            message: "agent launch profile is unavailable on this machine",
          },
        });
        return;
      }
    }
    const expectedProvider = providerResumeId
      ? { provider: String(requestBody.agent), sessionId: providerResumeId }
      : undefined;
    let pending: PendingSessionClaim | undefined;
    if (recovery && accessStore && typeof requestBody.resume !== "string") {
      const mark = await startMark;
      if (!accessStore.ownsSession(principal.id, recovery.machine, recovery.session_id, recovery.session_incarnation)) {
        sendJson(res, 403, { ok: false, error: { code: "ownership-unknown" } }); return;
      }
      pending = { machine: machine.name, sessionId, principalId: principal.id, parentMachine: recovery.machine,
        parentId: recovery.session_id, parentIncarnation: recovery.session_incarnation, operationId: recovery.operationId,
        startMark: mark ?? {}, expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
      if (!accessStore.savePendingSessionClaim(pending)) {
        sendJson(res, 503, { ok: false, error: { code: "pending-claim-capacity" } }); return;
      }
    }
    let daemonResult: DaemonResult;
    try {
      daemonResult = await daemonFetch(machine, typeof requestBody.resume === "string" ? "/sessions/resume/v1" : "/sessions", {
        method: "POST",
        body: requestBody,
        timeoutMs: createSessionTimeoutMs(projectedBody),
        debug,
      });
    } catch (error) {
      // The parent lookup uses the access database. Settle it before an early
      // failure response lets shutdown close that database.
      await startMark;
      if (await claimFailedCreate(
        res, principal, machine, requestBody.id, expectedProvider, true, startMark, debug, undefined, pending, onClaimed,
      )) return;
      throw error;
    }
    await startMark;
    if (typeof requestBody.resume === "string" && !daemonSucceeded(daemonResult)) {
      const error = resumeRefusal(objectProp(daemonResult.body)?.error);
      if (daemonResult.status === 404 || daemonResult.status === 405 || error) {
        const unsupported = daemonResult.status === 404 || daemonResult.status === 405;
        sendJson(res, unsupported ? 422 : daemonResult.status, { ok: false,
          error: unsupported ? resumeFailure("resume-unsupported") : error });
        return;
      }
    }
    if (!daemonSucceeded(daemonResult)
      && await claimFailedCreate(
        res, principal, machine, requestBody.id, expectedProvider, false, startMark, debug, createDaemonRefusal(daemonResult), pending, onClaimed,
      )) return;
    const refusal = objectProp(objectProp(daemonResult.body)?.error);
    const refusalCode = refusal?.code;
    const details = objectProp(refusal?.details);
    const capacityRefusal = refusalCode === "session-capacity-exceeded"
      && typeof details?.max_active_sessions === "number" && Number.isFinite(details.max_active_sessions)
      && typeof details.active_sessions === "number" && Number.isFinite(details.active_sessions)
      && details.active_sessions >= details.max_active_sessions
      && details.retryable === true && objectProp(details.recovery)?.safe_to_retry === true;
    if (pending && accessStore && !daemonSucceeded(daemonResult)
      && (capacityRefusal || typeof refusalCode === "string" && DEFINITIVE_CREATE_REFUSALS.has(refusalCode))) {
      accessStore.removePendingSessionClaim(pending);
    }
    if (config.multiUser && accessStore && daemonSucceeded(daemonResult)) {
      const mark = await startMark;
      assertRequestAuthorized();
      if (!claimCreatedDaemonSession(
        accessStore, principal.id, machine.name, daemonResult, requestBody.id,
        expectedProvider, mark, pending, onClaimed,
      )) {
        sendJson(res, 502, { ok: false, error: { message: "session creation did not confirm ownership" } });
        return;
      }
    }
    forwardCreateDaemon(res, requestBody, daemonResult);
  }

  // A create can fail after the daemon already started the session: serve
  // answers an error once its prompt submission outlives its own budget, and
  // the edge request can time out or lose its connection while serve keeps
  // going. In multi-user mode the edge assigned the id, so it looks that id up
  // and claims a session it finds for the requesting principal, as a
  // successful create would, and answers with the session id so the caller
  // does not start a duplicate. After a thrown request serve may still be
  // starting the session, so the lookup polls briefly.
  async function claimFailedCreate(
    res: ServerResponse,
    principal: PrincipalConfig,
    machine: MachineConfig,
    sessionId: unknown,
    expectedProvider: { readonly provider: string; readonly sessionId: string } | undefined,
    poll: boolean,
    startMark: Promise<SessionStartMark> | undefined,
    debug: DaemonDebugContext | undefined,
    refusal?: ReturnType<typeof createDaemonRefusal>,
    pending?: PendingSessionClaim,
    onClaimed?: (sessionId: string, incarnation: string) => void,
  ): Promise<boolean> {
    if (!config.multiUser || !accessStore || typeof sessionId !== "string") return false;
    const deadline = Date.now() + (poll ? failedCreateLookupMs : 0);
    for (;;) {
      const created = await createdSessionSnapshot(machine, sessionId, debug);
      // A machine the lookup cannot reach never received the create either.
      if (created === null) return false;
      if (created) {
        const mark = await startMark;
        assertRequestAuthorized();
        if (!claimCreatedDaemonSession(
          accessStore, principal.id, machine.name,
          { status: 200, body: { ok: true, data: { session: created } } },
          sessionId, expectedProvider, mark, pending, onClaimed,
        )) return false;
        sendJson(res, 502, {
          ok: false,
          error: {
            code: "create-outcome-unknown",
            ...(refusal ? { details: refusal } : {}),
            session_id: sessionId,
            ...(typeof created.session_incarnation === "string" ? { session_incarnation: created.session_incarnation } : {}),
            message: `session ${sessionId} was created and claimed, but its create did not finish; check it before starting another`,
          },
        });
        return true;
      }
      if (Date.now() >= deadline) return false;
      await delay(failedCreateLookupIntervalMs);
    }
  }

  async function createdSessionSnapshot(
    machine: MachineConfig,
    sessionId: string,
    debug: DaemonDebugContext | undefined,
  ): Promise<Record<string, unknown> | null | undefined> {
    let snapshot: DaemonResult;
    try { snapshot = await daemonFetch(machine, "/sessions", { timeoutMs: SESSION_SNAPSHOT_TIMEOUT_MS, debug }); }
    catch { return null; }
    if (!daemonSucceeded(snapshot)) return undefined;
    const sessions = (snapshot.body as { data?: { sessions?: unknown } } | undefined)?.data?.sessions;
    if (!Array.isArray(sessions)) return undefined;
    return sessions.map(objectProp).find((session) => session?.id === sessionId) ?? undefined;
  }

  // History reads use the read-side machine scope; every other route keeps
  // principalCanAccessMachine.
  function withReadMachine(res: ServerResponse, name: string, fn: (machine: MachineConfig) => Promise<void>): Promise<void> {
    return withMachine(res, name, fn, true);
  }

  async function withMachine(
    res: ServerResponse,
    name: string,
    fn: (machine: MachineConfig) => Promise<void>,
    read = false,
  ): Promise<void> {
    const machine = byName.get(name);
    const principal = requestPrincipals.get(res);
    if (!machine || (config.multiUser && (!principal || !(read ? principalCanReadMachine : principalCanAccessMachine)(principal, name)))) {
      sendJson(res, 404, { ok: false, error: { message: `unknown machine: ${name}` } });
      return;
    }
    if (principal && !credentialStillActive(principal)) {
      sendJson(res, 401, { ok: false, error: { message: "unauthorized" } }); return;
    }
    await fn(machine);
  }

  // Relay an authorized attach. While the machine's last attach connect stalled,
  // refuse at once: browsers run one WebSocket handshake per host at a time, so
  // holding this one for the connect deadline would queue attaches to healthy
  // machines behind it.
  const relayAttach = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    machine: MachineConfig,
    daemonPath: string,
    principal?: PrincipalConfig,
    ticketAuthorized?: () => boolean,
  ): void => {
    if (!attachHealth.shouldProbe(machine.name)) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (shuttingDown) { socket.destroy(); return; }
    proxyUpgrade(req, socket, head, machine, daemonPath, { health: attachHealth,
      onEstablished: client => { if (shuttingDown) client.end(Buffer.from([0x88, 0x02, 0x03, 0xe9])); else established.add(client); },
      ...(ticketAuthorized ? { isAuthorized: ticketAuthorized }
        : principal && revocableCredential(principal) ? { isAuthorized: () => credentialStillActive(principal) } : {}) });
  };

  // Browser WebSocket attach -> daemon attach, injecting the machine bearer token.
  server.on("close", () => { resourceWatches.close(); activityStreams.close(); });
  server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A peer reset during a *rejected* upgrade must not crash the shared process:
    // attach an error listener before any write/destroy. The success path installs
    // its own handlers in proxyUpgrade.
    socket.on("error", () => {});
    if (shuttingDown) { socket.destroy(); return; }
    upgrades.add(socket);
    socket.once("close", () => { upgrades.delete(socket); established.delete(socket); });
    const url = new URL(req.url ?? "/", "http://edge.local");
    const shellTarget = requireParams(matchPath("/api/shells/:machine/:incarnation/attach", url.pathname), ["machine", "incarnation"]);
    if (shellTarget) {
      const ticket = wsTickets.takeDetails(url.searchParams.get("ticket"), shellTarget.machine, `shell:${shellTarget.incarnation}`);
      const principal = ticket
        ? config.openAccess ? openPrincipal : config.multiUser
          ? principalById(ticket.principalId ?? "")
          : ticket.principalId === legacyPrincipal.id ? legacyPrincipal : undefined
        : principalForRequest(req);
      const machine = byName.get(shellTarget.machine);
      const reject = (status: string) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
      if (!ticket && !csrfExempt(req)) { reject("403 Forbidden"); return; }
      if (ticket?.isAuthorized?.() === false || !principal || (principal.managedCredential && ticket
        && ticket.credentialFingerprint !== principal.token)) { reject("401 Unauthorized"); return; }
      if (config.multiUser && !principalCanUseTerminal(principal)) { reject("403 Forbidden"); return; }
      if (machine && principal.dispatchMachines?.includes(machine.name) && !principalCanAccessMachine(principal, machine.name)) {
        reject("403 Forbidden"); return;
      }
      if (!machine || !principalCanAccessMachine(principal, machine.name)
        || ticket && (ticket.principalId !== principal.id || ticket.incarnation !== shellTarget.incarnation)) {
        reject("404 Not Found"); return;
      }
      // The daemon checks the incarnation at upgrade and at every input/resize;
      // browser paths never select an owner and stale tickets never create a shell.
      const path = `/shells/${encodeURIComponent(principal.id)}/attach?incarnation=${encodeURIComponent(shellTarget.incarnation)}`;
      relayAttach(req, socket, head, machine, path, principal, ticket?.isAuthorized);
      return;
    }
    const m = requireParams(matchPath("/api/sessions/:machine/:id/attach", url.pathname), ["machine", "id"]);
    if (!m) {
      socket.destroy();
      return;
    }
    // Same CSRF gate as the HTTP write routes (csrfExempt). Native clients
    // attach with a foreign Origin (http://tauri.localhost) but authenticate via
    // a one-time attach ticket, or legacy token subprotocol fallback, so they
    // stay exempt without trusting ambient browser credentials.
    const ticket = wsTickets.takeDetails(url.searchParams.get("ticket"), m.machine, m.id);
    const ticketAuthed = ticket !== undefined;
    const requestPrincipal = ticket && config.multiUser
      ? principalById(ticket.principalId ?? "")
      : principalForRequest(req);
    if (!ticketAuthed && !csrfExempt(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (ticket?.isAuthorized?.() === false || (!ticketAuthed && !requestPrincipal)
      || ticketAuthed && requestPrincipal?.managedCredential && ticket.credentialFingerprint !== requestPrincipal.token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (config.multiUser && requestPrincipal && !principalCanUseTerminal(requestPrincipal)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const machine = byName.get(m.machine);
    if (machine && requestPrincipal?.dispatchMachines?.includes(m.machine)
      && !principalCanAccessMachine(requestPrincipal, m.machine)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy(); return;
    }
    let ticketIncarnationMatches = !ticket;
    let ownsCurrent = !config.multiUser;
    try {
      if (config.multiUser && requestPrincipal) {
        if (isRootPrincipal(requestPrincipal)) {
          const incarnation = await currentSessionIncarnation(requestPrincipal, m.machine, m.id);
          ticketIncarnationMatches = !ticket || ticket.incarnation !== undefined && ticket.incarnation === incarnation;
          ownsCurrent = incarnation !== undefined;
        } else {
          ticketIncarnationMatches = !ticket || ticket.incarnation !== undefined
            && accessStore?.sessionIncarnation(actingOwnerOf(requestPrincipal, m.machine, m.id) ?? requestPrincipal.id, m.machine, m.id) === ticket.incarnation;
          if (ticketIncarnationMatches) ownsCurrent = await ownsCurrentSession(requestPrincipal, m.machine, m.id);
        }
      }
    } catch {
      ownsCurrent = false;
    }
    if (
      !machine
      || config.multiUser && (!requestPrincipal || !ticketIncarnationMatches || !ownsCurrent)
    ) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    relayAttach(req, socket, head, machine, `/sessions/${encodeURIComponent(m.id)}/attach`, requestPrincipal, ticket?.isAuthorized);
  });

  return server;
}


/** A link must never follow a reused session id to a different creation. */
function sessionInfo(session: Record<string, unknown>, visible: (ref: SessionLineageRef) => boolean) {
  const { parent, opener } = (session.lineage as SessionLineage | undefined) ?? {};
  const link = (ref: SessionLineageRef) => ({
    machine: ref.machine, session_id: ref.session_id, session_created_at: ref.session_created_at,
    href: `/api/sessions/${encodeURIComponent(ref.machine)}/${encodeURIComponent(ref.session_id)}/info?created_at=${encodeURIComponent(ref.session_created_at)}`,
  });
  const different = opener && (opener.session_id !== parent?.session_id
    || opener.session_created_at !== parent.session_created_at);
  const tree = session.coordinator_tree as { depth: number } | undefined;
  return {
    machine: session.machine, session_id: session.id, created_at: session.created_at,
    parent: parent && visible(parent) ? link(parent) : null,
    ...(different && visible(opener) ? { opener: link(opener) } : {}),
    badge_source: session.role ? { kind: "role", role: session.role }
      : tree ? { kind: "parent", depth: tree.depth } : null,
  };
}

/** One exact row of a session list. */
const sessionRowKey = (session: Record<string, unknown>) =>
  JSON.stringify([session.machine, session.id, session.session_incarnation, session.created_at]);

/**
 * The row of a session its reader may list but not read. It is built from an allowlist, nested objects
 * included, so conversation text, titles, locations and error detail stay out, and so does any field
 * added to rows later.
 */
function listOnlySession(session: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const field of ["machine", "id", "created_at", "session_incarnation", "agent", "status",
    "last_terminal_activity_at", "activity_observed_at"]) {
    if (session[field] !== undefined) row[field] = session[field];
  }
  // aggregateSessions has already validated these two; null means that validation failed.
  const turn = session.turn_state as ActivityTurnState | null | undefined;
  if (turn !== undefined) {
    row.turn_state = turn && { phase: turn.phase, ...(turn.last_turn ? { last_turn: { outcome: turn.last_turn.outcome } } : {}) };
  }
  const startup = session.startup as StartupStatus | null | undefined;
  if (startup !== undefined) row.startup = startup && { state: startup.state };
  return row;
}

function markSessionTree(sessions: Array<Record<string, unknown>>, retained: () => readonly BoardTreeNode[]) {
  const nodes = new Map<Record<string, unknown>, BoardTreeNode>();
  for (const session of sessions) {
    // aggregateSessions has already projected the public v2 lineage.
    const lineage = session.lineage as SessionLineage | undefined;
    if (typeof session.machine !== "string" || typeof session.id !== "string" || typeof session.created_at !== "string") continue;
    nodes.set(session, {
      machine: session.machine, session_id: session.id, created_at: session.created_at,
      parent: lineage?.parent ?? null,
      coordinator: lineage?.parent === null && (session.role === "coordinator" || session.role === "domain-coordinator"),
    });
  }
  const current = [...nodes.values()];
  let tree = new BoardTree(current);
  if (current.some(node => node.parent && !tree.resolve(node.parent))) {
    // Prefer the current list over a previous board snapshot of the same session.
    const key = (node: BoardTreeNode) => JSON.stringify([node.machine, node.session_id, node.created_at]);
    const listed = new Set(current.map(key));
    tree = new BoardTree([...current, ...retained().filter(node => !listed.has(key(node)))]);
  }
  return sessions.map(session => {
    const node = nodes.get(session);
    return node ? { ...session, ...coordinatorTree(tree.chain(node)) } : session;
  });
}

// Observation must not run ownership inheritance, repair, or provider claims
// on behalf of a global reader. The durable owner remains the original one.
function observedSessions(sessions: Array<Record<string, unknown>>, store: AccessStore): Array<Record<string, unknown>> {
  return sessions.map((session) => {
    const machine = typeof session.machine === "string" ? session.machine : "";
    const id = typeof session.id === "string" ? session.id : "";
    const grant = store.sessionGrant(machine, id);
    const dispatchedBy = publicDispatchedBy(grant?.dispatcher);
    const launchedBy = publicDispatchedBy(grant?.launcher);
    return {
      ...session,
      ...(dispatchedBy ? { dispatched_by: dispatchedBy } : {}),
      ...(launchedBy ? { launched_by: launchedBy } : {}),
      // A session without an ownership row stays listed and marked, so the
      // console can point at the repairable gap instead of hiding it.
      ...(grant ? {} : { unowned: true }),
    };
  });
}

/** Whether a reader may see another owner's session. `session` is the observed daemon row, when there is one. */
type SessionAccess = (machine: string, sessionId: string, session?: Record<string, unknown>) => boolean;

function visibleSessions(
  principal: PrincipalConfig,
  sessions: Array<Record<string, unknown>>,
  store: AccessStore | null,
  viewerAccess: SessionAccess | null = null,
  globalRead = isRootPrincipal(principal),
): Array<Record<string, unknown>> {
  if (!store) return [];
  if (globalRead && !isRootPrincipal(principal)) {
    // A global reader keeps the normal upkeep of the sessions it owns or may
    // use on machines in its grant; every other session is observed exactly as
    // root observes it.
    const key = (session: Record<string, unknown>) => JSON.stringify([session.machine, session.id]);
    const granted = sessions.filter(session => typeof session.machine === "string" && principalCanAccessMachine(principal, session.machine));
    const own = new Map(visibleSessions(principal, granted, store, viewerAccess, false).map(session => [key(session), session]));
    // `read_only` is display only; every write route still decides ownership itself.
    return observedSessions(sessions, store).map(session => own.get(key(session)) ?? { ...session, read_only: true });
  }
  if (globalRead) return observedSessions(sessions, store);
  const principalId = principal.id;
  const visible = new Set<number>();
  const needsBinding = new Set<number>();
  const dispatchers = new Map<number, SessionDispatchedBy>();
  const launchers = new Map<number, SessionDispatchedBy>();
  // The principal each visible session is claimed for: the caller, or the rule
  // owner for a selected session, so ownership stays with the owner.
  const claimants = new Map<number, string>();
  const claimDirect = (session: Record<string, unknown>, index: number): boolean => {
    const machine = session.machine;
    const id = session.id;
    const incarnation = session.session_incarnation;
    const resume = session.provider_resume as { provider?: unknown; session_id?: unknown } | null | undefined;
    if (
      typeof machine !== "string"
      || typeof id !== "string"
      || typeof incarnation !== "string"
    ) return false;
    const grant = store.sessionGrant(machine, id);
    if (!grant) return false;
    const claimant = grant.principalId === principalId ? principalId
      : viewerAccess?.(machine, id, session) ? grant.principalId : undefined;
    if (claimant === undefined || (principal.interactiveTest && grant.incarnation !== incarnation)) return false;
    // A conversation change the console did not see (such as a clear)
    // leaves the grant's provider id behind; the daemon's continuity chain
    // from the granted incarnation and conversation proves the successor.
    const continuity = listedProviderContinuity(session);
    const continued = session.status === "running" && continuity !== undefined && grant.provider && grant.providerSessionId
      ? continuityConversation({ ...session, provider_continuity: continuity }, grant.provider,
        grant.incarnation, grant.providerSessionId)
      : null;
    const advanceContinuity = () => continued !== null && store.advanceSessionContinuity(
      claimant, machine, id, grant.incarnation, grant.providerSessionId!, incarnation, continued,
    );
    if (grant.incarnation === incarnation) {
      // A clear keeps the incarnation. Follow each proven one so the grant stays
      // inside the daemon's 16-link window; an unproven one still stays listed.
      advanceContinuity();
    } else {
      if (
        session.status !== "running"
        || typeof resume?.provider !== "string"
        || typeof resume.session_id !== "string"
      ) return false;
      if (
        !store.repairSessionIncarnation(
          claimant, machine, id, grant.incarnation, incarnation, resume.provider, resume.session_id,
          false, false, typeof session.runtime_started_at === "string" ? session.runtime_started_at : undefined,
        )
        && !store.ownsSession(claimant, machine, id, incarnation)
        && !advanceContinuity()
      ) return false;
    }
    visible.add(index);
    claimants.set(index, claimant);
    const dispatchedBy = publicDispatchedBy(grant.dispatcher);
    if (dispatchedBy) dispatchers.set(index, dispatchedBy);
    const launchedBy = publicDispatchedBy(grant.launcher);
    if (launchedBy) launchers.set(index, launchedBy);
    const startedAt = typeof session.runtime_started_at === "string"
      ? Date.parse(session.runtime_started_at) : NaN;
    if (
      grant.provider === null && grant.providerSessionId === null
      || Number.isFinite(startedAt) && (
        grant.runtimeStartedAt === null || startedAt > Date.parse(grant.runtimeStartedAt)
      )
    ) needsBinding.add(index);
    return true;
  };
  sessions.forEach(claimDirect);

  return sessions.flatMap((session, index) => {
    if (!visible.has(index)) return [];
    const resume = session.provider_resume as { provider?: unknown; session_id?: unknown } | null | undefined;
    if (
      typeof session.machine === "string"
      && typeof resume?.provider === "string"
      && typeof resume.session_id === "string"
    ) {
      try {
        const claimant = claimants.get(index) ?? principalId;
        // Another principal's session grant holds a conversation before any read
        // records its owner. A registered owner is not affected by such a grant.
        if (
          store.ownsProvider(claimant, session.machine, resume.provider, resume.session_id)
          || !store.heldByOtherSessionGrant(claimant, session.machine, resume.provider, resume.session_id)
        ) {
          store.claimProvider(claimant, session.machine, resume.provider, resume.session_id);
          if (
            needsBinding.has(index)
            && typeof session.id === "string"
            && typeof session.session_incarnation === "string"
          ) {
            store.bindSessionProvider(
              claimant, session.machine, session.id, session.session_incarnation,
              resume.provider, resume.session_id,
              typeof session.runtime_started_at === "string" ? session.runtime_started_at : undefined,
            );
          }
        }
      } catch {
        // A provider identity conflict must not transfer history ownership. The
        // exact live-session grant remains valid for the trusted collaborator.
      }
    }
    const dispatchedBy = dispatchers.get(index);
    const launchedBy = launchers.get(index);
    return [{
      ...session,
      ...(dispatchedBy ? { dispatched_by: dispatchedBy } : {}),
      ...(launchedBy ? { launched_by: launchedBy } : {}),
    }];
  });
}

function advanceResumedSessionOwnership(
  store: AccessStore,
  principal: PrincipalConfig,
  actsForOwner: boolean,
  machine: string,
  sessionId: string,
  previousIncarnation: string | undefined,
  nextIncarnation: unknown,
): boolean {
  const grant = store.sessionGrant(machine, sessionId);
  if (actsForOwner && (!grant || grant.incarnation !== previousIncarnation)) {
    return false;
  }
  return typeof previousIncarnation === "string"
    && typeof nextIncarnation === "string"
    && store.advanceSessionIncarnation(
      actsForOwner ? grant!.principalId : principal.id, machine, sessionId,
      previousIncarnation, nextIncarnation,
    );
}

// These daemon refusals occur before a create is started.
const DEFINITIVE_CREATE_REFUSALS = new Set(["cwd-unavailable", "invalid-agent", "unsupported-agent", "invalid-account",
  "agy-account-invalid", "agy-account-unavailable", "agy-account-exhausted", "agy-account-usage-unverified",
  "agy-account-root-unset", "agy-account-root-invalid", "agy-model-unsupported", "launch-env-key-duplicate",
  "unknown-agent-profile", "agent-profile-agent-conflict", "agent-profile-unavailable", "provider-resume-cwd-conflict",
  "provider-resume-prompt-conflict", "agent-profile-provider-root-unavailable", "invalid-session-mode",
  "session-mode-not-selectable", "session-mode-unsupported", "session-mode-resume-unsupported", "session-mode-config-invalid"]);

function claimCreatedDaemonSession(
  store: AccessStore,
  principalId: string,
  machine: string,
  result: DaemonResult,
  expectedId?: unknown,
  expectedProvider?: { readonly provider: string; readonly sessionId: string },
  startMark?: SessionStartMark,
  pending?: PendingSessionClaim,
  onClaimed?: (sessionId: string, incarnation: string) => void,
): boolean {
  const created = (result.body as {
    ok?: unknown;
    data?: { session?: Record<string, unknown> };
  } | undefined)?.data?.session;
  if (
    result.status < 200 || result.status >= 300
    || !created
    || typeof created.id !== "string"
    || typeof created.session_incarnation !== "string"
    || created.session_incarnation.length === 0
    || typeof expectedId === "string" && created.id !== expectedId
  ) return false;
  const resume = created.provider_resume as { provider?: unknown; session_id?: unknown } | undefined;
  if (expectedProvider && (resume?.provider !== expectedProvider.provider
    || resume.session_id !== expectedProvider.sessionId)) return false;
  const input = {
    principalId,
    sessions: [{
      principalId,
      machine,
      sessionId: created.id,
      incarnation: created.session_incarnation,
      ...(typeof created.runtime_started_at === "string"
        ? { runtimeStartedAt: created.runtime_started_at } : {}),
      ...(typeof resume?.provider === "string" && typeof resume.session_id === "string"
        ? { provider: resume.provider, providerSessionId: resume.session_id }
        : {}),
      ...startMark,
    }],
    providers: typeof resume?.provider === "string" && typeof resume.session_id === "string"
      ? [{ machine, provider: resume.provider, providerSessionId: resume.session_id }]
      : [],
    histories: [],
  };
  if (pending) {
    if (onClaimed) throw new Error("service start cannot use a pending child claim");
    const existing = store.sessionGrant(machine, created.id);
    if (existing) {
      const matches = existing.principalId === principalId && existing.incarnation === created.session_incarnation;
      if (matches) store.removeMatchingPendingSessionClaim(pending, existing.incarnation);
      return matches;
    }
    return store.settlePendingSessionClaim(pending, input);
  }
  store.claimImport(input, false, undefined, onClaimed ? () => onClaimed(created.id as string, created.session_incarnation as string) : undefined);
  return true;
}

function daemonSucceeded(result: DaemonResult): boolean {
  return result.status >= 200
    && result.status < 300
    && (result.body as { ok?: unknown } | undefined)?.ok !== false;
}

// The create-request form of a console root: no opener and no parent.
const CONSOLE_ROOT_LINEAGE = {
  schema_version: SESSION_LINEAGE_SCHEMA,
  opener: null,
  parent: null,
  starter: { kind: "console", via: "console" },
};

function projectCreateSessionBody(value: unknown): Record<string, unknown> | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "body";
  const raw = value as Record<string, unknown>;
  if (typeof raw.agent !== "string" || raw.agent.length === 0 || raw.agent.length > 32) return "agent";
  const body: Record<string, unknown> = { agent: raw.agent };
  if (Object.hasOwn(raw, "launch_env")) {
    const launchEnv = normalizeSessionLaunchEnv(raw.launch_env);
    if (launchEnv === undefined) return "launch_env";
    body.launch_env = launchEnv;
  }
  if (raw.workspace !== undefined) {
    const workspace = normalizeSessionWorkspace(raw.workspace);
    if (raw.workspace !== null && workspace === null) return "workspace";
    body.workspace = workspace;
  }
  if (raw.agent_profile !== undefined) {
    const agentProfile = normalizeAgentLaunchProfileId(raw.agent_profile);
    if (agentProfile === undefined) return "agent_profile";
    body.agent_profile = agentProfile;
  }
  for (const field of ["id", "cwd", "title", "prompt", "provider_resume_id", "resume_id"] as const) {
    const item = raw[field];
    if (item === undefined) continue;
    if (typeof item !== "string") return field;
    body[field] = item;
  }
  for (const field of ["notice_kind", "notice_source", "notice_id"] as const) {
    const item = raw[field];
    if (item === undefined) continue;
    if (typeof item !== "string" || item.length > 4096) return field;
    body[field] = item;
  }
  // The host validates the mode and owns its default, so any short text goes on unchanged.
  if (raw.session_mode !== undefined) {
    if (typeof raw.session_mode !== "string" || raw.session_mode.length > 64) return "session_mode";
    body.session_mode = raw.session_mode;
  }
  if (raw.agent_args !== undefined) {
    if (!Array.isArray(raw.agent_args) || !raw.agent_args.every((item) => typeof item === "string")) return "agent_args";
    // A launch profile owns its whole launch command, so the browser may not append
    // to it — the same reason agent_bin, provider_config_dir and readiness_args are
    // dropped above. Without this the profile's own argv is only the prefix of
    // whatever a caller supplies.
    if (body.agent_profile === undefined) {
      if (!acceptsAgentArgs(raw.agent, raw.agent_args)) return "agent_args";
      body.agent_args = raw.agent_args;
    }
  }
  if (raw.title_state !== undefined) {
    const titleState = normalizeSessionTitleState(raw.title_state);
    if (!titleState) return "title_state";
    body.title_state = titleState;
  }
  const account = projectAccount(raw, body);
  return account === true ? body : account || "account";
}

// Keep only display labels, never the raw user agent.
function browserDeviceName(agent = ""): string {
  const browser = /Edg(A|iOS)?\//.test(agent) ? "Edge"
    : /Firefox\/|FxiOS\//.test(agent) ? "Firefox"
    : /Chrome\/|CriOS\//.test(agent) ? "Chrome"
    : /Safari\//.test(agent) ? "Safari" : "Browser";
  const platform = /Android/.test(agent) ? "Android"
    : /iPhone|iPad|iPod/.test(agent) ? "iOS"
    : /Windows/.test(agent) ? "Windows"
    : /Macintosh/.test(agent) ? "macOS"
    : /Linux/.test(agent) ? "Linux" : undefined;
  return platform ? `${browser} on ${platform}` : browser;
}

function sessionCookie(id: string, maxAge: number, secure: boolean): string {
  return serializeSetCookie(SESSION_COOKIE, id, {
    httpOnly: true,
    sameSite: "Strict",
    secure,
    path: "/",
    maxAge,
  });
}

interface ReachableSendResult {
  readonly status?: number;
  readonly ok?: boolean;
  readonly data: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

async function sendReachableData(
  res: ServerResponse,
  reader: HostReader | null,
  empty: Record<string, unknown>,
  fetchData: (reader: HostReader) => Promise<ReachableSendResult> | ReachableSendResult,
): Promise<void> {
  if (!reader) {
    sendJson(res, 200, { ok: true, data: { ...empty, reachable: false } });
    return;
  }
  try {
    const result = await fetchData(reader);
    sendJson(res, result.status ?? 200, {
      ok: result.ok ?? true,
      ...(result.error ? { error: result.error } : {}),
      data: { ...result.data, reachable: true },
    });
  } catch (err) {
    sendJson(res, 200, { ok: true, data: { ...empty, reachable: false, error: (err as Error).message } });
  }
}

function methodNotAllowed(res: ServerResponse): void {
  sendJson(res, 405, { ok: false, error: { message: "method not allowed" } });
}
