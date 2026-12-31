import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fixedDisplayDefaults } from "./support/displayDefaults.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import type { DisplayDefaultsSource } from "../src/extensions.tsx";
import type { Session } from "../src/types.ts";
import { uiSource } from "./support/source.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

type Extensions = typeof import("../src/extensions.tsx");
type SlotModule = typeof import("../src/SessionSlot.tsx");
type MobileModule = typeof import("../src/MobileSessionList.tsx");

// Cards mount the xterm pane; markup tests stub it as the other card tests do.
const ssr = createUiSsrHarness([{
  name: "terminal-fixture", enforce: "pre",
  resolveId(source) { return source.endsWith("TerminalPane.tsx") ? "\0terminal-fixture" : null; },
  load(id) { return id === "\0terminal-fixture" ? "export function TerminalPane() { return null; }" : null; },
}]);
after(async () => ssr.close());

const extensions = () => ssr.loadModule<Extensions>("/src/extensions.tsx");

// A badge that reports where and with what it was rendered.
const probe = {
  id: "probe",
  sessionBadges: [{
    id: "where",
    render: (item: { readonly machine?: string; readonly role?: string | null }, context: { readonly surface: string; readonly onLineage?: () => void }): ReactNode =>
      createElement("span", {
        "data-probe": `${context.surface}:${item.machine ?? "-"}:${item.role ?? "-"}:${context.onLineage ? "lineage" : "plain"}`,
      }),
  }],
};

test("the registry rejects duplicate or malformed extension and slot ids", async () => {
  const { createUiExtensionRegistry } = await extensions();
  assert.throws(() => createUiExtensionRegistry([probe, probe]), /duplicate UI extension id "probe"/);
  assert.throws(() => createUiExtensionRegistry([{ id: "Not Kebab" }]), /invalid UI extension id/);
  assert.throws(
    () => createUiExtensionRegistry([{ id: "twice", sessionBadges: [probe.sessionBadges[0]!, probe.sessionBadges[0]!] }]),
    /duplicate sessionBadges slot "twice:where"/,
  );
  const registry = createUiExtensionRegistry([probe, { id: "other", sessionBadges: [{ id: "where", render: () => null }] }]);
  assert.deepEqual(registry.sessionBadges.map((slot) => slot.key), ["probe:where", "other:where"]);
  assert.ok(Object.isFrozen(registry) && Object.isFrozen(registry.sessionBadges));
});

test("display defaults come from one extension source; core has none and drops invalid entries (#1315)", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry, useDisplayDefaults } = await extensions();
  const read = (displayDefaults?: DisplayDefaultsSource) => {
    let seen: ReturnType<typeof useDisplayDefaults> | undefined;
    const Probe = () => { seen = useDisplayDefaults(); return null; };
    const registry = createUiExtensionRegistry([{ id: "display", displayDefaults }]);
    renderToStaticMarkup(createElement(UiExtensionsProvider, { registry }, createElement(Probe)));
    return { labels: [...seen!.workspaceLabels], colors: { ...seen!.machineColorDefaults }, order: seen!.machineOrderDefaults };
  };
  assert.deepEqual(read(), { labels: [], colors: {}, order: [] });
  assert.deepEqual(read(fixedDisplayDefaults({
    workspaceLabels: { "team-b": "Team B", "Not A Slug": "X", lead: " ", "team-a": "Team A" },
    machineColors: { "host-a": "#FFF68F", "host-b": "red" },
    machineOrder: ["host-b", "host-a"],
  })), { labels: [["team-b", "Team B"], ["team-a", "Team A"]], colors: { "host-a": "#fff68f" }, order: ["host-b", "host-a"] });
  const source = fixedDisplayDefaults({});
  assert.throws(() => createUiExtensionRegistry([{ id: "one", displayDefaults: source }, { id: "two", displayDefaults: source }]),
    /multiple display default sources/);
});

test("model display defaults resolve by exact id and drop invalid entries one at a time", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry, useDisplayDefaults } = await extensions();
  const readModels = (models: unknown) => {
    let seen: ReturnType<typeof useDisplayDefaults> | undefined;
    const Probe = () => { seen = useDisplayDefaults(); return null; };
    const registry = createUiExtensionRegistry([{ id: "display", displayDefaults: fixedDisplayDefaults({ models } as never) }]);
    renderToStaticMarkup(createElement(UiExtensionsProvider, { registry }, createElement(Probe)));
    return [...(seen!.models ?? new Map()).entries()];
  };
  assert.deepEqual(readModels(undefined), [], "core supplies no model names");
  assert.deepEqual(readModels({
    "example-model": { label: "Example Model", detail: "Serves the example model" },
    "other-model": { label: "Other Model" },
    "/private/model": { label: "Bad id" },
    "empty-label": { label: "  " },
    "number-label": { label: 7 },
    "long-label": { label: "L".repeat(65) },
    "long-detail": { label: "Fine", detail: "D".repeat(121) },
    "multi-line-label": { label: "first\nsecond" },
    "multi-line-detail": { label: "Fine", detail: "first\nsecond" },
    "number-detail": { label: "Fine", detail: 7 },
    "not-an-entry": "Example Model",
  }), [
    ["example-model", { label: "Example Model", detail: "Serves the example model" }],
    ["other-model", { label: "Other Model" }],
  ]);
  // A prefix or a longer id is a different model, not a match.
  assert.deepEqual(readModels({ example: { label: "Example" } }).filter(([id]) => id === "example-model"), []);
});

test("copy formats come from extensions; core keeps none and rejects bad entries (#918)", async () => {
  const { createUiExtensionRegistry } = await extensions();
  assert.deepEqual(createUiExtensionRegistry([]).copyFormats, [], "core registers no copy formats");
  const value = (session: { readonly id: string }) => `watch ${session.id}`;
  const registry = createUiExtensionRegistry([
    { id: "chat", copyFormats: [{ id: "watch", label: "Copy watch command", value }] },
    { id: "more", copyFormats: [{ id: "link", label: "Copy link", value: () => null }] },
  ]);
  assert.deepEqual(registry.copyFormats.map((format) => format.id), ["watch", "link"]);
  assert.equal(registry.copyFormats[0]!.value({ id: "s1" }), "watch s1");
  assert.ok(Object.isFrozen(registry.copyFormats) && Object.isFrozen(registry.copyFormats[0]));
  const format = { id: "watch", label: "Copy watch command", value };
  assert.throws(() => createUiExtensionRegistry([{ id: "one", copyFormats: [format] }, { id: "two", copyFormats: [format] }]),
    /duplicate copy format "watch"/);
  for (const id of ["attach", "attach-local", "resume", "provider-session-id"]) {
    assert.throws(() => createUiExtensionRegistry([{ id: "core", copyFormats: [{ ...format, id }] }]), new RegExp(`duplicate copy format "${id}"`));
  }
  assert.throws(() => createUiExtensionRegistry([{ id: "bad", copyFormats: [{ ...format, id: "Bad id" }] }]), /invalid copy format id "Bad id"/);
  assert.throws(() => createUiExtensionRegistry([{ id: "bad", copyFormats: [{ ...format, label: " " }] }]), /empty copy format label "watch"/);
});

test("session cards offer registered copy formats; core offers only its own action (#918)", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await extensions();
  const { SessionSlot } = await ssr.loadModule<SlotModule>("/src/SessionSlot.tsx");
  const session = makeSession({ id: "plain" });
  const registry = createUiExtensionRegistry([{ id: "chat", copyFormats: [{ id: "watch", label: "Copy watch command", value: (s) => `/watch ${s.id}` }] }]);
  const props = makeSessionSlotProps({ session, options: [session] });
  const html = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry }, createElement(SessionSlot, props)));
  assert.match(html, /aria-label="Copy watch command for [^"]+"/);
  assert.match(html, /data-tooltip="Copy watch command"/);
  const core = renderToStaticMarkup(createElement(SessionSlot, props));
  assert.doesNotMatch(core, /session-command-copy-button/, "without extensions a session with no core copy action has no copy menu");
});

test("session cards take machine accent defaults from extensions; an override still wins (#918)", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await extensions();
  const { SessionSlot } = await ssr.loadModule<SlotModule>("/src/SessionSlot.tsx");
  const session = makeSession({ machine: "host-a" });
  const registry = createUiExtensionRegistry([{ id: "hosts", displayDefaults: fixedDisplayDefaults({ machineColors: { "host-a": "#ef5350" } }) }]);
  const render = (props: ReturnType<typeof makeSessionSlotProps>) => renderToStaticMarkup(createElement(UiExtensionsProvider, { registry }, createElement(SessionSlot, props)));
  const html = render(makeSessionSlotProps({ session, options: [session] }));
  assert.match(html, /style="[^"]*--machine-accent:#ef5350/);
  assert.match(html, /style="[^"]*--machine-accent-rgb:239, 83, 80/);
  assert.match(render(makeSessionSlotProps({ session, options: [session], machineColors: { "host-a": "#addb67" } })), /--machine-accent:#addb67/);
  const core = renderToStaticMarkup(createElement(SessionSlot, makeSessionSlotProps({ session, options: [session] })));
  assert.match(core, /--machine-accent:#82aaff/, "without extensions every host gets the core default");
});

test("desktop session cards render registered badges with the lineage action", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await extensions();
  const { SessionSlot } = await ssr.loadModule<SlotModule>("/src/SessionSlot.tsx");
  const session = makeSession({ id: "a", machine: "host-a", role: "reviewer" });
  const base = makeSessionSlotProps({ session });
  const props = { ...base, actions: { ...base.actions, onLineageMarker: () => {} } };
  const html = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry([probe]) },
    createElement(SessionSlot, props)));
  assert.match(html, /data-probe="card:host-a:reviewer:lineage"/);
  const plain = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry([probe]) },
    createElement(SessionSlot, makeSessionSlotProps({ session }))));
  assert.match(plain, /data-probe="card:host-a:reviewer:plain"/);
});

test("a badge can address its session and use the refresh hook from the extensions entry", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry, useSessionRefresh } = await extensions();
  const { SessionSlot } = await ssr.loadModule<SlotModule>("/src/SessionSlot.tsx");
  const RefreshIcon = ({ target }: { readonly target: { readonly machine: string; readonly id: string } }) =>
    createElement("button", { "data-refresh": `${target.machine}:${target.id}:${useSessionRefresh().state.status}` });
  const refresher = {
    id: "refresher",
    sessionBadges: [{
      id: "role-icon",
      render: (item: { readonly machine?: string; readonly id?: string }): ReactNode =>
        item.machine && item.id ? createElement(RefreshIcon, { target: { machine: item.machine, id: item.id } }) : null,
    }],
  };
  const html = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry([refresher]) },
    createElement(SessionSlot, makeSessionSlotProps({ session: makeSession({ id: "a", machine: "host-a" }) }))));
  assert.match(html, /data-refresh="host-a:a:idle"/);
});

test("phone session cards render registered badges", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await extensions();
  const { MobileSessionList } = await ssr.loadModule<MobileModule>("/src/MobileSessionList.tsx");
  const sessions = [makeSession({ id: "b", machine: "host-b", role: null })];
  const html = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry([probe]) },
    createElement(MobileSessionList, {
      sessions, options: sessions, machineColors: {}, reachableMachineNames: new Set(["host-b"]),
      activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null,
      accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0,
      onScrollTopChange() {}, onOpen() {}, editingTitleKey: null, beginTitleEdit() {}, saveTitleEdit: async () => {},
      cancelTitleEdit() {}, onNewSession() {}, onSelectSession() {}, onResume() {},
      onAutoResume: async () => true, onAccount: async () => {}, onLineageMarker() {},
    })));
  assert.match(html, /data-probe="mobile-card:host-b:-:lineage"/);
});

test("history rows mount the badge slot for the history surface", () => {
  const source = uiSource("HistoryPanel.tsx");
  assert.match(source, /<SessionBadges\s+item=\{marker\}\s+surface="history"\s*\/>/);
});

test("without extensions cards show a plain role chip without private marker presentation", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await extensions();
  const { SessionSlot } = await ssr.loadModule<SlotModule>("/src/SessionSlot.tsx");
  const props = makeSessionSlotProps({ session: makeSession({ id: "c", machine: "host-c", role: "coordinator" }) });
  const bare = renderToStaticMarkup(createElement(SessionSlot, props));
  const empty = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry([]) },
    createElement(SessionSlot, props)));
  assert.equal(empty, bare);
  assert.doesNotMatch(bare, /data-probe|class="role-icon"/);
  assert.ok(bare.includes('session-role-chip">coordinator</span>'));
});

test("the default entry mounts the app through mountApp with no extensions", async () => {
  const main = uiSource("main.tsx");
  assert.match(main, /import \{ mountApp \} from "\.\/mountApp\.tsx";/);
  assert.match(main, /mountApp\(document\.getElementById\("root"\), \{ extensions: \[\] \}\)/);
  const mount = uiSource("mountApp.tsx");
  assert.match(mount, /import "\.\/styles\.css";/, "a distribution entry gets the core styles through mountApp");
  assert.match(mount, /createUiExtensionRegistry\(options\.extensions \?\? \[\]\)/);
  assert.match(mount, /<UiExtensionsProvider registry=\{registry\}>/);
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports?: Record<string, { source: string }> };
  for (const [subpath, target] of Object.entries({ "./app": "./src/mountApp.tsx", "./extensions": "./src/extensions.tsx", "./vite": "./vite.shared.ts" })) {
    assert.equal(manifest.exports?.[subpath]?.source, target);
  }
});

test("one attention policy projects reasons once, isolating failures and keeping machine coverage separate", async () => {
  const { createUiExtensionRegistry } = await extensions();
  const { projectSessionAttention } = await ssr.loadModule<typeof import("../src/sessionAttention.ts")>("/src/sessionAttention.ts");
  const { countSessionStatuses, sessionStatusEvidence } = await ssr.loadModule<typeof import("../src/sessionStatusGroups.ts")>("/src/sessionStatusGroups.ts");
  const rows = ["north", "south", "west"].map(machine => makeSession({ machine, turn_state: { phase: "idle" } as Session["turn_state"] }));
  const machines = [...rows.map(row => row.machine), "empty"];
  let calls = 0;
  const registry = createUiExtensionRegistry([{ id: "checks", sessionAttention: () => ({
    coverageByMachine: new Map([["empty", "incomplete"], ["hidden", "unknown"]]),
    reasonFor(row) {
      calls++;
      if (row.machine === "south") throw new Error("private failure");
      return row.machine === "north" ? "  Review requested  " : "   ";
    },
  }) }]);
  assert.throws(() => createUiExtensionRegistry([...registry.extensions, { id: "other", sessionAttention: () => null }]),
    /multiple session attention policies/);
  const projected = projectSessionAttention(rows, machines, registry.sessionAttention);
  assert.deepEqual(projected.sessions.map(row => sessionStatusEvidence(row).attentionReason), ["Review requested", undefined, undefined]);
  assert.equal(countSessionStatuses(projected.sessions, sessionStatusEvidence).attention, 1);
  assert.equal(calls, 3);
  assert.deepEqual(projected.coverage, new Map([["empty", "incomplete"], ["south", "unknown"]]));
  assert.equal(countSessionStatuses(rows, sessionStatusEvidence).waiting, 3, "raw records stay unchanged");
  for (const policy of [undefined, () => undefined]) {
    const snapshot = projectSessionAttention(rows, machines, policy);
    assert.equal(snapshot.sessions, rows);
    assert.equal(snapshot.coverage.size, 0);
  }
  const empty = projectSessionAttention([], machines, (_rows, _ext, enabled) => ({
    coverageByMachine: new Map(enabled.map(name => [name, "incomplete"] as const)),
  }));
  assert.deepEqual(empty.coverage, new Map(machines.map(name => [name, "incomplete"])));
  const failed = projectSessionAttention(rows, machines, () => { throw new Error("unavailable"); });
  assert.equal(failed.sessions, rows);
  assert.deepEqual(failed.coverage, new Map(machines.map(name => [name, "unknown"])));
});
