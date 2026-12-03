import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ComponentType } from "react";
import { Window } from "happy-dom";
import { sessionModelLabel, normalizeSessionModelSettings, type SessionModelSettings } from "@agent-console/shared/session-model";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";
import { buildSessionActivityDetails, selectSessionActivity } from "../src/sessionActivity.ts";
import { makeSession } from "./support/fixtures.ts";

function badgeText(html: string): string | null {
  const window = new Window();
  window.document.body.innerHTML = html;
  return window.document.querySelector(".session-model-badge")?.textContent ?? null;
}

const ssr = createUiSsrHarness();
after(async () => ssr.close());

test("session model badge shows each provider and independent unknown values", async () => {
  const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: SessionModelSettings }> }>("/src/SessionModelBadge.tsx");
  for (const [agent, model, effort] of [["codex", "example-model", "medium"], ["claude", "opus", "medium"], ["other-provider", "local-model", null]] as const) {
    const session = makeSession({ agent, model, reasoning_effort: effort });
    const label = `${model} · ${effort ?? "unknown"}`;
    assert.equal(badgeText(renderComponent(SessionModelBadge, { session })), label);
    const input = { session, machineReachable: true, focused: false, nowMs: Date.now() };
    const rows = buildSessionActivityDetails({ ...input, effective: selectSessionActivity(input) }).flatMap((group) => group.rows);
    assert.equal(rows.find((row) => row.label === "Model")?.value, model);
    assert.equal(rows.find((row) => row.label === "Reasoning effort")?.value, effort ?? "unknown");
  }
  assert.equal(badgeText(renderComponent(SessionModelBadge, { session: {} })), "unknown · unknown");
  assert.equal(sessionModelLabel({ model: null, reasoning_effort: "low" }), "unknown · low");
});

test("session model normalization bounds labels and rejects private or malformed metadata", () => {
  for (const model of ["/private/model", "sk-secret-canary", "ghp_example", "gho_example", "ghu_example", "ghs_example", "ghr_example", "xoxp-example", "xoxa-example", "eyJexample.example.example", "x".repeat(129), "model\ntext", { secret: true }]) {
    assert.equal(normalizeSessionModelSettings({ model, reasoning_effort: "medium" }).model, null);
  }
  assert.equal(normalizeSessionModelSettings({ model: "local-model", reasoning_effort: "unsupported" }).reasoning_effort, null);
});

test("session model row appends usage as plain text and hides it when unknown", async () => {
  const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: SessionModelSettings }> }>("/src/SessionModelBadge.tsx");
  const session = makeSession({
    model: "gpt-example",
    reasoning_effort: "high",
    context_usage: {
      used_tokens: 244000,
      window_tokens: 1000000,
      source: "codex-rollout",
      observed_at: new Date().toISOString(),
      model: "gpt-example",
    },
  });
  const html = renderComponent(SessionModelBadge, { session });
  assert.equal(badgeText(html), "gpt-example · high · 24% 244k/1M");
  assert.doesNotMatch(html, / title=/);
  assert.ok(!renderComponent(SessionModelBadge, { session: makeSession({ context_usage: null }) }).includes("Context usage:"));
});

test("stale context usage stays visible but dims only its text while working", async () => {
  const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: SessionModelSettings }> }>("/src/SessionModelBadge.tsx");
  const now = Date.now();
  const session = makeSession({
    context_usage: {
      used_tokens: 50,
      window_tokens: 100,
      source: "codex-rollout",
      observed_at: new Date(now - 11 * 60_000).toISOString(),
    },
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "working",
      phase_changed_at: new Date(now).toISOString(),
      revision: 1,
      source: { kind: "runtime", confidence: "observed" },
    },
  });
  const html = renderComponent(SessionModelBadge, { session });
  assert.match(html, /<span data-context-usage="true" style="[^"]*opacity:0\.55[^"]*"><span data-context-sep="true"> · <\/span>50%<span data-context-tokens="true"> 50\/100<\/span><\/span>/);
});


test("model details open on hover, focus and tap and dismiss on Escape, blur and outside tap", async () => {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  try {
    const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: SessionModelSettings }> }>("/src/SessionModelBadge.tsx");
    const session = makeSession({ model: "gpt-example", reasoning_effort: "high", context_usage: {
      used_tokens: 244000, window_tokens: 1000000, source: "codex-rollout", observed_at: new Date().toISOString(),
    } });
    await act(async () => root.render(createElement(SessionModelBadge, { session })));
    const badge = container.querySelector<HTMLElement>(".session-model-badge"); assert.ok(badge);
    assert.equal(badge.hasAttribute("title"), false);
    assert.match(badge.getAttribute("aria-label") ?? "", /gpt-example.*high/);
    const tooltip = () => window.document.querySelector('[role="tooltip"]');
    await act(async () => { badge.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); await new Promise(resolve => setTimeout(resolve, 300)); });
    assert.match(tooltip()?.textContent ?? "", /Model · reasoning effort: gpt-example · high/);
    assert.match(tooltip()?.textContent ?? "", /Context usage: 244,000 \/ 1,000,000 tokens · codex-rollout/);
    assert.match(tooltip()?.textContent ?? "", /\d{4}-\d{2}-\d{2}T/);
    await act(async () => badge.dispatchEvent(new window.PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })));
    assert.equal(Boolean(tooltip()), false, "leaving closes details");
    await act(async () => { badge.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); await new Promise(resolve => setTimeout(resolve, 300)); });
    await act(async () => window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(Boolean(tooltip()), false);
    await act(async () => { badge.focus(); await new Promise(resolve => setTimeout(resolve, 300)); });
    assert.equal(Boolean(tooltip()), true, "focus reveals details");
    await act(async () => { badge.blur(); await new Promise(resolve => setTimeout(resolve, 400)); });
    assert.equal(Boolean(tooltip()), false, "blur closes details");
    await act(async () => badge.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
    assert.equal(Boolean(tooltip()), true, "tap reveals details");
    await act(async () => window.document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })));
    assert.equal(Boolean(tooltip()), false, "outside tap closes details");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous); window.close();
  }
});
