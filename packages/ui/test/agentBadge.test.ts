import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { createElement, Fragment, type ComponentType } from "react";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";

// Imported rather than re-declared: a locally narrowed literal drifted from the
// component once already and made the widened prop inexpressible here.
interface AgentBadgeProps {
  readonly agent: string;
}

const ssr = createUiSsrHarness();

async function loadAgentBadge(): Promise<ComponentType<AgentBadgeProps>> {
  const module = await ssr.loadModule<{ AgentBadge: ComponentType<AgentBadgeProps> }>("/src/AgentBadge.tsx");
  return module.AgentBadge as ComponentType<AgentBadgeProps>;
}

function renderAgentBadge(AgentBadge: ComponentType<AgentBadgeProps>, agent: string): string {
  return renderComponent(AgentBadge, { agent });
}

after(async () => {
  await ssr.close();
});

test("AgentBadge renders provider icons with accessible labels", async () => {
  const AgentBadge = await loadAgentBadge();

  const codex = renderAgentBadge(AgentBadge, "codex");
  assert.match(codex, /class="agent-badge codex"/);
  assert.match(codex, /role="img"/);
  assert.match(codex, /aria-label="Codex"/);
  assert.match(codex, /data-tooltip="Codex"/);
  assert.match(codex, /class="agent-badge-icon openai-mark"/);
  assert.doesNotMatch(codex, /agent-badge-fallback/);

  const claude = renderAgentBadge(AgentBadge, "claude");
  assert.match(claude, /class="agent-badge claude"/);
  assert.match(claude, /aria-label="Claude"/);
  assert.match(claude, /data-tooltip="Claude"/);
  assert.match(claude, /class="agent-badge-icon claude-mark"/);
  assert.doesNotMatch(claude, /agent-badge-fallback/);

});

test("AgentBadge renders fallback labels for non-icon providers", async () => {
  const AgentBadge = await loadAgentBadge();

  const unknown = renderAgentBadge(AgentBadge, "other provider!");
  assert.match(unknown, /class="agent-badge unknown"/);
  assert.match(unknown, /aria-label="Unknown agent"/);
  assert.match(unknown, /data-tooltip="Unknown agent"/);
  assert.match(unknown, /class="agent-badge-fallback" aria-hidden="true">O<\/span>/);

  const blank = renderAgentBadge(AgentBadge, "");
  assert.match(blank, /class="agent-badge unknown"/);
  assert.match(blank, /aria-label="Unknown agent"/);
  assert.match(blank, /data-tooltip="Unknown agent"/);
  assert.match(blank, /class="agent-badge-fallback" aria-hidden="true">\?<\/span>/);
});

test("AgentBadge no longer carries a mark for the retired hermes kind", async () => {
  const AgentBadge = await loadAgentBadge();

  const hermes = renderAgentBadge(AgentBadge, "hermes");
  assert.match(hermes, /class="agent-badge unknown"/);
  assert.match(hermes, /class="agent-badge-fallback" aria-hidden="true">H<\/span>/);
  assert.doesNotMatch(hermes, /hermes-mark/);
});

test("AgentBadge identifies agy with its provider mark and safely renders an unrecognized provider", async () => {
  const AgentBadge = await loadAgentBadge();
  const agy = renderAgentBadge(AgentBadge, "agy");
  assert.match(agy, /aria-label="Antigravity"/);
  assert.match(agy, /class="agent-badge agy"/);
  assert.match(agy, /class="agent-badge-icon agy-mark"/);
  assert.doesNotMatch(agy, /agent-badge-fallback/);
  assert.match(renderAgentBadge(AgentBadge, "constructor"), /aria-label="Unknown agent"/);
});

test("two agy badges on one page do not share an SVG gradient id", async () => {
  const AgentBadge = await loadAgentBadge();
  // The gradient mark needs an id, scoped per instance so several badges on one
  // page cannot collide on the same <linearGradient> id.
  const TwoBadges: ComponentType = () => createElement(Fragment, null,
    createElement(AgentBadge, { agent: "agy" }),
    createElement(AgentBadge, { agent: "agy" }));
  const html = renderComponent(TwoBadges, {});
  const ids = [...html.matchAll(/id="(agy-mark-gradient[^"]*)"/g)].map((match) => match[1]);
  assert.equal(ids.length, 2, "both badges render a gradient definition");
  assert.notEqual(ids[0], ids[1], "the gradient id is scoped per badge, so two badges cannot collide");
});
