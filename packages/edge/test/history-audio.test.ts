import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { PrincipalConfig } from "../src/config.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const MAX_BYTES = 16 * 1024 * 1024;
const NOT_FOUND = { ok: false, error: { message: "history session not found" } };
const PRIVATE = "/private/voices/note.ogg";
const ogg = Buffer.from("OggS synthetic audio");
const rows = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-audio-v1.json", import.meta.url), "utf8")).messages;
const managed = ["tester-owner", "tester-observer", "tester-plain", "sender-fixture"];

/** `owner` owns the history `voices`. `viewer` reads it through a cross-owner rule and `observer` through the global view. */
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "console-history-audio-"));
  const accessDbPath = join(dir, "access.sqlite");
  const tokens: Record<string, string> = {};
  const credentials = new TestCredentialStore(accessDbPath);
  for (const id of managed) credentials.issue(id, value => { tokens[id] = value; });
  credentials.close();
  const access = new AccessStore(accessDbPath);
  access.claimSession({ principalId: "owner", machine: "fixture", sessionId: "resident", incarnation: "resident-inc",
    provider: "codex", providerSessionId: "provider-voices" });
  access.claimHistory("owner", "fixture", "voices", "codex", "provider-voices");
  access.claimHistory("tester-owner", "fixture", "tester-voices", "codex", "provider-tester");
  access.beginServiceStart({ relayMachine: "fixture", serviceId: "resident-service", operationId: "start", sessionId: "resident",
    machine: "fixture", agent: "codex", fingerprint: "fixture" });
  assert.equal(access.confirmServiceStart("fixture", "resident-service", "start", "fixture", "resident", "owner", "resident-inc"), true);
  access.close();

  const answers = new Map<string, (res: ServerResponse) => void>();
  const seen: string[] = [];
  /** The daemon's answer to one read of the history rows. */
  const history = { page: (_url: URL): object => ({ messages: rows }) };
  const daemon = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture");
    // The fixture daemon has no history change stream, so the edge polls.
    if (url.pathname.endsWith("/events/v1")) { res.writeHead(422).end(); return; }
    if (url.pathname.endsWith("/messages")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, data: history.page(url) }));
      return;
    }
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const answer = answers.get(req.url!.split("/").at(-1)!);
    if (typeof answer !== "function") { res.writeHead(404).end(); return; }
    answer(res);
  });
  const { base: url } = await listenOnLoopback(daemon);
  const principals: PrincipalConfig[] = [
    ...["root", "owner", "viewer", "stranger"].map(id => ({ id, token: `${id}-token`, machines: ["fixture"], permissions: [] })),
    { id: "observer", token: "observer-token", machines: [], permissions: [], globalRead: true },
    { id: "tester-owner", token: "", managedCredential: true, machines: ["fixture"], permissions: [] },
    { id: "tester-plain", token: "", managedCredential: true, machines: ["fixture"], permissions: [] },
    { id: "tester-observer", token: "", managedCredential: true, machines: ["fixture"], permissions: [], globalRead: true },
    { id: "sender-fixture", token: "", managedCredential: true, sendOnly: true, machines: ["fixture"], permissions: [] },
  ];
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath, principals,
    machines: [{ name: "fixture", url, token: "daemon-secret" }],
    // Both ways, so that `owner` can still read after its session moves to `viewer`.
    crossOwnerSessionAccess: [["owner", "viewer"], ["viewer", "owner"]].map(([owner, viewer]) => ({ owner: owner!, viewer: viewer!,
      services: [{ relay_machine: "fixture", service_id: "resident-service", machine: "fixture" }] })) }));
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let nextId = 0;
  const call = (principal: string, path: string) =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tokens[principal] ?? `${principal}-token`}` } });
  return { base, seen, history,
    moveToViewer() {
      const db = new DatabaseSync(accessDbPath);
      for (const table of ["session_ownership", "history_ownership", "provider_ownership", "service_start_confirmation"]) {
        db.prepare(`UPDATE ${table} SET principal_id = 'viewer' WHERE principal_id = 'owner'`).run();
      }
      db.close();
    },
    async messages(principal: string, query: string) {
      const response = await call(principal, `/api/history/sessions/fixture/voices/messages${query}`);
      assert.equal(response.status, 200, `${principal} ${query}`);
      return (await response.json() as { data: { messages: object[] } }).data.messages;
    },
    /** The first conversation snapshot of the resource event stream. */
    async snapshot(principal: string) {
      const query = new URLSearchParams({ conversations: JSON.stringify([{ machine: "fixture", id: "voices" }]), conversation_snapshots: "1" });
      const response = await call(principal, `/api/resources/events?${query}`);
      assert.equal(response.status, 200, principal);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const line = text.split("\n").slice(0, -1).find(entry => entry.startsWith("data:") && entry.includes('"conversation":'));
        if (line) { await reader.cancel(); return JSON.parse(line.slice(5)).conversation.messages as object[]; }
        const chunk = await reader.read();
        assert.equal(chunk.done, false, principal);
        text += decoder.decode(chunk.value, { stream: true });
      }
    },
    /** Registers one daemon answer and returns its audio id. */
    answer(send: (res: ServerResponse) => void): string {
      const id = `${"a".repeat(16)}.${nextId++}.0.${"b".repeat(32)}`;
      answers.set(id, send);
      return id;
    },
    get: (principal: string | undefined, audio: string, { history = "voices", method = "GET", ...init }: RequestInit & { history?: string } = {}) =>
      fetch(`${base}/api/history/sessions/fixture/${history}/audio/${audio}`, { ...init, method,
        headers: principal ? { authorization: `Bearer ${tokens[principal] ?? `${principal}-token`}` } : {} }),
  };
}

/** Headers set to undefined are left out. */
const present = (headers: OutgoingHttpHeaders) => Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
const audio = (headers: OutgoingHttpHeaders = {}, body = ogg) => (res: ServerResponse) => {
  res.writeHead(200, present({ "content-type": "audio/ogg", "x-history-audio-role": "user", ...headers })).end(body);
};
const refusal = (status: number, error: object, headers: OutgoingHttpHeaders = { "x-history-audio-role": "user" }) => (res: ServerResponse) => {
  res.writeHead(status, present({ "content-type": "application/json", ...headers })).end(JSON.stringify({ ok: false, error }));
};
/** Everything a caller can compare between two responses; the date and the edge's request id differ on any two. */
async function observed(response: Response) {
  const headers = Object.fromEntries(response.headers);
  delete headers.date;
  delete headers["x-agent-console-request-id"];
  return { status: response.status, headers, body: await response.text() };
}
function assertPrivate(response: Response, label?: string) {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", label);
  assert.equal(response.headers.get("cache-control"), "private, no-store", label);
}

test("history audio serves verified bytes with the daemon credential and only its own headers", async t => {
  const f = await fixture(t);
  for (const type of ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/wav"]) {
    const response = await f.get("owner", f.answer(audio({ "content-type": type, "set-cookie": "upstream=private",
      "content-disposition": "inline; filename*=UTF-8''voice%20%281%29.ogg" })));
    assert.equal(response.status, 200, type);
    assertPrivate(response);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(response.headers.get("content-length"), String(ogg.length));
    assert.equal(response.headers.get("content-disposition"), "inline; filename*=UTF-8''voice%20%281%29.ogg");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), ogg);
  }
  assert.equal(f.seen[0], `GET /history/sessions/voices/audio/${"a".repeat(16)}.0.0.${"b".repeat(32)} Bearer daemon-secret`);
  // A name that is really a path is dropped, not forwarded.
  const named = await f.get("owner", f.answer(audio({ "content-disposition": `inline; filename="${PRIVATE}"` })));
  assert.equal(named.status, 200);
  assert.equal(named.headers.get("content-disposition"), null);
});

test("a caller who cannot read the history gets the unreadable-session 404 and the daemon is not called", async t => {
  const f = await fixture(t);
  const id = f.answer(audio());
  for (const principal of ["stranger", "tester-plain", "sender-fixture"]) {
    const response = await f.get(principal, id);
    assert.equal(response.status, 404, principal);
    assertPrivate(response, principal);
    assert.deepEqual(await response.json(), NOT_FOUND, principal);
  }
  assert.deepEqual(f.seen, []);
});

test("every history reader may fetch audio on a user row", async t => {
  const f = await fixture(t);
  const id = f.answer(audio());
  const deleted = f.answer(refusal(404, { code: "history-audio-deleted" }));
  for (const principal of ["root", "owner", "viewer", "observer", "tester-observer"]) {
    const response = await f.get(principal, id);
    assert.equal(response.status, 200, principal);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), ogg, principal);
    assert.equal((await (await f.get(principal, deleted)).json() as { error: { code: string } }).error.code, "history-audio-deleted", principal);
  }
});

test("only root and the exact owner may fetch audio unless the daemon says the row is a user row", async t => {
  const f = await fixture(t);
  const unreadable = await observed(await f.get("stranger", f.answer(audio())));
  assert.equal(unreadable.status, 404);
  for (const role of ["assistant", undefined, "", "tool", "User", "user, assistant"]) {
    const headers = { "x-history-audio-role": role };
    const answers: Array<[number, string]> = [
      [200, f.answer(audio(headers))],
      [404, f.answer(refusal(404, { code: "history-audio-deleted" }, headers))],
      [404, f.answer(refusal(404, { code: "history-audio-not-found" }, headers))],
      [422, f.answer(refusal(422, { code: "history-audio-unavailable", reason: "source-changed" }, headers))],
      [422, f.answer(audio({ ...headers, "content-type": "text/html" }))],
      [422, f.answer(audio({ ...headers, "content-length": MAX_BYTES + 1 }))],
      [502, f.answer(refusal(500, { code: "internal" }, headers))],
    ];
    for (const [status, id] of answers) {
      for (const principal of ["root", "owner"]) {
        const response = await f.get(principal, id);
        await response.arrayBuffer();
        assert.equal(response.status, status, `${principal} ${role}`);
        assertPrivate(response);
      }
      for (const principal of ["viewer", "observer", "tester-observer"]) {
        assert.deepEqual(await observed(await f.get(principal, id)), unreadable, `${principal} ${role} ${status}`);
      }
    }
  }
});

const { audio: _hidden, ...assistantRow } = rows[1];
const reads = ["", "?direction=latest", "?direction=older&cursor=before"];

test("only root and the exact owner see the audio of an assistant row, on every path that delivers messages", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  for (const principal of ["root", "owner", "viewer", "observer", "tester-observer"]) {
    const expected = principal === "root" || principal === "owner" ? rows : [rows[0], assistantRow];
    for (const query of reads) assert.deepEqual(await f.messages(principal, query), expected, `${principal} ${query}`);
    assert.deepEqual(await f.snapshot(principal), expected, `${principal} events`);
  }
});

for (const [path, read] of [
  ["a message window", (f: Awaited<ReturnType<typeof fixture>>) => f.messages("owner", "?direction=latest")],
  ["the event stream", (f: Awaited<ReturnType<typeof fixture>>) => f.snapshot("owner")],
] as const) {
  test(`assistant audio is dropped from ${path} when ownership ends during the read`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    let pages = 0;
    f.history.page = () => {
      pages += 1;
      if (pages === 1) return { messages: rows, older_cursor: "older" };
      f.moveToViewer();
      return { messages: [] };
    };
    assert.deepEqual(await read(f), [rows[0], assistantRow]);
    assert.ok(pages >= 2, "ownership ended after the first page was projected");
  });
}

test("an invalid audio id never reaches the daemon", async t => {
  const f = await fixture(t);
  const id = f.answer(audio());
  for (const invalid of ["note.ogg", encodeURIComponent(PRIVATE), "..%2F..%2Fmessages", id.toUpperCase(), `${id}0`, `${id}%0A`, id.replace(".0.0.", ".0.16."), "a".repeat(97)]) {
    const response = await f.get("owner", invalid);
    assert.equal(response.status, 404, invalid);
    assertPrivate(response, invalid);
    assert.deepEqual(await response.json(), { ok: false, error: { code: "history-audio-not-found", message: "Audio not found" } }, invalid);
  }
  assert.deepEqual(f.seen, []);
});

test("a wrong type and too many bytes are refused with the typed reason", async t => {
  const f = await fixture(t);
  const unavailable = async (send: (res: ServerResponse) => void) => {
    const response = await f.get("owner", f.answer(send));
    assert.equal(response.status, 422);
    assertPrivate(response);
    const { error } = await response.json() as { error: { code: string; reason?: string } };
    assert.equal(error.code, "history-audio-unavailable");
    return error.reason;
  };
  for (const type of ["video/mp4", "text/html", "audio/flac", undefined]) {
    assert.equal(await unavailable(audio({ "content-type": type })), "unsupported-type", type);
  }
  assert.equal(await unavailable(res => {
    res.writeHead(200, { "content-type": "audio/ogg", "x-history-audio-role": "user", "content-length": MAX_BYTES + 1 });
    res.flushHeaders();
  }), "too-large");
  // Chunked: only counting the stream can find the extra byte.
  const chunked = (bytes: number) => (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "audio/wav", "x-history-audio-role": "user" });
    res.write(Buffer.alloc(1));
    res.end(Buffer.alloc(bytes - 1));
  };
  assert.equal(await unavailable(chunked(MAX_BYTES + 1)), "too-large");
  const largest = await f.get("owner", f.answer(chunked(MAX_BYTES)));
  assert.equal(largest.status, 200);
  assert.equal((await largest.arrayBuffer()).byteLength, MAX_BYTES);
});

test("daemon refusals keep their meaning and forward nothing else", async t => {
  const f = await fixture(t);
  const extra = { message: `Refused ${PRIVATE}`, path: PRIVATE };
  const unavailable = { code: "history-audio-unavailable", message: "Audio unavailable" };
  const cases: Array<[(res: ServerResponse) => void, number, object]> = [
    [refusal(404, { code: "history-audio-deleted", ...extra }), 404, { code: "history-audio-deleted", message: "Audio deleted" }],
    [refusal(404, { code: "history-audio-not-found", ...extra }), 404, { code: "history-audio-not-found", message: "Audio not found" }],
    ...["outside-allowed-roots", "unsupported-type", "too-large", "source-changed"].map(reason =>
      [refusal(422, { code: "history-audio-unavailable", reason, ...extra }), 422, { ...unavailable, reason }] as [(res: ServerResponse) => void, number, object]),
    ...[PRIVATE, "remote-url-not-fetched", undefined, 7, ["too-large"]].map(reason =>
      [refusal(422, { code: "history-audio-unavailable", reason, ...extra }), 422, unavailable] as [(res: ServerResponse) => void, number, object]),
    [refusal(422, { code: PRIVATE, reason: "too-large" }), 422, unavailable],
    // An oversized refusal says nothing about the size of the audio.
    [refusal(422, { code: "history-audio-unavailable", reason: "too-large", message: "x".repeat(17 * 1024) }), 422, unavailable],
    // A daemon without this route.
    [res => { res.writeHead(404).end("route missing"); }, 422, unavailable],
    [refusal(404, { code: "not-found", ...extra }, {}), 422, unavailable],
    [refusal(500, { code: "internal", ...extra }), 502, { code: "history-audio-read-failed", message: "Audio service unavailable" }],
    [refusal(401, { code: "unauthorized", ...extra }), 502, { code: "history-audio-read-failed", message: "Audio service unavailable" }],
    [res => { res.writeHead(302, { location: "https://example.invalid/note.ogg" }).end(); }, 502, { code: "history-audio-read-failed", message: "Audio service unavailable" }],
    [res => { res.destroy(); }, 502, { code: "history-audio-read-failed", message: "Audio service unavailable" }],
  ];
  for (const [index, [send, status, error]] of cases.entries()) {
    const response = await f.get("owner", f.answer(send));
    assert.equal(response.status, status, `case ${index}`);
    assertPrivate(response, `case ${index}`);
    assert.deepEqual(await response.json(), { ok: false, error }, `case ${index}`);
  }
});

test("a managed credential reads history audio with GET only, and refusals before the read stay private", async t => {
  const f = await fixture(t);
  const id = f.answer(audio({ "x-history-audio-role": "assistant" }));
  const own = await f.get("tester-owner", id, { history: "tester-voices" });
  assert.equal(own.status, 200, "an owned history, assistant row included");
  assertPrivate(own);
  await own.arrayBuffer();
  const reads = f.seen.length;
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const response = await f.get("tester-owner", id, { history: "tester-voices", method });
    assert.equal(response.status, 405, method);
    assertPrivate(response, method);
  }
  const anonymous = await f.get(undefined, id);
  assert.equal(anonymous.status, 401);
  assertPrivate(anonymous);
  assert.equal(f.seen.length, reads);
});

test("closing an audio client cancels the daemon transfer", { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const closed = new Promise<void>(resolve => {
    const id = f.answer(res => {
      res.on("close", resolve);
      res.writeHead(200, { "content-type": "audio/ogg", "x-history-audio-role": "user" });
      res.write(ogg);
      controller.abort();
    });
    f.get("owner", id, { signal: controller.signal }).catch(() => {});
  });
  await closed;
});
