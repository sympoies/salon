import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseCrossOwnerSessionAccess, parsePrincipals, type ConsoleStartServiceConfig } from "../src/config.ts";

test("tester identity can use owner-managed credentials without a token in config", () => {
  const [tester] = parsePrincipals(JSON.stringify([
    { id: "tester-resident", managedCredential: true, machines: ["acceptance"], permissions: [] },
  ]), [{ name: "acceptance", url: "http://127.0.0.1:1", token: "daemon-fixture" }]);
  assert.equal(tester?.id, "tester-resident");
  assert.equal(tester?.token, "");
  assert.deepEqual(tester?.permissions, []);
});

import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { AccessStore } from "../src/accessStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
import { listenOnLoopback, loginCookie } from "./support.ts";

test("managed config cannot elevate root or combine owner-issued and configured credentials", () => {
  for (const principal of [
    { id: "root", managedCredential: true },
    { id: "owner", managedCredential: true },
    { id: "tester-resident", managedCredential: true, token: "static-fixture" },
    { id: "tester-resident", managedCredential: "yes", token: "static-fixture" },
  ]) assert.throws(() => parsePrincipals(JSON.stringify([{ ...principal, machines: [], permissions: [] }]), []));
  const principals = parsePrincipals(JSON.stringify([
    { id: "tester-one", managedCredential: true, machines: [], permissions: [] },
    { id: "tester-two", managedCredential: true, machines: [], permissions: [] },
  ]), []);
  assert.equal(principals.length, 2);
});

test("owner issuance is atomic and audit never includes credentials or hashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "console-tester-store-"));
  const path = join(dir, "access.sqlite");
  const store = new TestCredentialStore(path);
  try {
    assert.throws(() => store.issue("owner", () => {}));
    assert.throws(() => store.issue("tester-resident", () => { throw new Error("fixture output failure"); }));
    assert.equal(store.fingerprint("tester-resident"), undefined);
    assert.deepEqual(store.audit(), []);
    let token = "";
    store.issue("tester-resident", value => { token = value; });
    assert.match(token, /^ac_test_[A-Za-z0-9_-]{43}$/);
    assert.throws(() => store.issue("tester-resident", () => {}));
    assert.equal(store.authenticate(token), "tester-resident");
    assert.equal(store.authenticate("forged"), undefined);
    store.signIn("tester-resident");
    assert.equal(store.revoke("tester-resident"), true);
    assert.equal(store.revoke("tester-resident"), false);
    assert.equal(store.authenticate(token), undefined);
    const audit = store.audit();
    assert.deepEqual(audit.map(row => row.action), ["create", "sign-in", "revoke"]);
    assert.ok(audit.every(row => row.actor && row.occurred_at));
    assert.equal(JSON.stringify(audit).includes(token), false);
    const db = new DatabaseSync(path);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM test_credentials").all()).includes(token), false);
    db.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

async function cli(args: string[]) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/test-credential.ts", import.meta.url)), ...args], { env: { ...process.env, NODE_DEBUG: "", DEBUG: "" } });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const [code] = await once(child, "close");
  return { code, output, argv: child.spawnargs };
}

test("owner CLI writes only a new private file and keeps secret values out of diagnostics and argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "console-tester-cli-"));
  const path = join(dir, "access.sqlite");
  const file = join(dir, "credential");
  try {
    const result = await cli(["create", "--db", path, "--principal", "tester-resident", "--out-file", file]);
    assert.equal(result.code, 0);
    const token = readFileSync(file, "utf8").trim();
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(result.output.includes(token), false);
    assert.equal(result.argv.join(" ").includes(token), false);
    const duplicate = await cli(["create", "--db", path, "--principal", "tester-resident", "--out-file", file]);
    assert.equal(duplicate.code, 1);
    assert.equal(readFileSync(file, "utf8").trim(), token);
    const audit = await cli(["audit", "--db", path]);
    assert.equal(audit.code, 0);
    assert.equal(audit.output.includes(token), false);
    assert.equal(audit.output.includes("token_hash"), false);
    const revoke = await cli(["revoke", "--db", path, "--principal", "tester-resident"]);
    assert.equal(revoke.code, 0);
    const link = join(dir, "link");
    symlinkSync(file, link);
    assert.equal((await cli(["create", "--db", path, "--principal", "tester-another", "--out-file", link])).code, 1);
    assert.equal(readFileSync(file, "utf8").trim(), token);
    const leakedError = await cli(["create", "--db", path, "--principal", "tester-another", "--out-file", token]);
    assert.equal(leakedError.code, 1);
    assert.equal(leakedError.output.includes(token), false, "raw argument errors must be suppressed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tester cookies/native auth stay scoped across redeploy and revoke immediately without owner changes", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "console-tester-edge-"));
  const path = join(dir, "access.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue("tester-resident", value => { token = value; });
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: "tester-session", session_incarnation: "tester-inc", agent: "codex", status: "running" },
      { id: "owner-session", session_incarnation: "owner-inc", agent: "codex", status: "running" },
    ] } }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  const daemonAddress = await listenOnLoopback(daemon);
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([
      { name: "acceptance", url: daemonAddress.base, token: "daemon-fixture" },
      { name: "private", url: daemonAddress.base, token: "private-daemon-fixture" },
    ]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "owner", token: "owner-fixture", machines: ["acceptance", "private"], permissions: ["usage"] },
      { id: "tester-resident", managedCredential: true, machines: ["acceptance"], permissions: [] },
    ]),
  });
  const access = new AccessStore(path);
  access.claimSession({ principalId: "tester-resident", machine: "acceptance", sessionId: "tester-session", incarnation: "tester-inc" });
  access.claimSession({ principalId: "owner", machine: "acceptance", sessionId: "owner-session", incarnation: "owner-inc" });
  access.close();
  let edge = createEdgeServer(config);
  const stop = async () => { await new Promise<void>(resolve => edge.close(() => resolve())); };
  try {
    let { base } = await listenOnLoopback(edge);
    const cookie = await loginCookie(base, token);
    const remembered = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, rememberBrowser: true }) });
    assert.equal(remembered.status, 401);
    assert.equal(remembered.headers.has("set-cookie"), false);
    const ownerCookie = await loginCookie(base, "owner-fixture");
    const status = async (headers: Record<string, string>) => (await (await fetch(`${base}/api/auth/status`, { headers })).json());
    assert.equal((await status({ cookie })).principal.id, "tester-resident");
    const sessions = await (await fetch(`${base}/api/sessions`, { headers: { cookie } })).json();
    assert.deepEqual(sessions.data.sessions.map((session: { id: string }) => session.id), ["tester-session"]);
    assert.equal(JSON.stringify(sessions).includes("owner-session"), false);
    assert.equal(JSON.stringify(sessions).includes("private-daemon-fixture"), false);
    const denied = await fetch(`${base}/api/usage`, { headers: { cookie } });
    assert.equal(denied.status, 403);
    assert.equal((await status({ authorization: `Bearer ${token}`, cookie: ownerCookie })).principal.id, "tester-resident");
    assert.equal((await status({ authorization: "Bearer invalid-fixture", cookie: ownerCookie })).authenticated, false);
    await stop();
    edge = createEdgeServer(config);
    ({ base } = await listenOnLoopback(edge));
    assert.equal((await status({ cookie })).authenticated, true);
    const streamSignal = AbortSignal.timeout(2000);
    const testerRead = await fetch(`${base}/api/resources/events?resources=sessions`, {
      headers: { cookie }, signal: streamSignal,
    });
    assert.equal(testerRead.status, 200);
    const reader = testerRead.body!.getReader();
    assert.equal((await reader.read()).done, false);
    credentials.revoke("tester-resident");
    // An idle read stream must close without another request or edge restart.
    try { while (!(await reader.read()).done) { /* drain pre-revoke chunks */ } }
    catch { assert.equal(streamSignal.aborted, false, "revocation must close the stream before the fixture timeout"); }
    assert.equal((await status({ cookie })).authenticated, false);
    assert.equal((await status({ authorization: `Bearer ${token}` })).authenticated, false);
    const rejectedLogin = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
    assert.equal(rejectedLogin.status, 401);
    const ownerStatus = await status({ cookie: ownerCookie });
    assert.equal(ownerStatus.principal.id, "owner");
    credentials.issue("tester-resident", value => { token = value; });
    assert.equal((await status({ cookie })).authenticated, false, "reissue does not revive old cookies");
    await loginCookie(base, token);
    const audit = JSON.stringify(credentials.audit());
    assert.equal(audit.includes(token), false);
    assert.equal(audit.includes("owner-fixture"), false);
  } finally {
    await stop();
    await new Promise<void>(resolve => daemon.close(() => resolve()));
    credentials.close(); rmSync(dir, { recursive: true, force: true });
  }
});

const senderMachines = [
  { name: "fixture", url: "http://127.0.0.1:1", token: "daemon-fixture" },
  { name: "elsewhere", url: "http://127.0.0.1:2", token: "daemon-elsewhere" },
];
const sender = { id: "sender-bridge", managedCredential: true, sendOnly: true, machines: ["fixture"], permissions: [] };

test("a send-only principal is a managed sender- identity with machines and no other powers", () => {
  const [parsed] = parsePrincipals(JSON.stringify([sender]), senderMachines);
  assert.deepEqual(parsed, { id: "sender-bridge", token: "", managedCredential: true, sendOnly: true, machines: ["fixture"], permissions: [] });
  for (const invalid of [
    { ...sender, managedCredential: false },
    { ...sender, managedCredential: undefined },
    { ...sender, sendOnly: false },
    { ...sender, sendOnly: "yes" },
    { ...sender, id: "tester-bridge" },
    { ...sender, id: "bridge" },
    { ...sender, sendOnly: undefined },
    { ...sender, token: "static-fixture" },
    { ...sender, permissions: ["terminal"] },
    { ...sender, machines: [] },
    { ...sender, globalRead: true },
    { ...sender, dispatchMachines: ["elsewhere"] },
    { id: "sender-ordinary", token: "ordinary-fixture", machines: ["fixture"], permissions: [] },
  ]) assert.throws(() => parsePrincipals(JSON.stringify([invalid]), senderMachines), undefined, JSON.stringify(invalid));
});

test("a cross-owner rule cannot name a send-only principal as viewer or owner", () => {
  const principals = parsePrincipals(JSON.stringify([
    sender,
    { id: "owner", token: "owner-fixture", machines: ["fixture"], permissions: [] },
    { id: "viewer", token: "viewer-fixture", machines: ["fixture"], permissions: [] },
  ]), senderMachines);
  const service = (owners: string[]) => ({ relay_machine: "fixture", service_id: "resident", service_generation: "1",
    capabilities: ["console-start"], owners, machines: ["fixture"] }) as unknown as ConsoleStartServiceConfig;
  const rule = (owner: string, viewer: string) => JSON.stringify([{ owner, viewer,
    services: [{ relay_machine: "fixture", service_id: "resident", machine: "fixture" }] }]);
  assert.equal(parseCrossOwnerSessionAccess(rule("owner", "viewer"), senderMachines, principals, [service(["owner"])]).length, 1);
  assert.throws(() => parseCrossOwnerSessionAccess(rule("owner", "sender-bridge"), senderMachines, principals, [service(["owner"])]));
  assert.throws(() => parseCrossOwnerSessionAccess(rule("sender-bridge", "viewer"), senderMachines, principals, [service(["sender-bridge"])]));
});

for (const principal of ["sender-bridge", "tester-bridge"]) {
  test(`owner CLI manages per-session grants for ${principal} without changing ownership`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "console-sender-cli-"));
    const path = join(dir, "access.sqlite");
    const file = join(dir, "credential");
    const access = new AccessStore(path);
    access.claimSession({ principalId: "owner", machine: "fixture", sessionId: "owned", incarnation: "owned-inc" });
    access.claimSession({ principalId: "root", machine: "fixture", sessionId: "root-owned", incarnation: "root-inc" });
    const grant = (action: string, session: string, target = principal) =>
      cli([action, "--db", path, "--principal", target, "--machine", "fixture", "--session", session]);
    try {
      const created = await cli(["create", "--db", path, "--principal", principal, "--out-file", file]);
      assert.equal(created.code, 0);
      const token = readFileSync(file, "utf8").trim();
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(created.output.includes(token), false);

      const granted = await grant("grant", "owned");
      assert.equal(granted.code, 0, granted.output);
      assert.deepEqual(JSON.parse(granted.output), { ok: true, action: "grant", principal, machine: "fixture", session: "owned", owner: "owner" });
      assert.equal(access.ownsSession("owner", "fixture", "owned", "owned-inc"), true, "a grant never transfers ownership");
      for (const refused of [grant("grant", "unowned"), grant("grant", "root-owned"), grant("grant", "owned", "ordinary")]) {
        const result = await refused;
        assert.equal(result.code, 1);
        assert.match(result.output, /operation failed/);
      }
      const listed = await cli(["grants", "--db", path]);
      assert.equal(listed.code, 0);
      const rows = JSON.parse(listed.output).grants as Array<Record<string, unknown>>;
      assert.deepEqual(rows.map(row => [row.principal_id, row.machine, row.session_id, row.owner_principal_id]),
        [[principal, "fixture", "owned", "owner"]]);
      assert.equal(listed.output.includes(token), false);
      assert.equal(listed.output.includes("token_hash"), false);

      assert.deepEqual(JSON.parse((await grant("ungrant", "owned")).output), { ok: true, action: "ungrant", principal, machine: "fixture", session: "owned", removed: true });
      assert.equal(JSON.parse((await grant("ungrant", "owned")).output).removed, false);
      assert.equal((await grant("grant", "owned")).code, 0);
      const revoked = await cli(["revoke", "--db", path, "--principal", principal]);
      assert.equal(revoked.code, 0);
      assert.equal(JSON.parse(revoked.output).revoked, true);
      assert.deepEqual(JSON.parse((await cli(["grants", "--db", path, "--principal", principal])).output).grants, [],
        "revoke removes the principal's grants so a reissue starts with none");
      assert.equal(access.ownsSession("owner", "fixture", "owned", "owned-inc"), true);

      const audit = await cli(["audit", "--db", path, "--principal", principal]);
      assert.deepEqual(JSON.parse(audit.output).audit.map((row: { action: string }) => row.action),
        ["create", "grant", "ungrant", "grant", "revoke"]);
      assert.equal(audit.output.includes(token), false);
    } finally { access.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("failed grant cleanup rolls back credential revocation and audit together", async () => {
  const dir = mkdtempSync(join(tmpdir(), "console-grant-rollback-"));
  const path = join(dir, "access.sqlite");
  const access = new AccessStore(path);
  const store = new TestCredentialStore(path);
  const db = new DatabaseSync(path);
  const id = "tester-reader";
  const args = ["--db", path, "--principal", id];
  try {
    store.issue(id, () => {});
    access.claimSession({ principalId: "owner", machine: "fixture", sessionId: "owned", incarnation: "owned-inc" });
    assert.equal((await cli(["grant", ...args, "--machine", "fixture", "--session", "owned"])).code, 0);
    db.exec("CREATE TRIGGER interrupt_cleanup BEFORE DELETE ON read_grant BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    assert.equal((await cli(["revoke", ...args])).code, 1);
    assert.equal(Boolean(store.fingerprint(id)), true, "a failed revoke must not allow reissue with stale grants");
    assert.equal(access.managedGrants(id).length, 1);
    assert.deepEqual(store.audit(id).map(row => row.action), ["create", "grant"]);
    db.exec("DROP TRIGGER interrupt_cleanup");
    assert.equal((await cli(["revoke", ...args])).code, 0);
    store.issue(id, () => {});
    assert.deepEqual(access.managedGrants(id), []);
  } finally { db.close(); store.close(); access.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("revoke before issuance audits grant removal exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "console-grant-audit-"));
  const path = join(dir, "access.sqlite");
  const access = new AccessStore(path);
  const store = new TestCredentialStore(path);
  const id = "tester-reader";
  const args = ["--db", path, "--principal", id];
  try {
    access.claimSession({ principalId: "owner", machine: "fixture", sessionId: "owned", incarnation: "owned-inc" });
    assert.equal((await cli(["grant", ...args, "--machine", "fixture", "--session", "owned"])).code, 0);
    assert.equal((await cli(["revoke", ...args])).code, 0);
    assert.deepEqual(access.managedGrants(id), []);
    assert.equal((await cli(["revoke", ...args])).code, 0);
    assert.deepEqual(store.audit(id).map(row => row.action), ["grant", "revoke"]);
  } finally { store.close(); access.close(); rmSync(dir, { recursive: true, force: true }); }
});
