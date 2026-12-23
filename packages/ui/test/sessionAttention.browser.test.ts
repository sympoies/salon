import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";

test("the attention count selects the same cards that show the extension reason", async t => {
  assert.ok(hasHeadlessChrome(), "headless Chrome is required");
  const built = await build({
    configFile: false, logLevel: "silent", resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "attention-fixture", enforce: "pre",
      resolveId(id) {
        if (id.endsWith("attention-fixture")) return "\0attention-fixture";
        if (id.endsWith("TerminalPane.tsx")) return "\0terminal-fixture";
      },
      load(id) {
        if (id === "\0terminal-fixture") return "export function TerminalPane() { return null; }";
        if (id !== "\0attention-fixture") return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { Dashboard } from "/src/Dashboard.tsx";
          import { createUiExtensionRegistry, UiExtensionsProvider } from "/src/extensions.tsx";
          import "/src/styles.css";
          const machine = { name: "garden", ok: true, active: true };
          const now = new Date().toISOString();
          const sessions = ["Orchard", "Meadow", "Grove"].map((title, i) => ({
            machine: machine.name, id: title.toLowerCase(), title, repo_name: "field-guide", agent: "codex",
            status: "running", created_at: now, updated_at: now, activity_observed_at: now,
            turn_state: { schema_version: "agent-session.turn-state.v1", phase: i === 0 ? "idle" : "waiting",
              phase_changed_at: now, revision: 1, source: { kind: "runtime", confidence: "authoritative" },
              last_turn: { completed_at: now, outcome: "completed" } },
          }));
          window.fetch = async input => new URL(input, "http://fixture.invalid").pathname === "/api/sessions"
            ? Response.json({ ok: true, data: { sessions, machines: [machine], ext: { check: "Review requested" } } })
            : Response.json({ ok: false }, { status: 404 });
          const registry = createUiExtensionRegistry([{ id: "checks", sessionAttention: (_, ext) => ({
            reasonFor: row => row.id === "orchard" ? ext?.check : row.id === "meadow" ? "Check " + "details ".repeat(40) : null,
            coverageByMachine: new Map([[machine.name, "incomplete"]]),
          }) }]);
          createRoot(document.querySelector("#root")).render(React.createElement(UiExtensionsProvider, { registry },
            React.createElement(Dashboard, { active: true, machines: [machine.name], enabledMachines: [machine.name],
              machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} })));
        `;
      },
    }],
    build: { write: false, lib: { entry: "attention-fixture", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  assert.ok(output && "output" in output);
  const script = output.output.find(item => item.type === "chunk");
  assert.ok(script);
  const css = output.output.flatMap(item => item.type === "asset" && item.fileName.endsWith(".css") ? [item.source] : []).join("\n");
  const markup = "<style>" + css + "</style><div id=\"root\"></div><script>" +
    script.code.replaceAll("</script", "<\\/script") + "</script>";
  const capture = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  for (const [width, height] of [[390, 844], [760, 900], [761, 900], [1280, 900]] as const) {
    await t.test(`${width} × ${height}`, () => {
      const measured = measureUiMarkup<{
        count: string; waiting: string; reasons: string[]; indicators: number; contained: boolean; selected: string[];
      }>(markup, width, `
        const cards = () => [...document.querySelectorAll(".mobile-session-card, .terminal-slot[data-slot-key]")]
          .filter(card => card.querySelector('[aria-label^="Open "]'));
        const wait = async predicate => {
          for (let i = 0; i < 80 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 10));
        };
        await wait(() => cards().length === 3);
        const style = parent.document.createElement("style");
        style.textContent = "#measurement { display: none } body { margin: 0 }";
        parent.document.head.append(style);
        const attention = document.querySelector('[data-status-group="attention"]');
        const reasons = [...document.querySelectorAll(".session-attention-reason")];
        const result = {
          count: attention.ariaLabel,
          waiting: document.querySelector('[data-status-group="waiting"]').ariaLabel,
          reasons: reasons.map(element => element.textContent.slice(0, 16)).sort(),
          indicators: document.querySelectorAll(".session-activity-trigger.card-state-blocked").length,
          contained: [...reasons, attention].every(element => {
            const rect = element.getBoundingClientRect();
            const card = element.closest(".mobile-session-card, .terminal-slot")?.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth + 1
              && (!card || (rect.left >= card.left && rect.right <= card.right && rect.bottom <= card.bottom))
              && (element.textContent !== "Review requested" || element.scrollWidth <= element.clientWidth + 1);
          }),
        };
        attention.click();
        await wait(() => cards().length === 2);
        result.selected = cards().map(card => card.querySelector('[aria-label^="Open "]').ariaLabel).sort();
        attention.click();
        await wait(() => cards().length === 3);
      `, false, height, capture ? [`--window-size=${width},${height}`, `--screenshot=${join(capture, `attention-${width}.png`)}`] : []);
      assert.equal(measured.count, "Needs attention: 2 sessions (partial counts)", JSON.stringify(measured));
      assert.equal(measured.waiting, "Waiting: 1 session");
      assert.deepEqual(measured.reasons, ["Check details de", "Review requested"]);
      assert.equal(measured.indicators, 2);
      assert.equal(measured.contained, true);
      assert.deepEqual(measured.selected, ["Open Meadow", "Open Orchard"]);
    });
  }
});
