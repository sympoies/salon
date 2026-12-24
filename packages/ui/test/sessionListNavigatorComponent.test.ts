import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { fixedDisplayDefaults } from "./support/displayDefaults.ts";
import { CLEAR_SESSION_FILTERS, type SessionFilters } from "../src/sessionFilters.ts";
import type { SessionListNavigatorProps } from "../src/SessionListNavigator.tsx";
const ssr = createUiSsrHarness();

after(async () => ssr.close());

const cleanupStack: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupStack.length > 0) {
    await cleanupStack.pop()?.();
  }
});

function installDom(): {
  readonly window: Window;
  readonly root: Root;
  readonly container: HTMLElement;
  cleanup(): Promise<void>;
} {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let cleaned = false;
  return {
    window,
    root,
    container,
    async cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await act(async () => {
        root.unmount();
      });
      Object.assign(globalThis, previous);
    },
  };
}


async function loadNavigator() { return (await ssr.loadModule<typeof import("../src/SessionListNavigator.tsx")>("/src/SessionListNavigator.tsx")).SessionListNavigator; }
const base: SessionListNavigatorProps = { filters: CLEAR_SESSION_FILTERS, machines: ["host-a", "host-b"], harnesses: [{id:"codex",label:"Codex"},{id:"claude",label:"Claude"}],
 machineColors: {}, resultCount: 4, mobile: true, page: 1, pageCount: 2, pages: [] as SessionListNavigatorProps["pages"], onPageChange: () => {}, onChange: () => {} };
async function mount(options: Partial<SessionListNavigatorProps> = {}) {
 const Navigator = await loadNavigator(), dom = installDom(); cleanupStack.push(dom.cleanup);
 const commits: SessionFilters[] = [];
 const pages: number[] = [];
 function Harness() { const [filters,setFilters] = useState(options.filters ?? CLEAR_SESSION_FILTERS); return createElement(Navigator, {...base,...options,filters,onPageChange:(page:number)=>{pages.push(page);},onChange:(next:SessionFilters)=>{ commits.push(next);setFilters(next); }}); }
 await act(async()=>{dom.root.render(createElement(Harness));await new Promise(resolve=>setTimeout(resolve,0));});
 return {...dom,commits,pages};
}
const button = (container: ParentNode, name: string) => { const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(item=>item.textContent?.trim()===name);assert.ok(found,name);return found; };
async function click(element: HTMLElement) { await act(async()=>{element.click();await new Promise(resolve=>setTimeout(resolve,0));}); }

test("desktop pagination always shows: one page or no sessions render 1 / 1 with every pager control disabled; a phone hides it", async()=>{
 const Navigator=await loadNavigator();
 for (const mobile of [false,true]) {
  for (const pageCount of [0,1]) {
   const single=renderComponent(Navigator,{...base,mobile,page:1,pageCount});
   if (mobile) { assert.doesNotMatch(single,/session-list-pagination/,`phone pageCount ${pageCount} hides the pager`); continue; }
   assert.match(single,/class="session-list-pagination" role="group" aria-label="Page 1 of 1"/,`pageCount ${pageCount} keeps the pager`);
   assert.match(single,/aria-label="Previous page" disabled=""/,`pageCount ${pageCount}: previous is disabled`);
   assert.match(single,/aria-label="Next page" disabled=""/,`pageCount ${pageCount}: next is disabled`);
   assert.match(single,/aria-label="Choose page, currently 1 of 1"[^>]*disabled=""[^>]*>1 \/ 1</,`pageCount ${pageCount}: the label reads 1 / 1 and opens no picker`);
  }
  const multiplePages=renderComponent(Navigator,{...base,mobile,page:1,pageCount:2});
  assert.match(multiplePages,/class="session-list-pagination" role="group" aria-label="Page 1 of 2"/);
 }
});

const pageSlices = (count: number) => Array.from({ length: count }, (_, index) => ({ page: index + 1, sessions: [
  { key: `host-a:codex-${index}`, agent: "codex", label: `Codex task ${index + 1}`, repo: "widget-app", session: { id: `host-a:codex-${index}`, machine: "host-a", agent: "codex", title: `Codex task ${index + 1}` } },
  { key: `host-a:claude-${index}`, agent: "claude", label: `Claude task ${index + 1}`, repo: "widget-app", session: { id: `host-a:claude-${index}`, machine: "host-a", agent: "claude", title: `Claude task ${index + 1}` } },
] }));

test("page label opens a page picker, selecting a page jumps and closes it, arrows still step",async()=>{
 const dom=await mount({page:2,pageCount:5,pages:pageSlices(5)});
 const label=dom.container.querySelector<HTMLButtonElement>(".session-list-page-label");
 assert.ok(label,"the page label is an interactive picker control");
 assert.equal(label.getAttribute("aria-expanded"),"false");
 await click(label);
 assert.equal(dom.container.querySelectorAll(".session-page-index-group").length,5);
 assert.equal(dom.container.querySelectorAll('[role="menuitem"]').length,5,"each page is one menu item, not one per session");
 assert.equal(dom.container.querySelectorAll("button button").length,0,"sessions inside a page are not nested controls");
 const current=dom.container.querySelector('[aria-current="true"]');
 assert.equal(current?.getAttribute("aria-label"),"Page 2: Codex task 2, Claude task 2","the current page is marked and named with its sessions");
 await click(dom.container.querySelector<HTMLButtonElement>('[aria-label^="Page 4:"]')!);
 assert.deepEqual(dom.pages,[4]);
 assertNoElement(dom.container,'[role="menu"]');
 await click(dom.container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!);
 assert.deepEqual(dom.pages,[4,3]);
});

test("choosing a session in the page picker lands on its page and closes the menu",async()=>{
 const dom=await mount({page:1,pageCount:3,pages:pageSlices(3)});
 await click(dom.container.querySelector<HTMLButtonElement>(".session-list-page-label")!);
 const row=[...dom.container.querySelectorAll<HTMLButtonElement>(".session-page-index-group")].find(item=>item.textContent?.includes("Claude task 3"));
 assert.ok(row,"the session title is listed under its page");
 assert.ok(row.querySelector(".agent-badge-icon, .agent-badge-fallback"),"the row shows the agent icon");
 await click(row);
 assert.deepEqual(dom.pages,[3]);
 assertNoElement(dom.container,'[role="menu"]');
});

test("the page menu and the page rail list the same sessions in the same order for the same input",async()=>{
 const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const props={pages:pageSlices(3),currentPage:2,machineColors:{},onSelect:()=>{}};
 const entries=async(variant:"menu"|"rail")=>{
  const dom=installDom(); cleanupStack.push(dom.cleanup);
  await act(async()=>{dom.root.render(createElement(SessionPageIndex,{...props,variant}));});
  return [...dom.container.querySelectorAll("button")].map(item=>[item.getAttribute("aria-label"),[...item.querySelectorAll(".session-page-index-title")].map(title=>title.textContent),item.getAttribute("aria-current"),item.innerHTML.includes("agent-badge")]);
 };
 const menu=await entries("menu"), rail=await entries("rail");
 assert.equal(menu.length,3);
 assert.deepEqual(rail,menu);
});

test("adjacent page groups alternate so page boundaries are visible",async()=>{
 const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const dom=installDom(); cleanupStack.push(dom.cleanup);
 await act(async()=>{dom.root.render(createElement(SessionPageIndex,{pages:pageSlices(4),currentPage:1,variant:"menu",machineColors:{},onSelect:()=>{}}));});
 const alt=[...dom.container.querySelectorAll(".session-page-index-group")].map(item=>item.classList.contains("is-alt"));
 assert.deepEqual(alt,[false,true,false,true]);
});

// #1027: a row shows harness, role, repo, then title; the row stays one non-interactive target.
const badgeSession=(agent:string,title:string,extra:{role?:string;repo?:string}={})=>({
 id:title,agent,status:"idle",machine:"host-a",title,
 ...(extra.role?{role:extra.role}:{}),...(extra.repo?{repo_name:extra.repo}:{}),
});
const badgeEntry=(agent:string,title:string,extra:{role?:string;repo?:string}={})=>{
 const session=badgeSession(agent,title,extra);
 return {key:`host-a:${agent}:${title}`,agent,label:title,repo:extra.repo??"unknown",session};
};

test("page index chips keep role and repo in the tooltip and rail rows show them inline with no nested controls or empty gaps",async()=>{
 const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const pages=[{page:1,sessions:[badgeEntry("codex","Coordinator task",{role:"coordinator",repo:"widget-app"}),badgeEntry("claude","Plain task")]}];
 for(const variant of ["menu","rail"] as const){
  const dom=installDom(); cleanupStack.push(dom.cleanup);
  await act(async()=>{dom.root.render(createElement(SessionPageIndex,{pages,currentPage:1,variant,machineColors:{},onSelect:()=>{}}));});
  const rows=[...dom.container.querySelectorAll<HTMLElement>(".session-page-index-session")];
  assert.equal(rows.length,2,`${variant}: one row per session`);
  const [roled,plain]=rows;
  for(const row of rows) assert.ok(row.firstElementChild?.classList.contains("session-activity-fixed"));
  for(const row of rows) assertNoElement(row,'button, a, input, select, textarea, [role="link"], [role="button"], [tabindex]',`${variant}: no nested interactive elements inside the row`);
  if(variant==="menu"){
   assert.equal(dom.container.querySelectorAll(".session-page-index-chips > .session-page-index-session").length,2);
   assert.equal(roled.getAttribute("data-tooltip"),"Coordinator task · coordinator · widget-app");
   assert.equal(roled.hasAttribute("title"),false,"the row uses the shared tooltip, not the native title");
   assert.equal(roled.closest(".session-page-index-group")?.querySelector(".session-page-index-hit")?.getAttribute("aria-description"),"Coordinator task · coordinator · widget-app, Plain task · unknown");
   // #1098: the menu shows the same session badges as the rail; only the rail-only repo badge stays out.
   assert.equal(roled.children.length,4,`${variant}: a session with a role renders activity, harness, role chip and title`);
   assert.ok(roled.children[1]?.classList.contains("agent-badge"));
   assert.ok(roled.children[2]?.classList.contains("session-role-chip"),`${variant}: the fallback role chip follows the harness icon in the menu`);
   assert.equal(roled.children[2]?.textContent,"coordinator",`${variant}: the fallback role chip names the role`);
   assert.equal(roled.children[3]?.textContent,"Coordinator task",`${variant}: the title follows the role chip`);
   assert.equal(plain.children.length,3,`${variant}: a role-less menu row has no empty badge slot`);
   assert.ok(plain.children[2]?.classList.contains("session-page-index-title"),`${variant}: the role-less menu row ends with the title`);
   continue;
  }
  assert.ok(roled.children[1]?.classList.contains("agent-badge"),`${variant}: the harness icon follows activity`);
  assert.ok(roled.children[2]?.classList.contains("session-role-chip"),`${variant}: the role follows the harness icon`);
  assert.equal(roled.children[2]?.textContent,"coordinator",`${variant}: the fallback role chip names the role`);
  const repo=roled.children[3];
  assert.ok(repo?.classList.contains("repo-badge"),`${variant}: the repo badge follows the role`);
  assert.equal(repo?.querySelectorAll(".repo-badge-line").length,1,`${variant}: the repo badge is one line`);
  assert.equal(repo?.hasAttribute("data-tooltip"),false,`${variant}: the repo badge leaves hover to the row, whose tooltip has the full label`);
  assert.equal(repo?.textContent,"widget-app",`${variant}: the repo badge names the repository`);
  assert.ok(repo?.getAttribute("style")?.includes("--machine-accent"),`${variant}: the repo badge carries the machine accent`);
  assert.ok(roled.children[4]?.classList.contains("session-page-index-title"),`${variant}: the title follows the repo badge`);
  assert.equal(roled.children[4]?.textContent,"Coordinator task",`${variant}: the title is the session label`);
  assert.equal(roled.children.length,5,`${variant}: a session with a role renders exactly five parts`);
  assert.equal(plain.children.length,4,`${variant}: a session without a role renders activity, harness, repo and title with no empty gap`);
  assert.ok(plain.children[1]?.classList.contains("agent-badge"),`${variant}: the role-less row places the harness after activity`);
  assert.ok(plain.children[2]?.classList.contains("repo-badge"),`${variant}: the role-less row shows the repo badge next`);
  assert.ok(plain.children[3]?.classList.contains("session-page-index-title"),`${variant}: the role-less row ends with the title`);
 }
});

test("the rail and menu follow the saved session row order and omit unchecked elements", async () => {
  const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
  const pages = [{ page: 1, sessions: [badgeEntry("codex", "Review", { role: "editor", repo: "widget" })] }];
  const dom = installDom();
  cleanupStack.push(dom.cleanup);
  dom.window.localStorage.setItem("ac.sessionRow", JSON.stringify({
    order: ["role", "repo", "status", "agent"], hidden: ["agent"],
  }));
  for (const variant of ["rail", "menu"] as const) {
    await act(async () => {
      dom.root.render(createElement(SessionPageIndex, { pages, currentPage: 1, variant, machineColors: {}, onSelect() {} }));
    });
    const row = dom.container.querySelector(".session-page-index-session")!;
    const expected = variant === "rail" ? [".session-role-chip", ".repo-badge"] : [".session-role-chip"];
    expected.push(".session-activity-fixed", ".session-page-index-title");
    assert.equal(row.children.length, expected.length, variant);
    expected.forEach((selector, index) => assert.ok(row.children[index]?.matches(selector), variant + " " + selector));
    assertNoElement(row, ".agent-badge", variant + " omits the unchecked agent");
  }
});

// #1098: a badge supplied through the extension slot shows in the rail and the page menu rows alike.
test("session row settings, rail and menu rows render a registered badge in its decorative page-index form without lineage navigation",async()=>{
 const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const { createUiExtensionRegistry, UiExtensionsProvider } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
 const contexts:{readonly surface:string;readonly onLineage?:unknown}[]=[];
 const registry=createUiExtensionRegistry([{id:"fixture",sessionBadges:[{id:"role",render(item,context){
  contexts.push(context);
  return context.surface==="page-index"
   ? createElement("span",{className:"fixture-role"},item.role??"")
   : createElement("button",{type:"button"},item.role??"");
 }}]}]);
 const { SessionRowSettings } = await ssr.loadModule<typeof import("../src/SessionRowSettings.tsx")>("/src/SessionRowSettings.tsx");
 const settings=installDom(); cleanupStack.push(settings.cleanup);
 await act(async()=>{settings.root.render(createElement(UiExtensionsProvider,{registry},createElement(SessionRowSettings)));});
 assert.ok(settings.container.querySelector('[data-reorder-key="role"] .session-row-preview .fixture-role'));
 const pages=[{page:1,sessions:[badgeEntry("codex","Coordinator task",{role:"coordinator",repo:"widget-app"})]}];
 for(const variant of ["rail","menu"] as const){
  contexts.length=0;
  const dom=installDom(); cleanupStack.push(dom.cleanup);
  await act(async()=>{dom.root.render(createElement(UiExtensionsProvider,{registry},createElement(SessionPageIndex,{pages,currentPage:1,variant,machineColors:{},onSelect:()=>{}})));});
  const row=dom.container.querySelector<HTMLElement>(".session-page-index-session");
  assert.ok(row?.querySelector(".fixture-role"),`${variant}: the registered badge renders its decorative form in the row`);
  assertNoElement(row!,"button",`${variant}: the row button nests no interactive element`);
  assert.ok(contexts.length>0,`${variant}: the row asks the registered badge to render`);
  assert.ok(contexts.every(context=>context.surface==="page-index"),`${variant}: the badge sees the page-index surface`);
  assert.ok(contexts.every(context=>context.onLineage===undefined),`${variant}: the badge receives no lineage navigation`);
  // The badge follows the harness icon; the title follows it in the menu, the rail-only repo badge in the rail.
  assert.ok(row!.children[2]?.classList.contains("fixture-role"),`${variant}: the badge follows the harness icon`);
  assert.ok(row!.children[3]?.classList.contains(variant==="menu"?"session-page-index-title":"repo-badge"),`${variant}: the ${variant==="menu"?"title":"repo badge"} follows the badge`);
 }
});

test("toggling the page rail keeps the workspace and its tile mounted", async () => {
  const { SessionPageRailFrame } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
  const dom = installDom();
  cleanupStack.push(dom.cleanup);
  const render = async (visible: boolean) => act(async () => {
    dom.root.render(createElement(SessionPageRailFrame, {
      rail: visible ? createElement("span", null, "pages") : null,
      children: createElement("ol", { className: "session-workspace" }, createElement("li", null, "tile")),
    }));
  });

  await render(false);
  const workspace = dom.container.querySelector(".session-workspace")!;
  const tile = workspace.querySelector("li");
  assert.ok(tile);
  for (const visible of [true, false]) {
    await render(visible);
    assert.equal(dom.container.querySelector(".session-page-rail") !== null, visible);
    assert.equal(dom.container.querySelector('[role="separator"]') !== null, visible);
    assert.ok(dom.container.querySelector(".session-workspace") === workspace, "workspace stays mounted");
    assert.ok(workspace.querySelector("li") === tile, "tile stays mounted");
    if (visible) {
      assert.ok(workspace.matches('.session-page-rail + [role="separator"] + .session-workspace'),
        "the rail and its resize handle precede the workspace");
    }
  }
});

test("the page rail width follows keyboard and pointer drags within its clamp and resets when the rail is toggled off and on",async()=>{
 const { SessionPageRailFrame, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const dom=installDom(); cleanupStack.push(dom.cleanup);
 Object.defineProperty(dom.window,"innerWidth",{value:1920,configurable:true});
 const render=async(rail:boolean)=>act(async()=>{dom.root.render(createElement(SessionPageRailFrame,{rail:rail?createElement("span",null,"pages"):null,children:createElement("ol",{className:"session-workspace"})}));});
 const nav=()=>dom.container.querySelector<HTMLElement>(".session-page-rail")!;
 const handle=()=>dom.container.querySelector<HTMLElement>('[role="separator"]')!;
 const key=async(name:string)=>act(async()=>{handle().dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:name,bubbles:true}));});
 const pointer=async(type:string,x:number)=>act(async()=>{handle().dispatchEvent(new dom.window.MouseEvent(type,{clientX:x,bubbles:true}));});
 await render(true);
 assert.ok(dom.container.querySelector('[role="separator"]'),"the rail has a resize handle");
 assert.equal(nav().style.width,"","the default width comes from the stylesheet");
 const start=Number(handle().getAttribute("aria-valuenow"));
 await key("ArrowRight");
 assert.ok(Number(handle().getAttribute("aria-valuenow"))>start,"ArrowRight widens the rail");
 assert.equal(nav().style.width,`${handle().getAttribute("aria-valuenow")}px`);
 for(let i=0;i<60;i++) await key("ArrowRight");
 assert.equal(nav().style.width,`${RAIL_MAX_WIDTH}px`,"the rail stops at the maximum");
 for(let i=0;i<90;i++) await key("ArrowLeft");
 assert.equal(nav().style.width,`${RAIL_MIN_WIDTH}px`,"the rail stops at the minimum");
 await pointer("pointerdown",100); await pointer("pointermove",160);
 assert.equal(nav().style.width,`${RAIL_MIN_WIDTH+60}px`,"dragging right widens the rail live");
 await pointer("pointerup",160); await pointer("pointermove",400);
 assert.equal(nav().style.width,`${RAIL_MIN_WIDTH+60}px`,"moving after release changes nothing");
 await render(false);
 assertNoElement(dom.container,".session-page-rail");
 await render(true);
 assert.equal(nav().style.width,"","toggling the rail off and on restores the default width");
});

test("on a narrow desktop viewport the rail clamps to the width that fits, and the handle reports the rendered width",async()=>{
 const { SessionPageRailFrame, RAIL_MIN_WIDTH } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const dom=installDom(); cleanupStack.push(dom.cleanup);
 Object.defineProperty(dom.window,"innerWidth",{value:1000,configurable:true});
 dom.window.HTMLElement.prototype.getBoundingClientRect=function(this:HTMLElement){const width=parseFloat(this.style.width)||150;return {width,height:0,top:0,left:0,right:width,bottom:0,x:0,y:0,toJSON(){return {};}};};
 await act(async()=>{dom.root.render(createElement(SessionPageRailFrame,{rail:createElement("span",null,"pages"),children:createElement("ol",{className:"session-workspace"})}));});
 const nav=dom.container.querySelector<HTMLElement>(".session-page-rail")!;
 const handle=dom.container.querySelector<HTMLElement>('[role="separator"]')!;
 const key=async(name:string)=>act(async()=>{handle.dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:name,bubbles:true}));});
 assert.equal(handle.getAttribute("aria-valuenow"),"150","the handle reports the rendered width, not a constant");
 assert.equal(handle.getAttribute("aria-valuemax"),"400","the maximum is the width that fits a 1000px viewport");
 await key("End");
 assert.equal(nav.style.width,"400px","End stops at the width that fits");
 assert.equal(handle.getAttribute("aria-valuenow"),"400");
 await key("ArrowLeft");
 assert.equal(nav.style.width,"384px","the first ArrowLeft after End is visible");
 await key("Home");
 assert.equal(nav.style.width,`${RAIL_MIN_WIDTH}px`);
});

test("keys and drags step from the rendered rail width after the window is resized",async()=>{
 const { SessionPageRailFrame } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const dom=installDom(); cleanupStack.push(dom.cleanup);
 Object.defineProperty(dom.window,"innerWidth",{value:1920,configurable:true});
 // The rendered width is the stored style width, limited by the stylesheet cap once the window narrows.
 let cap=Infinity;
 dom.window.HTMLElement.prototype.getBoundingClientRect=function(this:HTMLElement){const width=Math.min(parseFloat(this.style.width)||224,cap);return {width,height:0,top:0,left:0,right:width,bottom:0,x:0,y:0,toJSON(){return {};}};};
 await act(async()=>{dom.root.render(createElement(SessionPageRailFrame,{rail:createElement("span",null,"pages"),children:createElement("ol",{className:"session-workspace"})}));});
 const nav=dom.container.querySelector<HTMLElement>(".session-page-rail")!;
 const handle=dom.container.querySelector<HTMLElement>('[role="separator"]')!;
 const fire=async(type:string,init:object)=>act(async()=>{handle.dispatchEvent(type==="keydown"?new dom.window.KeyboardEvent(type,{...init,bubbles:true}):new dom.window.MouseEvent(type,{...init,bubbles:true}));});
 await fire("keydown",{key:"End"});
 assert.equal(nav.style.width,"480px");
 assert.equal(handle.getAttribute("aria-valuenow"),"480");
 // The window narrows afterwards: the stylesheet cap now shows 400px while the stored width is still 480.
 Object.defineProperty(dom.window,"innerWidth",{value:1000,configurable:true});
 cap=400;
 await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("resize"));});
 assert.equal(handle.getAttribute("aria-valuenow"),"400","the reported width follows what the cap now shows, not the stored 480");
 await fire("pointerdown",{clientX:100}); await fire("pointermove",{clientX:80}); await fire("pointerup",{clientX:80});
 assert.equal(nav.style.width,"380px","the drag starts from the visible width, not the stale stored one");
 assert.equal(handle.getAttribute("aria-valuenow"),"380","the reported width is re-measured after each width change");
 await fire("keydown",{key:"ArrowRight"});
 assert.equal(nav.style.width,"396px","a key step starts from the visible width");
});

test("the unsized rail reports and steps from its rendered width after the window is resized",async()=>{
 const { SessionPageRailFrame } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
 const dom=installDom(); cleanupStack.push(dom.cleanup);
 Object.defineProperty(dom.window,"innerWidth",{value:1920,configurable:true});
 let rendered=200;
 dom.window.HTMLElement.prototype.getBoundingClientRect=function(){return {width:rendered,height:0,top:0,left:0,right:rendered,bottom:0,x:0,y:0,toJSON(){return {};}};};
 await act(async()=>{dom.root.render(createElement(SessionPageRailFrame,{rail:createElement("span",null,"pages"),children:createElement("ol",{className:"session-workspace"})}));});
 const nav=dom.container.querySelector<HTMLElement>(".session-page-rail")!;
 const handle=dom.container.querySelector<HTMLElement>('[role="separator"]')!;
 assert.equal(handle.getAttribute("aria-valuenow"),"200");
 rendered=160;
 await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("resize"));});
 assert.equal(handle.getAttribute("aria-valuenow"),"160","the reported width follows the resized default");
 await act(async()=>{handle.dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));});
 assert.equal(nav.style.width,"176px","the first key step starts from the width now on screen");
});

test("Hosts and Roles start expanded with accurate summaries and toggle compact choices",async()=>{
 const props={...base,roles:["analyst","reviewer"],filters:{...CLEAR_SESSION_FILTERS,hosts:["host-a"],roles:["reviewer",null]},open:true};
 const dom=await mount(props);
 const sections=[...dom.container.querySelectorAll<HTMLDetailsElement>('[data-filter-dimension="hosts"], [data-filter-dimension="roles"]')];
 assert.equal(sections.length,2,"Hosts and Roles each have a collapsible section");
 assert.ok(sections.every(section=>section.open),"both sections start expanded");
 assert.match(sections[0]!.querySelector("summary")!.textContent!,/Hosts\s+1 of 2/);
 assert.match(sections[1]!.querySelector("summary")!.textContent!,/Roles\s+2 of 3/);
 for (const section of sections) {
  assert.ok(section.querySelectorAll(".session-filter-choice").length>0,"choices use the compact choice grid");
  await click(section.querySelector("summary")!);
  assert.equal(section.open,false);
  await click(section.querySelector("summary")!);
  assert.equal(section.open,true);
 }
});

test("role choices select No role and Roles chip removes only that dimension",async()=>{
 const dom=await mount({roles:["analyst","reviewer"],filters:{...CLEAR_SESSION_FILTERS,hosts:["host-a"],roles:["reviewer"]},open:true});
 const roleSection=dom.container.querySelector<HTMLDetailsElement>('.session-filter-multi-select[data-filter-dimension="roles"]');
 assert.ok(roleSection,"Roles choices are available");
 const noRole=roleSection.querySelector<HTMLInputElement>('input[value=""]');
 assert.ok(noRole,"the no-role session choice is represented explicitly");
 assert.equal(noRole.checked,false);
 await click(noRole);
 await click(button(dom.container,"Apply filters"));
 assert.deepEqual(dom.commits.at(-1)?.roles,[null,"reviewer"]);
 const rolesChip=dom.container.querySelector<HTMLButtonElement>('.session-filter-chip[aria-label^="Remove Roles:"]');
 assert.ok(rolesChip,"a narrowed role selection is removable by dimension");
 await click(rolesChip);
 assert.equal(dom.commits.at(-1)?.roles,null);
 assert.deepEqual(dom.commits.at(-1)?.hosts,["host-a"],"removing Roles preserves the unrelated host restriction");
});

test("status controls render four named groups with category counts", async()=>{
 const html=renderComponent(await loadNavigator(),{...base,countsAvailable:true,statusCounts:{working:7,waiting:3,attention:2,stopped:4}});
 assert.match(html,/data-status-group="working"[^>]*aria-label="Working: 7 sessions"/);
 assert.match(html,/data-status-group="waiting"[^>]*aria-label="Waiting: 3 sessions"/);
 assert.match(html,/data-status-group="attention"[^>]*aria-label="Needs attention: 2 sessions"/);
 assert.match(html,/data-status-group="stopped"[^>]*aria-label="Stopped: 4 sessions"/);
});

test("default dimensions do not count as filters and narrowed hosts show their names", async()=>{
 const Navigator=await loadNavigator();
 const machines=["moss","cedar","mesa"];
 const defaults=renderComponent(Navigator,{...base,machines,filters:{...CLEAR_SESSION_FILTERS}});
 assert.doesNotMatch(defaults,/aria-label="Remove Hosts:/);
 const allSelected=renderComponent(Navigator,{...base,machines,filters:{...CLEAR_SESSION_FILTERS,hosts:machines}});
 assert.doesNotMatch(allSelected,/aria-label="Remove Hosts:/,"all selected hosts are not an active condition");
 const beforeLoad=renderComponent(Navigator,{...base,machines:[],filters:{...CLEAR_SESSION_FILTERS,hosts:["moss"]}});
 assert.doesNotMatch(beforeLoad,/aria-label="Remove Hosts:/,"an empty host inventory does not create a misleading chip");
 const narrowed=renderComponent(Navigator,{...base,machines,filters:{...CLEAR_SESSION_FILTERS,hosts:["moss","cedar"]}});
 assert.match(narrowed,/aria-label="Remove Hosts: moss, cedar"/);
 assert.match(narrowed,/Hosts: moss, cedar/,"narrowing remains visible as a host-group chip");
});

test("stale selected hosts remain visible as an active filter condition", async()=>{
 const html=renderComponent(await loadNavigator(),{...base,filters:{...CLEAR_SESSION_FILTERS,hosts:["host-a","stale-host"]}});
 assert.match(html,/aria-label="Remove Hosts: host-a, stale-host"/,
  "a stale selection remains represented while it still excludes a live host");
});

test("closed filters keep removable restrictions and excluded-host coverage inside the open panel", async()=>{
 const Navigator=await loadNavigator();
 const filters={...CLEAR_SESSION_FILTERS,hosts:["host-a"],harnesses:["codex"],repo:"agent-console"};
 const closedHtml=renderComponent(Navigator,{...base,filters});
 assert.match(closedHtml,/aria-label="Remove Hosts: host-a"/);
 assert.doesNotMatch(closedHtml,/class="session-filter-panel/);
 const html=renderComponent(Navigator,{...base,filters,open:true});
 assert.match(html,/Remove Hosts: host-a/);assert.match(html,/Remove Harness: Codex/);assert.match(html,/Remove Repository: agent-console/);
 assert.match(html,/1 host excluded by your filter/);assert.match(html,/Show all hosts/);assert.match(html,/Clear all/);assert.match(html,/class="session-filter-panel[^>]*role="dialog"/);
});
test("search bar renders each active filter as an individually removable chip",async()=>{
 const filters={...CLEAR_SESSION_FILTERS,hosts:["host-a"],harnesses:["codex"]};
 const closed=renderComponent(await loadNavigator(),{...base,filters});
 assert.match(closed,/class="session-filter-search-icon"/);
 assert.match(closed,/class="session-filter-search-chips"[^>]*aria-label="Active session filters"/);
 assert.match(closed,/aria-label="Remove Hosts: host-a"/);
 assert.match(closed,/aria-label="Remove Harness: Codex"/);
 assert.doesNotMatch(closed,/session-filter-compact-state/);
 const dom=await mount({filters});
 await click(dom.container.querySelector<HTMLButtonElement>('[aria-label="Remove Harness: Codex"]')!);
 assert.deepEqual(dom.commits.at(-1),{...filters,harnesses:null},"removing one chip preserves the other condition");
});
test("empty search bar has a placeholder and no condition chip",async()=>{
 const html=renderComponent(await loadNavigator(),base);
 assert.match(html,/Filter sessions/);
 assert.doesNotMatch(html,/All 2 hosts shown|class="session-filter-coverage"|session-filter-chip/);
 assert.doesNotMatch(html,/session-filter-chips|host excluded by your filter|Show all hosts|>Clear all</);
});
test("closed filters signal pending notices on the trigger",async()=>{
 const Navigator=await loadNavigator();
 for(const [props,noticeText] of [
  [{notice:"Host list is temporarily incomplete."},"Notice: Host list is temporarily incomplete."],
 ] as const){
  const html=renderComponent(Navigator,{...base,...props});
  assert.ok(html.includes(noticeText),noticeText);
  assert.match(html,/class="session-filter-notice-indicator" aria-hidden="true">!<\/span>/);
 }
});
const pickHarness = (dom: { container: ParentNode }, id: string) => act(async () => {
  (dom.container.querySelector(`[data-filter-dimension="harnesses"] input[value="${id}"]`) as HTMLInputElement).click();
});
test("opening the filter panel moves focus to its first enabled field",async()=>{
 const dom=await mount();await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
 const active=dom.window.document.activeElement;
 assert.equal(Boolean(active&&dom.container.querySelector(".session-filter-panel-fields")?.contains(active)),true,"focus enters the panel fields");
});
test("drafts wait for Apply filters; Escape discards and restores focus",async()=>{
 const dom=await mount();const trigger=dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!;await click(trigger);
 await pickHarness(dom,"codex");
 assert.equal(dom.commits.length,0);await click(button(dom.container,"Apply filters"));assert.deepEqual(dom.commits[0]?.harnesses, ["codex"]);
 await click(trigger);await act(async()=>{dom.container.querySelector('[role="dialog"]')!.dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:"Escape",bubbles:true}));});
 assert.equal(Boolean(dom.container.querySelector('[role="dialog"]')),false);assert.equal(dom.window.document.activeElement===trigger,true);
});
test("search bar opens and closes the existing filter panel by click or keyboard",async()=>{
 for (const options of [{}, {board:true,mobile:true}]) {
  const dom=await mount(options);const toggle=dom.container.querySelector<HTMLElement>(".session-filters-trigger")!;
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  assert.equal(Boolean(dom.container.querySelector('[role="dialog"]')),true);
  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
 }
});
test("empty space around the chips opens the same filter panel",async()=>{
 const dom=await mount();
 await click(dom.container.querySelector<HTMLElement>(".session-filter-searchbar")!);
 assert.equal(Boolean(dom.container.querySelector('[role="dialog"]')),true);
});
test("Clear all removes every dimension",async()=>{
 const birth="2030-01-01T00:00:00Z";
 const dom=await mount({open:true,filters:{hosts:["host-a"],harnesses:["codex"],repo:"repo",state:"closed",since:"7d"}});
 assert.match(dom.container.textContent??"",/Hosts: host-a/);await click(button(dom.container,"Clear all"));assert.deepEqual(dom.commits[0],CLEAR_SESSION_FILTERS);
});
test("a host chip resets only host coverage and a single host can be isolated",async()=>{
 const dom=await mount({filters:{...CLEAR_SESSION_FILTERS,harnesses:["codex"]}});await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 const second=dom.container.querySelector<HTMLInputElement>('input[value="host-b"]')!;await click(second);await click(button(dom.container,"Apply filters"));
 assert.deepEqual(dom.commits[0]?.hosts,["host-b"]);await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await click(dom.container.querySelector<HTMLElement>('[data-filter-chip="hosts"] .session-filter-chip-remove')!);assert.equal(dom.commits.at(-1)?.hosts,null);assert.deepEqual(dom.commits.at(-1)?.harnesses, ["codex"]);
});
test("applying after removing an active chip preserves the committed removal",async()=>{
 const dom=await mount({filters:{...CLEAR_SESSION_FILTERS,hosts:["host-a"],harnesses:["codex"]}});
 await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await click(button(dom.container,"Hosts: host-a ×"));
 assert.equal(dom.commits.at(-1)?.hosts,null);
 await click(button(dom.container,"Apply filters"));
 assert.equal(dom.commits.at(-1)?.hosts,null,"Apply must not restore the chip's stale host restriction");
 assert.deepEqual(dom.commits.at(-1)?.harnesses, ["codex"]);
});
test("removing an active chip preserves unrelated draft edits",async()=>{
 const dom=await mount({filters:{...CLEAR_SESSION_FILTERS,hosts:["host-a"]},harnesses:[{id:"codex",label:"Codex"},{id:"claude",label:"Claude"}]});
 await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await pickHarness(dom,"claude");
 await click(button(dom.container,"Hosts: host-a ×"));
 await click(button(dom.container,"Apply filters"));
 assert.equal(dom.commits.at(-1)?.hosts,null);
 assert.deepEqual(dom.commits.at(-1)?.harnesses, ["claude"],"chip reset must keep the unrelated harness draft");
});
test("status count changes preserve unrelated filter drafts",async()=>{
 const dom=await mount({harnesses:[{id:"codex",label:"Codex"},{id:"claude",label:"Claude"}],statusCounts:{working:2,waiting:0,attention:0,stopped:0}});
 await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await pickHarness(dom,"claude");
 await click(dom.container.querySelector<HTMLButtonElement>('[data-status-group="working"]')!);
 await click(button(dom.container,"Apply filters"));
 assert.deepEqual(dom.commits.at(-1)?.harnesses, ["claude"]);
 assert.equal(dom.commits.at(-1)?.statusGroup,"working");
});
test("mobile sheet traps Tab and desktop paging remains circular",async()=>{
 const dom=await mount({mobile:true});await click(dom.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!);
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
 const panel=dom.container.querySelector<HTMLElement>('[role="dialog"]')!;assert.equal(panel.getAttribute("aria-modal"),"true");
 const controls=[...panel.querySelectorAll<HTMLElement>("button,select,input")];const first=controls[0]!,last=controls.at(-1)!;
 await act(async()=>{last.focus();last.dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true}));});
 assert.equal(dom.window.document.activeElement===first,true);
 const pages:number[]=[];const Navigator=await loadNavigator();await act(async()=>dom.root.render(createElement(Navigator,{...base,page:2,onPageChange:next=>pages.push(next)})));
 await click(dom.container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!);assert.deepEqual(pages,[3]);
});

for (const mobile of [false, true]) {
 test(`${mobile ? "mobile" : "desktop"} facets show zeros and update drafts and refreshed records before Apply`, async()=>{
  const Navigator = await loadNavigator(), dom = installDom(); cleanupStack.push(dom.cleanup);
  const rows = [
   {machine:"host-a",session_id:"a",created_at:"2030-01-01T00:00:00Z",provider:"codex",role:"reviewer" as const},
   {machine:"host-b",session_id:"b",created_at:"2030-01-01T00:00:00Z",provider:"claude"},
  ];
  const props = {...base, mobile, open:true, records:rows, roles:["reviewer","tester"],
   harnesses:[{id:"codex",label:"Codex"},{id:"claude",label:"Claude"}],onChange(){assert.fail("draft changes must wait for Apply");}};
  // Workspace names come from a distribution's UI extension (#895); these are neutral.
  const { createUiExtensionRegistry, UiExtensionsProvider } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  const registry = createUiExtensionRegistry([{ id: "teams", displayDefaults: fixedDisplayDefaults({ workspaceLabels: { lead: "Lead", "team-b": "Team B", "team-a": "Team A" } }) }]);
  const view = (next: SessionListNavigatorProps) => createElement(UiExtensionsProvider, { registry }, createElement(Navigator, next));
  await act(async()=>{dom.root.render(view(props));});
  const labels = () => [...dom.container.querySelectorAll(".session-filter-choice")].map(el=>el.textContent?.trim());
  assert.match(dom.container.querySelector('[data-filter-dimension="harnesses"] summary')!.textContent!,/All harnesses \(2\)/);
  assertNoElement(dom.container,'select[aria-label="Scope"]',"no Scope field is offered");
  assert.deepEqual(labels(),["Unassigned (2)","host-a (1)","host-b (1)","No role (1)","reviewer (1)","tester (0)","Codex (1)","Claude (1)"]);
  await pickHarness(dom,"claude");
  assert.deepEqual(labels(),["Unassigned (1)","host-a (0)","host-b (1)","No role (1)","reviewer (0)","tester (0)","Codex (1)","Claude (1)"]);
  await act(async()=>{dom.root.render(view({...props,records:[...rows,{...rows[1]!,session_id:"new"}]}));});
  assert.equal((dom.container.querySelector('[data-filter-dimension="harnesses"] input[value="claude"]') as HTMLInputElement).checked,true,"refresh preserves the unsaved draft");
  assert.deepEqual(labels(),["Unassigned (2)","host-a (0)","host-b (2)","No role (2)","reviewer (0)","tester (0)","Codex (1)","Claude (2)"]);
 });
}

test("filters open immediately with placeholders until a usable snapshot replaces errors", async()=>{
 const Navigator=await loadNavigator(),dom=installDom();cleanupStack.push(dom.cleanup);
 const props={...base,open:true};
 await act(async()=>{dom.root.render(createElement(Navigator,props));});
 const harness=()=>dom.container.querySelector('[data-filter-dimension="harnesses"] summary')!.textContent;
 assert.match(harness()!,/All harnesses \(–\)/);
 await act(async()=>{dom.root.render(createElement(Navigator,{...props,records:[]}));});
 assert.match(harness()!,/All harnesses \(0\)/,"a successful empty snapshot is zero");
 await act(async()=>{dom.root.render(createElement(Navigator,{...props,records:undefined}));});
 assert.match(harness()!,/All harnesses \(–\)/,"error/reconnect never shows a stale count");
});

const facetSection = (container: ParentNode, dimension: string) => {
  const section = container.querySelector<HTMLDetailsElement>(`.session-filter-multi-select[data-filter-dimension="${dimension}"]`);
  assert.ok(section, `${dimension} section is available`);
  return section;
};

test("Hosts all state checks nothing, and the first pick isolates that host", async () => {
  const dom = await mount({ machines: ["host-a", "host-b", "host-c"], open: true });
  const section = facetSection(dom.container, "hosts");
  await click(section.querySelector("summary")!);
  const boxes = [...section.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(boxes.length, 3);
  assert.ok(boxes.every(box => !box.checked), "the all state renders no host as picked");
  assert.match(section.querySelector("summary")!.textContent!, /All hosts \(/);
  await click(boxes[1]!);
  await click(button(dom.container, "Apply filters"));
  assert.deepEqual(dom.commits.at(-1)?.hosts, ["host-b"]);
});

test("further host picks add, and removing the last host returns to all, never an empty filter", async () => {
  const dom = await mount({ machines: ["host-a", "host-b", "host-c"], filters: { ...CLEAR_SESSION_FILTERS, hosts: ["host-a"] }, open: true });
  const section = facetSection(dom.container, "hosts");
  await click(section.querySelector("summary")!);
  const box = (machine: string) => section.querySelector<HTMLInputElement>(`input[value="${machine}"]`)!;
  await click(box("host-c"));
  await click(button(dom.container, "Apply filters"));
  assert.deepEqual(dom.commits.at(-1)?.hosts, ["host-a", "host-c"]);
  await click(box("host-a"));
  await click(box("host-c"));
  await click(button(dom.container, "Apply filters"));
  assert.equal(dom.commits.at(-1)?.hosts, null, "removing the last host returns to all");
  assert.ok(dom.commits.every(commit => commit.hosts === null || commit.hosts.length > 0), "no commit carries an empty host selection");
});

test("the Hosts all control resets the group to all", async () => {
  const dom = await mount({ machines: ["host-a", "host-b"], filters: { ...CLEAR_SESSION_FILTERS, hosts: ["host-a"] }, open: true });
  const section = facetSection(dom.container, "hosts");
  await click(section.querySelector("summary")!);
  await click(button(section, "All hosts"));
  await click(button(dom.container, "Apply filters"));
  assert.equal(dom.commits.at(-1)?.hosts, null);
});

test("a narrowed host selection shows as a Hosts chip naming the value", async () => {
  const dom = await mount({ machines: ["host-a", "host-b"], filters: { ...CLEAR_SESSION_FILTERS, hosts: ["host-a"] }, open: true });
  assert.ok(dom.container.querySelector('.session-filter-chip[aria-label="Remove Hosts: host-a"]'), "the chip names the selected host");
});

test("the first role pick isolates that role and the all state checks no role", async () => {
  const dom = await mount({ roles: ["analyst", "reviewer"], open: true });
  const section = facetSection(dom.container, "roles");
  await click(section.querySelector("summary")!);
  const boxes = [...section.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.ok(boxes.every(box => !box.checked), "the all state renders no role as picked");
  await click(section.querySelector<HTMLInputElement>('input[value="analyst"]')!);
  await click(button(dom.container, "Apply filters"));
  assert.deepEqual(dom.commits.at(-1)?.roles, ["analyst"]);
});

test("Apply keeps a host restriction while the host inventory is still empty", async () => {
  const dom = await mount({ machines: [], filters: { ...CLEAR_SESSION_FILTERS, hosts: ["moss"] }, open: true });
  await pickHarness(dom, "codex");
  await click(button(dom.container, "Apply filters"));
  assert.deepEqual(dom.commits.at(-1)?.hosts, ["moss"], "an unloaded host inventory must not drop the host restriction");
  assert.deepEqual(dom.commits.at(-1)?.harnesses, ["codex"]);
});

test("title-area counts keep staged filter edits and return inside the inactive dashboard", async () => {
 const Navigator=await loadNavigator(),dom=installDom();cleanupStack.push(dom.cleanup);
 const target=dom.window.document.createElement("div");target.id="mac-titlebar-counts";dom.window.document.body.append(target);
 const commits:SessionFilters[]=[];
 function Host({active}:{active:boolean}) {
  const[filters,setFilters]=useState(CLEAR_SESSION_FILTERS);
  return createElement(Navigator,{...base,mobile:false,statusCountsTarget:active?target:null,filters,
   onChange(next:SessionFilters){commits.push(next);setFilters(next);}});
 }
 await act(async()=>dom.root.render(createElement(Host,{active:true})));
 assert.equal(target.querySelectorAll('.session-status-count').length,4);
 assertNoElement(dom.container,'.session-status-count');
 await click(dom.container.querySelector<HTMLButtonElement>('.session-filter-search-open')!);
 await pickHarness(dom,"codex");
 const working=target.querySelector<HTMLButtonElement>('[data-status-group="working"]')!;
 await act(async()=>working.dispatchEvent(new dom.window.Event("pointerdown",{bubbles:true})));
 await click(working);
 assert.ok(dom.container.querySelector('.session-filter-panel'),"portal pointerdown must not dismiss the panel");
 assert.equal(commits.at(-1)?.statusGroup,"working");assert.equal(commits.at(-1)?.harnesses,null,"only the status applies immediately");
 await click(button(dom.container,"Apply filters"));
 assert.deepEqual(commits.at(-1)?.harnesses, ["codex"]);assert.equal(commits.at(-1)?.statusGroup,"working");
 await act(async()=>dom.root.render(createElement(Host,{active:false})));
 assert.equal(target.querySelectorAll('.session-status-count').length,0,"inactive Dashboard leaves no interactive counts outside its inert subtree");
 assert.equal(dom.container.querySelectorAll('.session-status-count').length,4);
});

test("page activity keeps card status and precise timing for working, idle and offline sessions without a second control", async () => {
  const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
  const { SessionActivityPopover } = await ssr.loadModule<typeof import("../src/SessionActivityPopover.tsx")>("/src/SessionActivityPopover.tsx");
  const dom = installDom();
  cleanupStack.push(dom.cleanup);
  const originalNow = Date.now;
  const now = originalNow();
  Date.now = () => now;
  cleanupStack.push(() => { Date.now = originalNow; });
  const ticks: Array<() => void> = [];
  dom.window.setInterval = ((callback: () => void) => ticks.push(callback)) as typeof dom.window.setInterval;
  const started = (minutes: number) => new Date(Date.now() - minutes * 60000 - 10000).toISOString();
  const sessions = [1, 155, 1342].map((minutes, i) => {
    const entry = badgeEntry("codex", "Task " + i);
    const at = started(minutes);
    return { ...entry, session: { ...entry.session, machine: i === 2 ? "offline" : "online", status: "running",
      activity_observed_at: at, turn_state: { schema_version: "agent-session.turn-state.v1", revision: 1,
        phase: i ? "idle" : "working", phase_changed_at: at, current_turn: i ? undefined : { started_at: at }, source: { kind: "provider_hook", provider: "codex", confidence: "observed" } } } };
  });
  const activity = { reachableMachineNames: new Set(["online"]), clockActive: true, activityDeliveryByMachine: new Map() };
  for (const variant of ["menu", "rail"] as const) {
    await act(async () => dom.root.render(createElement("div", null,
      createElement(SessionPageIndex, { pages: [{page: 1, sessions}], variant, activity, currentPage: 1, machineColors: {}, onSelect() {} }),
      ...sessions.map(({ session }) => createElement(SessionActivityPopover, { session, focused: false, machineReachable: session.machine === "online" })))));
    const pills = [...dom.container.querySelectorAll(".session-page-index-session > .session-activity-trigger")];
    const cards = [...dom.container.querySelectorAll(".session-activity-root button")];
    assert.equal(pills.length, 3);
    assert.deepEqual(cards.map(card => card.textContent), ["1m", "2h35m", "22h22m"]);
    assert.deepEqual(pills.map(pill => pill.textContent), ["1m", "2h", "22h"]);
    for (const [i, pill] of pills.entries()) {
      assert.equal(pill.firstElementChild?.outerHTML, cards[i].firstElementChild?.outerHTML);
      const description = pill.getAttribute("title")!;
      assert.ok(description.startsWith(cards[i].getAttribute("title")!));
      assert.ok(description.includes(["1m", "2h 35m", "22h 22m"][i]));
      assert.equal(pill.getAttribute("aria-label"), description);
      assert.equal(pill.tagName, "SPAN");
      assert.equal(pill.hasAttribute("aria-haspopup"), false);
    }
    assert.match(pills[0].className, /card-state-working/);
    assert.match(pills[1].className, /card-state-waiting/);
    assert.match(pills[2].className, /card-state-unknown/);
  }
  assert.equal(ticks.length, 1, "cards and index share one interval");
  Date.now = () => now + 60000;
  await act(async () => ticks[0]());
  assert.equal(dom.container.querySelector(".session-page-index-session .session-activity-text")?.textContent, "2m");
  assert.equal(dom.container.querySelector(".session-activity-root .session-activity-text")?.textContent, "2m");
});
