import { once } from "node:events";
import { request as requestHttp, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import type { MachineConfig } from "./config.ts";
import { redactDebugPath, type DebugEventInput } from "./debugEvents.ts";
import { authedFetch, debugFailureClass, noteFailureClass, type LimitedRequestBody } from "./http.ts";
import type { MachineHealth } from "./machineHealth.ts";
import {
  normalizeAgentLaunchProfiles,
  normalizeAgentSessionCapabilities,
  normalizeResumeBlockedReason,
  projectPublicAgentSession,
  type MachineStatus,
} from "@agent-console/shared/api";

// Thin client for a machine's `agent-session serve` daemon. The edge injects the
// per-machine bearer token here; the browser never sees it.
export interface DaemonResult {
  readonly status: number;
  readonly body: unknown;
}

export const DEFAULT_DAEMON_TIMEOUT_MS = 10_000;
// A session delete or archive can wait 5 s for a conversation-archive job, then
// take 8 s to stop the runtime and 1 s to verify that it ended.
export const SESSION_REMOVAL_TIMEOUT_MS = 25_000;
// The session-list poll runs on a short interval and fans out to every machine
// at once, so it uses a tighter deadline than one-shot control calls: a sleeping
// spoke should trip its breaker fast, not hold the whole poll for 10s.
const LIST_PROBE_TIMEOUT_MS = 3_000;

export interface DaemonDebugContext {
  readonly requestId: string;
  readonly record: (event: DebugEventInput) => void;
}

interface DaemonFetchOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly bodyStream?: LimitedRequestBody;
  readonly contentType?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly debug?: DaemonDebugContext;
  /**
   * When false the transport failure stays raw: the call site owns its own
   * deadline and answers the failure itself (the attachment upload stream), so
   * a stalled transfer keeps the route's own error answer instead of ending
   * the request with the machine-unreachable gateway error. Defaults to
   * reporting.
   */
  readonly reportUnreachable?: boolean;
}

/**
 * A daemon call that failed at the transport level: the machine could not be
 * reached or did not answer within its deadline. Routes answer it with a
 * gateway error instead of an internal one. The message stays the transport
 * error's own, so machine statuses and existing consumers see no change; the
 * route is the redacted daemon path without any query.
 */
export class DaemonUnreachableError extends Error {
  readonly machine: string;
  readonly route: string;
  readonly timedOut: boolean;
  constructor(machine: string, route: string, timedOut: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "DaemonUnreachableError";
    this.machine = machine;
    this.route = route;
    this.timedOut = timedOut;
  }
}

// The dashboard polls read routes every 30 s, so a machine that stays away
// must not repeat the log line on every poll: one line per outage, naming the
// machine and the route that first saw it. Any answered result closes the
// episode, so a later outage logs again. The line is written where the failed
// call ends the request with the gateway error, never where the failure is
// typed: a route that swallows the failure on its own deadline must not name
// an online machine.
const unreachableEpisodes = new Set<string>();

function timedOutDaemonFailure(err: unknown): boolean {
  if (err instanceof DOMException) return err.name === "AbortError";
  return err instanceof Error && err.message.includes("timed out");
}

// A short, stable label for the log line: the transport error's own text can
// carry an address or a port, so only a system error code (ECONNREFUSED) or
// the error name ever reaches the log.
function transportFailureCode(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause as { code?: unknown } | undefined;
    if (cause && typeof cause.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(cause.code)) return cause.code;
    return err.name || "error";
  }
  return "error";
}

function typeDaemonUnreachable(machine: MachineConfig, route: string, err: unknown): DaemonUnreachableError {
  // A daemon path can carry a search text or a local path in its query, so
  // the typed error carries the redacted route only.
  const safeRoute = redactDebugPath(route);
  return new DaemonUnreachableError(machine.name, safeRoute, timedOutDaemonFailure(err), err);
}

/**
 * Writes the once-per-outage machine-unreachable log line. The server calls
 * this where a typed failure ends the request with the gateway error, so the
 * line names a machine only when a client actually saw the outage.
 */
export function reportDaemonUnreachable(err: DaemonUnreachableError): void {
  if (unreachableEpisodes.has(err.machine)) return;
  unreachableEpisodes.add(err.machine);
  console.error(JSON.stringify({
    code: "machine-unreachable",
    machine: err.machine,
    route: err.route,
    timed_out: err.timedOut,
    error: transportFailureCode(err.cause),
  }));
}

function durationMs(started: number): number {
  return performance.now() - started;
}

function parseDaemonText(status: number, text: string): DaemonResult {
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: false, error: { message: "non-JSON response from daemon" } };
    }
  }
  return { status, body: parsed };
}

async function parseDaemonResponse(res: Response): Promise<DaemonResult> {
  return parseDaemonText(res.status, await res.text());
}

async function parseStreamingDaemonResponse(res: IncomingMessage): Promise<DaemonResult> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return parseDaemonText(res.statusCode ?? 502, Buffer.concat(chunks).toString("utf8"));
}

async function streamDaemonRequest(
  url: string,
  token: string,
  method: string,
  contentType: string | undefined,
  upload: LimitedRequestBody,
  timeoutMs: number,
): Promise<DaemonResult> {
  return await new Promise<DaemonResult>((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === "https:" ? requestHttps : requestHttp;
    let responseStarted = false;
    let settled = false;
    let timedOut = false;
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (contentType) headers["content-type"] = contentType;
    const outgoing = request(target, { method, headers }, (response) => {
      responseStarted = true;
      upload.cancel();
      if (!outgoing.writableEnded) outgoing.end();
      void parseStreamingDaemonResponse(response).then(resolveOnce, rejectOnce);
    });
    const cleanup = (): void => {
      clearTimeout(timer);
      upload.signal.removeEventListener("abort", onUploadAbort);
    };
    const resolveOnce = (result: DaemonResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const rejectOnce = (error: unknown): void => {
      if (settled) return;
      settled = true;
      if (timedOut) noteFailureClass(error, "timeout");
      else if (upload.signal.aborted) noteFailureClass(error, "aborted");
      upload.cancel();
      cleanup();
      reject(error);
    };
    const onUploadAbort = (): void => {
      const reason = upload.signal.reason;
      outgoing.destroy(reason instanceof Error ? reason : new Error("attachment upload aborted"));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      outgoing.destroy(new Error("daemon request timed out"));
    }, timeoutMs);
    timer.unref();
    outgoing.once("error", (error) => {
      if (!responseStarted) rejectOnce(error);
    });
    if (upload.signal.aborted) onUploadAbort();
    else upload.signal.addEventListener("abort", onUploadAbort, { once: true });

    void (async () => {
      try {
        for await (const chunk of upload.body) {
          if (responseStarted) break;
          if (!outgoing.write(chunk)) await once(outgoing, "drain");
        }
        if (!responseStarted && !outgoing.writableEnded) outgoing.end();
      } catch (error) {
        if (!responseStarted) outgoing.destroy(error as Error);
      }
    })();
  });
}

export async function daemonFetch(
  machine: MachineConfig,
  path: string,
  init?: DaemonFetchOptions,
): Promise<DaemonResult> {
  if (machine.fixtureOffline) throw new Error("offline (test fixture host is never contacted)");
  let body: string | Buffer | undefined;
  let contentType = init?.contentType;
  if (init?.body !== undefined) {
    if (Buffer.isBuffer(init.body)) {
      body = init.body;
    } else {
      contentType = "application/json";
      body = JSON.stringify(init.body);
    }
  }
  const started = performance.now();
  const method = init?.method ?? "GET";
  try {
    const result = init?.bodyStream
      ? await streamDaemonRequest(
          `${machine.url}${path}`,
          machine.token,
          method,
          contentType,
          init.bodyStream,
          init.timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS,
        )
      : await authedFetch(
          `${machine.url}${path}`,
          parseDaemonResponse,
          {
            token: machine.token,
            timeoutMs: init?.timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS,
            signal: init?.signal,
            contentType,
            body,
            method,
          },
        );
    init?.debug?.record({
      source: "daemon",
      request_id: init.debug.requestId,
      method,
      route: path,
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      duration_ms: durationMs(started),
      machine: machine.name,
      errorEnvelope: result.status >= 400 && result.body && typeof result.body === "object"
        ? { ok: false, error: { code: (result.body as { error?: { code?: unknown } }).error?.code } }
        : undefined,
    });
    // The daemon answered, so any open outage episode for this machine ends.
    unreachableEpisodes.delete(machine.name);
    return result;
  } catch (err) {
    const failureClass = debugFailureClass(err, "network");
    noteFailureClass(err, failureClass);
    init?.debug?.record({
      source: "daemon",
      request_id: init.debug.requestId,
      method,
      route: path,
      status: null,
      ok: false,
      duration_ms: durationMs(started),
      machine: machine.name,
      error: failureClass,
    });
    // A caller cancellation (for example the client going away) is not an
    // outage: it keeps its raw error and leaves the episode state alone.
    if (init?.signal?.aborted) throw err;
    // Nor is a failure the route answers itself: the attachment upload keeps
    // its raw error so the outage reporting never sees a stalled transfer.
    if (init?.reportUnreachable === false) throw err;
    throw typeDaemonUnreachable(machine, path, err);
  }
}

/** Read a draft without decoding or re-encoding its response bytes. */
export async function daemonFetchBytes(machine: MachineConfig, path: string): Promise<{ status: number; body: Buffer; contentType: string }> {
  if (machine.fixtureOffline) throw new Error("offline (test fixture host is never contacted)");
  try {
    const result = await authedFetch(`${machine.url}${path}`, async response => ({
      status: response.status,
      body: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
    }), { token: machine.token, timeoutMs: DEFAULT_DAEMON_TIMEOUT_MS });
    unreachableEpisodes.delete(machine.name);
    return result;
  } catch (err) {
    throw typeDaemonUnreachable(machine, path, err);
  }
}

function dataOf(body: unknown): Record<string, unknown> | undefined {
  if (body && typeof body === "object" && "data" in body) {
    const d = (body as { data: unknown }).data;
    if (d && typeof d === "object") {
      return d as Record<string, unknown>;
    }
  }
  return undefined;
}

export interface AggregatedSessions {
  readonly sessions: Array<Record<string, unknown>>;
  readonly machines: MachineStatus[];
}

function observedAt(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 || month > 12 || day < 1 || day > (daysInMonth[month - 1] ?? 0) ||
    Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59 ||
    Number(offsetHourText ?? 0) > 23 || Number(offsetMinuteText ?? 0) > 59
  ) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

export async function machineAdvertisesAgentLaunchProfile(
  machine: MachineConfig,
  id: string,
  agent: string,
  requireProviderResumeImport = false,
  debug?: DaemonDebugContext,
): Promise<boolean> {
  const res = await daemonFetch(machine, "/sessions", {
    timeoutMs: LIST_PROBE_TIMEOUT_MS,
    debug,
  });
  if (res.status !== 200) return false;
  const data = dataOf(res.body);
  const profiles = normalizeAgentLaunchProfiles(data?.agent_profiles);
  const capabilities = normalizeAgentSessionCapabilities(data?.capabilities);
  return profiles.some((profile) => (
    profile.id === id
    && profile.agent === agent
    && (
      !requireProviderResumeImport
      || (
        capabilities.profile_resume_import === true
        && profile.provider_resume_import_supported === true
      )
    )
  ));
}

// The daemon's provider continuity for a listed session. It proves ownership
// advancement after a runtime replacement but is not part of the public
// projection, so it travels beside the projected object and never reaches a
// response.
const listedContinuity = new WeakMap<Record<string, unknown>, unknown>();
export function listedProviderContinuity(session: Record<string, unknown>): unknown {
  return listedContinuity.get(session);
}

// Fan list out to every configured machine, tag each session with its machine,
// and never let one machine being down fail the whole view (Task 3.1: keep the
// multi-machine shape from the start).
//
// When a `health` breaker is supplied, a machine that recently failed to answer
// is skipped without a network round-trip until its cooldown elapses, so a
// sleeping/moved laptop spoke never stalls the shared poll. Only a failure that
// stalled the probe trips the breaker; a fast one (a restarting daemon refusing
// the connection) leaves the machine probed, and a reachable response (including
// a fast non-200) clears it so the machine surfaces its real status.
export async function aggregateSessions(
  machines: readonly MachineConfig[],
  health?: MachineHealth,
  debug?: DaemonDebugContext,
  signal?: AbortSignal,
): Promise<AggregatedSessions> {
  const results = await Promise.all(
    machines.map(async (m): Promise<{ status: MachineStatus; sessions: Array<Record<string, unknown>> }> => {
      if (m.active === false) return { status: { name: m.name, ok: false, active: false }, sessions: [] };
      if (m.fixtureOffline) {
        return { status: { name: m.name, ok: false, error: "offline (cooling down after a failed probe)" }, sessions: [] };
      }
      if (health && !health.shouldProbe(m.name)) {
        return {
          status: { name: m.name, ok: false, error: "offline (cooling down after a failed probe)" },
          sessions: [],
        };
      }
      const probeStartedAt = health?.now() ?? 0;
      try {
        const res = await daemonFetch(m, "/sessions", { timeoutMs: LIST_PROBE_TIMEOUT_MS, debug, signal });
        const data = dataOf(res.body);
        const list = Array.isArray(data?.sessions) ? (data.sessions as Array<Record<string, unknown>>) : [];
        const observation = observedAt(data?.observed_at);
        const agentProfiles = normalizeAgentLaunchProfiles(data?.agent_profiles);
        const capabilities = { ...normalizeAgentSessionCapabilities(data?.capabilities) };
        // Reachability alone cannot authorize an explicit agy account.
        if ((res.body as { ok?: unknown } | null)?.ok !== true || !Array.isArray(data?.sessions)) {
          delete capabilities.agy_create_account;
        }
        // Reachable (the daemon answered), so the breaker resets even on a
        // non-200 — that error is fast and informative, not a stall.
        health?.recordSuccess(m.name);
        if (res.status !== 200) {
          return { status: { name: m.name, ok: false, error: `daemon status ${res.status}` }, sessions: [] };
        }
        return {
          status: {
            name: m.name,
            ok: true,
            ...(observation ? { observed_at: observation } : {}),
            ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
            ...(agentProfiles.length > 0 ? { agent_profiles: agentProfiles } : {}),
          },
          sessions: list.map((s) => {
            const session = projectPublicAgentSession(s);
            if (capabilities.last_message !== true) delete session.last_message;
            if (session.title_state_supported !== true) {
              delete session.title_state_supported;
            }
            const resumeBlockedReason = capabilities.resume_blocked_reason === true
              ? normalizeResumeBlockedReason(session.resume_blocked_reason)
              : undefined;
            delete session.resume_blocked_reason;
            const listed = {
              ...session,
              ...(resumeBlockedReason ? { resume_blocked_reason: resumeBlockedReason } : {}),
              machine: m.name,
              ...(observation ? { activity_observed_at: observation } : {}),
            };
            if (s.provider_continuity !== undefined) listedContinuity.set(listed, s.provider_continuity);
            return listed;
          }),
        };
      } catch (err) {
        // Connection/timeout failure: a stalled probe opens the breaker so the
        // next polls fast-fail this machine instead of each waiting out the
        // deadline. A fast failure does not, so the machine is not locked out
        // for the cooldown after it is already back.
        if (health && !signal?.aborted) health.recordFailure(m.name, health.now() - probeStartedAt);
        return { status: { name: m.name, ok: false, error: (err as Error).message }, sessions: [] };
      }
    }),
  );
  return {
    sessions: results.flatMap((r) => r.sessions),
    machines: results.map((r) => r.status),
  };
}
