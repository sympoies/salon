import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  classifyDebugEvent,
  debugRouteFamily,
  normalizeDebugErrorEnvelope,
  normalizeAgentConsolePrincipal,
  MAX_ORDER_ENTRIES,
  normalizeAgentLaunchProfiles,
  normalizeAgentLaunchProfileId,
  normalizeAgentSessionCapabilities,
  normalizeLayoutDocument,
  normalizeOrder,
  normalizePublicSessionDeleteResult,
  normalizeResumeBlockedReason,
  projectPublicAgentSession,
} from "../src/api.ts";

// A layout order is a small ranked list of session keys ("machine/id"). Shared
// owns the defensive contract used by both edge and UI callers.

test("normalizeOrder reads the { order: [...] } envelope", () => {
  assert.deepEqual(normalizeOrder({ order: ["summit/a", "summit/b"] }), ["summit/a", "summit/b"]);
});

test("public session projection keeps only the known capabilities of the session itself", () => {
  assert.deepEqual(projectPublicAgentSession({ id: "s", capabilities: ["private", "agy_shell_v1"] }), { id: "s", capabilities: ["agy_shell_v1"] });
  assert.deepEqual(projectPublicAgentSession({ id: "s", capabilities: ["private", "codex_shell_v1"] }), { id: "s", capabilities: ["codex_shell_v1"] });
  for (const capabilities of [undefined, null, "agy_shell_v1", {}, [], ["private"], [["agy_shell_v1"]]]) {
    assert.deepEqual(projectPublicAgentSession({ id: "s", capabilities }), { id: "s" });
  }
});

test("public session projection preserves bounded launch_env literally without private fields", () => {
  const launch_env = {
    AGENT_RUNTIME_SUPPRESS_MEMORY: "1",
    AGENT_RUNTIME_SUPPRESS_HEALTH: "",
    AGENT_RUNTIME_CUSTOM_SWITCH: "  a=b=$(literal)  ",
  };
  assert.deepEqual(projectPublicAgentSession({
    id: "s", launch_env, env: { PRIVATE_TOKEN: "fixture-only" },
    environment: { PRIVATE_TOKEN: "fixture-only" }, credentials: { token: "fixture-only" },
    runtime: { launch_env }, private_extra: "fixture-only",
  }), { id: "s", launch_env });
  assert.deepEqual(projectPublicAgentSession({ launch_env: {} }), { launch_env: {} });
  assert.deepEqual(projectPublicAgentSession({ id: "legacy" }), { id: "legacy" });
  const bounded = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [
    i === 0 ? `AGENT_RUNTIME_${"A".repeat(114)}` : `AGENT_RUNTIME_SWITCH_${i}`, "é".repeat(512),
  ]));
  assert.deepEqual(projectPublicAgentSession({ launch_env: bounded }), { launch_env: bounded });
});

test("public session projection omits malformed, unbounded or credential-like launch_env", () => {
  const invalid = [
    null, [], "bad", 1, { AGENT_RUNTIME_SUPPRESS_MEMORY: 1 },
    { AGENT_RUNTIME_SUPPRESS_MEMORY: "bad\u0085value" },
    { AGENT_RUNTIME_SUPPRESS_MEMORY: "é".repeat(513) },
    Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`AGENT_RUNTIME_SWITCH_${i}`, "1"])),
    ...["PATH", "AGENT_RUNTIME_", "AGENT_RUNTIME_lower", "AGENT_RUNTIME_BAD-KEY",
      `AGENT_RUNTIME_${"A".repeat(115)}`, ...["SECRET", "TOKEN", "PASSWORD", "PASSWD", "CREDENTIAL", "API_KEY", "PRIVATE_KEY"]
        .map(word => `AGENT_RUNTIME_${word}`),
    ].map(key => ({ AGENT_RUNTIME_SUPPRESS_MEMORY: "1", [key]: "fixture-only" })),
  ];
  for (const launch_env of invalid) {
    assert.deepEqual(projectPublicAgentSession({ id: "s", launch_env }), { id: "s" });
  }
});

test("public session projection preserves only bounded context usage fields", () => {
  assert.deepEqual(projectPublicAgentSession({
    id: "s",
    context_usage: {
      used_tokens: 244000,
      window_tokens: 1000000,
      source: "codex-rollout",
      observed_at: "2026-10-14T00:00:00Z",
      model: "gpt-example",
      private_extra: "drop me",
    },
  }).context_usage, {
    used_tokens: 244000,
    window_tokens: 1000000,
    source: "codex-rollout",
    observed_at: "2026-10-14T00:00:00Z",
    model: "gpt-example",
  });
  assert.equal(projectPublicAgentSession({ id: "s", context_usage: { used_tokens: -1, window_tokens: 0 } }).context_usage, null);
  assert.deepEqual(projectPublicAgentSession({ id: "s", context_usage: { used_tokens: 5, window_tokens: 10, source: null, observed_at: null, model: null } }).context_usage, {
    used_tokens: 5,
    window_tokens: 10,
    source: null,
    observed_at: null,
    model: null,
  });
  for (const model of ["sk-secret-canary", "/private/model"]) {
    assert.deepEqual(projectPublicAgentSession({
      id: "s",
      context_usage: { used_tokens: 5, window_tokens: 10, source: null, observed_at: null, model },
    }).context_usage, { used_tokens: 5, window_tokens: 10, source: null, observed_at: null, model: null });
  }
  assert.deepEqual(projectPublicAgentSession({
    id: "s",
    context_usage: { used_tokens: 130, window_tokens: null, source: "claude-transcript", observed_at: null, model: null },
  }).context_usage, { used_tokens: 130, window_tokens: null, source: "claude-transcript", observed_at: null, model: null });
  assert.equal(projectPublicAgentSession({ id: "s" }).context_usage, undefined);
});

test("normalizeOrder also accepts a bare array body", () => {
  assert.deepEqual(normalizeOrder(["summit/a", "summit/b"]), ["summit/a", "summit/b"]);
});

test("normalizeOrder drops non-string and empty entries", () => {
  assert.deepEqual(
    normalizeOrder({ order: ["summit/a", 1, null, {}, "", "summit/b"] }),
    ["summit/a", "summit/b"],
  );
});

test("normalizeOrder dedupes keeping the first occurrence", () => {
  assert.deepEqual(normalizeOrder({ order: ["a", "b", "a", "c", "b"] }), ["a", "b", "c"]);
});

test("normalizeOrder caps the entry count", () => {
  const many = Array.from({ length: MAX_ORDER_ENTRIES + 50 }, (_, i) => `m/${i}`);
  const out = normalizeOrder({ order: many });
  assert.equal(out.length, MAX_ORDER_ENTRIES);
  assert.equal(out[0], "m/0");
  assert.equal(out[MAX_ORDER_ENTRIES - 1], `m/${MAX_ORDER_ENTRIES - 1}`);
});

test("normalizeOrder drops absurdly long keys", () => {
  const longKey = "x".repeat(4096);
  assert.deepEqual(normalizeOrder({ order: ["summit/a", longKey, "summit/b"] }), [
    "summit/a",
    "summit/b",
  ]);
});

test("normalizeOrder keeps a key at the length boundary and drops the one just past it", () => {
  const atLimit = "x".repeat(512);
  const overLimit = "y".repeat(513);
  assert.deepEqual(normalizeOrder({ order: [atLimit, overLimit] }), [atLimit]);
});

test("normalizeOrder returns [] for a garbage/absent body (never throws)", () => {
  assert.deepEqual(normalizeOrder(null), []);
  assert.deepEqual(normalizeOrder(undefined), []);
  assert.deepEqual(normalizeOrder("nope"), []);
  assert.deepEqual(normalizeOrder({}), []);
  assert.deepEqual(normalizeOrder({ order: "not-an-array" }), []);
});

test("normalizeAgentLaunchProfileId owns the shared bounded identifier contract", () => {
  assert.equal(normalizeAgentLaunchProfileId("custom-claude"), "custom-claude");
  assert.equal(normalizeAgentLaunchProfileId("a".repeat(32)), "a".repeat(32));
  for (const value of ["", "Custom-Claude", "-claude", "custom_claude", "a".repeat(33), null]) {
    assert.equal(normalizeAgentLaunchProfileId(value), undefined);
  }
});

test("shared profile projection is bounded, deduplicated, and public-safe", () => {
  const profiles = normalizeAgentLaunchProfiles([
    { id: "custom-claude", label: " Custom Claude ", agent: "claude", provider_resume_import_supported: true },
    { id: "custom-claude", label: "Duplicate", agent: "claude" },
    { id: "bad", label: "Bad\nLabel", agent: "claude" },
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `codex-${index}`,
      label: `Codex ${index}`,
      agent: "codex",
      agent_bin: `/private/codex-${index}`,
    })),
  ]);

  assert.equal(profiles.length, 14);
  assert.deepEqual(profiles[0], {
    id: "custom-claude",
    label: "Custom Claude",
    agent: "claude",
    provider_resume_import_supported: true,
  });
  assert.doesNotMatch(JSON.stringify(profiles), /private|agent_bin/);
  assert.equal(profiles.at(-1)?.id, "codex-12");
});

test("shared profile projection drops old-daemon retired-agent and unknown launch profiles", () => {
  assert.deepEqual(normalizeAgentLaunchProfiles([
    { id: "retired", label: "Retired", agent: "retired-agent", history_resume_supported: true },
    { id: "unknown", label: "Unknown", agent: "unknown-provider" },
    { id: "custom-codex", label: "Custom Codex", agent: "codex", provider_resume_import_supported: true },
    { id: "custom-claude", label: "Custom Claude", agent: "claude", history_resume_supported: true },
  ]), [
    { id: "custom-codex", label: "Custom Codex", agent: "codex", provider_resume_import_supported: true },
    { id: "custom-claude", label: "Custom Claude", agent: "claude" },
  ]);
});

test("public session projection drops unknown profile context at every nesting level", () => {
  const session = projectPublicAgentSession({
    id: "profiled",
    agent: "claude",
    agent_profile: "custom-claude",
    status: "stopped",
    resumable: true,
    provider_resume: {
      provider: "claude",
      session_id: "provider-id",
      resume_args: ["--resume", "provider-id"],
      provider_config_dir: "/private/provider-root",
    },
    profile_resume_context: { provider_config_dir: "/private/provider-root" },
    runtime: { extra: { readiness_env: { TOKEN: "private" } } },
    launcher_path: "/private/launcher",
  });

  assert.deepEqual(session, {
    id: "profiled",
    agent: "claude",
    status: "stopped",
    agent_profile: "custom-claude",
    resumable: true,
    provider_resume: {
      provider: "claude",
      session_id: "provider-id",
      resume_args: ["--resume", "provider-id"],
    },
  });
  assert.doesNotMatch(JSON.stringify(session), /private|provider_config_dir|runtime|launcher/);
});

test("public session projection surfaces a bounded single-line last_prompt and drops unknown members", () => {
  const session = projectPublicAgentSession({
    id: "s1",
    agent: "claude",
    status: "running",
    last_prompt: {
      text: "line one\nline two\twith   spaces",
      submitted_at: "2026-07-19T00:00:00Z",
      truncated: false,
      leaked_transcript_path: "/private/transcript.jsonl",
    },
  });
  assert.deepEqual(session.last_prompt, {
    text: "line one line two with spaces",
    submitted_at: "2026-07-19T00:00:00Z",
    truncated: false,
  });
  assert.doesNotMatch(JSON.stringify(session), /leaked_transcript_path|private/);
});

test("public session projection omits an empty or malformed last_prompt", () => {
  assert.equal(
    projectPublicAgentSession({ id: "s", agent: "claude", status: "running", last_prompt: { text: "   " } }).last_prompt,
    undefined,
  );
  assert.equal(
    projectPublicAgentSession({ id: "s", agent: "claude", status: "running", last_prompt: "not-an-object" }).last_prompt,
    undefined,
  );
});

/* A captured prompt can carry harness scaffolding the user never typed — a
   shell echo the client wrapped, a slash-command header, an injected reminder.
   Those are transport, not intent, so they must not become the card preview. */

function previewFor(text: string): unknown {
  return (projectPublicAgentSession({ id: "s", agent: "claude", status: "running", last_prompt: { text } })
    .last_prompt as { text?: string } | undefined)?.text;
}

test("public last_prompt drops harness wrapper blocks and keeps what the user typed", () => {
  assert.equal(previewFor("ship the release <bash-input>git status</bash-input>"), "ship the release");
  assert.equal(
    previewFor("<command-name>/rename</command-name><command-message>rename</command-message>check the deploy"),
    "check the deploy",
  );
  // The capture is length-capped upstream, so a wrapper often arrives unclosed;
  // everything from the opening tag on is scaffolding.
  assert.equal(previewFor("look at this <bash-stdout>Updating af5d884..ad6197e Fast-forward"), "look at this");
});

test("public last_prompt is omitted when only harness scaffolding remains", () => {
  // Exactly the mobile card regression: a bash echo rendered as the preview.
  assert.equal(previewFor("<bash-stdout>Updating 3a77fbd..af5d884 Fast-forward docs/devlog/2026-07.md</bash-stdout>"), undefined);
  assert.equal(previewFor("<system-reminder>background note</system-reminder>"), undefined);
});

test("public last_prompt leaves ordinary angle brackets alone", () => {
  // Only the known wrapper names are scaffolding; markup the user actually
  // wrote about is content.
  assert.equal(previewFor("wrap it in a <div> and see"), "wrap it in a <div> and see");
  assert.equal(previewFor("compare <b>bold</b> vs <i>italic</i>"), "compare <b>bold</b> vs <i>italic</i>");
});

test("public session projection allowlists last_prompt_state values", () => {
  for (const state of ["current", "pending", "unavailable"]) {
    assert.equal(projectPublicAgentSession({
      id: state,
      agent: "codex",
      status: "running",
      last_prompt_state: state,
    }).last_prompt_state, state);
  }
  assert.equal(projectPublicAgentSession({
    id: "future",
    agent: "codex",
    status: "running",
    last_prompt_state: "future",
  }).last_prompt_state, undefined);
  assert.equal(projectPublicAgentSession({
    id: "malformed",
    agent: "codex",
    status: "running",
    last_prompt_state: true,
  }).last_prompt_state, undefined);
});

test("public session projection enforces the relational last-prompt state contract", () => {
  const prompt = { text: "Only a current or legacy prompt is authoritative", truncated: false };
  assert.deepEqual(projectPublicAgentSession({
    id: "current",
    agent: "codex",
    status: "running",
    last_prompt_state: "current",
    last_prompt: prompt,
  }).last_prompt, prompt);
  assert.deepEqual(projectPublicAgentSession({
    id: "legacy",
    agent: "codex",
    status: "running",
    last_prompt: prompt,
  }).last_prompt, prompt);
  for (const state of ["pending", "unavailable", "future"]) {
    assert.equal(projectPublicAgentSession({
      id: state,
      agent: "codex",
      status: "running",
      last_prompt_state: state,
      last_prompt: prompt,
    }).last_prompt, undefined);
  }
});

test("public session projection forwards only bounded opaque last-prompt continuity tokens", () => {
  const continuity = "opaque_token-version_1";
  assert.equal(projectPublicAgentSession({
    id: "current",
    agent: "codex",
    status: "running",
    last_prompt_state: "current",
    last_prompt_continuity: continuity,
  }).last_prompt_continuity, continuity);
  assert.equal(projectPublicAgentSession({
    id: "malformed",
    agent: "codex",
    status: "running",
    last_prompt_state: "pending",
    last_prompt_continuity: "../transcript.jsonl",
  }).last_prompt_continuity, undefined);
});

test("public session projection ignores retired orchestration relationships", () => {
  const session = projectPublicAgentSession({
    id: "worker-1",
    agent: "codex",
    status: "running",
    orchestration: {
      schema_version: "agent-session.session-orchestration.v1",
      run_id: "run-1",
      role: "worker",
      assignment_id: "assignment-1",
      primary_manager: {
        machine: "summit",
        session_id: "main-1",
        session_incarnation: "main-incarnation",
        session_created_at: "2026-07-22T12:00:00Z",
        capability: "private-capability",
        raw_path: "/private/main",
      },
      relationship_revision: 7,
      relationship_state: "borrowed",
      run_state: "active",
      assignment_state: "working",
      objective_summary: "Ship recoverable orchestration",
      collaborators: [{
        machine: "summit",
        session_id: "collaborator-1",
        session_incarnation: "collaborator-incarnation",
        session_created_at: "2026-07-22T12:01:00Z",
        prompt: "private prompt",
      }],
      borrowed_by: [{
        machine: "summit",
        session_id: "borrower-1",
        session_incarnation: "borrower-incarnation",
        session_created_at: "2026-07-22T12:02:00Z",
        mailbox_body: "private body",
      }],
      objective_packet_digest: "sha256:private",
      private_packet: { prompt: "secret" },
      transcript: "/private/transcript.jsonl",
      environment: { TOKEN: "secret" },
      tmux_session: "private-tmux",
      pid: 4242,
    },
  });

  assert.equal("orchestration" in session, false);
});

test("public session projection drops unsupported or oversized orchestration metadata", () => {
  const oversized = "x".repeat(513);
  assert.equal(projectPublicAgentSession({
    id: "legacy",
    agent: "claude",
    status: "stopped",
    orchestration: { schema_version: "future", run_id: "run-1", role: "main" },
  }).orchestration, undefined);
  assert.equal(projectPublicAgentSession({
    id: "oversized",
    agent: "claude",
    status: "stopped",
    orchestration: {
      schema_version: "agent-session.session-orchestration.v1",
      run_id: oversized,
      role: "main",
      relationship_revision: 1,
      run_state: "active",
      objective_summary: "safe",
    },
  }).orchestration, undefined);
});

test("logical-delete acknowledgement keeps cleanup state and drops physical private details", () => {
  assert.deepEqual(normalizePublicSessionDeleteResult({
    id: "worker-1",
    deleted: true,
    killed: false,
    cleanup_pending: true,
    tmux_session: "private-tmux",
    session_dir: "/private/session",
    pid: 42,
  }, "worker-1"), {
    id: "worker-1",
    deleted: true,
    killed: false,
    cleanup_pending: true,
  });
  assert.equal(normalizePublicSessionDeleteResult({ id: "replacement", deleted: true }, "worker-1"), null);
});

test("shared capability normalization accepts lifecycle flags and drops non-true", () => {
  assert.deepEqual(normalizeAgentSessionCapabilities({
    last_prompt: true,
    history: true,
    archive: true,
    group_archive: true,
  }), {
    last_prompt: true,
    history: true,
    archive: true,
  });
  assert.deepEqual(normalizeAgentSessionCapabilities({ last_prompt: "true", group_archive: "true" }), {});
});

test("shared capability normalization keeps agy_create only when it is exactly true", () => {
  assert.deepEqual(normalizeAgentSessionCapabilities({ agy_create: true }), { agy_create: true });
  for (const value of [false, "true", 1, null]) {
    assert.deepEqual(normalizeAgentSessionCapabilities({ agy_create: value }), {});
  }
  assert.deepEqual(normalizeAgentSessionCapabilities({}), {});
});

test("shared capability and blocking-reason normalization fails closed", () => {
  assert.deepEqual(normalizeAgentSessionCapabilities({
    profile_resume_import: true,
    managed_resume_command: "true",
    resume_blocked_reason: true,
    private_capability: true,
  }), {
    profile_resume_import: true,
    resume_blocked_reason: true,
  });
  assert.equal(normalizeResumeBlockedReason("agent-profile-context-mismatch"), "agent-profile-context-mismatch");
  assert.equal(normalizeResumeBlockedReason("/private/profile/root"), undefined);
});

test("normalizeLayoutDocument preserves a safe revision while accepting old order envelopes", () => {
  assert.deepEqual(normalizeLayoutDocument({ order: ["summit/a"], revision: 7 }), {
    order: ["summit/a"],
    revision: 7,
  });
  assert.deepEqual(normalizeLayoutDocument({ order: ["summit/a"] }), {
    order: ["summit/a"],
    revision: null,
  });
  assert.deepEqual(normalizeLayoutDocument({ order: ["summit/a"], revision: -1 }), {
    order: ["summit/a"],
    revision: null,
  });
});

test("normalizeAgentConsolePrincipal accepts only stable ids and explicit permissions", () => {
  assert.deepEqual(normalizeAgentConsolePrincipal({ id: "root", permissions: ["terminal"] }),
    { id: "root", permissions: ["terminal"] });
  assert.deepEqual(normalizeAgentConsolePrincipal({
    id: "tess",
    permissions: ["debug", "usage", "codex_reset"],
    token: "must-not-project",
  }), {
    id: "tess",
    permissions: ["debug", "usage", "codex_reset"],
  });
  assert.equal(normalizeAgentConsolePrincipal({ id: "../dana", permissions: [] }), null);
  assert.equal(normalizeAgentConsolePrincipal({ id: "dana", permissions: ["invalid permission"] }), null);
  assert.equal(normalizeAgentConsolePrincipal({ id: "dana", permissions: ["usage", "usage"] }), null);
  assert.deepEqual(normalizeAgentConsolePrincipal({
    id: "dana", permissions: [], defaultVisibleMachines: ["maple"], defaultCreateMachine: "maple",
  }), {
    id: "dana", permissions: [], defaultVisibleMachines: ["maple"], defaultCreateMachine: "maple",
  });
  assert.equal(normalizeAgentConsolePrincipal({
    id: "dana", permissions: [], defaultVisibleMachines: ["maple", "maple"],
  }), null);
  assert.equal(normalizeAgentConsolePrincipal({
    id: "dana", permissions: [], defaultCreateMachine: 42,
  }), null);
  assert.deepEqual(normalizeAgentConsolePrincipal({ id: "obs", permissions: [], globalRead: true }),
    { id: "obs", permissions: [], globalRead: true });
  assert.deepEqual(normalizeAgentConsolePrincipal({ id: "obs", permissions: [], globalRead: "yes" }),
    { id: "obs", permissions: [] }, "only an exact true marks the read-only global view");
});

test("debug rows are classified so failures and lifecycle outcomes get their own retention", () => {
  assert.equal(classifyDebugEvent({ ok: true }), "traffic");
  assert.equal(classifyDebugEvent({ ok: null }), "traffic");
  assert.equal(classifyDebugEvent({ ok: false }), "signal");
  assert.equal(classifyDebugEvent({ ok: null, operation: "title" }), "signal");
  assert.equal(classifyDebugEvent({ ok: true, code: "history-conflict" }), "signal");
});

test("debugRouteFamily groups a de-identified route into a filterable family", () => {
  assert.equal(debugRouteFamily("/api/sessions"), "sessions");
  assert.equal(debugRouteFamily("/api/sessions/:machine"), "sessions");
  assert.equal(debugRouteFamily("/api/sessions/:machine/:id"), "sessions");
  assert.equal(debugRouteFamily("/api/sessions/:machine/:id/attachments"), "sessions/attachments");
  assert.equal(debugRouteFamily("/api/machines/:machine/workdirs"), "machines/workdirs");
  assert.equal(debugRouteFamily("/title-lifecycle"), "lifecycle");
  assert.equal(debugRouteFamily("/"), "other");
});

test("the failure envelope projection keeps bounded decisions and drops everything else", () => {
  assert.deepEqual(
    normalizeDebugErrorEnvelope({
      ok: false,
      error: {
        code: "history-conflict",
        message: "The session history changed. Refresh and try again.",
        details: {
          retryable: true,
          next_action: "refresh_session",
          recovery: { strategy: "refresh_and_retry", safe_to_retry: true },
        },
      },
    }),
    {
      code: "history-conflict",
      retryable: true,
      next_action: "refresh_session",
      recovery_strategy: "refresh_and_retry",
      recovery_safe_to_retry: true,
    },
  );
  // A successful envelope contributes nothing, and neither do free-text values
  // that would otherwise smuggle a response body into a debug ring.
  assert.deepEqual(normalizeDebugErrorEnvelope({ ok: true, data: { title: "a real title" } }), {});
  assert.deepEqual(
    normalizeDebugErrorEnvelope({
      ok: false,
      error: { code: "a whole sentence about what went wrong", details: { next_action: "go and fix it" } },
    }),
    {},
  );
});

test("public session projection preserves effective model and effort without account inference", () => {
  for (const agent of ["codex", "claude"]) {
    const row = projectPublicAgentSession({ id: "s", agent, model: "example-model", reasoning_effort: "medium" });
    assert.equal(row.model, "example-model");
    assert.equal(row.reasoning_effort, "medium");
  }
  const unknown = projectPublicAgentSession({ id: "s", agent: "codex", codex_account: { account: "example-account" } });
  assert.equal(unknown.model, undefined);
  assert.equal(unknown.reasoning_effort, undefined);
  const explicitUnknown = projectPublicAgentSession({ id: "s", agent: "claude", model: null, reasoning_effort: null });
  assert.equal(explicitUnknown.model, null);
  assert.equal(explicitUnknown.reasoning_effort, null);
});

test("principal projection retains configured extension permissions and rejects malformed identifiers", () => {
  assert.deepEqual(normalizeAgentConsolePrincipal({ id: "owner", permissions: ["usage", "account_control"] }), { id: "owner", permissions: ["usage", "account_control"] });
  for (const permissions of [["bad permission"], ["x".repeat(65)], ["usage", "usage"], [1]]) {
    assert.equal(normalizeAgentConsolePrincipal({ id: "owner", permissions }), null);
  }
});


test("public last_message uses prompt hygiene, bounded metadata and exact roles", () => {
  const project = (last_message: unknown) => projectPublicAgentSession({ id: "s", agent: "codex", status: "running", last_message }).last_message;
  for (const role of ["user", "assistant"]) {
    assert.deepEqual(project({ role, text: "<system-reminder>scaffold</system-reminder>Done\nwith\tspaces", submitted_at: "2026-10-25T00:00:00Z", truncated: false, private_field: "omit" }),
      { role, text: "Done with spaces", submitted_at: "2026-10-25T00:00:00Z", truncated: false });
    const long = "x".repeat(3000);
    assert.equal((project({role, text: long}) as {text: string}).text.length,
      (projectPublicAgentSession({last_prompt: {text: long}}).last_prompt as {text: string}).text.length);
  }
  for (const value of [null, [], "text", {role: "tool", text: "No"}, {role: "assistant", text: "\u0000bad"}, {role: "user", text: "   "}, {role: "assistant", text: "<system-reminder>only scaffold</system-reminder>"}]) {
    assert.equal(project(value), undefined);
  }
  assert.deepEqual(project({role: "assistant", text: "Done", submitted_at: "x".repeat(65), truncated: "true"}), {role: "assistant", text: "Done"});
  assert.deepEqual(normalizeAgentSessionCapabilities({last_message: true}), {last_message: true});
  assert.deepEqual(normalizeAgentSessionCapabilities({last_message: "true"}), {});
});

test("notice previews strip only strict v1 headers in both public text fields", () => {
  const header = "<!-- agent-notice:v1 kind=mailbox source=fixture -->";
  for (const field of ["last_prompt", "last_message"]) {
    const preview = (text: string) => (projectPublicAgentSession({
      [field]: { role: "user", text, truncated: false },
    })[field] as { text: string } | undefined)?.text;
    assert.equal(preview(`${header}\n\nSynthetic update\nSecond line`), "Notice: Synthetic update");
    assert.equal(preview(`${header}\r\n\r\nSynthetic update\r\nSecond line`), "Notice: Synthetic update");
    for (const raw of [header + "\nBody", header.replace(":v1", ":v2") + "\n\nBody", "Ordinary\nmessage"]) {
      assert.equal(preview(raw), raw.replace(/\s+/g, " ").trim());
    }
    assert.equal(preview(`${header}\n\n<system-reminder>hidden</system-reminder>Update\nIgnored`), "Notice: Update");
    assert.equal(preview(`${header}\n\nBad\u0000body`), undefined);
    assert.equal(preview(`${header}\n\n${"x".repeat(3000)}`)?.length, 2048);
  }
});

test("last-prompt previews unwrap one paste wrapper before detecting notices", () => {
  const preview = (text: string) => projectPublicAgentSession({
    last_prompt: { text },
  }).last_prompt as { text: string } | undefined;
  const notice = "<!-- agent-notice:v1 kind=mailbox source=fixture -->\n\nFirst body line\nSecond body line";

  assert.equal(preview(`<pasted_content id="x">\n${notice}\n</pasted_content id="x">`)?.text, "Notice: First body line");
  assert.equal(preview('<pasted_content id="x">\nPlain text\n</pasted_content id="x">')?.text, "Plain text");
  assert.equal(preview('<pasted_content id="x">\nPlain text\n</pasted_content id="y">')?.text,
    '<pasted_content id="x"> Plain text </pasted_content id="y">');
  assert.equal(preview('<pasted_content id="x">\n\n</pasted_content id="x">')?.text,
    '<pasted_content id="x"> </pasted_content id="x">');
});

test("public session records project only the frozen resume-move lineage", () => {
  const move = "a104eeba-a046-4b7b-87fb-12dcdafea110";
  const lineage = {
    schema_version: "agent-session.resume-move-lineage.v1",
    move_id: move,
    source_host: "source-signer",
    source_session_id: "source-session",
    source_incarnation: "e6153b07-f8c8-462c-92c2-2711683923c2",
    source_generation: 4,
    provider: "codex",
    provider_session_id: "783683ba-a24b-4342-a6f4-b571cb26a022",
  };
  const record = { id: `move-${move}`, resume_move: { ...lineage, proof: "private", owner: "private", checkout: "private" } };
  assert.deepEqual(projectPublicAgentSession(record), { id: record.id, resume_move: lineage });
  for (const patch of [
    { schema_version: "unknown" }, { source_generation: -1 }, { source_host: null },
    { source_incarnation: "wrong" }, { provider: "unsupported" },
  ]) assert.equal(projectPublicAgentSession({ ...record, resume_move: { ...lineage, ...patch } }).resume_move, undefined);
});

test("agy is a recognized provider that reports usage without account-provider capabilities", async () => {
  const { AGENT_PROVIDERS, ACCOUNT_PROVIDERS, OUTBOX_PROVIDERS, RESUME_PROVIDERS, USAGE_PROVIDERS, isAccountProvider, isOutboxProvider, isResumeProvider, isUsageProvider, normalizeAgentLaunchProfiles } = await import("../src/api.ts");
  assert.deepEqual(AGENT_PROVIDERS, ["codex", "claude", "agy"]);
  assert.deepEqual(OUTBOX_PROVIDERS, ["codex", "claude", "agy"]);
  for (const provider of OUTBOX_PROVIDERS) assert.equal(isOutboxProvider(provider), true);
  assert.equal(isOutboxProvider("unknown-provider"), false);
  for (const list of [ACCOUNT_PROVIDERS, RESUME_PROVIDERS]) assert.deepEqual(list, ["codex", "claude"]);
  // Agy reports quota, so it is a usage provider (listed so the header shows Claude, Codex, then agy).
  assert.deepEqual(USAGE_PROVIDERS, ["agy", "codex", "claude"]);
  assert.equal(isUsageProvider("agy"), true);
  for (const guard of [isAccountProvider, isResumeProvider]) {
    assert.equal(guard("agy"), false);
    assert.equal(guard("codex"), true);
    assert.equal(guard("claude"), true);
  }
  assert.equal(normalizeAgentLaunchProfiles([{ id: "agy", label: "Agy", agent: "agy" }])[0]?.agent, "agy");
});

test("public session records preserve the announced read-only terminal mode", () => {
  const session = { agent: "agy", terminal: "attachable", terminal_input: "read_only" };
  assert.deepEqual(projectPublicAgentSession(session), session);
  assert.deepEqual(projectPublicAgentSession({ terminal_input: { raw: "private" } }), {});
});

test("public session records keep the reported mode, a missing terminal and the known controls", () => {
  const session = {
    agent: "claude", mode: "interactive", session_mode: "structured", terminal: "none",
    session_controls: {
      images: false, model_change: false, account_switch: false, interrupt: true,
      permission_answers: false, resume: true, restart: false, clear: true,
    },
  };
  assert.deepEqual(projectPublicAgentSession(session), session);
  assert.deepEqual(projectPublicAgentSession({ agent: "claude", session_mode: "terminal" }), { agent: "claude", session_mode: "terminal" });
  assert.deepEqual(projectPublicAgentSession({ session_controls: { interrupt: true, clear: "yes", private_control: true } }), { session_controls: { interrupt: true } });
  for (const value of ["headless", "", 1, null, { raw: "private" }]) {
    assert.deepEqual(projectPublicAgentSession({ session_mode: value, terminal: value, session_controls: value }), {});
  }
});

const CONTRACT_MODES = {
  claude: { default: "terminal", modes: [
    { id: "terminal", supported: true },
    { id: "structured", supported: false, reason_code: "structured-not-available" },
  ] },
  agy: { default: "structured", modes: [
    { id: "terminal", supported: false, reason_code: "terminal-not-supported" },
    { id: "structured", supported: true },
  ] },
};

test("capabilities keep the reported session modes, also when the UI normalizes them again", () => {
  const once = normalizeAgentSessionCapabilities({ session_modes: { ...CONTRACT_MODES, "private-harness": CONTRACT_MODES.claude } });
  assert.deepEqual(once, { session_modes: CONTRACT_MODES });
  assert.deepEqual(normalizeAgentSessionCapabilities(once), once);
  for (const session_modes of [null, [], "terminal", { claude: null, agy: { default: "terminal" } }]) {
    assert.deepEqual(normalizeAgentSessionCapabilities({ session_modes }), {});
  }
});

test("a session mode choice drops unknown modes and preselects only a supported default", async () => {
  const { normalizeAgentLaunchProfiles, normalizeSessionModeChoice } = await import("../src/api.ts");
  const terminal = { id: "terminal", supported: true };
  const structured = { id: "structured", supported: false, reason_code: "future-reason" };
  assert.deepEqual(normalizeSessionModeChoice({ default: "structured", private: true, modes: [
    { ...terminal, reason_code: "ignored-while-supported", private: true }, { id: "terminal", supported: false }, structured, { id: "headless", supported: true }, null,
  ] }), { default: null, modes: [terminal, structured] });
  assert.equal(normalizeSessionModeChoice({ default: null, modes: [terminal] })?.default, null);
  assert.deepEqual(normalizeSessionModeChoice({ modes: [{ id: "structured", supported: "yes", reason_code: "Private path /work" }] }),
    { default: null, modes: [{ id: "structured", supported: false }] });
  assert.equal(normalizeSessionModeChoice({ default: "terminal", modes: [{ id: "headless", supported: true }] }), undefined);
  // A launch profile carries its own modes beside the harness entry.
  const session_modes = { default: "terminal", modes: [terminal, { id: "structured", supported: false, reason_code: "profile-not-supported" }] };
  assert.deepEqual(normalizeAgentLaunchProfiles([{ id: "work", label: "Work", agent: "claude", session_modes }, { id: "old", label: "Old", agent: "claude" }]),
    [{ id: "work", label: "Work", agent: "claude", session_modes }, { id: "old", label: "Old", agent: "claude" }]);
});

test("agy account selection requires a literal capability independent of generic account support", () => {
  assert.deepEqual(normalizeAgentSessionCapabilities({ agy_create_account: true }), { agy_create_account: true });
  for (const value of [false, undefined, "true", 1, null]) {
    assert.deepEqual(normalizeAgentSessionCapabilities({ agy_create_account: value, session_account_field: true }),
      { session_account_field: true });
  }
});

test("public session projection validates the conversation switch and the conversation that was not opened", () => {
  const observed_provider_session_id = "synthetic-thread";
  const project = (value: unknown) => projectPublicAgentSession({ id: "s", conversation_switch: value, conversation_not_opened: value });
  const kept = (reason: string, ids: Record<string, unknown> = {}, open_command?: string) => ({ id: "s",
    conversation_switch: { reason, ...ids }, conversation_not_opened: { reason, ...ids, ...(open_command ? { open_command } : {}) } });
  const all = { observed_provider_session_id, owner_session_id: "owner", open_command: "/resume synthetic-thread", config_dir: "/private" };
  assert.deepEqual(project({ reason: "conversation-live-elsewhere", ...all }),
    kept("conversation-live-elsewhere", { observed_provider_session_id, owner_session_id: "owner" }, all.open_command));
  for (const reason of ["conversation-owner-unknown", "conversation-rebind-required"]) {
    assert.deepEqual(project({ reason, ...all }), kept(reason, { observed_provider_session_id }, all.open_command), reason);
  }
  assert.deepEqual(project({ reason: "conversation-identity-hidden", ...all }), kept("conversation-identity-hidden"));
  assert.deepEqual(project({ reason: "conversation-synthetic-future", ...all }), kept("unknown"));
  assert.deepEqual(project({ reason: "constructor" }), kept("unknown"));
  assert.deepEqual(project({ reason: "conversation-live-elsewhere", observed_provider_session_id: 7, owner_session_id: "a\nb", open_command: "a\nb" }),
    kept("conversation-live-elsewhere"), "a malformed member is dropped alone");
  for (const malformed of [undefined, null, "conversation-owner-unknown", [], {}, { reason: 7 }, { reason: "" }]) {
    assert.deepEqual(project(malformed), { id: "s" });
  }
});
