// UI extension points (docs/package-boundary.md#ui-extensions).
//
// A distribution entry passes extensions to `mountApp`; core never imports
// them. Core remains usable without extensions; badge slots show a plain
// role label when the session supplies one.
import { createContext, Fragment, useContext, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { normalizeSessionWorkspace, type SessionCoordinatorTree, type SessionDispatchedBy, type ProviderUsage } from "@agent-console/shared/api";
import { normalizeSessionModelSettings } from "@agent-console/shared/session-model";
import type { FilterRecord, SessionRoleResolver } from "./sessionFilters.ts";
import type { Session } from "./types.ts";
import type { SessionRole } from "@agent-console/shared/lineage";
import { createMachineColorMap, normalizeMachineColor, type MachineColorMap } from "./machineColors.ts";

export {
  useSessionRefresh,
  type SessionRefreshOutcome,
  type SessionRefreshState,
  type SessionRefreshTarget,
} from "./useSessionRefresh.ts";

const EXTENSION_ID = /^[a-z][a-z0-9-]*$/;

/** Where a session badge is drawn. "page-index" rows are one button target, so badges render decoratively there. */
export type SessionBadgeSurface = "card" | "mobile-card" | "history" | "page-index";

/** The session facts a badge may read: a live session or a history row's marker item. */
export interface SessionBadgeItem {
  /** Present on live sessions; with `machine` it addresses `useSessionRefresh`. */
  readonly id?: string;
  readonly machine?: string;
  readonly role?: SessionRole | null;
  readonly dispatched_by?: SessionDispatchedBy;
  readonly coordinator_tree?: SessionCoordinatorTree;
  readonly created_at?: string;
}

export interface SessionBadgeNavigation {
  readonly session?: { readonly machine: string; readonly id: string };
}
export interface SessionBadgeContext {
  readonly surface: SessionBadgeSurface;
  /** Core's lineage navigation for this session, when the surface offers one. */
  readonly onLineage?: (navigation?: SessionBadgeNavigation) => void;
}

export interface SessionBadgeSlot {
  readonly id: string;
  render(item: SessionBadgeItem, context: SessionBadgeContext): ReactNode;
}

/** The session facts a copy format may read. */
export interface CopyFormatSession {
  readonly id: string;
  readonly machine?: string;
  readonly agent?: string;
}

/** An extra entry in a session card's copy menu, after core's own action. */
export interface CopyFormat {
  /** Also the remembered menu choice, so keep it stable. */
  readonly id: string;
  readonly label: string;
  /** The text to copy, or null when the session has none. */
  value(session: CopyFormatSession): string | null | undefined;
}

// Ids of core's own copy actions (sessionCardCopy.ts).
const CORE_COPY_IDS = ["attach", "attach-local", "resume", "provider-session-id"];

/** An installed distribution's device-local ordering policy. */
export interface SessionOrdering {
  subscribe(listener: () => void): () => void;
  snapshot(): string;
  fixed(): boolean;
  order<T extends Session>(sessions: readonly T[]): T[];
}

export interface SettingsPanelSlot {
  readonly id: string;
  /** Defaults to preferences; version panels appear below the version information. */
  readonly location?: "preferences" | "version";
  render(): ReactNode;
}

export interface SessionActionContext {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly disabled: boolean;
  readonly resumeAvailable: boolean;
  resume(): Promise<void>;
  reportError(message: string | null): void;
}
export interface SessionActionSlot {
  readonly id: string;
  available(session: Session, context: SessionActionContext): boolean;
  render(session: Session, context: SessionActionContext): ReactNode;
}

/** Presentation input for a user message or a classified notice. */
export type ConversationRow =
  | { readonly kind: "user"; readonly role: string; readonly text: string }
  | { readonly kind: "notice"; readonly role: string; readonly text: string; readonly noticeKind: string | undefined };

/** Display-only changes; the original row remains unchanged. */
export type ConversationRowPresentation =
  | { readonly label: string; readonly text: string }
  | { readonly summary: string };

/** Machines omitted from the map have no reported gap. */
export type SessionAttentionCoverage = "incomplete" | "unknown";
export interface SessionAttention {
  readonly reasonFor?: (session: Session) => string | null | undefined;
  readonly coverageByMachine?: ReadonlyMap<string, SessionAttentionCoverage>;
}

/** A display name for one exact model id. The session keeps the real id. */
export interface ModelDisplayDefaults {
  /** Replaces the model id on screen. At most 64 characters. */
  readonly label: string;
  /** One plain-text line for the details. At most 120 characters. */
  readonly detail?: string;
}

export const MODEL_DISPLAY_LABEL_MAX_LENGTH = 64;
export const MODEL_DISPLAY_DETAIL_MAX_LENGTH = 120;

/** Display defaults a host application may learn after sign-in. Invalid entries are ignored. */
export interface DisplayDefaults {
  /** Display names for workspace slugs, in filter order; core shows the slug itself (#895). */
  readonly workspaceLabels?: Readonly<Record<string, string>>;
  /** Host order for the Machines list and Session filter, until the device saves its own; core keeps server order. */
  readonly machineOrder?: readonly string[];
  /** Badge colors for named hosts; core gives every host one color (#918). */
  readonly machineColors?: Readonly<Record<string, string>>;
  /** Display names by exact model id; core shows the id itself. */
  readonly models?: Readonly<Record<string, ModelDisplayDefaults>>;
}

/** `snapshot` returns the same object until the defaults change, then notifies every listener. */
export interface DisplayDefaultsSource {
  subscribe(listener: () => void): () => void;
  snapshot(): DisplayDefaults;
}

export interface UiExtension {
  readonly id: string;
  /** Enabled machines include those without rows in the current session list. */
  readonly sessionAttention?: (
    sessions: readonly Session[], ext: Readonly<Record<string, unknown>> | undefined, machines: readonly string[],
  ) => SessionAttention | null | undefined;
  /** Pure display policy for conversation rows. */
  readonly conversationRow?: (row: ConversationRow) => ConversationRowPresentation | null | undefined;
  readonly sessionBadges?: readonly SessionBadgeSlot[];
  readonly sessionActions?: readonly SessionActionSlot[];
  readonly diagnosticProbes?: readonly { readonly name: string; readonly route: string }[];
  readonly usageProviders?: (providers: readonly ProviderUsage[]) => ProviderUsage[];
  readonly sessionOrdering?: SessionOrdering;
  /** Names the Roles facet roles, overriding the record's own role; core uses the record role. */
  readonly sessionRole?: (records: readonly FilterRecord[], ext?: Readonly<Record<string, unknown>>) => SessionRoleResolver;
  readonly onSessionList?: (ext?: Readonly<Record<string, unknown>>) => void;
  readonly settingsPanels?: readonly SettingsPanelSlot[];
  readonly appProviders?: readonly ComponentType<{ readonly children?: ReactNode; readonly permissions: ReadonlySet<string> }>[];
  /** Live workspace names, host order, host colors and model names; at most one extension supplies them (#1315). */
  readonly displayDefaults?: DisplayDefaultsSource;
  /** Extra session card copy formats; core offers only its own action (#918). */
  readonly copyFormats?: readonly CopyFormat[];
}

export interface UiExtensionRegistry {
  readonly sessionAttention?: UiExtension["sessionAttention"];
  readonly extensions: readonly UiExtension[];
  readonly diagnosticProbes: readonly { readonly name: string; readonly route: string }[];
  readonly sessionActions: readonly (SessionActionSlot & { readonly key: string })[];
  readonly usageProviders?: (providers: readonly ProviderUsage[]) => ProviderUsage[];
  readonly sessionOrdering?: SessionOrdering;
  /** Names the Roles facet roles, overriding the record's own role; core uses the record role. */
  readonly sessionRole?: (records: readonly FilterRecord[], ext?: Readonly<Record<string, unknown>>) => SessionRoleResolver;
  readonly onSessionList?: (ext?: Readonly<Record<string, unknown>>) => void;
  readonly settingsPanels: readonly (SettingsPanelSlot & { readonly key: string })[];
  readonly appProviders: readonly ComponentType<{ readonly children?: ReactNode; readonly permissions: ReadonlySet<string> }>[];
  /** Badge slots in registration order; `key` is `<extension id>:<slot id>`. */
  readonly sessionBadges: readonly (SessionBadgeSlot & { readonly key: string })[];
  readonly displayDefaults?: DisplayDefaultsSource;
  /** Copy formats in registration order. */
  readonly copyFormats: readonly CopyFormat[];
}

export function createUiExtensionRegistry(extensions: readonly UiExtension[]): UiExtensionRegistry {
  const ids = new Set<string>();
  const badgeKeys = new Set<string>();
  const diagnosticProbes: { readonly name: string; readonly route: string }[] = [];
  const sessionActions: (SessionActionSlot & { key: string })[] = [];
  const sessionBadges: (SessionBadgeSlot & { readonly key: string })[] = [];
  const copyIds = new Set(CORE_COPY_IDS);
  const copyFormats: CopyFormat[] = [];
  const settingsPanels: (SettingsPanelSlot & { key: string })[] = [];
  const appProviders: ComponentType<{ readonly children?: ReactNode; readonly permissions: ReadonlySet<string> }>[] = [];
  let usageProviders: UiExtension["usageProviders"];
  let sessionOrdering: SessionOrdering | undefined;
  let sessionAttention: UiExtension["sessionAttention"];
  let sessionRole: UiExtension["sessionRole"];
  let onSessionList: UiExtension["onSessionList"];
  let displayDefaults: DisplayDefaultsSource | undefined;
  for (const extension of extensions) {
    if (!EXTENSION_ID.test(extension.id)) throw new Error(`invalid UI extension id "${extension.id}"`);
    if (ids.has(extension.id)) throw new Error(`duplicate UI extension id "${extension.id}"`);
    ids.add(extension.id);
    diagnosticProbes.push(...extension.diagnosticProbes ?? []);
    if (extension.usageProviders) {
      if (usageProviders) throw new Error("multiple usage presentation policies");
      usageProviders = extension.usageProviders;
    }
    if (extension.sessionAttention) {
      if (sessionAttention) throw new Error("multiple session attention policies");
      sessionAttention = extension.sessionAttention;
    }
    if (extension.sessionRole) {
      if (sessionRole) throw new Error("multiple session role policies");
      sessionRole = extension.sessionRole;
    }
    if (extension.onSessionList) {
      if (onSessionList) throw new Error("multiple session list observers");
      onSessionList = extension.onSessionList;
    }
    if (extension.displayDefaults) {
      if (displayDefaults) throw new Error("multiple display default sources");
      displayDefaults = extension.displayDefaults;
    }
    if (extension.sessionOrdering) {
      if (sessionOrdering) throw new Error("multiple session ordering policies");
      sessionOrdering = extension.sessionOrdering;
    }
    for (const action of extension.sessionActions ?? []) {
      const key = `${extension.id}:${action.id}`;
      if (sessionActions.some(slot => slot.key === key)) throw new Error(`duplicate session action "${key}"`);
      sessionActions.push({ ...action, key });
    }
    for (const panel of extension.settingsPanels ?? []) {
      const key = `${extension.id}:${panel.id}`;
      if (settingsPanels.some(slot => slot.key === key)) throw new Error(`duplicate settings panel "${key}"`);
      settingsPanels.push({ ...panel, key });
    }
    appProviders.push(...extension.appProviders ?? []);
    for (const slot of extension.sessionBadges ?? []) {
      const key = `${extension.id}:${slot.id}`;
      if (badgeKeys.has(key)) throw new Error(`duplicate sessionBadges slot "${key}"`);
      badgeKeys.add(key);
      sessionBadges.push(Object.freeze({ id: slot.id, key, render: slot.render.bind(slot) }));
    }
    for (const format of extension.copyFormats ?? []) {
      if (!EXTENSION_ID.test(format.id)) throw new Error(`invalid copy format id "${format.id}"`);
      if (copyIds.has(format.id)) throw new Error(`duplicate copy format "${format.id}"`);
      if (typeof format.label !== "string" || !format.label.trim()) throw new Error(`empty copy format label "${format.id}"`);
      copyIds.add(format.id);
      copyFormats.push(Object.freeze({ id: format.id, label: format.label, value: format.value.bind(format) }));
    }
  }
  return Object.freeze({ diagnosticProbes: Object.freeze(diagnosticProbes), usageProviders, sessionActions: Object.freeze(sessionActions), sessionRole, sessionAttention, onSessionList, sessionOrdering, settingsPanels: Object.freeze(settingsPanels), appProviders: Object.freeze(appProviders), extensions: Object.freeze([...extensions]), sessionBadges: Object.freeze(sessionBadges),
    displayDefaults, copyFormats: Object.freeze(copyFormats) });
}

export interface ResolvedDisplayDefaults {
  readonly workspaceLabels: ReadonlyMap<string, string>;
  /** Lowercase `#rrggbb` by host. */
  readonly machineColorDefaults: MachineColorMap;
  readonly machineOrderDefaults: readonly string[];
  /** Display names by exact, normalized model id. */
  readonly models: ReadonlyMap<string, ModelDisplayDefaults>;
}

function resolveModelDisplays(models: DisplayDefaults["models"]): Map<string, ModelDisplayDefaults> {
  const resolved = new Map<string, ModelDisplayDefaults>();
  for (const [id, entry] of Object.entries(models ?? {})) {
    // The same check a session model passes; a prefix or a pattern never matches.
    if (normalizeSessionModelSettings({ model: id }).model !== id) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { label, detail } = entry as { readonly label?: unknown; readonly detail?: unknown };
    if (typeof label !== "string" || !label.trim() || label.length > MODEL_DISPLAY_LABEL_MAX_LENGTH || /[\r\n]/.test(label)) continue;
    if (detail !== undefined && detail !== "" && (typeof detail !== "string" || !detail.trim()
      || detail.length > MODEL_DISPLAY_DETAIL_MAX_LENGTH || /[\r\n]/.test(detail))) continue;
    resolved.set(id, Object.freeze(detail ? { label, detail } : { label }));
  }
  return resolved;
}

// The values arrive while the app runs, so a bad entry is dropped instead of thrown.
function resolveDisplayDefaults({ workspaceLabels, machineOrder, machineColors, models }: DisplayDefaults): ResolvedDisplayDefaults {
  const labels = Object.entries(workspaceLabels ?? {})
    .filter(([slug, label]) => normalizeSessionWorkspace(slug) === slug && typeof label === "string" && label.trim());
  const colors = createMachineColorMap();
  for (const [machine, color] of Object.entries(machineColors ?? {})) {
    const normalized = normalizeMachineColor(color);
    if (normalized) colors[machine] = normalized;
  }
  return { workspaceLabels: new Map(labels), machineColorDefaults: colors, machineOrderDefaults: machineOrder ?? [], models: resolveModelDisplays(models) };
}

const EMPTY_DISPLAY_DEFAULTS: DisplayDefaults = Object.freeze({});
const NO_DISPLAY_DEFAULTS: DisplayDefaultsSource = { subscribe: () => () => {}, snapshot: () => EMPTY_DISPLAY_DEFAULTS };
const DisplayDefaultsContext = createContext(resolveDisplayDefaults(EMPTY_DISPLAY_DEFAULTS));

const EMPTY_REGISTRY = createUiExtensionRegistry([]);
const UiExtensionsContext = createContext<UiExtensionRegistry>(EMPTY_REGISTRY);

/** The earlier object while its JSON content stays the same. */
function useSameContent<T>(value: T): T {
  return useMemo(() => value, [JSON.stringify(value)]);
}

export function UiExtensionsProvider({ registry, children }: { readonly registry: UiExtensionRegistry; readonly children?: ReactNode }) {
  const { subscribe, snapshot } = registry.displayDefaults ?? NO_DISPLAY_DEFAULTS;
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const resolved = useMemo(() => resolveDisplayDefaults(current), [current]);
  // An update keeps the order and colors it does not change, so an open Settings page keeps a color being picked.
  const machineOrderDefaults = useSameContent(resolved.machineOrderDefaults);
  const machineColorDefaults = useSameContent(resolved.machineColorDefaults);
  const defaults = useMemo(() => ({ ...resolved, machineOrderDefaults, machineColorDefaults }),
    [resolved, machineOrderDefaults, machineColorDefaults]);
  return <UiExtensionsContext.Provider value={registry}>
    <DisplayDefaultsContext.Provider value={defaults}>{children}</DisplayDefaultsContext.Provider>
  </UiExtensionsContext.Provider>;
}

/** The current display defaults; components re-render when their source changes. */
export function useDisplayDefaults(): ResolvedDisplayDefaults {
  return useContext(DisplayDefaultsContext);
}

export function useUiExtensions(): UiExtensionRegistry {
  return useContext(UiExtensionsContext);
}

/** Every registered session badge for one session on one surface. */
export function SessionBadges({ item, surface, onLineage }: {
  readonly item: SessionBadgeItem;
  readonly surface: SessionBadgeSurface;
  readonly onLineage?: (navigation?: SessionBadgeNavigation) => void;
}) {
  const { sessionBadges } = useUiExtensions();
  if (sessionBadges.length === 0) return item.role ? <span className="session-role-chip">{item.role}</span> : null;
  const context: SessionBadgeContext = onLineage ? { surface, onLineage } : { surface };
  return <>{sessionBadges.map((slot) => <Fragment key={slot.key}>{slot.render(item, context)}</Fragment>)}</>;
}

const subscribeNone = () => () => {};
const emptySnapshot = () => "";
export function useSessionOrdering() {
  const { sessionOrdering } = useUiExtensions();
  const revision = useSyncExternalStore(sessionOrdering?.subscribe ?? subscribeNone, sessionOrdering?.snapshot ?? emptySnapshot, emptySnapshot);
  return { policy: sessionOrdering, fixed: sessionOrdering?.fixed() ?? false, revision };
}

export function ExtensionSettingsPanels({ location = "preferences" }: { readonly location?: "preferences" | "version" }) {
  const { settingsPanels } = useUiExtensions();
  return <>{settingsPanels.filter(slot => (slot.location ?? "preferences") === location).map(slot => <Fragment key={slot.key}>{slot.render()}</Fragment>)}</>;
}

export function ExtensionAppProviders({ children, permissions }: { readonly children?: ReactNode; readonly permissions: ReadonlySet<string> }) {
  const { appProviders } = useUiExtensions();
  return appProviders.reduceRight<ReactNode>((content, Provider, index) => <Provider key={index} permissions={permissions}>{content}</Provider>, children);
}

/** Distribution actions for the failed-start surface, with core's recovery fallback. */
export function SessionActions({ session, context, children }: { readonly session: Session; readonly context: SessionActionContext; readonly children?: ReactNode }) {
  const { sessionActions } = useUiExtensions();
  const available = sessionActions.filter(slot => slot.available(session, context));
  return available.length ? <>{available.map(slot => <Fragment key={slot.key}>{slot.render(session, context)}</Fragment>)}</> : children;
}
