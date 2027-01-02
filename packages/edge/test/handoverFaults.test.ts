// One fault for each step of an applied transfer and of a parent change, on each host, before and after the step has its effect.
import { strict as assert } from "node:assert";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { id } from "./support/handoverFixture.ts";
import { answer, destination, handoverRelay, mailRow, PEER_TEXT, session } from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const FAULTS: readonly [string, (res: ServerResponse) => void][] = [
  ["a dropped answer", res => { res.destroy(); }],
  ["a refusal", res => { answer(res, 403, { ok: false, error: { code: "handover-owner-mismatch", message: PEER_TEXT, details: {} } }); }],
];

for (const machine of ["host-a", "host-b", "host-c"] as const) for (const step of ["observe", "prepare", "commit"]) {
  test(`a fault of ${step} on ${machine} and a retry with the same key give one effect`, async t => {
    const relay = await handoverRelay(t);
    const { state } = relay.daemons[machine];
    let number = 0;
    // The first call of each step belongs to the pair, and the second one to the row.
    for (const [name, fail] of FAULTS) for (const when of ["before", "after"]) for (const target of ["pair", "row"]) {
      const label = `${name} ${when} the effect of the ${target}`;
      number += 1;
      const [from, to] = [session("host-a", `predecessor-${number}`), session("host-b", `successor-${number}`)];
      for (const identity of [from, to]) relay.claim("owner-1", identity);
      relay.daemons["host-a"].state.messages = [mailRow(100 + number)];
      relay.daemons["host-a"].state.remaining = 1;
      const stored = relay.daemons["host-b"].inbox.size;
      const apply = () => relay.send("transfer", relay.transfer({ apply: true, handover_id: id(1000 + number), request_id: id(2000 + number), source: from, destination: to }));

      let calls = 0;
      const hit = (call: { step: string }): boolean => call.step === step && (calls += 1) === (target === "pair" ? 1 : 2);
      if (when === "before") state.intercept = (call, res) => { if (!hit(call)) return false; fail(res); return true; };
      else state.behavior = (call, res, data) => { if (!hit(call)) return data; fail(res); return undefined; };
      const first = await apply();
      assert.ok(calls >= (target === "pair" ? 1 : 2), `${label}: the fault was injected`);
      state.intercept = null;
      state.behavior = null;

      const reply = first.status === 200 && ((first.body.data as Json).messages as Json[])[0]!.state === "delivered" ? first : await apply();
      assert.equal(reply.status, 200, `${label}: ${reply.text}`);
      assert.deepEqual(((reply.body.data as Json).messages as Json[]).map(row => row.state), ["delivered"], label);
      assert.deepEqual([relay.daemons["host-b"].inbox.size - stored, relay.daemons["host-a"].state.messages.length], [1, 0], `${label}: one copy`);
      for (const daemon of Object.values(relay.daemons)) for (const effect of daemon.effects.values()) assert.notEqual(effect.state, "prepared", `${label}: ${daemon.machine}`);
    }
  });
}

for (const machine of ["host-a", "host-b", "host-c", "host-d"] as const) for (const step of ["observe", "prepare", "commit"]) {
  test(`a fault of ${step} on ${machine} and a retry with the same key move a child once`, async t => {
    const relay = await handoverRelay(t);
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
    const { state } = relay.daemons[machine];
    let number = 0;
    for (const [name, fail] of FAULTS) for (const when of ["before", "after"]) {
      const label = `${name} ${when} the effect`;
      number += 1;
      const identity = session("host-d", `child-${number}`);
      relay.claim("owner-1", identity);
      const owned = relay.adopt(identity);
      const move = () => relay.send("parent", relay.parent({ request_id: id(2000 + number), child: identity, if_revision: 0 }));

      let calls = 0;
      const hit = (call: { step: string }): boolean => call.step === step && (calls += 1) === 1;
      if (when === "before") state.intercept = (call, res) => { if (!hit(call)) return false; fail(res); return true; };
      else state.behavior = (call, res, data) => { if (!hit(call)) return data; fail(res); return undefined; };
      const first = await move();
      assert.ok(calls >= 1, `${label}: the fault was injected`);
      state.intercept = null;
      state.behavior = null;

      const reply = first.status === 200 ? first : await move();
      assert.equal(reply.status, 200, `${label}: ${reply.text}`);
      assert.deepEqual([owned.parent, owned.revision, owned.moves.length], [destination, "1", 1], `${label}: one change`);
      for (const daemon of Object.values(relay.daemons)) for (const effect of daemon.effects.values()) assert.notEqual(effect.state, "prepared", `${label}: ${daemon.machine}`);
    }
  });
}
