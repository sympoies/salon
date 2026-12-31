import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ComponentType } from "react";
import { createBadgeSsrHarness } from "./support/neutralBadges.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import { hasHeadlessChrome, measureUiMarkup, phoneTierScript } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";
import { renderComponent } from "./support/ssr.ts";
import type { MobileSessionListProps } from "../src/MobileSessionList.tsx";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import { runHeadlessChrome } from "./support/browserProfile.ts";

const ssr = createBadgeSsrHarness([{ name: "mock-terminal", enforce: "pre", resolveId(source, importer) { return source.endsWith("TerminalPane.tsx") && importer?.includes("/src/") ? "\0terminal-mock" : null; }, load(id) { return id === "\0terminal-mock" ? `import React from "react"; export function TerminalPane() { return React.createElement("div"); }` : null; } }]);
after(async () => ssr.close());
const work = { program: { provider: "github", repository: "example/plan", number: 1 }, issues: [{ provider: "github", repository: "example/project", number: 42 }], inherited: false };

test("work references appear on phone and desktop cards without overflow", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { MobileSessionList } = await ssr.loadModule<{ MobileSessionList: ComponentType<MobileSessionListProps> }>("/src/MobileSessionList.tsx");
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const session = makeSession({ title: "Review changes", repo_name: "project", work });
  const mobile = renderComponent(MobileSessionList, { sessions: [session], options: [session], machineColors: {}, reachableMachineNames: new Set(["summit"]), activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null, accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0, onScrollTopChange() {}, onOpen() {}, editingTitleKey: null, beginTitleEdit() {}, saveTitleEdit: async () => {}, cancelTitleEdit() {}, onNewSession() {}, onSelectSession() {}, onResume() {}, onAutoResume: async () => true, onAccount: async () => {} });
  const desktop = renderComponent(SessionSlot, makeSessionSlotProps({ session, options: [session] }));
  const css = `${readFileSync("src/styles.css", "utf8")}\n${readFileSync("src/sessionCardRows.css", "utf8")}`;
  for (const [width, body] of [[384, mobile], [1280, `<ol class="session-workspace desktop">${desktop}</ol>`]] as const) {
    const markup = `<style>${css} html,body{margin:0} .mobile-session-list,.session-workspace{height:auto;overflow:visible}</style>${body}`;
    const metrics = measureUiMarkup<{ labels: string[]; contained: boolean }>(markup, width, `const refs=[...document.querySelectorAll('.session-work-refs a')]; const card=document.querySelector('.mobile-session-card,.terminal-slot').getBoundingClientRect(); const result={labels:refs.map(a=>a.textContent),contained:refs.every(a=>{const r=a.getBoundingClientRect(); return r.width>0 && r.left>=card.left-1 && r.right<=card.right+1})};`);
    assert.deepEqual(metrics.labels, ["plan#1", "project#42"]);
    assert.equal(metrics.contained, true, `${width}px links remain within the card`);
    const directory = process.env.SESSION_WORK_REFS_CAPTURE_DIR;
    if (directory) {
      const temp = mkdtempSync(join(tmpdir(), "salon-work-refs-"));
      try {
        const html = join(temp, "capture.html");
        writeFileSync(html, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${markup}`);
        const capture = runHeadlessChrome(["--hide-scrollbars", `--window-size=${width},720`, `--screenshot=${join(directory, `work-refs-${width}.png`)}`, `file://${html}`], { timeout: 15000 });
        assert.equal(capture.status, 0, capture.stderr);
      } finally { rmSync(temp, { recursive: true, force: true }); }
    }
  }
});

/** A title carrying one reference plus three references that only appear as chips. */
const squeezedWork = {
  program: { provider: "github", repository: "example/plan", number: 1 },
  issues: [
    { provider: "github", repository: "example/project", number: 42 },
    { provider: "github", repository: "example/atlas", number: 7 },
    { provider: "github", repository: "example/beam", number: 9 },
  ],
  inherited: false,
};
const squeezedSession = makeSession({ title: "example/plan#1 review follow-ups", repo_name: "plan", work: squeezedWork });

interface WorkRefsShareMetrics {
  titleWidth: number;
  titleLinkVisible: boolean;
  chipLabels: string[];
  chipsVisible: boolean;
  sideways: boolean;
}

/** The title keeps an identifiable width; every reference stays a visible, reachable target. */
const shareScript = `
  const card=document.querySelector('.mobile-session-card,.terminal-slot').getBoundingClientRect();
  const title=document.querySelector('.mobile-session-card-title,.slot-title-label').getBoundingClientRect();
  const link=document.querySelector('.mobile-session-card-title a,.slot-title-label a');
  const linkRect=link?link.getBoundingClientRect():null;
  const root=document.querySelector('.session-work-refs');
  const rootRect=root?root.getBoundingClientRect():null;
  const chips=root?[...root.querySelectorAll('a,.control-reference')]:[];
  const result={
    titleWidth:title.width,
    titleLinkVisible:!!linkRect&&linkRect.width>0&&linkRect.left>=title.left-1&&linkRect.right<=title.right+1&&linkRect.top>=title.top-1&&linkRect.bottom<=title.bottom+1,
    chipLabels:chips.map(chip=>chip.textContent),
    chipsVisible:!!rootRect&&rootRect.width>0&&chips.every(chip=>{const r=chip.getBoundingClientRect();return r.width>0&&r.left>=card.left-1&&r.right<=card.right+1}),
    sideways:[...document.querySelectorAll('.mobile-session-list,.session-workspace,.terminal-slot')].some(el=>el.scrollWidth>el.clientWidth+1),
  };
`;

test("three chips share the card with the title at phone widths and narrow desktop slots", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { MobileSessionList } = await ssr.loadModule<{ MobileSessionList: ComponentType<MobileSessionListProps> }>("/src/MobileSessionList.tsx");
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const mobile = renderComponent(MobileSessionList, { sessions: [squeezedSession], options: [squeezedSession], machineColors: {}, reachableMachineNames: new Set(["summit"]), activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null, accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0, onScrollTopChange() {}, onOpen() {}, editingTitleKey: null, beginTitleEdit() {}, saveTitleEdit: async () => {}, cancelTitleEdit() {}, onNewSession() {}, onSelectSession() {}, onResume() {}, onAutoResume: async () => true, onAccount: async () => {} });
  const desktop = renderComponent(SessionSlot, makeSessionSlotProps({ session: squeezedSession, options: [squeezedSession] }));
  const css = `${readFileSync("src/styles.css", "utf8")}\n${readFileSync("src/sessionCardRows.css", "utf8")}`;
  // 120px shows at least two words of the title, enough to identify the session.
  const minimumTitlePx = 120;
  for (const [label, body, width, extra] of [
    ["phone", mobile, 360, ""], ["phone", mobile, 390, ""], ["phone", mobile, 420, ""],
    ["desktop", `<ol class="session-workspace desktop">${desktop}</ol>`, 420, `.terminal-slot{width:420px;min-width:0}`],
    ["desktop", `<ol class="session-workspace desktop">${desktop}</ol>`, 590, `.terminal-slot{width:590px;min-width:0}`],
  ] as const) {
    const markup = `<style>${css} html,body{margin:0} .mobile-session-list,.session-workspace{height:auto;overflow:visible}${extra}</style>${body}`;
    const metrics = measureUiMarkup<WorkRefsShareMetrics>(markup, width, shareScript);
    // Stacked cards also show the title-matched reference (plan#1) as a chip.
    assert.deepEqual(metrics.chipLabels, ["project#42", "atlas#7", "beam#9", "plan#1"], `${width}px ${label} card shows the three chips plus the title reference`);
    assert.ok(metrics.titleWidth >= minimumTitlePx, `${width}px ${label} card keeps ${Math.round(metrics.titleWidth)}px of the title (need >= ${minimumTitlePx}px)`);
    assert.equal(metrics.titleLinkVisible, true, `${width}px ${label} card keeps the title reference visible and reachable`);
    assert.equal(metrics.chipsVisible, true, `${width}px ${label} card chips stay visible inside the card`);
    assert.equal(metrics.sideways, false, `${width}px ${label} card does not scroll sideways`);
    const directory = process.env.SESSION_WORK_REFS_CAPTURE_DIR;
    if (directory) {
      const temp = mkdtempSync(join(tmpdir(), "salon-work-refs-"));
      try {
        const html = join(temp, "capture.html");
        writeFileSync(html, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${markup}`);
        const capture = runHeadlessChrome(["--hide-scrollbars", `--window-size=${width},720`, `--screenshot=${join(directory, `work-refs-share-${label}-${width}.png`)}`, `file://${html}`], { timeout: 15000 });
        assert.equal(capture.status, 0, capture.stderr);
      } finally { rmSync(temp, { recursive: true, force: true }); }
    }
  }
});

test("cards without chips or with one chip keep their inline layout", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { MobileSessionList } = await ssr.loadModule<{ MobileSessionList: ComponentType<MobileSessionListProps> }>("/src/MobileSessionList.tsx");
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const sessions = [
    makeSession({ id: "no-refs", title: "Review changes", repo_name: "project" }),
    makeSession({ id: "one-ref", title: "Review changes", repo_name: "project", work: { program: null, issues: [{ provider: "github", repository: "example/project", number: 42 }], inherited: false } }),
  ];
  const mobile = renderComponent(MobileSessionList, { sessions, options: sessions, machineColors: {}, reachableMachineNames: new Set(["summit"]), activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null, accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0, onScrollTopChange() {}, onOpen() {}, editingTitleKey: null, beginTitleEdit() {}, saveTitleEdit: async () => {}, cancelTitleEdit() {}, onNewSession() {}, onSelectSession() {}, onResume() {}, onAutoResume: async () => true, onAccount: async () => {} });
  const oneRef = renderComponent(SessionSlot, makeSessionSlotProps({ session: sessions[1], options: sessions }));
  const css = `${readFileSync("src/styles.css", "utf8")}\n${readFileSync("src/sessionCardRows.css", "utf8")}`;
  const inlineScript = `
    const result={cards:[...document.querySelectorAll('.mobile-session-card,.terminal-slot')].map(card=>{
      const title=card.querySelector('.mobile-session-card-title,.slot-title-label').getBoundingClientRect();
      const root=card.querySelector('.session-work-refs');
      const rect=root?root.getBoundingClientRect():null;
      return {hasRefs:!!root,inline:rect?rect.top<title.bottom&&rect.bottom>title.top:null};
    })};
  `;
  for (const width of [360, 420]) {
    const markup = `<style>${css} html,body{margin:0} .mobile-session-list,.session-workspace{height:auto;overflow:visible}</style>${mobile}`;
    const metrics = measureUiMarkup<{ cards: Array<{ hasRefs: boolean; inline: boolean | null }> }>(markup, width, inlineScript);
    assert.equal(metrics.cards[0]!.hasRefs, false, `${width}px card without references shows no chip`);
    assert.equal(metrics.cards[1]!.hasRefs, true, `${width}px card with one reference shows its chip`);
    assert.equal(metrics.cards[1]!.inline, true, `${width}px single chip stays inline with the title`);
  }
  const desktopMarkup = `<style>${css} html,body{margin:0} .session-workspace{height:auto;overflow:visible}.terminal-slot{width:590px;min-width:0}</style><ol class="session-workspace desktop">${oneRef}</ol>`;
  const desktop = measureUiMarkup<{ cards: Array<{ hasRefs: boolean; inline: boolean | null }> }>(desktopMarkup, 590, inlineScript);
  assert.equal(desktop.cards[0]!.hasRefs, true, "590px desktop card with one reference shows its chip");
  assert.equal(desktop.cards[0]!.inline, true, "590px desktop single chip stays inline with the title");
});

/** A long title that ends with the program reference, which no chip repeats. */
const clippedSession = makeSession({
  title: "Review the remaining changes before publishing example/plan#1",
  repo_name: "plan",
  work: squeezedWork,
});

/** Records anchor activations before the page can navigate, so clicks and Enter stay observable. */
const clickRecorderScript = `
  window.__clicks = [];
  document.addEventListener("click", event => {
    const anchor = event.target instanceof Element ? event.target.closest("a") : null;
    if (anchor) { event.preventDefault(); window.__clicks.push(anchor.getAttribute("href")); }
  }, true);
`;

const clippedChipScript = `(() => {
  const chip=[...document.querySelectorAll('.session-work-refs a.control-reference')].find(anchor=>anchor.textContent==="plan#1");
  const card=document.querySelector('.mobile-session-card,.terminal-slot');
  if(!chip||!card) return {chip:false,inCard:false,hitTarget:false,href:null,x:0,y:0};
  const rect=chip.getBoundingClientRect();
  const cardRect=card.getBoundingClientRect();
  const x=rect.left+rect.width/2;
  const y=rect.top+rect.height/2;
  const hit=document.elementFromPoint(x,y);
  return {chip:true,
    inCard:rect.width>0&&rect.left>=cardRect.left-1&&rect.right<=cardRect.right+1,
    hitTarget:!!hit&&(hit===chip||chip.contains(hit)),
    href:chip.getAttribute("href"),x,y};
})()`;

test("a trailing title-only reference keeps a pointer target and keyboard activation on stacked cards", { timeout: 120_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { MobileSessionList } = await ssr.loadModule<{ MobileSessionList: ComponentType<MobileSessionListProps> }>("/src/MobileSessionList.tsx");
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const mobile = renderComponent(MobileSessionList, { sessions: [clippedSession], options: [clippedSession], machineColors: {}, reachableMachineNames: new Set(["summit"]), activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null, accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0, onScrollTopChange() {}, onOpen() {}, editingTitleKey: null, beginTitleEdit() {}, saveTitleEdit: async () => {}, cancelTitleEdit() {}, onNewSession() {}, onSelectSession() {}, onResume() {}, onAutoResume: async () => true, onAccount: async () => {} });
  const desktop = renderComponent(SessionSlot, makeSessionSlotProps({ session: clippedSession, options: [clippedSession] }));
  const css = `${readFileSync("src/styles.css", "utf8")}\n${readFileSync("src/sessionCardRows.css", "utf8")}`;
  const head = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css} html,body{margin:0} .mobile-session-list,.session-workspace{height:auto;overflow:visible}</style><style>:root{--ac-safe-area-top:24px}</style>${phoneTierScript}`;
  const temp = mkdtempSync(join(tmpdir(), "salon-work-refs-clipped-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const mobileFile = join(temp, "mobile.html");
  writeFileSync(mobileFile, `${head}${mobile}`);
  const desktopFiles = [420, 590].map(width => {
    const file = join(temp, `desktop-${width}.html`);
    writeFileSync(file, `${head}<style>.terminal-slot{width:${width}px;min-width:0}</style><ol class="session-workspace desktop">${desktop}</ol>`);
    return [width, file] as const;
  });
  const page = await launchPage();
  t.after(() => page.close());
  await page.emulateFocus();
  await page.addInitScript(clickRecorderScript);
  const expectedUrl = "https://github.com/example/plan/issues/1";
  for (const [label, file, width] of [
    ["phone", mobileFile, 360], ["phone", mobileFile, 390], ["phone", mobileFile, 420],
    ...desktopFiles.map(([desktopWidth, desktopFile]) => ["desktop", desktopFile, desktopWidth] as const),
  ] as const) {
    await page.setViewport(width, 900, 1);
    await page.navigate(pathToFileURL(file).href);
    const state = await page.evaluate<{ chip: boolean; inCard: boolean; hitTarget: boolean; href: string | null; x: number; y: number }>(clippedChipScript);
    assert.equal(state.chip, true, `${width}px ${label} card shows the title-only reference as a chip`);
    assert.equal(state.inCard, true, `${width}px ${label} card keeps the chip inside the card`);
    assert.equal(state.href, expectedUrl, `${width}px ${label} chip links to the reference issue`);
    assert.equal(state.hitTarget, true, `${width}px ${label} chip is the visible pointer target at its center`);
    await page.evaluate("window.__clicks.length=0");
    await page.click(state.x, state.y);
    assert.deepEqual(await page.evaluate("window.__clicks"), [expectedUrl], `${width}px ${label} pointer click activates the chip`);
    await page.evaluate(`window.__clicks.length=0; if(document.activeElement instanceof HTMLElement) document.activeElement.blur();`);
    let reached = false;
    for (let press = 0; press < 40 && !reached; press++) {
      await page.pressTab();
      reached = await page.evaluate(`document.activeElement instanceof HTMLAnchorElement&&document.activeElement.textContent==="plan#1"&&!!document.activeElement.closest(".session-work-refs")`);
    }
    assert.equal(reached, true, `${width}px ${label} card Tab reaches the title-only reference chip`);
    await page.pressEnter();
    assert.deepEqual(await page.evaluate("window.__clicks"), [expectedUrl], `${width}px ${label} Enter activates the focused chip`);
  }
});
