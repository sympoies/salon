import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { formatSessionIdentity, normalizeSessionIdentity, type VisibleSessionIdentity } from "../src/sessionIdentity.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const visible = (sessionId: string, name: string, scope?: string): VisibleSessionIdentity =>
  ({ sessionId, identity: scope === undefined ? { name } : { name, scope } });

test("a unique identity name is shown alone", () => {
  const identities = [
    visible("aaaa1111-2222-3333-4444-555555555555", "steward #2"),
    visible("bbbb2222-3333-4444-5555-666666666666", "lead"),
  ];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "steward #2");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "lead");
});

test("a name collision widens with the scope when the scope disambiguates", () => {
  const identities = [
    visible("aaaa1111-2222-3333-4444-555555555555", "lead", "web"),
    visible("bbbb2222-3333-4444-5555-666666666666", "lead", "api"),
  ];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "lead · web");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "lead · api");
});

test("a name · scope collision resolves with the session id suffix", () => {
  const identities = [
    visible("aaaa1111-2222-3333-4444-555555555555", "author", "repo#12"),
    visible("bbbb2222-3333-4444-5555-666666666666", "author", "repo#12"),
  ];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "author · repo#12 · aaaa1111");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "author · repo#12 · bbbb2222");
});

test("a name collision without a scope resolves with the session id suffix", () => {
  const identities = [
    visible("cccc3333-4444-5555-6666-777777777777", "lead"),
    visible("dddd4444-5555-6666-7777-888888888888", "lead"),
  ];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "lead · cccc3333");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "lead · dddd4444");
});

test("names that differ only by surrounding whitespace collide", () => {
  const identities = [
    visible("aaaa1111-2222-3333-4444-555555555555", "Alice"),
    visible("bbbb2222-3333-4444-5555-666666666666", "Alice "),
  ];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "Alice · aaaa1111");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "Alice · bbbb2222");
});

test("a blank or whitespace-only scope counts as absent, never a separator", () => {
  const identities = [
    { sessionId: "aaaa1111-2222-3333-4444-555555555555", identity: { name: "lead", scope: "" } },
    { sessionId: "bbbb2222-3333-4444-5555-666666666666", identity: { name: "lead", scope: "  " } },
  ] satisfies readonly VisibleSessionIdentity[];
  assert.equal(formatSessionIdentity(identities[0]!, identities), "lead · aaaa1111");
  assert.equal(formatSessionIdentity(identities[1]!, identities), "lead · bbbb2222");
});

test("normalizeSessionIdentity trims name and scope and rejects a blank name", () => {
  assert.deepEqual(normalizeSessionIdentity({ name: " lead ", scope: " web " }), { name: "lead", scope: "web" });
  assert.deepEqual(normalizeSessionIdentity({ name: "lead", scope: "   " }), { name: "lead" });
  assert.deepEqual(normalizeSessionIdentity({ name: "lead" }), { name: "lead" });
  assert.equal(normalizeSessionIdentity({ name: "   " }), undefined);
  assert.equal(normalizeSessionIdentity({ name: "" }), undefined);
});

test("the resolver shows the identity label and keeps the full title accessible", async () => {
  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "sender-123456", machine: "machine-a", agent: "sample", title: "Long free-text title about the work", identity: { name: "steward #2" } },
    { id: "sender-654321", machine: "machine-a", agent: "sample", title: "Another free-text title", identity: { name: "lead", scope: "web" } },
    { id: "sender-999999", machine: "machine-a", agent: "sample", title: "Third free-text title", identity: { name: "lead", scope: "api" } },
  ];
  const resolve = createSenderLabelResolver(sessions, () => "Reviewer");
  assert.deepEqual(resolve("machine-a", "sender-123456"), {
    display: "steward #2",
    accessible: "steward #2 (Reviewer · Long free-text title about the work)",
    details: "Reviewer · Long free-text title about the work",
  });
  assert.deepEqual(resolve("machine-a", "sender-654321"), {
    display: "lead · web",
    accessible: "lead · web (Reviewer · Another free-text title)",
    details: "Reviewer · Another free-text title",
  });
  assert.deepEqual(resolve("machine-a", "sender-999999"), {
    display: "lead · api",
    accessible: "lead · api (Reviewer · Third free-text title)",
    details: "Reviewer · Third free-text title",
  });
  // Without a role, the accessible label is the name plus the full title.
  const withoutRole = createSenderLabelResolver(sessions);
  assert.deepEqual(withoutRole("machine-a", "sender-123456"), {
    display: "steward #2",
    accessible: "steward #2 (Long free-text title about the work)",
    details: "Long free-text title about the work",
  });
});

test("the resolver resolves a name · scope collision with the session id suffix", async () => {
  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "aaaa1111-2222-3333-4444-555555555555", machine: "machine-a", agent: "sample", title: "First session", identity: { name: "author", scope: "repo#12" } },
    { id: "bbbb2222-3333-4444-5555-666666666666", machine: "machine-a", agent: "sample", title: "Second session", identity: { name: "author", scope: "repo#12" } },
  ];
  const resolve = createSenderLabelResolver(sessions);
  assert.deepEqual(resolve("machine-a", "aaaa1111-2222-3333-4444-555555555555"), {
    display: "author · repo#12 · aaaa1111",
    accessible: "author · repo#12 · aaaa1111 (First session)",
    details: "First session",
  });
  assert.deepEqual(resolve("machine-a", "bbbb2222-3333-4444-5555-666666666666"), {
    display: "author · repo#12 · bbbb2222",
    accessible: "author · repo#12 · bbbb2222 (Second session)",
    details: "Second session",
  });
});

test("a blank identity name falls back to the previous rendering", async () => {
  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "aaaa1111-2222-3333-4444-555555555555", machine: "machine-a", agent: "sample", title: "First session", identity: { name: "   " } },
    { id: "bbbb2222-3333-4444-5555-666666666666", machine: "machine-a", agent: "sample", title: "Second session", identity: { name: "" } },
  ];
  const resolve = createSenderLabelResolver(sessions, () => "Reviewer");
  // A blank name is no identity: the previous role · title rendering, with no leading-separator label.
  assert.deepEqual(resolve("machine-a", "aaaa1111-2222-3333-4444-555555555555"), { display: "Reviewer · First session", accessible: "Reviewer" });
  assert.deepEqual(resolve("machine-a", "bbbb2222-3333-4444-5555-666666666666"), { display: "Reviewer · Second session", accessible: "Reviewer" });
  // Without a role, the title-only rendering also survives.
  const withoutRole = createSenderLabelResolver(sessions);
  assert.deepEqual(withoutRole("machine-a", "aaaa1111-2222-3333-4444-555555555555"), { display: "First session", accessible: "First session" });
});

test("the resolver trims identity fields and treats a blank scope as absent", async () => {
  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "aaaa1111-2222-3333-4444-555555555555", machine: "machine-a", agent: "sample", title: "First session", identity: { name: " lead ", scope: "   " } },
    { id: "bbbb2222-3333-4444-5555-666666666666", machine: "machine-a", agent: "sample", title: "Second session", identity: { name: "lead", scope: "web" } },
  ];
  const resolve = createSenderLabelResolver(sessions);
  // " lead " trims to "lead" and collides by name; its blank scope is absent, so the id suffix resolves it.
  assert.deepEqual(resolve("machine-a", "aaaa1111-2222-3333-4444-555555555555"), {
    display: "lead · aaaa1111",
    accessible: "lead · aaaa1111 (First session)",
    details: "First session",
  });
  // The scoped entry's scope is unique among the name collision, so it widens with the scope.
  assert.deepEqual(resolve("machine-a", "bbbb2222-3333-4444-5555-666666666666"), {
    display: "lead · web",
    accessible: "lead · web (Second session)",
    details: "Second session",
  });
});