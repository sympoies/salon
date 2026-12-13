import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

// The fixture keeps both editors mounted. The slot editor is the probe
// target: every outcome remounts it with a fresh draft (a new data-generation
// attribute marks the commit), mirroring the parents that unmount the editor
// after a save or a cancel. The terminal editor only shows the second layout
// context; its outcomes go to a separate array and never remount, so focus
// moves toward it cannot disturb the slot probe sequence. Both editors
// autofocus on mount, so probes focus the slot input explicitly.
const fixture = `
  import React, { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { InlineTitleEditor } from '/src/InlineTitleEditor.tsx';
  import '/src/styles.css';

  const h = React.createElement;
  window.results = [];
  window.termResults = [];
  window.lastBlurRelated = 'none';
  document.addEventListener('focusout', event => {
    const related = event.relatedTarget;
    window.lastBlurRelated = related ? (related.id || related.className || related.nodeName) : 'null';
  }, true);

  let remount = () => {};

  function App() {
    const [generation, setGeneration] = useState(0);
    remount = () => setGeneration(value => value + 1);
    return h('div', { id: 'fixture', style: { padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '960px' } },
      h('div', { key: 'slot-' + generation, className: 'slot-title-edit', 'data-generation': generation, style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h('span', { id: 'slot-label' }, 'Sample session'),
        h(InlineTitleEditor, {
          initialValue: 'Sample title',
          formClassName: 'slot-title-form',
          inputClassName: 'slot-title-input',
          stopClickPropagation: true,
          onSave: title => {
            window.results.push(title === null ? 'saved-empty' : 'saved:' + title);
            remount();
          },
          onCancel: () => {
            window.results.push('cancelled');
            remount();
          },
        })),
      h('button', { id: 'outside', type: 'button' }, 'Sample outside control'),
      h('div', { className: 'term-title', style: { maxWidth: '520px' } },
        h(InlineTitleEditor, {
          initialValue: 'Terminal sample',
          formClassName: 'term-title-form',
          inputClassName: 'term-title-input',
          onSave: title => window.termResults.push(title === null ? 'saved-empty' : 'saved:' + title),
          onCancel: () => window.termResults.push('cancelled'),
        }),
        h('span', { className: 'term-connection-status' }, 'connected')));
  }

  createRoot(document.querySelector('#root')).render(h(App));
`;

const viewports = [
  { name: "desktop", width: 1280, height: 800, mobile: false, phoneTier: false },
  { name: "phone", width: 390, height: 844, mobile: true, phoneTier: true },
] as const;

test("inline title editor actions save, cancel and cancel on blur at desktop and phone widths", async t => {
  const dir = mkdtempSync(join(tmpdir(), "salon-title-editor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "inline-title-editor-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("inline-title-editor-fixture")) return "\0inline-title-editor-fixture";
      },
      load(id) {
        if (id === "\0inline-title-editor-fixture") return fixture;
      },
    }],
    build: { write: false, lib: { entry: "inline-title-editor-fixture", name: "TitleEditorFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  const evidence = process.env.SALON_UI_EVIDENCE_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });
  const save = async (name: string) => {
    // Drop any focus ring so the screenshots show the resting editor.
    await page.evaluate("document.activeElement && document.activeElement.blur()");
    if (evidence) writeFileSync(join(evidence, `${name}.png`), await page.screenshot());
  };
  const waitFor = (expression: string, message: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 4000;
    while (!(${expression})) {
      if (performance.now() > deadline) throw Error(${JSON.stringify(message)});
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  })()`);
  const results = () => page.evaluate<string[]>("window.results");
  const outcomeCount = () => page.evaluate<number>("window.results.length");
  // An outcome pushes synchronously; the keyed remount that replaces the editor
  // commits a moment later and is marked by the new data-generation attribute.
  const settled = async (expectedOutcomes: number, expectedGeneration: number) => {
    await waitFor(`window.results.length >= ${expectedOutcomes}`, `Timed out waiting for ${expectedOutcomes} outcome(s)`);
    await waitFor(
      `document.querySelector('.slot-title-edit[data-generation="${expectedGeneration}"]')`,
      `The editor did not remount for generation ${expectedGeneration}`,
    );
  };
  const focusSlotInput = () => page.evaluate(`(() => {
    const input = document.querySelector('.slot-title-form input');
    if (!input) throw Error("The slot editor input is missing");
    input.focus();
  })()`);
  const point = async (selector: string) => {
    const found = await page.evaluate<[number, number] | null>(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return null;
      node.scrollIntoView({ block: "nearest" });
      const r = node.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    })()`);
    assert.ok(found, `the fixture renders ${selector}`);
    return found;
  };
  const typeDraft = (selector: string, value: string) => page.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) throw Error("Missing input " + ${JSON.stringify(selector)});
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const openFixture = async (theme: string, viewport: (typeof viewports)[number]) => {
    const file = join(dir, `${viewport.name}-${theme}.html`);
    writeFileSync(file, `<!doctype html><html data-theme="${theme}"${viewport.phoneTier ? ' data-phone-tier="true"' : ""}>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>${css} #root{padding:12px}</style>
      <div id="root"></div>
      <script>localStorage.setItem("ac.themeMode", ${JSON.stringify(theme)});</script>
      <script>${code.replaceAll("</script", "<\\/script")}</script>`);
    await page.setViewport(viewport.width, viewport.height, 1, viewport.mobile);
    await page.navigate(`${pathToFileURL(file).href}`);
    await waitFor(`document.querySelector('#outside')`, "The fixture did not render");
    await waitFor(`document.querySelector('.slot-title-form input')`, "The slot editor did not render");
  };

  // Layout and screenshots first, from a pristine editor at every width.
  for (const theme of ["dark", "paper"]) {
    for (const viewport of viewports) {
      await openFixture(theme, viewport);
      const layout = await page.evaluate(`(() => {
        const forms = [...document.querySelectorAll('.slot-title-form, .term-title-form')];
        return forms.map(form => {
          const input = form.querySelector('input');
          const ir = input.getBoundingClientRect();
          return {
            inputWidth: ir.width,
            buttons: [...form.querySelectorAll('button')].map(button => {
              const r = button.getBoundingClientRect();
              return {
                label: button.getAttribute('aria-label'),
                width: r.width,
                height: r.height,
                rightOfInput: r.x >= ir.right - 1,
                insideViewport: r.x >= 0 && r.right <= document.documentElement.clientWidth,
              };
            }),
          };
        });
      })()`);
      assert.equal(layout.length, 2, "the slot and terminal editors both render");
      for (const form of layout) {
        assert.ok(form.inputWidth > 40, "the input keeps the remaining width");
        assert.equal(form.buttons.length, 2, "each editor renders both action buttons");
        for (const button of form.buttons) {
          assert.ok(button.label === "Save title" || button.label === "Cancel rename", `unexpected button label ${button.label}`);
          assert.ok(button.width >= 20 && button.height >= 20, "action buttons keep a visible icon size");
          assert.ok(button.rightOfInput, "action buttons sit at the right end of the field");
          assert.ok(button.insideViewport, "action buttons stay inside the viewport");
        }
      }
      await save(`${viewport.name}-${theme}-${viewport.width}`);
    }
  }

  // Interaction probes on a fresh desktop page.
  const desktop = viewports[0];
  await openFixture("dark", desktop);
  let generation = 0;
  await focusSlotInput();
  await typeDraft('.slot-title-form input', "  padded title  ");
  await page.click(...(await point('button[aria-label="Save title"]')));
  generation += 1;
  await settled(1, generation);
  assert.deepEqual(await results(), ["saved:padded title"], "Confirm saves the normalised title");

  await focusSlotInput();
  await typeDraft('.slot-title-form input', "discarded draft");
  await page.click(...(await point('button[aria-label="Cancel rename"]')));
  generation += 1;
  await settled(2, generation);
  assert.equal((await results())[1], "cancelled", "Cancel restores the old title");

  // Keyboard focus walking from the input through both buttons must not cancel;
  // the next tab leaves the editor and must cancel.
  await focusSlotInput();
  await page.pressTab();
  await page.pressTab();
  assert.equal(await outcomeCount(), 2, "tabbing between the input and the buttons keeps the edit");
  await page.pressTab();
  generation += 1;
  await settled(3, generation);
  assert.equal((await results())[2], "cancelled", "tabbing out of the editor cancels the edit");

  // A real pointer click on a focusable control outside the editor cancels.
  await focusSlotInput();
  await typeDraft('.slot-title-form input', "pointer draft");
  await page.click(...(await point("#outside")));
  generation += 1;
  await settled(4, generation);
  assert.equal((await results())[3], "cancelled", "clicking outside the editor cancels the edit");

  // Enter and Escape keep their original paths.
  await focusSlotInput();
  await typeDraft('.slot-title-form input', "  enter rename  ");
  await page.pressEnter();
  generation += 1;
  await settled(5, generation);
  assert.equal((await results())[4], "saved:enter rename", "Enter submits the normalised draft");
  await focusSlotInput();
  await page.pressEscape();
  generation += 1;
  await settled(6, generation);
  assert.equal((await results())[5], "cancelled", "Escape cancels the edit");

  // Focus-loss probe: a click on non-focusable page content. The spec keeps
  // window/app blur alive (null relatedTarget); record what the browser
  // reports so the behaviour stays explicit.
  await focusSlotInput();
  await typeDraft('.slot-title-form input', "background draft");
  await page.click(...(await point("#slot-label")));
  await page.evaluate(`(async () => {
    const deadline = performance.now() + 500;
    while (window.lastBlurRelated === 'none') {
      if (performance.now() > deadline) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  })()`);
  console.log(`focus-loss probe: relatedTarget=${await page.evaluate<string>("window.lastBlurRelated")} outcomes=${await outcomeCount()}`);
});