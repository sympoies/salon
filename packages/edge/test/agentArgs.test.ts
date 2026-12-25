import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const conversation = "a18a563c-3913-4f21-a82a-7ca859b94a04";
const caller = { source_session_id: "caller", source_incarnation: "caller-inc" };

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-args-"));
  const db = join(dir, "access.sqlite");
  const received: { path: string; body: any }[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "caller", session_incarnation: "caller-inc", status: "running" }] } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push({ path: req.url!, body });
    res.end(JSON.stringify({ ok: true, data: { session: { id: body.id, agent: body.agent, session_incarnation: "created-inc", status: "running" } } }));
  });
  const access = new AccessStore(db);
  access.claimSession({ principalId: "owner", machine: "maple", sessionId: "caller", incarnation: "caller-inc" });
  for (const agent of ["claude", "codex"]) access.claimProvider("owner", "maple", agent, conversation);
  access.close();
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: db,
    principals: [{ id: "owner", token: "browser-owner", machines: ["maple"], permissions: [] }],
    machines: [{ name: "maple", url: (await listenOnLoopback(daemon)).base, token: "maple-operator" }],
    coordinationRelays: [{ machine: "maple", token: "maple-relay", ingress_token: "maple-ingress" }],
  }));
  const { base } = await listenOnLoopback(edge);
  const post = async (path: string, token: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
    return { status: response.status, text: await response.text() };
  };
  const relay = (path: string, session: unknown) => post(`/api/coordination/${path}`, "maple-relay", { ...caller, session });
  return {
    received,
    routes: {
      browser: (session: object) => post("/api/sessions/maple", "browser-owner", session),
      relay: (session: object) => relay("sessions/v1", session),
      relayResume: (session: object) => relay("sessions/v1", { ...session, resume: conversation }),
      resumeCheck: (session: object) => relay("resume-preflight/v1", { ...session, resume: conversation }),
    },
    cleanup: async () => {
      await Promise.all([edge, daemon].map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const refused: Record<string, string[][]> = {
  codex: [
    ["example"],
    ["--", "example"],
    [""],
    ["--unknown-option"],
    ["--effort", "high"],
    ["--model"],
    ["--model", ""],
    ["--model="],
    ["--model", "--unknown-option"],
    ["--model", "example-model", "example"],
    ["--model=example-model", "example"],
    ["-c", "model"],
    ["-c", "example_key=1"],
    ["-c", "model.example=1"],
    ["-c", "model_providers.example.unknown=1"],
    ["-c", "model=example-model", "example"],
  ],
  claude: [
    ["example"],
    ["--unknown-option"],
    ["-c", "model_reasoning_effort=high"],
    ["--model", "example-model", "example"],
    ["--settings", "example.json"],
    ["--settings", "[]"],
    ["--mcp-config", "example.json"],
    ["--mcp-config", "{}", "example"],
    ["--disallowedTools"],
    ["--disallowedTools", "--unknown-option"],
    ["--disallowedTools=ExampleTool", "example"],
  ],
  agy: [["--model", "example-model"]],
  example: [["--model", "example-model"]],
};

test("a session create or resume check with an unknown agent option never reaches the daemon", async () => {
  const f = await fixture();
  try {
    for (const [route, send] of Object.entries(f.routes)) {
      for (const [agent, rows] of Object.entries(refused)) {
        for (const agent_args of rows) {
          const label = `${route} ${agent} ${JSON.stringify(agent_args)}`;
          const result = await send({ agent, agent_args });
          assert.deepEqual(f.received, [], label);
          assert.equal(result.status, route === "browser" ? 422 : 400, label);
          assert.doesNotMatch(result.text, /example|unknown-option/, label);
        }
      }
    }
  } finally { await f.cleanup(); }
});

const accepted: Record<string, string[][]> = {
  codex: [
    [],
    ["-m", "example-model", "-c", "model_reasoning_effort=high"],
    ["--model", "example-model", "--config", "model_reasoning_effort=high"],
    ["--model=example-model", "--config=model_reasoning_effort=high"],
    ["-c", "features.default_mode_request_user_input=false", "-c", "model_auto_compact_token_limit=40000"],
    ["-c", 'model="example-model"', "-c", "model_context_window=100000", "-c", 'web_search="disabled"'],
    ["-c", 'model_provider="example"', "-c", 'model_providers.example.name="Example"',
      "-c", 'model_providers.example.wire_api="responses"', "-c", "model_providers.example.requires_openai_auth=false",
      "-c", 'model_providers.example.base_url="http://127.0.0.1:8080/v1"'],
    ["-c", 'shell_environment_policy.set.EXAMPLE_NAME="value"'],
    ["-c", 'mcp_servers.example={command="example",args=["client"]}', "-c", "mcp_servers.example.enabled=true"],
  ],
  claude: [
    [],
    ["--model", "opus", "--effort", "high"],
    ["--model=example-model[1m]", "--effort=high"],
    ["--model", "opus", "--disallowedTools", "AskUserQuestion", "WebSearch"],
    ["--settings", '{"env":{"EXAMPLE_NAME":"value"}}', "--disallowedTools", "AskUserQuestion", "WebSearch", "--autocompact", "400000"],
    ["--mcp-config", '{"mcpServers":{}}', "--permission-mode", "default"],
  ],
  agy: [[]],
};

test("known agent options reach the daemon unchanged", async () => {
  const f = await fixture();
  try {
    for (const [route, send] of Object.entries(f.routes)) {
      for (const [agent, rows] of Object.entries(accepted)) {
        if (agent === "agy" && (route === "relayResume" || route === "resumeCheck")) continue;
        for (const agent_args of rows) {
          await send({ agent, agent_args });
          const label = `${route} ${agent} ${JSON.stringify(agent_args)}`;
          assert.equal(f.received.length, 1, label);
          assert.deepEqual(f.received.pop()!.body.agent_args, agent_args, label);
        }
      }
    }
  } finally { await f.cleanup(); }
});
