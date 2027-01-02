import { strict as assert } from "node:assert";
import { test } from "node:test";
import { act, createElement } from "react";
import { useAccountInventories } from "../src/useAccountInventories.ts";
import { installDom } from "./support/dashboardBehavior.ts";

test("account polling cancels only unfinished reads after repeated refreshes", async (t) => {
  const mounted = installDom({ web: true });
  t.after(mounted.cleanup);
  let refresh!: () => void;
  t.mock.method(mounted.window, "setInterval", (callback: () => void) => {
    refresh = callback;
    return 1;
  });
  const cancelled: number[] = [];
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const id = ++reads;
    // Native HTTP keeps a cancellation listener on the supplied signal after a read settles.
    init.signal!.addEventListener("abort", () => cancelled.push(id));
    if (id === 9) return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    });
    return Response.json({ ok: true, data: { accounts: [] } });
  });
  function Probe() {
    useAccountInventories({ codex: "first\nsecond", claude: "" });
    return null;
  }
  await act(async () => mounted.root.render(createElement(Probe)));
  for (let i = 0; i < 4; i++) await act(async () => refresh());
  assert.equal(reads, 10);
  await mounted.cleanup();
  assert.deepEqual(cancelled, [9], "completed inventory reads must leave the cancellation set");
});
