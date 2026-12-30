import { ReadAloudProvider } from "./ReadAloud.tsx";
import { ShellPage } from "./ShellPage.tsx";
import { resolveDashboardShortcutAction } from "./dashboardShortcuts.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { getAuthStatus, listMachineNames, resetSessionPollRequests, type AuthStatus, type ConnectFailure } from "./api.ts";
import { capturePairingLanding, landingPairingCode } from "./pairingLanding.ts";
import { PairingRecipient } from "./PairingRecipient.tsx";
import { clearPairingLink, pendingPairingLink, subscribePairingLink, subscribeAuthenticationRejected, rejectNativeAuthentication, recordNativeAuthentication, nativeConnectionConfigGeneration } from "./runtime.ts";
import { Login } from "./Login.tsx";
import { Settings, type SettingsSection } from "./Settings.tsx";
import { loadPhoneSessionOpen, savePhoneSessionOpen } from "./phoneSessionOpen.ts";
import { loadAndroidLayout, saveAndroidLayout, type AndroidLayout } from "./androidLayout.ts";
import { loadPhoneFocusCounts, savePhoneFocusCounts } from "./phoneFocusCounts.ts";
import { loadCardPreview, saveCardPreview, type CardPreview } from "./cardPreview.ts";
import { loadSessionListDisplay, saveSessionListDisplay, type SessionListDisplay } from "./sessionListDisplay.ts";
import { loadSessionTileDisplays, saveSessionTileDisplay, type SessionTileDisplays } from "./sessionTileDisplay.ts";
import { Dashboard } from "./Dashboard.tsx";
import { DebugPanel } from "./DebugPanel.tsx";
import { UsagePanel } from "./UsagePanel.tsx";
import { appBootElapsedMs, isAndroidTauri, isMacTauri, isTauri, needsDeviceConfig } from "./runtime.ts";
import { removeOldHostList } from "./oldHostList.ts";
import { loadMachineOrder, orderMachines, saveMachineOrder } from "./machineOrder.ts";
import { loadMachineColors, resetMachineColor, saveMachineColors, setMachineColor, type MachineColorMap } from "./machineColors.ts";
import { loadDefaultAutoResume, saveDefaultAutoResume } from "./autoResumeDefault.ts";
import { DashboardUsageProvider } from "./HeaderUsage.tsx";
import { ExtensionAppProviders } from "./extensions.tsx";
import { loadAttentionAlerts, requestBrowserNotificationPermission, saveAttentionAlerts } from "./attentionAlerts.ts";
import {
  loadTerminalRenderMode,
  loadTerminalSelectedPaneRealtime,
  saveTerminalRenderMode,
  saveTerminalSelectedPaneRealtime,
  type TerminalRenderMode,
} from "./terminalRenderMode.ts";
import { setTerminalPerformancePreferences } from "./terminalPerformance.ts";
import { Modal } from "./Modal.tsx";
import { getPrincipalStorageNamespace, setPrincipalStorageNamespace } from "./storage.ts";
import { conversationImageCache } from "./conversationImageCache.ts";
import { flushDebugEvents, hydrateDebugEventsFromStorage, recordDebugEvent } from "./debugLog.ts";
import { ANDROID_STARTUP_RECOVERY_DEADLINE_MS, runStartupAuthCheck } from "./startupDeadline.ts";
import type { AgentConsolePrincipal } from "@agent-console/shared/api";
import { useDisplayDefaults } from "./extensions.tsx";

type View = { kind: "shell" } | { kind: "dashboard" } | { kind: "debug" } | { kind: "usage"; anchor?: { element: HTMLElement; center: number; bottom: number } } | { kind: "settings"; section?: SettingsSection };

function overlayLabel(view: View): string {
  switch (view.kind) {
    case "shell": return "Shell";
    case "usage":
      return "Usage";
    case "settings":
      return "Settings";
    case "debug":
      return "Debug";
    case "dashboard":
      return "Dashboard";
  }
}

function activatePrincipalStorage(principalId: string | null): void {
  if (getPrincipalStorageNamespace() !== principalId) {
    conversationImageCache.clear();
    resetSessionPollRequests();
  }
  flushDebugEvents();
  setPrincipalStorageNamespace(principalId);
  hydrateDebugEventsFromStorage();
}

export default function App() {
  const [retrying, setRetrying] = useState(false);
  const initialAuthCheck = useRef(true);
  const startupRecoveryRendered = useRef(false);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [landingPairing, setLandingPairing] = useState(landingPairingCode);
  const importedPairing = useSyncExternalStore(subscribePairingLink, pendingPairingLink, pendingPairingLink);
  useEffect(() => {
    const onHashChange = () => {
      if (!window.location.hash.startsWith("#pair=")) return;
      capturePairingLanding(window);
      setLandingPairing(landingPairingCode());
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  const [signedOutReason, setSignedOutReason] = useState<string>();
  const [openAccess, setOpenAccess] = useState(false);
  const [startupFailure, setStartupFailure] = useState<AuthStatus["startupFailure"]>();
  const [startupTimingVisible, setStartupTimingVisible] = useState(false);
  const [startupTimeoutElapsedMs, setStartupTimeoutElapsedMs] = useState<number | null>(null);
  const [startupRecoveryElapsedMs, setStartupRecoveryElapsedMs] = useState<number | null>(null);
  const [principal, setPrincipal] = useState<AgentConsolePrincipal | null>(null);
  const [serverMachines, setServerMachines] = useState<string[]>([]);
  const [view, setView] = useState<View>({ kind: "dashboard" });
  const closeOverlay = useCallback(() => setView({ kind: "dashboard" }), []);
  const openShell = useCallback(() => setView({ kind: "shell" }), []);
  const openUsage = useCallback((anchor?: HTMLElement) => {
    if (!principal?.permissions.includes("usage")) return;
    if (!anchor) {
      setView({ kind: "usage" });
      return;
    }
    const rect = anchor.getBoundingClientRect();
    setView({ kind: "usage", anchor: { element: anchor, center: rect.left + rect.width / 2, bottom: rect.bottom } });
  }, [principal]);
  const usageAnchor = view.kind === "usage" ? view.anchor?.element : undefined;
  useEffect(() => {
    if (!usageAnchor) return;
    const update = () => {
      if (!usageAnchor.isConnected) return;
      const rect = usageAnchor.getBoundingClientRect();
      setView((current) => {
        if (current.kind !== "usage" || current.anchor?.element !== usageAnchor) return current;
        const center = rect.left + rect.width / 2;
        if (current.anchor.center === center && current.anchor.bottom === rect.bottom) return current;
        return { ...current, anchor: { element: usageAnchor, center, bottom: rect.bottom } };
      });
    };
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(usageAnchor);
    const positionObserver = typeof MutationObserver === "function" ? new MutationObserver(update) : null;
    positionObserver?.observe(usageAnchor, { attributes: true, attributeFilter: ["style"] });
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
      positionObserver?.disconnect();
    };
  }, [usageAnchor]);
  const shellOpen = view.kind === "shell";
  useEffect(() => {
    if (!authed) return;
    const handle = (event: KeyboardEvent) => {
      const element = event.target instanceof Element ? event.target : null;
      const terminal = Boolean(element?.closest(".terminal-pane"));
      // A second press closes the Shell in the macOS app only.
      const closeShell = shellOpen && isMacTauri();
      const editable = !terminal && Boolean(element?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'));
      // Modal editors/confirmations take priority even when a terminal is under them.
      if (document.querySelector('.modal-backdrop, .modal-overlay')) return;
      if (resolveDashboardShortcutAction({ key:event.key, code:event.code, metaKey:event.metaKey,
        ctrlKey:event.ctrlKey, shiftKey:event.shiftKey, altKey:event.altKey,
        isMacTauri:false, editableTarget:editable && !closeShell }) !== "shell") return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (closeShell) closeOverlay(); else openShell();
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [authed, closeOverlay, openShell, shellOpen]);

  // Host order and color defaults come from the distribution and may arrive after sign-in (#1315).
  const { machineColorDefaults, machineOrderDefaults } = useDisplayDefaults();
  const [machineOrder, setMachineOrder] = useState<readonly string[]>(() => loadMachineOrder());
  // Settings and the Session filter share one host order: saved, else the distribution's, else the server's.
  const machines = useMemo(
    () => orderMachines(serverMachines, machineOrder, machineOrderDefaults),
    [serverMachines, machineOrder, machineOrderDefaults],
  );
  const [machineColors, setMachineColors] = useState<MachineColorMap>(() => loadMachineColors());
  const [defaultAutoResume, setDefaultAutoResume] = useState(() => loadDefaultAutoResume());
  const [attentionAlerts, setAttentionAlerts] = useState(() => loadAttentionAlerts());
  const [phoneSessionOpen, setPhoneSessionOpen] = useState<SessionListDisplay>(() => loadPhoneSessionOpen());
  const [phoneFocusCounts, setPhoneFocusCounts] = useState(() => loadPhoneFocusCounts());
  const [cardPreview, setCardPreview] = useState<CardPreview>(() => loadCardPreview());
  const [sessionListDisplay, setSessionListDisplay] = useState<SessionListDisplay>(() => loadSessionListDisplay());
  const [sessionTileDisplays, setSessionTileDisplays] = useState<SessionTileDisplays>(() => loadSessionTileDisplays());
  const [androidLayout, setAndroidLayout] = useState<AndroidLayout>(() => loadAndroidLayout());
  const [terminalRenderMode, setTerminalRenderMode] = useState<TerminalRenderMode>(() => loadTerminalRenderMode());
  const [terminalSelectedPaneRealtime, setTerminalSelectedPaneRealtime] = useState(
    () => loadTerminalSelectedPaneRealtime(),
  );
  const updateMachineColor = useCallback((name: string, color: string) => {
    setMachineColors((prev) => {
      const next = setMachineColor(prev, name, color, machineColorDefaults);
      saveMachineColors(next);
      return next;
    });
  }, [machineColorDefaults]);
  const resetMachineColorOverride = useCallback((name: string) => {
    setMachineColors((prev) => {
      const next = resetMachineColor(prev, name);
      saveMachineColors(next);
      return next;
    });
  }, []);
  const updateMachineOrder = useCallback((order: readonly string[]) => {
    saveMachineOrder(order);
    setMachineOrder(order);
  }, []);
  const restoreMachineOrder = useCallback(() => updateMachineOrder([]), [updateMachineOrder]);
  const updateDefaultAutoResume = useCallback((enabled: boolean) => {
    if (saveDefaultAutoResume(enabled)) {
      setDefaultAutoResume(enabled);
    }
  }, []);
  const updateAttentionAlerts = useCallback((enabled: boolean) => {
    if (saveAttentionAlerts(enabled)) {
      setAttentionAlerts(enabled);
      // Still inside the switch's click, so the browser accepts the prompt.
      if (enabled) void requestBrowserNotificationPermission();
    }
  }, []);
  const updateAndroidLayout = useCallback((layout: AndroidLayout) => {
    if (saveAndroidLayout(layout)) setAndroidLayout(layout);
  }, []);
  const updateTerminalRenderMode = useCallback((mode: TerminalRenderMode) => {
    if (saveTerminalRenderMode(mode)) {
      setTerminalRenderMode(mode);
    }
  }, []);
  const updatePhoneSessionOpen = useCallback((display: SessionListDisplay) => {
    if (savePhoneSessionOpen(display)) setPhoneSessionOpen(display);
  }, []);
  const updatePhoneFocusCounts = useCallback((shown: boolean) => {
    if (savePhoneFocusCounts(shown)) setPhoneFocusCounts(shown);
  }, []);
  const updateCardPreview = useCallback((preview: CardPreview) => {
    if (saveCardPreview(preview)) setCardPreview(preview);
  }, []);
  const updateSessionListDisplay = useCallback((display: SessionListDisplay) => {
    if (saveSessionListDisplay(display)) setSessionListDisplay(display);
  }, []);
  const updateSessionTileDisplay = useCallback((key: string, display: SessionListDisplay) => {
    const next = saveSessionTileDisplay(key, display);
    if (next) setSessionTileDisplays(next);
  }, []);
  const updateTerminalSelectedPaneRealtime = useCallback((enabled: boolean) => {
    if (saveTerminalSelectedPaneRealtime(enabled)) {
      setTerminalSelectedPaneRealtime(enabled);
    }
  }, []);

  useEffect(() => {
    setTerminalPerformancePreferences(terminalRenderMode, terminalSelectedPaneRealtime);
  }, [terminalRenderMode, terminalSelectedPaneRealtime]);

  const loadMachines = useCallback(async () => {
    setServerMachines(await listMachineNames().catch(() => []));
  }, []);

  const recheck = useCallback(async (retry = false): Promise<ConnectFailure | undefined> => {
    // On device without a server URL + token, no request can succeed yet.
    const initialStartup = initialAuthCheck.current;
    const startup = isTauri() && (initialStartup || retry);
    const canReject = startup && !pendingPairingLink();
    initialAuthCheck.current = false;
    if (!retry) setStartupFailure(undefined);
    if (!initialStartup) {
      setStartupTimeoutElapsedMs(null);
      setStartupRecoveryElapsedMs(null);
      setStartupTimingVisible(false);
      startupRecoveryRendered.current = false;
    }
    if (needsDeviceConfig()) {
      setStartupFailure(undefined);
      activatePrincipalStorage(null);
      setPrincipal(null);
      setAuthed(false);
      return undefined;
    }
    const generation = nativeConnectionConfigGeneration();
    const status = await runStartupAuthCheck({
      initialStartup,
      deadlineMs: initialStartup && isAndroidTauri() ? ANDROID_STARTUP_RECOVERY_DEADLINE_MS : undefined,
      elapsedMs: appBootElapsedMs(),
      schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
      cancel: handle => window.clearTimeout(handle as number),
      read: () => getAuthStatus({ initialStartup, startupRetry: retry }),
      onTimeout: () => {
        if (generation !== nativeConnectionConfigGeneration()) return;
        activatePrincipalStorage(null);
        const elapsedMs = Math.round(appBootElapsedMs());
        setStartupTimeoutElapsedMs(elapsedMs);
        setStartupTimingVisible(true);
        setStartupFailure("timeout");
        setAuthed(false);
        recordDebugEvent({
          source: "client", method: "GET", route: "/startup/timeout-fired",
          ok: false, duration_ms: elapsedMs, error: "Android startup recovery deadline fired",
        });
      },
    });
    if (status === null || generation !== nativeConnectionConfigGeneration()) return undefined;
    // Clearing the previous credential also cancels an incoming pairing link.
    if (canReject && status.connectFailure === "rejected" && !pendingPairingLink()) {
      await rejectNativeAuthentication();
      setStartupFailure(undefined);
      return "rejected";
    }
    setStartupFailure(startup ? status.startupFailure : undefined);
    activatePrincipalStorage(status.principal?.id ?? null);
    setPrincipal(status.principal);
    setAuthed(status.authenticated);
    setOpenAccess(status.openAccess);
    if (status.authenticated) {
      setSignedOutReason(undefined);
      conversationImageCache.reloadVisible();
      removeOldHostList();
      setMachineColors(loadMachineColors());
      setMachineOrder(loadMachineOrder());
      setDefaultAutoResume(loadDefaultAutoResume());
      setAttentionAlerts(loadAttentionAlerts());
      setSessionListDisplay(loadSessionListDisplay());
      setSessionTileDisplays(loadSessionTileDisplays());
      setCardPreview(loadCardPreview());
      setPhoneSessionOpen(loadPhoneSessionOpen());
      setPhoneFocusCounts(loadPhoneFocusCounts());
      setAndroidLayout(loadAndroidLayout());
      setTerminalRenderMode(loadTerminalRenderMode());
      setTerminalSelectedPaneRealtime(loadTerminalSelectedPaneRealtime());
      void loadMachines();
    }
    return status.authenticated ? undefined : status.connectFailure;
  }, [loadMachines]);

  useEffect(() => {
    if (initialAuthCheck.current) void recheck();
  }, [recheck]);

  const retryStartup = useCallback(() => setRetrying(true), []);
  useEffect(() => {
    if (retrying) void recheck(true).finally(() => setRetrying(false));
  }, [retrying, recheck]);

  useEffect(() => {
    if (!startupFailure || retrying || importedPairing || landingPairing) return;
    const timer = window.setTimeout(retryStartup, 5_000);
    const whenVisible = () => { if (document.visibilityState === "visible") retryStartup(); };
    window.addEventListener("online", retryStartup);
    window.addEventListener("focus", retryStartup);
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", retryStartup);
      window.removeEventListener("focus", retryStartup);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [startupFailure, retrying, retryStartup, importedPairing, landingPairing]);

  useLayoutEffect(() => {
    if (authed !== false || startupFailure !== "timeout" || !startupTimingVisible || !isAndroidTauri() || startupRecoveryRendered.current) return;
    startupRecoveryRendered.current = true;
    const rendered = () => {
      const elapsedMs = Math.round(appBootElapsedMs());
      setStartupRecoveryElapsedMs(elapsedMs);
      recordDebugEvent({
        source: "client", method: "GET", route: "/startup/recovery-rendered",
        ok: true, duration_ms: elapsedMs, error: null,
      });
    };
    const frame = window.requestAnimationFrame(rendered);
    return () => window.cancelAnimationFrame(frame);
  }, [authed, startupFailure, startupTimingVisible]);

  const onSignedIn = () => {
    void recheck();
  };

  const onSignedOut = useCallback(() => {
    recordNativeAuthentication(nativeConnectionConfigGeneration(), false, null);
    conversationImageCache.clear();
    activatePrincipalStorage(null);
    setPrincipal(null);
    setAuthed(false);
    setView({ kind: "dashboard" });
  }, []);

  useEffect(() => subscribeAuthenticationRejected((storageFailed) => {
    onSignedOut();
    setLandingPairing(undefined);
    clearPairingLink();
    setSignedOutReason(storageFailed ? "This device was signed out, but secure storage could not be cleared." : "This device was signed out.");
  }), [onSignedOut]);

  if (importedPairing) return <PairingRecipient key={importedPairing.revision} imported={importedPairing}
    onSignedIn={onSignedIn} onCancel={() => clearPairingLink(importedPairing)} />;
  if (authed === null) {
    return <div className="boot">…</div>;
  }
  if (landingPairing !== undefined && !openAccess) return <PairingRecipient key={landingPairing}
    onSignedIn={() => { setLandingPairing(undefined); onSignedIn(); }} onCancel={() => setLandingPairing(undefined)} />;
  // On device, connection settings (server URL + token) stand in for browser login.
  if (!authed && isTauri()) {
    return (
      <Settings
        key={startupFailure ? "recovery" : "connect"}
        variant="connect"
        recovery={startupFailure ? {
          retrying, onRetry: retryStartup, onEdit: () => setStartupFailure(undefined),
        } : undefined}
        signedOutReason={signedOutReason}
        startupFailure={startupFailure}
        startupTimeoutElapsedMs={startupTimeoutElapsedMs}
        startupRecoveryElapsedMs={startupRecoveryElapsedMs}
        machines={machines}
        machineColors={machineColors}
        defaultAutoResume={defaultAutoResume}
        attentionAlerts={attentionAlerts}
        phoneSessionOpen={phoneSessionOpen}
        phoneFocusCounts={phoneFocusCounts}
        sessionListDisplay={sessionListDisplay}
        cardPreview={cardPreview}
        onPhoneSessionOpenChange={updatePhoneSessionOpen}
        onPhoneFocusCountsChange={updatePhoneFocusCounts}
        onSessionListDisplayChange={updateSessionListDisplay}
        onCardPreviewChange={updateCardPreview}
        terminalRenderMode={terminalRenderMode}
        terminalSelectedPaneRealtime={terminalSelectedPaneRealtime}
        onMachineColorChange={updateMachineColor}
        onMachineColorReset={resetMachineColorOverride}
        machineOrderSaved={machineOrder.length > 0}
        onMachineOrderChange={updateMachineOrder}
        onMachineOrderRestore={restoreMachineOrder}
        onDefaultAutoResumeChange={updateDefaultAutoResume}
        onAttentionAlertsChange={updateAttentionAlerts}
        onTerminalRenderModeChange={updateTerminalRenderMode}
        onTerminalSelectedPaneRealtimeChange={updateTerminalSelectedPaneRealtime}
        openAccess={openAccess}
        onSignedOut={onSignedOut}
        onSaved={() => {
          setView({ kind: "dashboard" });
          return recheck();
        }}
        onCancel={undefined}
      />
    );
  }
  if (!authed) {
    return <Login onSignedIn={onSignedIn} signedOutReason={signedOutReason} />;
  }

  const dashboardActive = view.kind === "dashboard";
  const permissions = new Set(principal?.permissions ?? []);
  const operatorCapabilities = {
    debug: permissions.has("debug"),
    usage: permissions.has("usage"),
  };

  const shell = (
    <DashboardUsageProvider key={principal?.id ?? "anonymous"} enabled={operatorCapabilities.usage}>
    <div className={`app-shell ${dashboardActive ? "" : "has-overlay"}`}>
    <div className={`app-dashboard-layer ${dashboardActive ? "" : "is-backgrounded"}`}>
      <ReadAloudProvider key={principal?.id ?? "anonymous"}>
      <Dashboard
        active={dashboardActive}
        machines={machines}
        enabledMachines={machines}
        defaultCreateMachine={principal?.defaultCreateMachine}
        machineColors={machineColors}
        defaultAutoResume={defaultAutoResume}
        attentionAlerts={attentionAlerts}
        sessionTileDisplays={sessionTileDisplays}
        onSessionTileDisplayChange={updateSessionTileDisplay}
        phoneSessionOpen={phoneSessionOpen}
        phoneFocusCounts={phoneFocusCounts}
        sessionListDisplay={sessionListDisplay}
        cardPreview={cardPreview}
        androidLayout={androidLayout}
        terminalRenderMode={terminalRenderMode}
        terminalSelectedPaneRealtime={terminalSelectedPaneRealtime}
        operatorCapabilities={operatorCapabilities}
        onDebug={() => operatorCapabilities.debug && setView({ kind: "debug" })}
        onUsage={openUsage}
        onSettings={(section) => setView({ kind: "settings", section })}
        onShell={openShell}
      />
      </ReadAloudProvider>
    </div>
    {view.kind === "shell" ? (
      <div className="app-overlay">
        <ShellPage key={principal?.id ?? "anonymous"} machines={machines} onExit={closeOverlay} />
      </div>
    ) : null}
    {view.kind === "usage" && operatorCapabilities.usage ? (
      <Modal
        className={`page-overlay ${view.anchor ? "usage-anchored" : ""}`}
        backdropClassName={view.anchor ? "usage-anchored-backdrop" : "app-overlay"}
        androidBackEntry="secondary-panel"
        onClose={closeOverlay}
        lightDismiss={!!view.anchor}
        ariaLabel={overlayLabel(view)}
        style={view.anchor ? {
          "--usage-anchor-center": `${view.anchor.center}px`,
          "--usage-anchor-bottom": `${view.anchor.bottom}px`,
        } as CSSProperties : undefined}
      >
        <UsagePanel
          onExit={closeOverlay}
          canResetRateLimits={permissions.has("codex_reset")}
        />
      </Modal>
    ) : null}
    {view.kind === "debug" && operatorCapabilities.debug ? (
      <Modal className="page-overlay" backdropClassName="app-overlay" androidBackEntry="secondary-panel" onClose={closeOverlay} ariaLabel={overlayLabel(view)}>
        <DebugPanel onExit={closeOverlay} />
      </Modal>
    ) : null}
    {view.kind === "settings" ? (
      <Modal className="page-overlay" backdropClassName="app-overlay" androidBackEntry="secondary-panel" onClose={closeOverlay} ariaLabel={overlayLabel(view)}>
        <Settings
          variant="manage"
          openSection={view.section}
          machines={machines}
          machineColors={machineColors}
          defaultAutoResume={defaultAutoResume}
          attentionAlerts={attentionAlerts}
          phoneSessionOpen={phoneSessionOpen}
          phoneFocusCounts={phoneFocusCounts}
          sessionListDisplay={sessionListDisplay}
          cardPreview={cardPreview}
          androidLayout={androidLayout}
          onAndroidLayoutChange={updateAndroidLayout}
          onPhoneSessionOpenChange={updatePhoneSessionOpen}
          onPhoneFocusCountsChange={updatePhoneFocusCounts}
          onSessionListDisplayChange={updateSessionListDisplay}
          onCardPreviewChange={updateCardPreview}
          terminalRenderMode={terminalRenderMode}
          terminalSelectedPaneRealtime={terminalSelectedPaneRealtime}
          onMachineColorChange={updateMachineColor}
          onMachineColorReset={resetMachineColorOverride}
          machineOrderSaved={machineOrder.length > 0}
          onMachineOrderChange={updateMachineOrder}
          onMachineOrderRestore={restoreMachineOrder}
          onDefaultAutoResumeChange={updateDefaultAutoResume}
          onAttentionAlertsChange={updateAttentionAlerts}
          onTerminalRenderModeChange={updateTerminalRenderMode}
          onTerminalSelectedPaneRealtimeChange={updateTerminalSelectedPaneRealtime}
          openAccess={openAccess}
          onSignedOut={onSignedOut}
          onSaved={() => {
            closeOverlay();
            void recheck();
          }}
          onCancel={closeOverlay}
        />
      </Modal>
    ) : null}
    </div>
    </DashboardUsageProvider>
  );

  return <ExtensionAppProviders permissions={permissions}>{shell}</ExtensionAppProviders>;
}
