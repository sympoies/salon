import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createUiSsrHarness } from "./support/ssr.ts";
import { makeSession } from "./support/fixtures.ts";
import type { HistoryMessage, HistoryMessagesResponse, HistorySession } from "../src/types.ts";

const session = makeSession({ machine: "fixture", id: "live", agent: "codex", session_incarnation: "inc-1",
  provider_resume: { provider: "codex", session_id: "thread-a" } });
const entry = { id: "history-a", machine: "fixture", provider: "codex", provider_session_id: "thread-a", cwd: "/workspace",
  created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z", resumable: true } as HistorySession;
const message = (id: string, at: number): HistoryMessage => ({ id, role: "user", text: id, timestamp: new Date(at).toISOString() });

async function load() {
  const ssr = createUiSsrHarness([]);
  const module = await ssr.loadModule<typeof import("../src/repairTranscript.ts")>("/src/repairTranscript.ts");
  return { ssr, read: module.readRepairTranscript };
}

test("#994 repair reads the transcript back past the reply and no further", async () => {
  const { ssr, read } = await load();
  try {
    const pages: HistoryMessagesResponse[] = [
      { ok: true, messages: [message("latest", 3_000_000)], olderCursor: "page-2" },
      { ok: true, messages: [message("middle", 2_000_000)], olderCursor: "page-3" },
      { ok: true, messages: [message("oldest", 1_000)], olderCursor: "page-4" },
    ];
    const requests: unknown[] = [];
    const messages = await read(session, 1_000_000, {
      listHistorySessions: async () => ({ ok: true, sessions: [entry], truncated: false, latestMessagePaging: true }),
      listHistoryMessages: async (_machine, _id, options) => { requests.push(options); return pages[requests.length - 1]!; },
    });
    assert.deepEqual(messages?.map(item => item.id), ["oldest", "middle", "latest"]);
    assert.deepEqual(requests, [{ direction: "latest" }, { direction: "older", cursor: "page-2" }, { direction: "older", cursor: "page-3" }]);
  } finally { await ssr.close(); }
});

test("#994 repair cannot check a transcript it cannot find, read or reach back through", async () => {
  const { ssr, read } = await load();
  try {
    const found = async () => ({ ok: true, sessions: [entry], truncated: false, latestMessagePaging: true });
    const old = 1_000;
    assert.equal(await read(session, old, { listHistorySessions: async () => ({ ok: true, sessions: [], truncated: false }),
      listHistoryMessages: async () => ({ ok: true, messages: [] }) }), null, "no history entry");
    assert.equal(await read(session, old, { listHistorySessions: found,
      listHistoryMessages: async () => ({ ok: false, messages: [], error: "unavailable" }) }), null, "a failed read");
    let reads = 0;
    assert.equal(await read(session, old, { listHistorySessions: found,
      listHistoryMessages: async () => ({ ok: true, messages: [message(`page-${++reads}`, 5_000_000)], olderCursor: `cursor-${reads}` }) }),
    null, "the page budget ends before the reply");
    assert.ok(reads <= 11, "the read stays within the conversation view's page budget");
    assert.deepEqual(await read(session, old, { listHistorySessions: found,
      listHistoryMessages: async () => ({ ok: true, messages: [message("only", 5_000_000)] }) }).then(items => items?.map(item => item.id)),
    ["only"], "the whole transcript is enough when no older page remains");
  } finally { await ssr.close(); }
});

test("repair never reads a scan-limited history miss as an empty transcript", async () => {
  const { ssr, read } = await load();
  try {
    let reads = 0;
    assert.equal(await read(session, 1_000, {
      listHistorySessions: async () => ({ ok: true, sessions: [], truncated: true, latestMessagePaging: true }),
      listHistoryMessages: async () => { reads++; return { ok: true, messages: [] }; },
    }), null, "the reply stays unchecked");
    assert.equal(reads, 0);
  } finally { await ssr.close(); }
});
