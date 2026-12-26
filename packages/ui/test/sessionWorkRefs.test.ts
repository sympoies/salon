import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { createUiSsrHarness } from "./support/ssr.ts";

const ssr = createUiSsrHarness();
after(async () => ssr.close());
const ref = (number: number, provider = "github") => ({ provider, repository: "example/project", number });

test("work references follow the current session, deduplicate the title and limit issues", async () => {
  const { SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const render = (title: string, work?: { program: ReturnType<typeof ref> | null; issues: ReturnType<typeof ref>[]; inherited: boolean }) =>
    renderToStaticMarkup(createElement(SessionWorkRefs, { title, work }));
  assert.equal(render("Review"), "");
  assert.equal(render("Review", { program: null, issues: [], inherited: false }), "");
  const initial = render("Review", { program: ref(1), issues: [ref(2), ref(3, "other"), ref(4), ref(5)], inherited: false });
  assert.match(initial, /project#1/);
  assert.match(initial, /href="https:\/\/github.com\/example\/project\/issues\/2"/);
  assert.match(initial, /project#3/);
  assert.doesNotMatch(initial, /issues\/3/);
  assert.match(initial, /\+1/);
  assert.doesNotMatch(initial, /project#5/);
  const updated = render("Review project#2", { program: null, issues: [ref(2), ref(8)], inherited: false });
  assert.doesNotMatch(updated, /project#2/);
  assert.match(updated, /project#8/);
  assert.equal(render("Review", { program: null, issues: [], inherited: false }), "");
  assert.match(render("Review #20", { program: null, issues: [ref(2)], inherited: false }), /project#2/);
});


test("clicking a GitHub work reference opens it externally without selecting the card", async () => {
  const window = new Window({url:"http://localhost"});
  const saved = {window:globalThis.window,document:globalThis.document,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT};
  Object.assign(globalThis,{window,document:window.document,IS_REACT_ACT_ENVIRONMENT:true});
  const opened: string[] = [];
  window.open = ((url: string) => { opened.push(url); return null; }) as typeof window.open;
  const root = createRoot(window.document.body.appendChild(window.document.createElement("div")));
  let cardClicks = 0;
  try {
    const { SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
    await act(async () => root.render(createElement("div",{onClick:() => { cardClicks++; }},
      createElement(SessionWorkRefs,{work:{program:null,issues:[ref(2),ref(3,"other")],inherited:false}}))));
    const link = window.document.querySelector("a")!;
    const event = new window.MouseEvent("click",{bubbles:true,cancelable:true});
    await act(async () => { link.dispatchEvent(event); });
    assert.equal(event.defaultPrevented,true);
    assert.deepEqual(opened,["https://github.com/example/project/issues/2"]);
    assert.equal(cardClicks,0);
    assert.equal(window.document.querySelectorAll("a").length,1);
    assert.match(window.document.querySelector(".session-work-refs")!.textContent!,/project#3/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis,saved);
    window.close();
  }
});

type WorkFixture = { program: null; issues: { provider: string; repository: string; number: number }[]; inherited: boolean };

test("a repository-qualified or bare title reference links to its issue", async () => {
  const { workRefTitleNodes } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const titleHtml = (title: string, work: WorkFixture) => renderToStaticMarkup(createElement("span", null, workRefTitleNodes(title, work)));
  const qualified = titleHtml("fix example/project#7 now", { program: null, issues: [ref(7)], inherited: false });
  assert.match(qualified, /^<span>fix /);
  assert.match(qualified, /<a[^>]*href="https:\/\/github\.com\/example\/project\/issues\/7"[^>]*>example\/project#7<\/a>/);
  assert.match(qualified, / now<\/span>$/);
  const bare = titleHtml("Review #2", { program: null, issues: [ref(2)], inherited: false });
  assert.match(bare, /<a[^>]*href="https:\/\/github\.com\/example\/project\/issues\/2"[^>]*>#2<\/a>/);
  assert.equal(workRefTitleNodes("Review #20", { program: null, issues: [ref(2)], inherited: false }), null, "a longer number is not a match");
});

test("a title carrying two work references links both numbers and drops their chips", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [
    { provider: "github", repository: "example/agent-console", number: 1735 },
    { provider: "github", repository: "example/salon", number: 874 },
  ], inherited: false };
  const title = "agent-console#1735 + salon#874 needs review";
  const html = renderToStaticMarkup(createElement("span", null, workRefTitleNodes(title, work)));
  assert.match(html, /<a[^>]*href="https:\/\/github\.com\/example\/agent-console\/issues\/1735"[^>]*>#1735<\/a>/);
  assert.match(html, /<a[^>]*href="https:\/\/github\.com\/example\/salon\/issues\/874"[^>]*>#874<\/a>/);
  assert.equal(renderToStaticMarkup(createElement(SessionWorkRefs, { title, work })), "", "no duplicate chip for a linked title reference");
});

test("an ambiguous bare number keeps the chips instead of linking", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [
    { provider: "github", repository: "example/alpha", number: 2 },
    { provider: "github", repository: "example/beta", number: 2 },
  ], inherited: false };
  assert.equal(workRefTitleNodes("Review #2", work), null, "a number shared by several references is ambiguous");
  const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "Review #2", work }));
  assert.match(chips, /alpha#2/);
  assert.match(chips, /beta#2/);
});

test("unsafe repositories and GitLab references without a session directory stay plain text", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const gitlab: WorkFixture = { program: null, issues: [{ provider: "gitlab", repository: "example/project", number: 7 }], inherited: false };
  assert.equal(workRefTitleNodes("fix example/project#7 now", gitlab), null);
  const gitlabChips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "Review", work: gitlab }));
  assert.doesNotMatch(gitlabChips, /<a /);
  assert.match(gitlabChips, /project#7/);
  const isLink = (work: WorkFixture, cwd?: string) => {
    const session = { machine: "fixture", cwd };
    const title = workRefTitleNodes(`fix ${work.issues[0]!.repository}#7 now`, work, session);
    const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "Review", work, session }));
    return { title: title !== null, chip: /role="link"/.test(chips) };
  };
  assert.deepEqual(isLink(gitlab, "/synthetic/project"), { title: true, chip: true });
  assert.deepEqual(isLink(gitlab, " "), { title: false, chip: false }, "no directory to look the host up from");
  const unsafeGitlab: WorkFixture = { program: null, issues: [{ provider: "gitlab", repository: "example", number: 7 }], inherited: false };
  assert.deepEqual(isLink(unsafeGitlab, "/synthetic/project"), { title: false, chip: false });
  const nestedGithub: WorkFixture = { program: null, issues: [{ provider: "github", repository: "example/team/project", number: 7 }], inherited: false };
  assert.equal(workRefTitleNodes("fix example/team/project#7 now", nestedGithub), null);
  assert.doesNotMatch(renderToStaticMarkup(createElement(SessionWorkRefs, { title: "Review", work: nestedGithub })), /<a /);
});

test("a GitLab reference does not match the end of a longer nested path", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [{ provider: "gitlab", repository: "team/project", number: 7 }], inherited: false };
  const session = { machine: "fixture", cwd: "/synthetic/project" };
  const title = "example/team/project#7 triage";
  assert.equal(workRefTitleNodes(title, work, session), null, "the title names a repository in another group");
  assert.match(renderToStaticMarkup(createElement(SessionWorkRefs, { title, work, session })), /project#7/, "the unlinked reference keeps its chip");
  const unsafe: WorkFixture = { program: null, issues: [{ provider: "github", repository: "example", number: 7 }], inherited: false };
  assert.equal(workRefTitleNodes("fix example#7 now", unsafe), null);
  const unsafeChips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "Review", work: unsafe }));
  assert.doesNotMatch(unsafeChips, /<a /);
  assert.match(unsafeChips, /example#7/);
});

test("a bare number after a different repository name does not link", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [{ provider: "github", repository: "example/mine", number: 7 }], inherited: false };
  assert.equal(workRefTitleNodes("other-repo#7 triage", work), null, "a number glued to another repository is not this reference");
  assert.equal(workRefTitleNodes("port to C#7", work), null, "a non-repository word before the number is not this reference");
  assert.equal(workRefTitleNodes("see page#7", work), null, "a URL fragment is not this reference");
  const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "other-repo#7 triage", work }));
  assert.match(chips, /mine#7/, "the unlinked reference keeps its chip");
  const standalone = renderToStaticMarkup(createElement("span", null, workRefTitleNodes("see #7 for details", work)));
  assert.match(standalone, /<a[^>]*href="https:\/\/github\.com\/example\/mine\/issues\/7"[^>]*>#7<\/a>/, "a standalone bare number still links");
});

test("a qualified reference does not match inside a longer repository name", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [
    { provider: "github", repository: "xa/b", number: 7 },
    { provider: "github", repository: "a/b", number: 7 },
  ], inherited: false };
  const title = "xa/b#7 and a/b#7";
  const html = renderToStaticMarkup(createElement("span", null, workRefTitleNodes(title, work)));
  assert.match(html, /<a[^>]*href="https:\/\/github\.com\/xa\/b\/issues\/7"[^>]*>xa\/b#7<\/a>/);
  assert.match(html, /<a[^>]*href="https:\/\/github\.com\/a\/b\/issues\/7"[^>]*>a\/b#7<\/a>/);
  assert.equal(renderToStaticMarkup(createElement(SessionWorkRefs, { title, work })), "", "both references are linked, so neither chip is shown");
});

test("a qualified reference does not match a repository whose name ends with it", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [{ provider: "github", repository: "org/repo", number: 7 }], inherited: false };
  assert.equal(workRefTitleNodes("my-org/repo#7 triage", work), null, "a hyphenated owner ending in the repository is a different repository");
  assert.equal(workRefTitleNodes("x.org/repo#7 triage", work), null, "a dotted owner ending in the repository is a different repository");
  const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "my-org/repo#7 triage", work }));
  assert.match(chips, /repo#7/, "the unlinked reference keeps its chip");
});

test("a qualified reference with a longer number does not match a shorter reference", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work: WorkFixture = { program: null, issues: [ref(7)], inherited: false };
  assert.equal(workRefTitleNodes("example/project#70 done", work), null, "a longer number is not a match for the shorter reference");
  const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title: "example/project#70 done", work }));
  assert.match(chips, /project#7/, "the unlinked reference keeps its chip");
});

test("a program reference carried by the title is deduplicated from the chips", async () => {
  const { workRefTitleNodes, SessionWorkRefs } = await ssr.loadModule<typeof import("../src/SessionWorkRefs.tsx")>("/src/SessionWorkRefs.tsx");
  const work = { program: ref(5), issues: [] as ReturnType<typeof ref>[], inherited: false };
  const title = "Review #5";
  const titleHtml = renderToStaticMarkup(createElement("span", null, workRefTitleNodes(title, work)));
  assert.match(titleHtml, /<a[^>]*href="https:\/\/github\.com\/example\/project\/issues\/5"[^>]*>#5<\/a>/);
  const chips = renderToStaticMarkup(createElement(SessionWorkRefs, { title, work }));
  assert.doesNotMatch(chips, /project#5/, "the program chip is dropped when the title carries its number");
});
