import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ServerResponse } from "node:http";
import { forwardArchiveDaemon, forwardCreateDaemon, forwardSessionAccountDaemon, forwardSessionDeleteDaemon, forwardHistoryResumeDaemon } from "../src/daemonEnvelope.ts";

test("archive and delete safely explain child-guard refusal without exposing daemon details", () => {
  for (const forward of [forwardArchiveDaemon, forwardSessionDeleteDaemon]) {
    let status = 0;
    let payload = "";
    const response = {
      hasHeader: () => false,
      writeHead(code: number) { status = code; },
      end(value: string) { payload = value; },
    } as unknown as ServerResponse;
    forward(response, {
      status: 409,
      body: { ok: false, error: {
        code: "session-has-live-children",
        message: "private output: pass --orphan-children",
        details: { children: [{ session_id: "private-child" }], scope: "local" },
      } },
    }, "s1");
    assert.equal(status, 409);
    assert.deepEqual(JSON.parse(payload), {
      ok: false,
      error: {
        code: "session-has-live-children",
        message: "this session still has child sessions; close them before archiving or deleting it",
      },
    });
  }
});

test("termination verification failures retain safe reason-specific guidance", () => {
  for (const [reason, expected] of [
    ["verification-failed", "the recorded session runtime could not be verified; inspect Maintenance before retrying"],
    ["session-still-running", "the recorded session runtime is still live; retry, or resolve the runtime from Maintenance"],
    ["process-still-running", "the recorded session runtime is still live; retry, or resolve the runtime from Maintenance"],
    ["runtime-identity-mismatch", "the recorded session runtime identity changed; refresh Maintenance before retrying"],
    ["unknown-future-reason", "the recorded session runtime could not be stopped safely; inspect Maintenance before retrying"],
  ]) {
    let payload = "";
    const response = {
      hasHeader: () => false,
      writeHead() {},
      end(value: string) { payload = value; },
    } as unknown as ServerResponse;
    const daemon = {
      status: 500,
      body: { ok: false, error: { code: "session-termination-failed", message: "private host output", details: { reason, tmux_session: "private-target" } } },
    };
    forwardSessionDeleteDaemon(response, daemon, "s1");
    const body = JSON.parse(payload);
    assert.equal(body.error.message, expected);
    assert.equal(body.error.code, "session-termination-failed");
    assert.doesNotMatch(payload, /private|unknown-future/);
    forwardHistoryResumeDaemon(response, daemon);
    assert.equal(JSON.parse(payload).error.message, expected);
  }
});

test("history resume forwards the live session that already owns the conversation", () => {
  let status = 0;
  let payload = "";
  const response = {
    hasHeader: () => false,
    writeHead(code: number) { status = code; },
    end(value: string) { payload = value; },
  } as unknown as ServerResponse;
  forwardHistoryResumeDaemon(response, {
    status: 409,
    body: {
      ok: false,
      error: { code: "history-session-live", message: "private daemon text", details: { id: "20261001-031921-claude" } },
    },
  });
  assert.equal(status, 409);
  assert.deepEqual(JSON.parse(payload), {
    ok: false,
    error: {
      code: "history-session-live",
      message: "this conversation is already open; switching to its live session",
      live_session_id: "20261001-031921-claude",
    },
  });

  for (const id of ["../escape", "", 42, "a".repeat(200)]) {
    forwardHistoryResumeDaemon(response, {
      status: 409,
      body: { ok: false, error: { code: "history-session-live", details: { id } } },
    });
    assert.equal(JSON.parse(payload).error.live_session_id, undefined, `unsafe id ${String(id)}`);
  }
});

test("history resume account unavailable explains no session was started without daemon details", () => {
  let status = 0;
  let payload = "";
  const response = {
    hasHeader: () => false,
    writeHead(code: number) { status = code; },
    end(value: string) { payload = value; },
  } as unknown as ServerResponse;
  forwardHistoryResumeDaemon(response, {
    status: 503,
    body: { ok: false, error: { code: "history-resume-account-unavailable", message: "account private-name at /private/home", details: { account: "private-name" } } },
  });
  assert.equal(status, 503);
  assert.deepEqual(JSON.parse(payload), {
    ok: false,
    error: {
      code: "history-resume-account-unavailable",
      message: "the account saved with this conversation is not available on this machine; no session was started",
    },
  });
  assert.doesNotMatch(payload, /private/);
});

test("archive refused for an invalid account binding explains the session was not archived", () => {
  for (const code of ["claude-account-binding-invalid", "codex-account-binding-invalid"]) {
    let status = 0;
    let payload = "";
    const response = {
      hasHeader: () => false,
      writeHead(value: number) { status = value; },
      end(value: string) { payload = value; },
    } as unknown as ServerResponse;
    forwardArchiveDaemon(response, {
      status: 422,
      body: { ok: false, error: { code, message: "binding for private-name at /private/home is corrupt", details: { account: "private-name" } } },
    }, "s1");
    assert.equal(status, 422, code);
    assert.deepEqual(JSON.parse(payload), {
      ok: false,
      error: { code, message: "the session's account record is invalid; the session was not archived" },
    }, code);
    assert.doesNotMatch(payload, /private/, code);
  }
});

test("history resume forwards original_account_known only when it is a boolean", () => {
  const cases: Array<[unknown, Record<string, unknown> | undefined]> = [
    [false, { original_account_known: false }],
    [true, { original_account_known: true }],
    ["false", undefined],
    [undefined, undefined],
  ];
  for (const [value, expected] of cases) {
    let payload = "";
    const response = {
      hasHeader: () => false,
      writeHead() {},
      end(text: string) { payload = text; },
    } as unknown as ServerResponse;
    const data: Record<string, unknown> = { session: { id: "live-9", agent: "claude" } };
    if (value !== undefined) data.original_account_known = value;
    forwardHistoryResumeDaemon(response, { status: 200, body: { ok: true, data } });
    const body = JSON.parse(payload);
    assert.equal(body.ok, true);
    assert.equal(body.data.session.id, "live-9");
    assert.deepEqual(
      expected ? { original_account_known: body.data.original_account_known } : {},
      expected ?? {},
      `original_account_known=${String(value)}`,
    );
    if (expected === undefined) assert.equal(Object.hasOwn(body.data, "original_account_known"), false);
  }
});

// #712: an unlisted daemon code still names the cause in History; the daemon's
// own message stays private.
test("#712 history resume keeps an unlisted daemon error code without its private message", () => {
  let payload = "";
  let status = 0;
  const response = {
    hasHeader: () => false,
    writeHead(code: number) { status = code; },
    end(value: string) { payload = value; },
  } as unknown as ServerResponse;
  forwardHistoryResumeDaemon(response, {
    status: 500,
    body: { ok: false, error: { code: "coordination-runtime-unverified", message: "private host output", details: { reason: "private-reason" } } },
  });
  const body = JSON.parse(payload);
  assert.equal(status, 500);
  assert.equal(body.error.code, "coordination-runtime-unverified");
  assert.equal(body.error.message, "session history resume failed");
  assert.doesNotMatch(payload, /private/);
  forwardHistoryResumeDaemon(response, { status: 500, body: { ok: false, error: { code: "Not A Slug!", message: "private" } } });
  assert.equal(JSON.parse(payload).error.code, undefined, "only a well-formed code is forwarded");
});

// #712 (coordinator): every lifecycle route shares the rule, so create,
// archive, delete and account switch also name an unlisted cause.
test("#712 create, archive, delete and account switch keep an unlisted daemon error code", () => {
  const daemon = { status: 500, body: { ok: false, error: { code: "coordination-runtime-unverified", message: "private host output", details: { reason: "private-reason" } } } };
  for (const [route, forward, fallback] of [
    ["create", (res: ServerResponse) => forwardCreateDaemon(res, { agent: "claude" }, daemon), "session creation failed"],
    ["archive", (res: ServerResponse) => forwardArchiveDaemon(res, daemon, "s1"), "session archive failed"],
    ["delete", (res: ServerResponse) => forwardSessionDeleteDaemon(res, daemon, "s1"), "session delete failed"],
    ["account switch", (res: ServerResponse) => forwardSessionAccountDaemon(res, daemon, "work", "inc-1"), "account switch failed"],
  ] as const) {
    let payload = "";
    const response = { hasHeader: () => false, writeHead() {}, end(value: string) { payload = value; } } as unknown as ServerResponse;
    forward(response);
    const body = JSON.parse(payload);
    assert.equal(body.error.code, "coordination-runtime-unverified", route);
    assert.equal(body.error.message, fallback, route);
    assert.doesNotMatch(payload, /private/, route);
  }
});

function forwardCreateError(code: string, details: unknown): { status: number; body: unknown } {
  let status = 0;
  let payload = "";
  const response = {
    hasHeader: () => false,
    writeHead(value: number) { status = value; },
    end(value: string) { payload = value; },
  } as unknown as ServerResponse;
  forwardCreateDaemon(response, { agent: "claude" }, {
    status: 409,
    body: { ok: false, error: { code, message: "untrusted daemon text", details, extra: "discard" } },
  });
  return { status, body: JSON.parse(payload) };
}

// #1299: the code covers several refused settings, so the text names no single cause.
test("#1299 create explains a refused Antigravity configuration without daemon details", () => {
  assert.deepEqual(forwardCreateError("agy-autonomous-config-unverified", { reason: "private-reason", path: "/work/private" }), {
    status: 409,
    body: {
      ok: false,
      error: {
        code: "agy-autonomous-config-unverified",
        message: "Antigravity can't start here. Use a folder inside a Git checkout, and check that no hooks, plugins or MCP servers are configured for it.",
      },
    },
  });
});

test("create forwards only the validated capacity-refusal proof", () => {
  for (const active_sessions of [2, 3]) {
    assert.deepEqual(forwardCreateError("session-capacity-exceeded", {
      max_active_sessions: 2,
      active_sessions,
      retryable: true,
      next_action: "untrusted action",
      recovery: { safe_to_retry: true, kind: "wait", condition: "active_sessions_below_limit", extra: "discard" },
      reason: "untrusted reason",
      extra: "discard",
    }), {
      status: 409,
      body: {
        ok: false,
        error: {
          code: "session-capacity-exceeded",
          message: "Host session limit reached.",
          details: {
            max_active_sessions: 2,
            active_sessions,
            retryable: true,
            recovery: { safe_to_retry: true },
          },
        },
      },
    });
  }
});

test("create keeps a valid unknown session count in the capacity-refusal proof", () => {
  const proof = { max_active_sessions: 2, active_sessions: 2, retryable: true, recovery: { safe_to_retry: true } };
  const details = (unknown_sessions: unknown) =>
    (forwardCreateError("session-capacity-exceeded", { ...proof, unknown_sessions }).body as { error: { details?: unknown } }).error.details;
  for (const count of [0, 1]) assert.deepEqual(details(count), { ...proof, unknown_sessions: count });
  // An older daemon omits the count. The rest of the proof still stands.
  for (const count of [undefined, null, "1", -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.deepEqual(details(count), proof);
});

test("create drops malformed capacity-refusal proofs", () => {
  const valid = { max_active_sessions: 2, active_sessions: 2, retryable: true, recovery: { safe_to_retry: true } };
  for (const details of [
    undefined, null, "invalid", [],
    ...[undefined, null, "2", Number.NaN, Number.POSITIVE_INFINITY].flatMap((count) => [
      { ...valid, max_active_sessions: count },
      { ...valid, active_sessions: count },
    ]),
    { ...valid, active_sessions: 1 },
    ...[undefined, false, "true", 1].map((retryable) => ({ ...valid, retryable })),
    ...[undefined, null, "invalid", [], {}, { safe_to_retry: false }, { safe_to_retry: "true" }]
      .map((recovery) => ({ ...valid, recovery })),
  ]) {
    assert.deepEqual(forwardCreateError("session-capacity-exceeded", details), {
      status: 409,
      body: { ok: false, error: { code: "session-capacity-exceeded", message: "Host session limit reached." } },
    });
  }
});

test("create does not attach capacity proof to other error codes", () => {
  assert.deepEqual(forwardCreateError("coordination-runtime-unverified", {
    max_active_sessions: 2,
    active_sessions: 2,
    retryable: true,
    recovery: { safe_to_retry: true },
  }), {
    status: 409,
    body: { ok: false, error: { code: "coordination-runtime-unverified", message: "session creation failed" } },
  });
});

test("create explains a mode refusal with only its validated reason code", () => {
  const error = (code: string, details: unknown) => (forwardCreateError(code, details).body as { error: Record<string, unknown> }).error;
  const refused = error("session-mode-unsupported", { reason_code: "provider-cli-missing", path: "/work/private", reason: "private-reason" });
  assert.deepEqual(refused.details, { reason_code: "provider-cli-missing" });
  assert.notEqual(refused.message, "session creation failed");
  // A reason this version does not know still reaches the client, which has a general text for it.
  assert.deepEqual(error("session-mode-unsupported", { reason_code: "future-reason" }).details, { reason_code: "future-reason" });
  for (const reason_code of [undefined, null, 1, "Private path /work", "x".repeat(65)]) {
    assert.equal(error("session-mode-unsupported", { reason_code }).details, undefined);
  }
  for (const code of ["invalid-session-mode", "session-mode-not-selectable", "session-mode-resume-unsupported", "session-mode-config-invalid"]) {
    const other = error(code, { reason_code: "provider-cli-missing" });
    assert.equal(other.code, code);
    assert.equal(other.details, undefined);
    assert.notEqual(other.message, "session creation failed", code);
  }
});

test("agy account refusals preserve the code and replace private daemon details", () => {
  for (const [suffix, message] of Object.entries({
    invalid: "Antigravity account nickname is invalid",
    unavailable: "Antigravity account is unavailable",
    exhausted: "Antigravity account has no remaining quota for this request",
    "usage-unverified": "Antigravity account usage could not be verified",
    "root-unset": "Antigravity account directory is not configured",
    "root-invalid": "Antigravity account directory is invalid",
  })) {
    const code = "agy-account-" + suffix;
    assert.deepEqual(forwardCreateError(code, { account: "private", path: "/private" }),
      { status: 409, body: { ok: false, error: { code, message } } });
  }
});

test("agy model-create and sign-in refusals preserve codes with safe messages", () => {
  const expected: Readonly<Record<string, [number, string]>> = {
    "agy-model-unsupported": [400, "Antigravity model selection requires a fresh Antigravity session"],
    "agy-model-unverified": [422, "Selected Antigravity model could not be verified"],
    "launch-env-key-duplicate": [400, "A launch environment setting was specified more than once"],
    "agy-not-logged-in": [422, "Antigravity is not signed in on this machine"],
    "agy-account-exhausted": [422, "Antigravity account has no remaining quota for this request"],
  };
  for (const [code, [statusCode, message]] of Object.entries(expected)) {
    for (const requestBody of [
      { agent: "agy", launch_env: { AGENT_SESSION_AGY_MODEL: "private-model" } },
      { agent: "agy" },
    ]) {
      let status = 0;
      let payload = "";
      const response = {
        hasHeader: () => false,
        writeHead(value: number) { status = value; },
        end(value: string) { payload = value; },
      } as unknown as ServerResponse;
      forwardCreateDaemon(response, requestBody, {
        status: statusCode,
        body: {
          ok: false,
          error: {
            code,
            message: "private-model on private-account at /private/home",
            details: { model: "private-model", account: "private-account", path: "/private/home" },
          },
        },
      });
      assert.equal(status, statusCode, code);
      assert.deepEqual(JSON.parse(payload), { ok: false, error: { code, message } }, code);
      assert.doesNotMatch(payload, /private-model|private-account|\/private/, code);
    }
  }
});
