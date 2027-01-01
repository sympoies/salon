// Edge extension points (docs/package-boundary.md#edge-extensions).
//
// A distribution entry builds extensions (reading its own environment) and
// passes them to createEdgeServer; core never imports them. Extension routes
// run only after core authentication, permission, machine-scoping and CSRF
// checks, and can never shadow a core route.
import type { BoardView } from "./board/query.ts";
import type { PromptReceipt } from "@agent-console/shared/prompt-receipt";
import type { deliveryState, SharedOutboxState } from "@agent-console/shared/shared-outbox";
import type { AccountProvider, UsageProvider, ProviderUsage } from "@agent-console/shared/api";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AGENT_CONSOLE_PERMISSIONS } from "@agent-console/shared/api";
import { matchApiRoute } from "./apiRoutes.ts";
import { matchPath } from "./http.ts";

export type EdgeRouteMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface EdgeOutboxTarget {
  readonly machine: string;
  readonly sessionId: string;
  readonly sessionIncarnation: string;
}

export interface EdgeOutboxSource {
  readonly channel: string;
  readonly label: string;
  /** Trusted adapter text, including any separator. Prepended once on admission. */
  readonly prefix: string;
}

export interface EdgeOutboxInputKey {
  readonly channel: string;
  readonly inputId: string;
}

export interface EdgeOutboxInput {
  readonly inputId: string;
  readonly target: EdgeOutboxTarget;
  readonly text: string;
  readonly source: EdgeOutboxSource;
  /** Only for a route with `outboxOwnerDispatch`: the target's owner as asserted by the extension's authority. */
  readonly ownerPrincipalId?: string;
  /**
   * The Telegram message this input came from: a positive decimal string of at most 19 digits without
   * leading zeros. Only an archive label for the daemon. It is unique within one chat, so it is never a key.
   */
  readonly telegramMessageId?: string;
}

export interface EdgeOutboxRecord {
  readonly inputId: string;
  readonly target: EdgeOutboxTarget;
  readonly source: EdgeOutboxSource;
  readonly outboxIntentId: string;
  readonly state: SharedOutboxState;
  readonly deliveryState: typeof deliveryState[SharedOutboxState];
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly requestId: string | null;
  readonly receipt: PromptReceipt | null;
  readonly errorCode: string | null;
}

export type EdgeOutboxError =
  | { readonly status: 400; readonly code: "invalid-request" }
  | { readonly status: 401; readonly code: "unauthenticated" }
  | { readonly status: 403; readonly code: "forbidden" }
  | { readonly status: 404; readonly code: "input-not-found" }
  | { readonly status: 409; readonly code: "input-id-conflict" | "session-changed" | "provider-unsupported" | "lifecycle-pending" | "outbox-principal-changed" }
  | { readonly status: 413; readonly code: "input-too-large" }
  | { readonly status: 503; readonly code: "target-unavailable" | "durability-unavailable" | "maintenance" }
  | { readonly status: 507; readonly code: "capacity-exceeded" };

export type EdgeOutboxResult<Status extends 200 | 201> =
  | { readonly ok: true; readonly status: Status; readonly record: EdgeOutboxRecord }
  | { readonly ok: false; readonly status: EdgeOutboxError["status"]; readonly error: EdgeOutboxError };

/** Only a count: whose replies they are, and what they say, stays in core. */
export type EdgeOutboxPendingResult =
  | { readonly ok: true; readonly status: 200; readonly count: number }
  | { readonly ok: false; readonly status: EdgeOutboxError["status"]; readonly error: EdgeOutboxError };

export interface EdgeOutbox {
  /** Durably enqueue on a write route, or return the existing record for an identical input. */
  admit(input: EdgeOutboxInput): Promise<EdgeOutboxResult<200 | 201>>;
  /** Read the input owned by this request's principal and extension. */
  get(key: EdgeOutboxInputKey): Promise<EdgeOutboxResult<200>>;
  /**
   * Count the `queued`, `sending` and `unknown` replies of every principal on one exact session
   * incarnation that this request's principal may use itself. The count is a snapshot, not a lock.
   */
  pendingFor(target: EdgeOutboxTarget): Promise<EdgeOutboxPendingResult>;
}

export interface EdgeConversationTarget extends EdgeOutboxTarget {
  /** The exact created_at value advertised by the session list. */
  readonly sessionCreatedAt: string;
}

/** How the edge authenticates requests. Only `multi-user` tells principals apart. */
export type EdgeAccessMode = "single-user" | "multi-user" | "open-access";

/**
 * The exact scoped intent an extension-owned route is submitting. The dynamic
 * submission scope resolves this before admission, before a retry that would
 * submit, and before dispatching unattempted work; it never sees a replacement
 * target. Only a strict `true` authorizes, so a changed or unavailable scope
 * refuses the work instead of dispatching it.
 */
export interface EdgeSubmissionScopeContext {
  /** The principal the scoped intent dispatches as (the owner for an on-behalf grant). */
  readonly principalId: string;
  /**
   * The same principal under the identity decoration hooks receive: `principalId` in multi-user
   * mode, `operator` otherwise. A multi-user principal may also be named `operator`, so check
   * `accessMode` before matching the operator's own claim.
   */
  readonly mappedPrincipalId: string;
  readonly accessMode: EdgeAccessMode;
  /** The exact original target the intent is bound to. */
  readonly target: EdgeOutboxTarget;
  /** The installed route grant that produced this scope, exactly as persisted at admission. */
  readonly grant: {
    readonly routeKey: string;
    readonly permission: string;
    /** Present only for an on-behalf admission, whose target principal is the owner. */
    readonly callerPrincipalId?: string;
  };
}

/** `list` shows only that the session exists, who it is and its status. `read` also opens its text. */
export type EdgeManagedSessionAccessKind = "read" | "list" | "send";

/** One question about managed access: may this principal read, list or send to this exact live session now? */
export interface EdgeManagedSessionAccessContext {
  readonly principalId: string;
  readonly access: EdgeManagedSessionAccessKind;
  /** The exact live session, from one row of the daemon's session list. */
  readonly target: EdgeConversationTarget;
}

export type EdgeFirstReplyQuery = { readonly target: EdgeConversationTarget } & (
  | { readonly outboxIntentId: string; readonly receiptRequestId?: never }
  | { readonly receiptRequestId: string; readonly outboxIntentId?: never }
);

export const EDGE_FIRST_REPLY_MAX_TEXT_BYTES = 16 * 1024;

export interface EdgeAssistantReply {
  readonly event_id: string;
  /** Unix milliseconds verified to increase in the observed assistant history. */
  readonly order: number;
  readonly text: string;
  readonly created_at: string;
}

export type EdgeFirstReplyResult =
  | { readonly status: "found"; readonly reply: EdgeAssistantReply }
  | { readonly status: "none_yet" | "wrong_incarnation" | "invalid_request" | "unauthenticated" | "forbidden" }
  | {
    readonly status: "unavailable";
    readonly reason: "durability_unavailable" | "receipt_missing" | "receipt_not_submitted"
      | "session_unavailable" | "provider_order_unavailable" | "history_unavailable"
      | "history_order_unavailable" | "receipt_not_in_history";
  };

export interface EdgeConversation {
  /** Read the first assistant text message after this extension's submitted input. */
  firstReplyAfter(query: EdgeFirstReplyQuery): Promise<EdgeFirstReplyResult>;
}

export interface EdgeRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: EdgeRouteMethod;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly principal: { readonly id: string; readonly permissions: readonly string[] };
  readonly requestId: string;
  readonly outbox: EdgeOutbox;
  readonly conversation: EdgeConversation;
  sendJson(status: number, body: unknown): void;
  /** Recheck the captured credential immediately before a side effect after an asynchronous operation. */
  assertAuthorized(): void;
  /** Rechecks authorization after reading; revoked credentials reject instead of returning a body. */
  readJsonBody(limitBytes?: number): Promise<unknown>;
}

export interface EdgeRoute {
  readonly id: string;
  /**
   * `matchPath` syntax under /api/; new routes should use /api/ext/<extension id>/.
   * Core scopes `:machine` to machines the principal may use and, in multi-user
   * mode, `:machine` + `:id` to sessions the principal owns, as for core routes.
   */
  readonly pattern: string;
  readonly methods: readonly EdgeRouteMethod[];
  /** A core permission or one this extension declares; multi-user principals need it. */
  readonly permission: string;
  /**
   * Default off. When true, `outbox.admit` requires `ownerPrincipalId` and admits for that
   * principal only while it owns the exact target session incarnation; the caller is kept for audit.
   */
  readonly outboxOwnerDispatch?: boolean;
  /**
   * Default off, separate from `outboxOwnerDispatch`. When true, `conversation.firstReplyAfter` may read the
   * first reply after an on-behalf record's own submission receipt; the facade rechecks every on-behalf
   * condition on each read and never reads any other part of the owner's history.
   */
  readonly outboxOwnerReplyRead?: boolean;
  handle(ctx: EdgeRouteContext): Promise<void> | void;
}

export interface EdgeCapabilityContext {
  readonly principal: { readonly id: string; readonly permissions: readonly string[] };
  /** Whether the principal holds a permission; single-user and open access hold every one. */
  can(permission: string): boolean;
}

export interface EdgeDecorationContext {
  readonly principal: { readonly id: string; readonly permissions: readonly string[] };
  readonly global: boolean;
  readonly multiUser: boolean;
  readonly machines: readonly string[];
  can(permission: string): boolean;
  /** Token-free ownership lookup for scoped display metadata. */
  ownerOf(machine: string, sessionId: string): string | undefined;
}

export interface SessionAccountRequest {
  readonly machine: string;
  readonly provider: AccountProvider | "agy";
  /** `null` when the session starts on the machine's default account. */
  readonly account: string | null;
}

export interface EdgeExtension {
  readonly id: string;
  /** Scoped display metadata. Core response fields win over returned metadata. */
  decorateSessions?(ctx: EdgeDecorationContext, sessions: Array<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined;
  decorateBoard?(ctx: EdgeDecorationContext, view: BoardView): Readonly<Record<string, unknown>> | undefined;
  /** Select the primary usage providers synchronously from already-held data. */
  usageProviders?(ctx: EdgeDecorationContext, refresh: boolean): readonly UsageProvider[] | undefined;
  /** Compose the in-flight usage read, then core applies host visibility scoping. */
  decorateUsage?(ctx: EdgeDecorationContext, providers: Promise<ProviderUsage[]>, refresh: boolean): Promise<ProviderUsage[]>;
  /** Principal permissions this extension introduces; principals may then be configured with them. */
  readonly permissions?: readonly string[];
  /** Declared permissions the distribution exposes in authenticated client identity. */
  readonly clientPermissions?: readonly string[];
  /**
   * Refuse the provider account a session starts on: the one a create or switch
   * selects, the one a stored session resumes with, or the machine's default. Core
   * calls it before the daemon starts or changes the session; a returned string
   * refuses with that reason (a bounded message the extension owns), `undefined`
   * allows it. A throw or rejection refuses without exposing its text.
   */
  checkSessionAccount?(request: SessionAccountRequest): string | undefined | Promise<string | undefined>;
  readonly routes?: readonly EdgeRoute[];
  /** Flags the session list's `capabilities` gains for this principal; a core flag of the same name wins. */
  sessionCapabilities?(ctx: EdgeCapabilityContext): Readonly<Record<string, unknown>> | undefined;
  /**
   * Opt-in dynamic submission scope for this extension's owned outbox intents. Core
   * resolves it server-side before admitting scoped intent, before accepting a retry
   * that would submit, and before dispatching unattempted work; an already-attempted
   * uncertain attempt still reconciles against its original receipt unchanged. Only a
   * strict `true` authorizes, so a changed or unavailable scope refuses the work without
   * dispatching it or choosing a replacement target. An extension without this hook keeps
   * the static grant checks alone, exactly as before.
   */
  submissionScope?(ctx: EdgeSubmissionScopeContext): boolean | Promise<boolean>;
  /**
   * Grants a managed principal access to one exact live session that no stored grant covers. Core asks
   * only after its own machine, owner and principal checks pass. Only a strict `true` allows; a throw,
   * a Promise or any other value refuses. Core asks a managed reader's question as `read`, and for the
   * session list also as `list` when `read` is refused. It asks a send-only principal's as `send`. One
   * answer never covers another kind.
   *
   * The hook is synchronous. One list request may call it twice per eligible session row, and queued
   * input asks again on every delivery check, so answer from data already held and do not read the
   * source again on every call. A refusal ends queued input for good. Core never stores an answer.
   * At most one extension may implement the hook.
   */
  managedSessionAccess?(ctx: EdgeManagedSessionAccessContext): boolean;
}

export interface RegisteredEdgeRoute extends EdgeRoute {
  /** `<extension id>:<route id>` */
  readonly key: string;
}

export interface EdgeRouteMatch {
  /** Absent when the path matches but no route on it accepts the method. */
  readonly route?: RegisteredEdgeRoute;
  readonly methodAllowed: boolean;
  readonly params: Readonly<Record<string, string>>;
}

export interface EdgeExtensionRegistry {
  readonly extensions: readonly EdgeExtension[];
  /** Permissions declared by extensions, in registration order. */
  readonly permissions: readonly string[];
  readonly routes: readonly RegisteredEdgeRoute[];
  match(path: string, method: string): EdgeRouteMatch | null;
  /** The extensions' session list capabilities, in registration order; an earlier one keeps its key. */
  sessionCapabilities(ctx: EdgeCapabilityContext): Readonly<Record<string, unknown>>;
  /** The first extension refusal for the account a session starts on, or `undefined` when none refuses. */
  checkSessionAccount(request: SessionAccountRequest): Promise<string | undefined>;
  /** Whether any extension implements `checkSessionAccount`. */
  readonly checksSessionAccount: boolean;
  /** Whether an extension implements `managedSessionAccess`. */
  readonly checksManagedSessionAccess: boolean;
  /** The extension's answer, where anything but a strict `true` is a refusal. Never throws. */
  managedSessionAccess(ctx: EdgeManagedSessionAccessContext): boolean;
}

const EXTENSION_ID = /^[a-z][a-z0-9-]*$/;
const ROUTE_ID = /^[a-z][a-z0-9-]*$/;
const PERMISSION = /^[a-z][a-z0-9_]*$/;
const METHODS = new Set<string>(["GET", "POST", "PUT", "DELETE"]);
const CORE_PERMISSIONS = new Set<string>(AGENT_CONSOLE_PERMISSIONS);

/** A concrete path that a pattern matches, for overlap checks. */
function samplePath(pattern: string): string {
  return pattern.split("/").map((part) => part.startsWith(":") ? "x" : part).join("/");
}

function overlaps(a: EdgeRoute, b: EdgeRoute): boolean {
  return (matchPath(a.pattern, samplePath(b.pattern)) !== null || matchPath(b.pattern, samplePath(a.pattern)) !== null)
    && a.methods.some((method) => b.methods.includes(method));
}

export function createEdgeExtensionRegistry(extensions: readonly EdgeExtension[]): EdgeExtensionRegistry {
  const ids = new Set<string>();
  const permissions: string[] = [];
  const routes: RegisteredEdgeRoute[] = [];
  let accessExtension: EdgeExtension | undefined;
  for (const extension of extensions) {
    if (!EXTENSION_ID.test(extension.id)) throw new Error(`invalid edge extension id "${extension.id}"`);
    if (ids.has(extension.id)) throw new Error(`duplicate edge extension id "${extension.id}"`);
    ids.add(extension.id);
    if (extension.managedSessionAccess !== undefined) {
      if (typeof extension.managedSessionAccess !== "function") throw new Error(`${extension.id}: managedSessionAccess must be a function`);
      if (accessExtension) throw new Error(`${extension.id}: managedSessionAccess is already implemented by ${accessExtension.id}`);
      accessExtension = extension;
    }
    for (const permission of extension.permissions ?? []) {
      if (!PERMISSION.test(permission)) throw new Error(`${extension.id}: invalid permission "${permission}"`);
      if (CORE_PERMISSIONS.has(permission)) throw new Error(`${extension.id}: permission "${permission}" is a core permission`);
      if (permissions.includes(permission)) throw new Error(`${extension.id}: permission "${permission}" is already declared`);
      permissions.push(permission);
    }
    const own = new Set(extension.permissions ?? []);
    for (const permission of extension.clientPermissions ?? []) {
      if (!own.has(permission)) throw new Error(`${extension.id}: undeclared client permission "${permission}"`);
    }
    const routeIds = new Set<string>();
    for (const route of extension.routes ?? []) {
      const key = `${extension.id}:${route.id}`;
      if (!ROUTE_ID.test(route.id) || routeIds.has(route.id)) throw new Error(`${key}: invalid or duplicate route id`);
      routeIds.add(route.id);
      if (!route.pattern.startsWith("/api/")) throw new Error(`${key}: pattern ${route.pattern} must start with /api/`);
      if (route.methods.length === 0 || !route.methods.every((method) => METHODS.has(method))) {
        throw new Error(`${key}: methods must be a non-empty subset of GET, POST, PUT, DELETE`);
      }
      if (typeof route.permission !== "string") throw new Error(`${key}: permission is required`);
      if (route.outboxOwnerDispatch !== undefined && typeof route.outboxOwnerDispatch !== "boolean") {
        throw new Error(`${key}: outboxOwnerDispatch must be a boolean`);
      }
      if (route.outboxOwnerReplyRead !== undefined && typeof route.outboxOwnerReplyRead !== "boolean") {
        throw new Error(`${key}: outboxOwnerReplyRead must be a boolean`);
      }
      if (!CORE_PERMISSIONS.has(route.permission) && !own.has(route.permission)) {
        throw new Error(`${key}: undeclared permission "${route.permission}"`);
      }
      if (matchApiRoute(samplePath(route.pattern), route.methods[0]!)) {
        throw new Error(`${key}: pattern ${route.pattern} collides with core route`);
      }
      const clash = routes.find((other) => overlaps(other, route));
      if (clash) throw new Error(`${key}: pattern ${route.pattern} collides with extension route ${clash.key}`);
      routes.push(Object.freeze({ ...route, key }));
    }
  }
  return Object.freeze({
    extensions: Object.freeze([...extensions]),
    permissions: Object.freeze(permissions),
    routes: Object.freeze(routes),
    match(path: string, method: string): EdgeRouteMatch | null {
      let pathMatch: Readonly<Record<string, string>> | null = null;
      for (const route of routes) {
        const params = matchPath(route.pattern, path);
        if (!params) continue;
        if ((route.methods as readonly string[]).includes(method)) return { route, methodAllowed: true, params };
        pathMatch ??= params;
      }
      return pathMatch ? { methodAllowed: false, params: pathMatch } : null;
    },
    checksSessionAccount: extensions.some(extension => extension.checkSessionAccount !== undefined),
    async checkSessionAccount(request: SessionAccountRequest): Promise<string | undefined> {
      for (const extension of extensions) {
        if (!extension.checkSessionAccount) continue;
        try {
          const refusal = await extension.checkSessionAccount(request);
          if (refusal !== undefined) return refusal.slice(0, 200);
        } catch { return "account check unavailable"; }
      }
      return undefined;
    },
    checksManagedSessionAccess: accessExtension !== undefined,
    managedSessionAccess(ctx: EdgeManagedSessionAccessContext): boolean {
      try {
        const answer: unknown = accessExtension?.managedSessionAccess?.(Object.freeze({ ...ctx, target: Object.freeze({ ...ctx.target }) }));
        if (answer === true) return true;
        // An async implementation is refused; its rejection must not reach the process.
        Promise.resolve(answer).catch(() => {});
      } catch { /* a failing hook refuses */ }
      return false;
    },
    sessionCapabilities(ctx: EdgeCapabilityContext): Readonly<Record<string, unknown>> {
      const capabilities: Record<string, unknown> = {};
      for (const extension of extensions) {
        for (const [key, value] of Object.entries(extension.sessionCapabilities?.(ctx) ?? {})) {
          if (!Object.hasOwn(capabilities, key)) capabilities[key] = value;
        }
      }
      return capabilities;
    },
  });
}
