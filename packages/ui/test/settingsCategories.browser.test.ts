import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

async function settingsFixture() {
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false, logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "settings-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "./deviceSignIn.ts" && importer?.endsWith("/DeviceSettings.tsx")) return "\0devices";
        if (id.endsWith("/settings-fixture.tsx")) return "\0settings-fixture.tsx";
      },
      load(id) {
        if (id === "\0devices") return `export async function deviceRequest() { return { devices: [], can_manage: true }; }
          export class DeviceSignInError extends Error {} export function pairingOrigin() {}`;
        if (id !== "\0settings-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { Modal } from '/src/Modal.tsx';
          import { Settings } from '/src/Settings.tsx';
          import { DashboardUsageContext } from '/src/HeaderUsage.tsx';
          import { setAndroidTileGrid, syncPhoneTier } from '/src/phoneTier.ts';
          import '/src/styles.css';
          syncPhoneTier();
          if (location.search) window.__TAURI__ = {};
          if (location.search === "?android-grid") setAndroidTileGrid(true);
          window.fetch = async () => Response.json({ ok: true, data: {
            providers: [{ id: 'sample', label: 'Sample', max_duration_seconds: 60, max_bytes: 1000 }],
            engines: [], default: 'sample', machines: [{ name: 'Sample', enabled: true, active: true, last_change: null, ok: true }], sessions: [], version: '1.0.0'
          } });
          const root = createRoot(document.querySelector('#root'));
          const close = () => root.render(null);
          document.querySelector('#opener').focus();
          root.render(
            <Modal className="page-overlay" backdropClassName="app-overlay" androidBackEntry="secondary-panel" onClose={close} ariaLabel="Settings">
              <DashboardUsageContext.Provider value={{providers: [{provider:'codex'}, {provider:'claude'}]}}>
                <Settings machines={['Sample']} machineColors={{}} terminalRenderMode="realtime" onCancel={close} />
              </DashboardUsageContext.Provider>
            </Modal>);`;
      },
    }],
    build: { write: false, target: "esnext", lib: { entry: "settings-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const script = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(script);
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("");
  return `<!doctype html><html data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css}</style><button id="opener">Open Settings</button><div id="root"></div><script>${script.replaceAll("</script", "<\\/script")}</script>`;
}

// Headings from the single-page Settings fixture, including native-only Connection.
const originalSections = [
  "Version", "Devices", "Connection", "Machines", "Account hosts", "Terminal",
  "Conversation", "Appearance", "Sessions", "Speech engine", "Session rows", "Top bar usage", "Message buttons", "Account",
];

const reorder = (name: string) => [`Drag ${name} to reorder`, name, `Move ${name} up`, `Move ${name} down`];

/** Every control in its category, by section and in page order. */
const expectedControls = (phone: boolean, native = false) => ({
  Display: {
    "Session rows": [...["Status", "Agent", "Role", "Repo"].flatMap(reorder), "Title (disabled)"],
    "Top bar usage": [...["Claude", "Codex"].flatMap(reorder), "Show 5-hour usage"],
    "Message buttons": ["Show message buttons", "Message button display",
      ...["Copy", "Copy as plain text", "Quote", "Read aloud"].flatMap(reorder)],
    Appearance: ["Theme"],
  },
  Sessions: {
    Sessions: ["Default harness", "Card preview",
      ...(phone ? ["Open session as", "Single-session count row"] : ["Session list display", "Show page rail"]),
      "Default auto-resume", "Attention alerts"],
    "Speech engine": ["Speech engine"],
    Conversation: ["Show tool calls", "Mailbox rows start expanded", "Thinking blocks"],
    Terminal: ["Output rendering", "Selected pane stays realtime (disabled)"],
  },
  System: {
    Machines: ["Drag Sample to reorder", "Color for Sample", "Move Sample up", "Move Sample down", "Restore defaults (disabled)"],
    // Native requests use the Tauri HTTP plugin, which this fixture does not answer, so no host loads there.
    ...(native ? {} : { "Account hosts": ["Disable Sample"] }),
    Version: ["Copy version information"],
    ...(native ? { Connection: ["Server URL", "Console access token", "Save connection"] } : {}),
    Devices: ["Sign in another device"],
    Account: ["Sign out"],
  },
});
type Category = keyof ReturnType<typeof expectedControls>;

// Reorder buttons say left/right or up/down depending on whether the row fits, which varies with the font.
const controlName = `(control => ((control.getAttribute('aria-label')
  || control.closest('.settings-preference-row')?.querySelector('.settings-preference-label').textContent
  || control.labels?.[0]?.textContent || control.textContent).trim()
  .replace(/^(Move .+) left$/, '$1 up').replace(/^(Move .+) right$/, '$1 down')) + (control.disabled ? ' (disabled)' : ''))`;

let temp: string;
let url: string;
before(async () => {
  temp = mkdtempSync(join(tmpdir(), "settings-"));
  const file = join(temp, "settings.html");
  writeFileSync(file, await settingsFixture());
  url = pathToFileURL(file).href;
});
after(() => rmSync(temp, { recursive: true, force: true }));

async function launchSettings(width: number, height = 844) {
  const page = await launchPage();
  const phone = width === 390;
  await page.setViewport(width, height, 1, phone);
  const settle = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const visible = () => page.evaluate<string[]>("[...document.querySelectorAll('h2')].filter(h => h.offsetHeight).map(h => h.textContent)");
  const controls = () => page.evaluate<Record<string, string[]>>(`(() => {
    const sections = {};
    for (const control of document.querySelectorAll('.settings-body :is(button, input, select, textarea, a[href], [tabindex])')) {
      if (control.checkVisibility()) (sections[control.closest('section').querySelector('h2').textContent] ??= []).push(${controlName}(control));
    }
    return sections;
  })()`);
  const selected = () => page.evaluate<string>("document.querySelector('nav [aria-pressed=true]')?.textContent");
  const select = async (name: Category) => {
    const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
      const button = [...document.querySelectorAll('nav button')].find(b => b.textContent === '${name}');
      const rect = button.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    if (phone) await page.tap(x, y);
    else await page.click(x, y);
    await settle();
    assert.equal(await selected(), name);
    assert.equal(await page.evaluate("document.querySelector('.page-overlay').scrollTop"), 0);
  };
  return { page, phone, settle, visible, controls, selected, select };
}

test("Settings keeps every section reachable and remembers the category on desktop and phone", async () => {
  for (const width of [1280, 390]) {
    const { page, phone, settle, visible, controls, select } = await launchSettings(width);
    try {
      const expected = expectedControls(phone);
      await page.navigate(url);
      await settle();
      const display = await visible();
      assert.deepEqual(display, ["Session rows", "Top bar usage", "Message buttons", "Appearance"]);
      assert.deepEqual(await controls(), expected.Display);
      assert.equal(await page.evaluate("document.querySelector('nav').scrollWidth <= document.querySelector('nav').clientWidth"), true);
      await select("Sessions");
      const sessions = await visible();
      assert.deepEqual(sessions, ["Sessions", "Speech engine", "Conversation", "Terminal"]);
      assert.deepEqual(await controls(), expected.Sessions);
      await page.evaluate("document.querySelector('.page-overlay').scrollTop = 500");
      await select("System");
      const system = await visible();
      assert.deepEqual(system, ["Machines", "Account hosts", "Version", "Devices", "Account"]);
      assert.deepEqual(await controls(), expected.System);

      await page.navigate(url);
      await settle();
      assert.deepEqual(await visible(), system);
      await page.navigate(url + "?native");
      await settle();
      const nativeSystem = await visible();
      assert.deepEqual([...display, ...sessions, ...nativeSystem].sort(), [...originalSections].sort());
      assert.deepEqual(await controls(), expectedControls(phone, true).System);
      await select("Display");
      assert.deepEqual(await visible(), display);
    } finally { await page.close(); }
  }
});

for (const [label, script] of [
  ["an unknown saved category", "localStorage.setItem('ac.settingsCategory', 'Removed')"],
  ["storage that throws", "Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } })"],
] as const) {
  test(`Settings opens on Display and still switches category with ${label}`, async () => {
    const { page, settle, visible, selected, select } = await launchSettings(390);
    try {
      await page.addInitScript(script);
      await page.navigate(url);
      await settle();
      assert.equal(await selected(), "Display");
      assert.deepEqual(await visible(), ["Session rows", "Top bar usage", "Message buttons", "Appearance"]);
      assert.ok(await page.evaluate<number>("(document.querySelector('.page-overlay').scrollTop = 200, document.querySelector('.page-overlay').scrollTop)") > 0);
      await select("System");
    } finally { await page.close(); }
  });
}

test("Tab reaches the open category's controls and skips the hidden ones", async () => {
  const { page, settle, select } = await launchSettings(1280);
  try {
    await page.emulateFocus();
    await page.navigate(url);
    await settle();
    for (const [category, sections] of Object.entries(expectedControls(false))) {
      await select(category as Category);
      // Reload on the saved category, so that Tab starts from the top of the page.
      await page.navigate(url);
      await settle();
      const expected = ["Close Settings", "Display", "Sessions", "System",
        ...Object.values(sections).flat().filter(name => !name.endsWith("(disabled)"))];
      const reached: string[] = [];
      while (reached.length < expected.length) {
        await page.pressTab();
        reached.push(await page.evaluate<string>(`${controlName}(document.activeElement)`));
      }
      assert.deepEqual(reached, expected, category);
      await page.pressTab();
      assert.equal(await page.evaluate("Boolean(document.activeElement.closest('.settings-body'))"), false, `${category} has no further stop`);
    }
  } finally { await page.close(); }
});

test("Settings centers and dims on desktop, stays full-page on phone and restores focus", async () => {
  for (const [width, height] of [[1280, 800], [1920, 1080], [390, 844]] as const) {
    const { page, phone, settle } = await launchSettings(width, height);
    try {
      await page.emulateFocus();
      await page.navigate(url);
      await settle();
      const margins = await page.evaluate<number[]>(`(() => {
        const rect = document.querySelector('[role=dialog]').getBoundingClientRect();
        return [rect.left, innerWidth - rect.right, rect.top, innerHeight - rect.bottom];
      })()`);
      if (phone) assert.deepEqual(margins, [16, 16, 16, 16]);
      else {
        assert.ok(margins.every(value => value >= 32), JSON.stringify(margins));
        assert.equal(margins[0], margins[1]);
        assert.equal(margins[2], margins[3]);
        const alpha = await page.evaluate<number>("parseFloat(getComputedStyle(document.querySelector('.modal-backdrop')).backgroundColor.split(',')[3])");
        assert.ok(alpha > 0 && alpha < 1);
        assert.equal(await page.evaluate(`(() => {
          const rect = selector => document.querySelector(selector).getBoundingClientRect();
          const title = rect('h1');
          const close = rect('header button');
          const nav = rect('nav');
          return title.left < close.left && title.bottom <= nav.top
            && nav.right <= rect('.settings-body:not([hidden])').left
            && rect('nav button').bottom <= rect('nav button:nth-child(2)').top;
        })()`), true);
        await page.click(5, 5);
        await settle();
      }
      const dismiss = phone ? "Back to dashboard" : "Close Settings";
      assert.equal(await page.evaluate("document.querySelector('header button').getAttribute('aria-label')"), dismiss);
      await page.evaluate("document.querySelector('header button').focus()");
      await page.pressTab(true);
      assert.equal(await page.evaluate("!!document.activeElement.closest('.settings-body')"), true);
      await page.pressTab();
      assert.equal(await page.evaluate("document.activeElement.getAttribute('aria-label')"), dismiss);
      await page.pressEnter();
      await settle();
      assert.equal(await page.evaluate("document.querySelector('[role=dialog]') === null && document.activeElement.id === 'opener'"), true);
    } finally { await page.close(); }
  }
});

test("Desktop category changes reset content scroll and retain a draft and pending save", async () => {
  const { page, settle, select } = await launchSettings(1280, 800);
  try {
    await page.navigate(url);
    await settle();
    await select("System");
    await page.evaluate(`document.querySelector('[aria-label="Disable Sample"]').click()`);
    await settle();
    const reason = `document.querySelector('[aria-label="Host preference reason"]')`;
    await page.evaluate(`(() => {
      const input = ${reason};
      input.value = "Maintenance";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await settle();
    const content = "document.querySelector('.settings-body:not([hidden])')";
    assert.ok(await page.evaluate<number>(`(${content}.scrollTop = 400, ${content}.scrollTop)`) > 0);
    await select("Display");
    await select("System");
    assert.equal(await page.evaluate(`${content}.scrollTop`), 0);
    assert.equal(await page.evaluate(`${reason}.value`), "Maintenance");
    await page.evaluate(`window.fetch = () => new Promise(() => {}); ${reason}.form.requestSubmit()`);
    await settle();
    await select("Sessions");
    await select("System");
    assert.equal(await page.evaluate(`${reason}.disabled`), true);
  } finally { await page.close(); }
});

test("Android tile grid keeps Settings on the phone page with desktop session preferences", async () => {
  const { page, settle, select, controls } = await launchSettings(390);
  try {
    await page.addInitScript("Object.defineProperty(navigator, 'userAgent', { value: 'Android' })");
    await page.navigate(url + "?android-grid");
    await settle();
    assert.equal(await page.evaluate("document.documentElement.matches('[data-phone-header=true][data-phone-tier=false]')"), true);
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('header button[aria-label]')].map(b => b.ariaLabel)"), ["Back to dashboard"]);
    assert.equal(await page.evaluate(`(() => {
      const rect = document.querySelector('[role=dialog]').getBoundingClientRect();
      const tabs = [...document.querySelectorAll('nav button')].map(b => b.getBoundingClientRect());
      return rect.left === 16 && rect.right === innerWidth - 16 && rect.top === 16 && rect.bottom === innerHeight - 16
        && tabs.every((tab, i) => tab.top === tabs[0].top && (!i || tab.left >= tabs[i - 1].right));
    })()`), true);
    assert.ok(await page.evaluate<number>("(document.querySelector('.page-overlay').scrollTop = 200, document.querySelector('.page-overlay').scrollTop)") > 0);
    await select("Sessions");
    assert.deepEqual((await controls()).Sessions, [
      "Default harness: Claude", "Card preview: Latest message", "Session list display: Terminal",
      "Show page rail", "Default auto-resume", "Attention alerts",
    ]);
  } finally { await page.close(); }
});

test("Open Settings follows width and pointer changes", async () => {
  const { page, settle } = await launchSettings(1280);
  try {
    await page.navigate(url);
    await settle();
    for (const [width, touch, label] of [
      [390, false, "Back to dashboard"],
      [900, false, "Close Settings"],
      [900, true, "Back to dashboard"],
      [900, false, "Close Settings"],
    ] as const) {
      await page.setViewport(width, 844, 1, touch);
      await settle();
      assert.equal(await page.evaluate("document.querySelector('header button').ariaLabel"), label);
    }
  } finally { await page.close(); }
});
