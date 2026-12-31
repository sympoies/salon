import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { act, createElement } from "react";
import { SESSION_LIST_REVISION_HEADER } from "@agent-console/shared/api";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin, cleanUpDashboard, cleanupStack, installDom, openSessionFilters,
  terminalPaneMockPlugin, waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

const hosts = Array.from({ length: 8 }, (_, index) => `host-${index}`);
const viewer = { id: "viewer", permissions: [], globalRead: true };

function ownedSession(index: number) {
  const owner = ["alpha", "beta", "gamma"][index % 3]!;
  const id = `${owner}-${index}`;
  return { owner, ...makeSession({ machine: hosts[index % hosts.length]!, id, title: id,
    session_incarnation: `launch-${id}` }) };
}

for (const web of [false, true]) {
  test(`${web ? "Web" : "Android"} lists every owner's sessions and counts a new row in one read`, async () => {
    const mounted = installDom({ web });
    cleanupStack.push(mounted.cleanup);
    const { window, root, container } = mounted;
    Object.defineProperty(window, "innerWidth", { value: 390 });
    Object.defineProperty(window.navigator, "userAgent", { value: "Android" });
    const ssr = createUiSsrHarness([asyncPollMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const runtime = await ssr.loadModule<typeof import("../src/runtime.ts")>("/src/runtime.ts");
    assert.equal(runtime.isAndroidTauri(), !web);
    const sessions = Array.from({ length: 64 }, (_, index) => ownedSession(index));
    let failedHost: string | undefined;
    let reads = 0;
    let expectedOrder = hosts;

    // Model the edge projection for a global reader. Ownership stays on the edge.
    function respond(url: URL) {
      const machines = hosts.map(name => ({ name, ok: name !== failedHost }));
      if (url.pathname === "/api/auth/status") return Response.json({ ok: true, authenticated: true, principal: viewer });
      if (url.pathname === "/api/machines") return Response.json({ ok: true, data: { machines } });
      if (url.pathname !== "/api/sessions") return Response.json({ ok: false }, { status: 404 });
      const requested = url.searchParams.get("machines")?.split(",") ?? hosts;
      if (requested.length === hosts.length) reads++;
      return Response.json({ ok: true, data: {
        machines: machines.filter(machine => requested.includes(machine.name)),
        sessions: sessions
          .filter(row => requested.includes(row.machine) && row.machine !== failedHost)
          .filter(row => viewer.globalRead || row.owner === viewer.id)
          .map(({ owner, ...row }) => ({ ...row, read_only: owner !== viewer.id })),
      } }, { headers: { [SESSION_LIST_REVISION_HEADER]: String(sessions.length) } });
    }

    if (web) {
      const original = globalThis.fetch;
      cleanupStack.push(async () => { globalThis.fetch = original; });
      globalThis.fetch = async input => respond(new URL(String(input), window.location.href));
    } else {
      // Run the Tauri HTTP plugin, standing in only for its native IPC endpoint.
      const requests = new Map<number, URL>();
      const bodies = new Map<number, Uint8Array>();
      Object.assign(window, { __TAURI_INTERNALS__: {
        async invoke(command: string, { clientConfig, rid }: { clientConfig: { url: string }; rid: number }) {
          if (command === "plugin:http|fetch") {
            const key = requests.size + 1;
            requests.set(key, new URL(clientConfig.url));
            return key;
          }
          if (command === "plugin:http|fetch_send") {
            const url = requests.get(rid)!;
            const response = respond(url);
            bodies.set(rid, new Uint8Array(await response.arrayBuffer()));
            return { rid, url: url.href, status: response.status, statusText: "", headers: [...response.headers] };
          }
          if (command === "plugin:http|fetch_read_body") {
            const bytes = bodies.get(rid);
            bodies.delete(rid);
            return bytes ? [...bytes, 0] : [1];
          }
        },
      } });
    }

    const { default: App } = await ssr.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
    async function launch() {
      if (!web) await runtime.registerNativeConnectionAdapter({
        load: async () => ({ serverUrl: "https://console.test", token: "fixture" }),
        save: async () => {},
      });
      await act(async () => root.render(createElement(App)));
    }

    async function checkList(previousReads: number) {
      await waitForCondition(() => container.querySelectorAll(".mobile-session-card").length === sessions.length,
        `${sessions.length} session cards`);
      const cards = [...container.querySelectorAll('.mobile-session-card [aria-label^="Session menu for "]')];
      assert.deepEqual(cards.map(card => card.getAttribute("aria-label")).sort(),
        sessions.map(row => `Session menu for ${row.id}`).sort());
      await openSessionFilters(mounted);
      assert.equal(container.querySelector('[data-filter-dimension="hosts"] summary span')?.textContent,
        `All hosts (${sessions.length})`);
      const filters = [...container.querySelectorAll<HTMLInputElement>(".session-filter-host input")];
      assert.deepEqual(filters.map(input => input.value), expectedOrder);
      for (const host of hosts) {
        const input = container.querySelector(`.session-filter-host input[value="${host}"]`);
        assert.equal(input?.parentElement?.textContent, `${host} (${sessions.filter(row => row.machine === host).length})`);
      }
      await act(async () => container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .primary")!.click());
      assert.equal(reads, previousReads + 1);
    }

    await launch();
    await checkList(0);
    const addAndCheck = async (refresh: () => Promise<void>) => {
      const before = reads;
      sessions.push(ownedSession(sessions.length));
      await refresh();
      await checkList(before);
    };
    const poll = async () => act(async () => { await globalThis.__agentConsoleDashboardPollTask!(); });
    await addAndCheck(poll);

    const { saveMachineOrder } = await ssr.loadModule<typeof import("../src/machineOrder.ts")>("/src/machineOrder.ts");
    expectedOrder = hosts.slice().reverse();
    saveMachineOrder(expectedOrder);
    await act(async () => root.render(null));
    await addAndCheck(launch);

    const visibility = async (state: string) => act(async () => {
      Object.defineProperty(window.document, "visibilityState", { configurable: true, value: state });
      window.document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await visibility("hidden");
    await addAndCheck(() => visibility("visible"));
    await act(async () => { window.dispatchEvent(new window.Event("offline")); });
    await addAndCheck(async () => act(async () => { window.dispatchEvent(new window.Event("online")); }));

    // The failed host retains its last known cards and counts during a short outage.
    failedHost = hosts[7];
    await addAndCheck(poll);
  });
}
