import type { QueuedReply } from "../src/conversationOutbox.ts";
import type {PromptReceipt} from "@agent-console/shared/prompt-receipt";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { HistoryMessagesResponse, Session } from "../src/types.ts";
import { sessionKey } from "../src/layout.ts";
import type { ConversationReplyDrafts } from "../src/ConversationComposer.tsx";
import { assertNoElement } from "./support/domAssert.ts";
import { makeSession } from "./support/fixtures.ts";
import { closeReplyMenu, longPressReply, openReplyMenu, replyBubble, replyMenuItem, replyMenuItems } from "./support/replyMenu.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

type TestResult={ok:boolean;error?:string;outcomeUnknown?:boolean;queued?:boolean;refusalCode?:string;receipt?:PromptReceipt|null};
declare global {
  var __outboxSubmit: ((body:unknown)=>Promise<TestResult>)|undefined;
  var __outboxTranscript: {id:string;role:string;text:string;timestamp?:string}[]|undefined;
  var __outboxHistoryRead: (()=>Promise<HistoryMessagesResponse>)|undefined;
  var __outboxLookup: ((machine:string,id:string,requestId:string,incarnation:string)=>Promise<{ok:boolean;receipt?:PromptReceipt;error?:string}>)|undefined;
  var __outboxInput: ((machine:string,id:string,body:unknown)=>Promise<{ok:boolean;error?:string}>)|undefined;
  var __outboxSharedItems: unknown[]|undefined;
  var __outboxTransferAvailable: boolean|undefined;
}

const heldLocks = new Set<string>();
const browserLocks = {async request(name:string,_options:unknown,callback:(lock:object|null)=>unknown) {
  if(heldLocks.has(name))return callback(null);
  heldLocks.add(name);try{return await callback({name});}finally{heldLocks.delete(name);}
}};
const boundary: Plugin = {
  name: "outbox-api", enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.includes("/src/")) return;
    if (id === "./api.ts") return "\0outbox-api";
    if (id === "./SpeechComposer.tsx") return "\0outbox-speech";
    if (id === "./resourceEvents.ts") return "\0outbox-resources";
  },
  load(id) {
    if (id === "\0outbox-api") return `export * from "/src/api.ts?outbox-original";
      export const submitSessionPrompt=async(_machine,id,body)=>{
        const result=await globalThis.__outboxSubmit(body);
        if(!body.request_id)return result;
        const outcome=result.ok?'submitted':result.outcomeUnknown?'unknown':'refused';
        return {...result,receipt:result.receipt===null?undefined:result.receipt??{request_id:body.request_id,session_id:id,session_incarnation:body.expected_session_incarnation,outcome,code:outcome==='submitted'?null:outcome==='unknown'?'structured-prompt-outcome-unknown':result.refusalCode??'provider-refused'}};
      };
      let sharedItems=[];
      globalThis.__outboxSharedItems=sharedItems;
      export const readSharedOutbox=async()=>({revision:sharedItems.length,items:sharedItems,compose_holds:[]});
      export const readQueueStatus=async()=>({blockers:[],retirements:[]});
      export const retireQueueAttempt=async()=>{};
      export const releaseQueueBlocker=async()=>{};
      export const transferSharedOutbox=async()=>{if(!globalThis.__outboxTransferAvailable)throw new Error("Unavailable");};
      export const admitSharedOutbox=async(target,id,text)=>{
        await globalThis.__outboxSubmit({text,expected_session_incarnation:target.incarnation,request_id:id});
        const item={id,text,session_incarnation:target.incarnation,state:'queued',revision:1,created_at:Date.now(),updated_at:Date.now(),request_id:null,receipt:null,edit_hold:null,error_code:null};
        sharedItems.push(item);return item;
      };
      export const lookupSessionPromptReceipt=(...args)=>globalThis.__outboxLookup(...args);
      export const sendSessionInput=(...args)=>globalThis.__outboxInput(...args);
      export const listHistorySessions=async machine=>({ok:true,truncated:false,latestMessagePaging:true,
        sessions:["codex","claude"].map(provider=>({id:"history-"+provider,machine,provider,
          provider_session_id:"fixture-thread",title:"Outbox work",cwd:"/workspace",created_at:"2030-01-01T00:00:00Z",updated_at:"2030-01-01T00:00:00Z",resumable:true}))});
      export const listHistoryMessages=async()=>globalThis.__outboxHistoryRead?globalThis.__outboxHistoryRead():({ok:true,messages:globalThis.__outboxTranscript??[]});`;
    if (id === "\0outbox-resources") return 'export const RESOURCE_RECONCILE_MS=30000;export const resourceEvents={subscribe(_key,_change,health){health(false);return()=>{};}};';
    if (id === "\0outbox-speech") return 'export function SpeechComposer(){return null;}';
  },
};
async function mount(factory = new IDBFactory()) {
  const window = new Window({url:"http://localhost"});
  const globals = {window, navigator:window.navigator, document:window.document, HTMLElement:window.HTMLElement, indexedDB:factory, IS_REACT_ACT_ENVIRONMENT:true};
  const saved = new Map(Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for (const [key,value] of Object.entries(globals)) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
  Object.defineProperty(window,"indexedDB",{value:factory,configurable:true});
  Object.defineProperty(window.navigator,"locks",{value:browserLocks,configurable:true});
  const container=window.document.createElement("div");window.document.body.append(container);
  const root=createRoot(container),ssr=createUiSsrHarness([boundary]);
  const {ConversationComposer}=await ssr.loadModule<typeof import("../src/ConversationComposer.tsx")>("/src/ConversationComposer.tsx");
  const {LiveConversationPanel}=await ssr.loadModule<typeof import("../src/LiveConversationPanel.tsx")>("/src/LiveConversationPanel.tsx");
  const {OutgoingReplies}=await ssr.loadModule<typeof import("../src/OutgoingReplies.tsx")>("/src/OutgoingReplies.tsx");
  // #969: replies are bubbles at the end of the conversation; this transcript feeds them.
  let transcript:{id:string;role:"user"|"assistant";text:string;timestamp?:string}[]=[];
  const requests:unknown[]=[];
  const drafts: ConversationReplyDrafts = new Map();
  const queueModule = await ssr.loadModule<typeof import("../src/conversationOutbox.ts")>("/src/conversationOutbox.ts");
  let latestSession: Session;
  let submit: (() => Promise<typeof response>) | undefined;
  let response:TestResult={ok:true};
  const lookups:unknown[]=[];
  let lookup:typeof globalThis.__outboxLookup;
  globalThis.__outboxLookup=async(machine,id,requestId,incarnation)=>{lookups.push({machine,id,requestId,incarnation});return lookup?lookup(machine,id,requestId,incarnation):{ok:true,receipt:{request_id:requestId,session_id:id,session_incarnation:incarnation,outcome:"unknown",code:"structured-prompt-outcome-unknown"}};};
  globalThis.__outboxSubmit=async body=>{requests.push(body);return submit ? submit() : response;};
  // #995: keys sent to the terminal input.
  const inputs:unknown[]=[];
  globalThis.__outboxInput=async(machine,id,body)=>{inputs.push({machine,id,body});return {ok:true};};
  const editor=()=>container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
  const button=(label:string)=>[...container.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.getAttribute('aria-label')===label||node.textContent===label);
  // #1002 review F1: the tile and the full panel can show one session's replies at once.
  let replyViews=1;
  // #921: the Dashboard's Recover, as the conversation panes pass it.
  let recovery:{onRecover():void;pending:boolean}|undefined;
  // #921: the view's switch to the terminal, where it has one.
  let onTerminal:(()=>void)|undefined;
  let messagesReady=false;
  let hidden=false;
  // #959: the models the Dashboard's sessions report, where a Dashboard is mounted.
  let suggestions:((session:Session,failedModel:string)=>readonly string[])|undefined;
  const {ModelSuggestionsContext}=await ssr.loadModule<typeof import("../src/modelSwitch.ts")>("/src/modelSwitch.ts");
  const {sharedOutboxClient,sharedOutboxTarget}=await ssr.loadModule<typeof import("../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const render=async(phase:string,revision=1,overrides:Partial<Session>={},background=false,reachable=true)=>{
    globalThis.__outboxTransferAvailable = reachable;
    // Codex keeps the idle-gated queue the #908 tests cover; #943 tests pass Claude.
    const session=makeSession({machine:"fixture",id:"outbox",agent:"codex",provider_resume:{provider:"codex",session_id:"fixture-thread"},session_incarnation:"inc-1",
      turn_state:{schema_version:"agent-session.turn-state.v1",phase,revision,phase_changed_at:`2030-01-01T00:00:0${revision}Z`,source:{kind:"provider_hook",provider:"codex",confidence:"authoritative"},...(phase==="working"?{current_turn:{started_at:"2030-01-01T00:00:00Z"}}:{})} as never,...overrides});
    latestSession=session;
    function Background(){queueModule.useConversationOutboxDelivery([session],new Set(reachable?["fixture"]:[]), async () => {});return null;}
    await act(async()=>root.render(createElement(Fragment,null,...Array.from({length:replyViews},(_,view)=>createElement(OutgoingReplies,{key:`replies-${view}`,session,messages:transcript})),
      background ? createElement(Background) : createElement(ModelSuggestionsContext.Provider,{value:suggestions??(()=>[])},createElement(ConversationComposer,{session,machineReachable:reachable,replyDrafts:drafts,messages:transcript,messagesReady,recovery,onTerminal,hidden,onBusyChange(){},onVoiceOpenChange(){}})))));
    await settle();
  };
  async function settle(){await act(async()=>{for(let i=0;i<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));});}
  // #969: the live panel, whose transcript can prove a reply delivered.
  const renderLivePanel=async()=>{
    await act(async()=>root.render(createElement(LiveConversationPanel,{session:latestSession,machineReachable:true,replyDrafts:drafts,docked:true,onClose(){}})));
    await settle();
  };
  const renderLiveView=async(view:"panel"|"phone"|"tile")=>{
    if(view==="panel")return renderLivePanel();
    if(view==="phone"){
      const {PhoneConversationPane}=await ssr.loadModule<typeof import("../src/PhoneConversationPane.tsx")>("/src/PhoneConversationPane.tsx");
      await act(async()=>root.render(createElement(PhoneConversationPane,{session:latestSession,machineReachable:true,replyDrafts:drafts,swipeEnabled:false,onSwipe(){},refreshRef:{current:null}})));
    }else{
      const {SessionConversationPane}=await ssr.loadModule<typeof import("../src/SessionConversationPane.tsx")>("/src/SessionConversationPane.tsx");
      await act(async()=>root.render(createElement(SessionConversationPane,{session:latestSession,machineReachable:true,replyDrafts:drafts})));
    }
    await settle();
  };
  const refreshLiveHistory=async()=>{
    await act(async()=>window.dispatchEvent(new window.Event("focus")));
    await settle();
  };
  return {factory,container,requests,lookups,inputs,editor,button,drafts,render,renderLivePanel,renderLiveView,refreshLiveHistory,settle,queueModule,
    lookup(value:typeof lookup){lookup=value;},session:()=>latestSession,
    replyViews(count:number){replyViews=count;},
    recovery(value:typeof recovery){recovery=value;},
    terminal(value:typeof onTerminal){onTerminal=value;},
    hidden(value:boolean){hidden=value;},
    suggestions(value:typeof suggestions){suggestions=value;},
    // The server reports a new state for the reply at `index`.
    async sharedState(index:number,state:string){(globalThis.__outboxSharedItems![index] as {state:string}).state=state;
      await act(async()=>sharedOutboxClient().sync(sharedOutboxTarget(latestSession)));await settle();},
    submit(value:typeof submit){submit=value;},
    response(value:typeof response){response=value;},
    async write(text:string){const node=editor(),key=Object.keys(node).find(key=>key.startsWith("__reactProps$"))!;await act(async()=>(node as unknown as Record<string,{onChange(e:{target:{value:string}}):void}>)[key]!.onChange({target:{value:text}}));},
    async click(label:string){const node=button(label);assert.equal(Boolean(node),true,`${label} action exists`);await act(async()=>{node!.click();});await settle();},
    // Replies still pending: waiting, sent without proof, or refused. A delivered
    // bubble only waits for its transcript turn (#969).
    queued(){return [...container.querySelectorAll('[aria-label="Your replies"] > article:not([data-status="delivered"])')].map(row=>row.textContent).join("\n");},
    status(text:string){return [...container.querySelectorAll<HTMLElement>('[aria-label="Your replies"] > article')].find(row=>row.textContent?.includes(text))?.dataset.status;},
    async transcript(value:typeof transcript){transcript=value;messagesReady=true;await render(latestSession.turn_state ? (latestSession.turn_state as {phase:string}).phase : "idle",(latestSession.turn_state as {revision:number}).revision,latestSession);},
    async close(){await act(async()=>root.unmount());await ssr.close();delete globalThis.__outboxSubmit;delete globalThis.__outboxLookup;delete globalThis.__outboxInput;delete globalThis.__outboxHistoryRead;delete globalThis.__outboxTransferAvailable;for(const[key,value]of saved)value?Object.defineProperty(globalThis,key,value):Reflect.deleteProperty(globalThis,key);await window.happyDOM.close();},
  };
}

// #953: a controllable clock for the hand-off grace window. Long timers
// (1 s and more) are held until advance(); short ones run as usual.
function graceClock(start=1_800_000_000_000){
  const realNow=Date.now,realTimeout=globalThis.setTimeout;let now=start;const due:{at:number;run:()=>void}[]=[];
  Date.now=()=>now;
  globalThis.setTimeout=((run:()=>void,delay=0,...args:unknown[])=>{
    if(delay<1000)return realTimeout(run,delay,...args);
    due.push({at:now+delay,run});return 0;
  }) as unknown as typeof setTimeout;
  return {
    async advance(ms:number,settle:()=>Promise<void>){
      now+=ms;
      for(const timer of due.splice(0)){if(timer.at<=now)await act(async()=>{timer.run();});else due.push(timer);}
      await settle();
    },
    restore(){Date.now=realNow;globalThis.setTimeout=realTimeout;},
  };
}
// #943: boundary-time prompts (mailbox reminders, chat relays) start the next
// turn before a remote client can use an idle moment, so a Claude reply that
// only waits for idle can stay queued forever.
type PromptBody={text:string;request_id:string;require_idle?:boolean};
const claude={agent:"claude",provider_resume:{provider:"claude",session_id:"fixture-thread"}} as Partial<Session>;

// #969 A: the transcript proves delivery. A reply already handed to the session
// counts as delivered when its exact text is a later user turn, so an uncertain
// row clears on its own and stops holding back the next reply. Never resends.
const userTurn=(id:string,text:string,at:number)=>({id,role:"user" as const,text,timestamp:new Date(at).toISOString()});

// #995 (maintainer decision A): a reply is never merged into an owner draft in
// the terminal input. The daemon refuses a direct reply before dispatch
// (nils-cli#2622), and the bubble shows the draft state.
const draftRefusal={ok:false,refusalCode:"composer-not-empty",error:"The queued reply was refused (composer-not-empty)."};

// #1004: Claude Code shows an uploaded image path as "[Image #N]" in the user
// turn, so a delivered screenshot reply never matched its transcript, turned
// Not confirmed, and Retry sent it again.
const imageReply="'/sessions/fixture/attachments/20261018-234300-shot one.png'\nwhat is on this screen";

test("#1004 image paths in a reply match [Image #N] in the proving turn",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"unknown" as const,attemptedAt:at});
    const proven=(text:string,turn:string)=>transcriptProof([reply("r",text)],[userTurn("t",turn,at+1000)]).has("r");
    assert.equal(proven(imageReply,"[Image #1] what is on this screen"),true,"path and text");
    assert.equal(proven(imageReply,imageReply),true,"a literal path still proves it");
    // #1005 review F1: an image-only reply has no text to tie it to a turn, so
    // only a turn naming its source proves it.
    assert.equal(proven("'/a/shot.png'\n","[Image #3]"),false,"an image-only reply needs its source");
    assert.equal(proven("'/a/shot.png'\n","[Image #3] [Image: source: /a/shot.png]"),true,"an image-only reply with its source");
    assert.equal(proven("'/a/one.png'\n'/a/two.jpg'\nboth","[Image #1][Image #2] both"),true,"two images");
    // A non-queued Claude turn also names the image's source path.
    assert.equal(proven(imageReply,"[Image #494] [Image: source: /sessions/fixture/attachments/20261018-234300-shot one.png] what is on this screen"),true,"with its source");
    assert.equal(proven(imageReply,"[Image #7] [Image: source: /a/other.png] what is on this screen"),false,"a different image's source");
    assert.equal(proven("'/a/one.png'\n'/a/two.jpg'\nboth","[Image #1] [Image: source: /a/two.jpg] [Image #2] [Image: source: /a/one.png] both"),false,"images in another order");
    assert.equal(proven("'/a/one.png'\n'/a/two.jpg'\nboth","[Image #1] [Image: source: /a/one.png] [Image #2] [Image: source: /a/two.jpg] both"),true,"images in order");
    assert.equal(proven(imageReply,"[Image #1] something else"),false,"other text proves nothing");
    assert.equal(proven(imageReply,"[Image #1]"),false,"the text part is missing");
    assert.equal(proven("what is on this screen","[Image #1] what is on this screen"),false,"an image the reply did not carry");
  }finally{await h.close();}
});
test("#54 image-bearing turns confirm only a unique matching attachment reply",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"delivered" as const,attemptedAt:at});
    const imageTurn={...userTurn("image-turn","[Image #1]",at+1000),images:[{id:"synthetic-image"}]};
    const path=reply("image","'/attachments/example.png'\n");
    const proof=transcriptProof([path],[imageTurn]);
    assert.deepEqual([...proof.keys()],["image"],"image metadata confirms a path-only reply");
    assert.deepEqual([...transcriptProof([reply("caption",path.text+"Describe this")],
      [{...imageTurn,text:"[Image #1] Describe this"}]).keys()],["caption"],"caption and image");
    assert.equal(transcriptProof([reply("other","a different reply")],[imageTurn]).size,0,"unrelated image cannot clear text");
    assert.equal(transcriptProof([reply("other",path.text+"Different caption")],
      [{...imageTurn,text:"[Image #1] Describe this"}]).size,0,"unrelated caption cannot clear an attachment reply");
    assert.equal(transcriptProof([path],[{...imageTurn,timestamp:new Date(at-1).toISOString()}]).size,0,"earlier turn");
    assert.equal(transcriptProof([path,reply("other","'/attachments/other.png'")],[imageTurn]).size,0,"ambiguous attachments");
    assert.equal(transcriptProof([path,reply("duplicate",path.text)],[imageTurn]).size,0,"identical pending attachments are ambiguous");
    assert.equal(transcriptProof([path],[{...imageTurn,images:[]}]).size,0,"a label alone is not image evidence");
    assert.equal(transcriptProof([path],[{...imageTurn,images:[...imageTurn.images,...imageTurn.images]}]).size,0,"image count must match");
    assert.equal(transcriptProof([path],[{...imageTurn,text:"[Image #1] [Image: source: /attachments/other.png]"}]).size,0,"a different named source");
    const codex={...imageTurn,text:""};
    assert.deepEqual([...transcriptProof([path],[codex]).keys()],["image"],"Codex omits image paths from text");
    assert.deepEqual([...transcriptProof([reply("caption",path.text+"Describe this")],
      [{...codex,text:"Describe this"}]).keys()],["caption"],"Codex preserves the caption");
    assert.equal(transcriptProof([reply("other",path.text+"Different caption")],
      [{...codex,text:"Describe this"}]).size,0,"Codex unrelated caption");
    const later=reply("later-text","Next reply");
    assert.deepEqual([...transcriptProof([path,later],[imageTurn,userTurn("later-turn",later.text,at+2000)]).keys()],
      ["image","later-text"],"image echo clears before later confirmed text");
    assert.equal(transcriptProof([reply("later",path.text)],[imageTurn],[...proof.values()]).size,0,"the turn is spent");
  }finally{await h.close();}
});
// #1005 review F1: of two pending screenshot replies, the turn naming one
// source proves only that one.
test("#1004 a turn naming one image's source proves only that reply",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"unknown" as const,attemptedAt:at});
    const proof=transcriptProof([reply("x","'/a/x.png' describe"),reply("y","'/a/y.png' describe")],
      [userTurn("t","[Image #1] [Image: source: /a/y.png] describe",at+1000)]);
    assert.deepEqual([...proof.keys()],["y"]);
  }finally{await h.close();}
});
// #1005 review F1 (generation 2): a source-less "[Image #N]" cannot tell two
// pending replies with different images and the same text apart, so it proves
// neither; one pending reply stays provable by its own text.
test("#1004 a source-less image turn proves no reply when several different images share its text",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"unknown" as const,attemptedAt:at});
    const turn=[userTurn("t","[Image #7] describe",at+1000)];
    assert.deepEqual([...transcriptProof([reply("a","'/a/not-delivered.png' describe"),reply("b","'/a/other.png' describe")],turn).keys()],[],"two candidates");
    assert.deepEqual([...transcriptProof([reply("a","'/a/one.png' describe"),reply("b","'/a/two.png' describe"),reply("c","'/a/three.png' describe")],turn).keys()],[],"three candidates");
    assert.deepEqual([...transcriptProof([reply("a","'/a/only.png' describe")],turn).keys()],["a"],"a single candidate stays provable");
    assert.deepEqual([...transcriptProof([reply("a","'/a/not-delivered.png' describe"),reply("b","'/a/other.png' describe")],
      [userTurn("t","[Image #7] [Image: source: /a/other.png] describe",at+1000)]).keys()],["b"],"a named source still decides");
  }finally{await h.close();}
});
// #1005 review F2: a proven part is stored as the transcript text it used, so
// the turn can grow with the next reply, and the same turn cannot prove a
// second identical image reply.
test("#1004 a proven image reply spends the transcript text it matched",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"unknown" as const,attemptedAt:at});
    const first=transcriptProof([reply("first","'/a/first.png' old caption")],[userTurn("t","[Image #1] old caption",at+1000)]);
    assert.equal(first.size,1);
    const spent=[...first.values()];
    const grown=transcriptProof([reply("next","next message")],[userTurn("t","[Image #1] old captionnext message",at+1000)],spent);
    assert.equal(grown.has("next"),true,"the spent part covers its placeholder");
    const again=transcriptProof([reply("dup","'/a/first.png' old caption")],[userTurn("t","[Image #1] old caption",at+1000)],spent);
    assert.equal(again.has("dup"),false,"one turn proves one image reply");
  }finally{await h.close();}
});

// #973 review: an unproven uncertain reply never vanishes silently, never
// blocks the next reply, and always has an exit, also for rows stored by an
// earlier build without attemptedAt.
const laterTurn=(revision:number,startOffset:number,completeOffset:number)=>({...claude,turn_state:{schema_version:"agent-session.turn-state.v1",phase:"idle",revision,
  phase_changed_at:new Date(Date.now()+completeOffset).toISOString(),source:{kind:"provider_hook",provider:"claude",confidence:"authoritative"},
  last_turn:{started_at:new Date(Date.now()+startOffset).toISOString(),completed_at:new Date(Date.now()+completeOffset).toISOString(),outcome:"completed"}} as never});

test("#288 mailbox reminders joined with a queued reply prove only recognized forms",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply={id:"r",text:"queued reply",requestId:"r",incarnation:"inc-1",state:"unknown" as const,attemptedAt:at};
    const proven=(nudge:string)=>transcriptProof([reply],[userTurn("t",nudge+reply.text,at+1000)]).has("r");
    for(const nudge of ["Mailbox: 1 unread; agent-session message inbox","Mailbox: 256 unread; agent-session message inbox","Mailbox: 2030-01-01T09:00:00Z; agent-session message inbox"])
      assert.equal(proven(nudge),true,nudge);
    for(const nudge of ["Mailbox: 3 unread","Mailbox: many unread; agent-session message inbox","Mailbox: 3 unread; something else","Mailbox: 3 unread extra; agent-session message inbox","Mailbox: 3 unread; agent-session message inbox extra"])
      assert.equal(proven(nudge),false,nudge);
  }finally{await h.close();}
});
test("an untimed historical text is not proven by an older identical turn", async () => {
  const h = await mount();
  try {
    const at = Date.now();
    const item = { id: "timeless", requestId: "timeless", text: "yes", incarnation: "inc-1", state: "unknown" as const,
      attemptedAt: at, legacyUntimed: true };
    assert.equal(h.queueModule.transcriptProof([item], [userTurn("yesterday", "yes", at - 86_400_000)]).has(item.id), false);
    assert.equal(h.queueModule.transcriptProof([item], [userTurn("now", "yes", at + 1000)]).has(item.id), true);
  } finally { await h.close(); }
});

// #921: a failed turn shows why in the conversation, with a one-tap resend.
const failedTurn=(revision:number,lastTurn:Record<string,unknown>={},extra:Partial<Session>={})=>({...extra,turn_state:{schema_version:"agent-session.turn-state.v1",phase:"idle",revision,
  phase_changed_at:`2030-01-01T00:00:0${revision}Z`,source:{kind:"provider_hook",provider:"codex",confidence:"authoritative"},
  last_turn:{completed_at:`2030-01-01T00:00:0${revision}Z`,outcome:"failed",...lastTurn}} as never});
const autoResume=(state:string)=>({auto_resume:{schema_version:"agent-session.auto-resume.v1",supported:true,enabled:true,state,scheduled_at:"2030-01-01T01:00:00Z"} as never});
const stuckCard=(h:Awaited<ReturnType<typeof mount>>)=>h.container.querySelector(".conversation-stuck")?.textContent??"";

test("#921 a turn that failed at model capacity offers Resend, which sends the last message once",async()=>{
  const h=await mount();try{
    await h.render("idle",1,failedTurn(1,{provider_failure_kind:"provider_capacity"},claude));
    await h.transcript([{id:"u1",role:"user",text:"earlier"},{id:"a1",role:"assistant",text:"done"},{id:"u2",role:"user",text:"build the report"}]);
    assert.match(stuckCard(h),/model was at capacity/i,"the card names the cause");
    await h.click("Resend");
    assert.equal(h.requests.length,1);
    const body=h.requests[0] as PromptBody&{expected_session_incarnation:string};
    assert.equal(body.text,"build the report");assert.equal(body.expected_session_incarnation,"inc-1");
    assert.equal(body.require_idle,undefined,"sent like a direct reply");
    assert.ok(!h.button("Resend"),"no second resend while the first is tracked");
    await h.render("idle",1,failedTurn(1,{provider_failure_kind:"provider_capacity"},claude));assert.equal(h.requests.length,1);
  }finally{await h.close();}
});

for (const [name, text, expected] of [
  ["single wrapper", '<pasted_content id="paste">\nRun the build\n</pasted_content id="paste">', "Run the build"],
  ["typed text plus wrapper", 'Review: <pasted_content id="paste">\npasted text\n</pasted_content id="paste">', "Review: pasted text"],
  ["unmatched wrapper", '<pasted_content id="paste">Run the build', '<pasted_content id="paste">Run the build'],
  ["mismatched wrapper", '<pasted_content id="paste">Run the build</pasted_content id="other">', '<pasted_content id="paste">Run the build</pasted_content id="other">'],
]) test(`#351 failed-turn Resend preserves the displayed text: ${name}`, async () => {
  const h = await mount(); try {
    await h.render("idle", 1, failedTurn(1, {}, claude));
    await h.transcript([{id:"u1", role:"user", text}]);
    await h.click("Resend");
    assert.equal(h.requests.length, 1);
    assert.equal((h.requests[0] as PromptBody).text, expected);
  } finally { await h.close(); }
});

test("#921 after a partial answer the card offers Continue instead of a resend",async()=>{
  const h=await mount();try{
    await h.render("idle",1,failedTurn(1,{},claude));
    await h.transcript([{id:"u1",role:"user",text:"build the report"},{id:"a1",role:"assistant",text:"Starting on the report"}]);
    assert.match(stuckCard(h),/last turn failed/i);assert.ok(!h.button("Resend"));
    await h.click("Continue");
    assert.equal((h.requests[0] as PromptBody).text,"Continue");
  }finally{await h.close();}
});

test("#921 while auto-resume is pending, capacity offers Resend now and other failures wait for it",async()=>{
  const h=await mount();try{
    await h.render("idle",1,failedTurn(1,{provider_failure_kind:"provider_capacity"},autoResume("scheduled")));
    await h.transcript([{id:"u1",role:"user",text:"build the report"}]);
    assert.match(stuckCard(h),/auto-resume will retry/i);assert.ok(h.button("Resend now"),"resend now is offered");
    await h.render("idle",2,failedTurn(2,{},autoResume("scheduled")));
    assert.match(stuckCard(h),/auto-resume will continue/i);
    assert.ok(!h.button("Resend now"));assert.ok(!h.button("Resend"));assert.equal(h.requests.length,0);
  }finally{await h.close();}
});

test("#921 no resend for a sign-in failure or an image message, and no card after a completed turn",async()=>{
  const h=await mount();try{
    await h.render("idle",1,failedTurn(1,{provider_failure_kind:"authentication"}));
    await h.transcript([{id:"u1",role:"user",text:"build the report"}]);
    assert.match(stuckCard(h),/sign in/i);assert.ok(!h.button("Resend"));
    await h.render("idle",2,failedTurn(2,{provider_failure_kind:"provider_capacity"}));
    await h.transcript([{id:"u1",role:"user",text:"[Image #1] what is this?"}]);
    assert.match(stuckCard(h),/model was at capacity/i);assert.ok(!h.button("Resend"),"an image is not resent as its placeholder");
    await h.render("idle",3,failedTurn(3,{outcome:"completed"}));
    assert.equal(stuckCard(h),"");
    await h.render("idle",4,failedTurn(4,{provider_failure_kind:"provider_capacity"}));
    await h.transcript([{id:"u1",role:"user",text:"build the report",timestamp:"2030-01-01T00:00:03Z"},{id:"u2",role:"user",text:"try again",timestamp:"2030-01-01T00:00:05Z"}]);
    assert.equal(stuckCard(h),"","a message sent after the failure hides the card");
    await h.render("working",4);assert.equal(stuckCard(h),"");
  }finally{await h.close();}
});

test("#921 no card during an active turn or a terminal question, no action over a draft, and armed waits like scheduled",async()=>{
  const h=await mount();try{
    const failed={completed_at:"2030-01-01T00:00:01Z",outcome:"failed",provider_failure_kind:"provider_capacity"};
    const turn=(phase:string,revision:number,current:Record<string,unknown>)=>({turn_state:{schema_version:"agent-session.turn-state.v1",phase,revision,
      phase_changed_at:`2030-01-01T00:00:0${revision}Z`,source:{kind:"provider_hook",provider:"codex",confidence:"authoritative"},
      last_turn:failed,current_turn:{started_at:`2030-01-01T00:00:0${revision}Z`,...current}} as never});
    await h.render("working",2,turn("working",2,{}));
    await h.transcript([{id:"u1",role:"user",text:"build the report"}]);
    assert.equal(stuckCard(h),"","a working turn shows no stuck card");assert.ok(!h.button("Resend"));
    await h.render("needs_input",3,turn("needs_input",3,{attention:{kind:"approval",requested_at:"2030-01-01T00:00:03Z",pending_count:1,certainty:"exact"}}));
    assert.equal(stuckCard(h),"","a terminal question shows no stuck card");assert.ok(!h.button("Resend"));
    await h.render("idle",4,failedTurn(4,{provider_failure_kind:"provider_capacity"}));
    assert.ok(h.button("Resend"),"the idle failed turn offers Resend");
    await h.write("my own next message");
    assert.match(stuckCard(h),/model was at capacity/i);assert.ok(!h.button("Resend"),"no resend while the input holds a draft");
    await h.write("");
    await h.render("idle",5,failedTurn(5,{},autoResume("armed")));
    assert.match(stuckCard(h),/auto-resume will continue/i);assert.ok(!h.button("Resend"),"armed auto-resume waits like scheduled");
    assert.equal(h.requests.length,0);
  }finally{await h.close();}
});

// #959: the provider no longer serves the session's model, so Continue alone fails again.
const modelError="There's an issue with the selected model (example-model). It may not exist or you may not have access to it. Run /model to pick a different model.";
const modelDialog=()=>window.document.querySelector<HTMLElement>(".model-switch");
const dialogButton=(label:string)=>[...modelDialog()!.querySelectorAll<HTMLButtonElement>("button")].find(node=>node.textContent===label)!;
const typeModel=async(value:string)=>{const node=modelDialog()!.querySelector("input")!,key=Object.keys(node).find(key=>key.startsWith("__reactProps$"))!;
  await act(async()=>(node as unknown as Record<string,{onChange(e:{target:{value:string}}):void}>)[key]!.onChange({target:{value}}));};
const failOnModel=async(h:Awaited<ReturnType<typeof mount>>)=>{
  await h.render("idle",1,failedTurn(1,{},claude));
  await h.transcript([{id:"u1",role:"user",text:"build the report"},{id:"a1",role:"assistant",text:modelError}]);
};

test("#959 only the selected-model error of a Claude session offers Switch model beside Continue",async()=>{
  const h=await mount();try{
    await failOnModel(h);
    assert.match(stuckCard(h),/selected model is unavailable/i);assert.ok(h.button("Switch model"));assert.ok(h.button("Continue"));
    await h.render("idle",2,failedTurn(2,{provider_failure_kind:"provider_capacity"},claude));
    assert.match(stuckCard(h),/model was at capacity/i);assert.ok(!h.button("Switch model"),"a capacity failure is unchanged");
    await h.render("idle",3,failedTurn(3));
    assert.ok(h.button("Continue"));assert.ok(!h.button("Switch model"),"Codex has no such error");
    await h.render("idle",4,failedTurn(4,{},claude));
    await h.transcript([{id:"u1",role:"user",text:"build the report"},{id:"a1",role:"assistant",text:"Starting on the report"}]);
    assert.equal(stuckCard(h),"The last turn failed.Continue","a generic failure is unchanged");
  }finally{await h.close();}
});

test("#959 Switch model sends one /model command, keeps the draft, and then offers Continue again",async()=>{
  const h=await mount();try{
    await failOnModel(h);
    await h.click("Switch model");
    assert.match(modelDialog()!.textContent!,/example-model is unavailable/);
    assert.equal(dialogButton("Switch").disabled,true,"no name yet");
    await typeModel("two names");assert.equal(dialogButton("Switch").disabled,true);
    await act(async()=>dialogButton("Cancel").click());
    assertNoElement(window.document,".model-switch","Cancel closes the picker");assert.equal(h.requests.length,0,"opening, typing and cancelling send nothing");
    await h.write("my own next message");
    await h.click("Switch model");await typeModel("org/other-model");
    const submit=dialogButton("Switch");await act(async()=>{submit.click();submit.click();});await h.settle();
    assertNoElement(window.document,".model-switch","Switch closes the picker");
    assert.deepEqual(h.requests.map(body=>(body as PromptBody).text),["/model org/other-model"]);
    assert.equal((h.requests[0] as {expected_session_incarnation:string}).expected_session_incarnation,"inc-1");
    assert.equal(h.editor().value,"my own next message");
    await h.write("");
    assert.ok(!h.button("Continue"),"Continue waits while the switch is queued");assert.ok(!h.button("Switch model"));
    await h.sharedState(0,"command_dispatched");
    assert.ok(h.button("Continue"));assert.ok(h.button("Switch model"));
    await h.sharedState(0,"unknown");
    assert.ok(h.button("Switch model"),"an unconfirmed switch can be tried again");
    assert.equal(h.requests.length,1,"nothing continues on its own");
    await h.click("Continue");
    assert.deepEqual(h.requests.map(body=>(body as PromptBody).text),["/model org/other-model","Continue"]);
    await h.sharedState(1,"unknown");
    assert.ok(!h.button("Continue"),"an unconfirmed reply still holds Continue back");assert.ok(!h.button("Switch model"));
  }finally{await h.close();}
});

test("#959 a restarted session or a hidden composer closes the model picker without sending",async()=>{
  const h=await mount();try{
    await failOnModel(h);
    await h.click("Switch model");await typeModel("other-model");
    await h.render("idle",1,failedTurn(1,{},{...claude,session_incarnation:"inc-2"}));
    assertNoElement(window.document,".model-switch","the picker belonged to the earlier launch");
    await h.click("Switch model");
    h.hidden(true);await h.render("idle",1,failedTurn(1,{},{...claude,session_incarnation:"inc-2"}));
    assertNoElement(window.document,".model-switch","a hidden composer has no picker");
    h.hidden(false);await h.render("idle",1,failedTurn(1,{},{...claude,session_incarnation:"inc-2"}));
    assertNoElement(window.document,".model-switch","showing the composer again does not reopen it");
    assert.equal(h.requests.length,0);
  }finally{await h.close();}
});

test("#959 choosing a suggested model fills the name, and only Switch sends it",async()=>{
  const h=await mount();try{
    h.suggestions((session,failed)=>[`${session.id}-model`,`not-${failed}`]);
    await failOnModel(h);
    await h.click("Switch model");
    assert.match(modelDialog()!.textContent!,/Models reported by sessions on this machine/);
    await act(async()=>dialogButton("outbox-model").click());
    assert.equal(modelDialog()!.querySelector("input")!.value,"outbox-model");assert.equal(h.requests.length,0);
    await act(async()=>dialogButton("Switch").click());await h.settle();
    assert.equal((h.requests[0] as PromptBody).text,"/model outbox-model");
  }finally{await h.close();}
});

test("#921 a stopped session offers Recover in the conversation, through the Dashboard's resume",async()=>{
  const h=await mount();try{
    let recovered=0;
    h.recovery({onRecover(){recovered++;},pending:false});
    const stopped={status:"stopped",resumable:true} as Partial<Session>;
    await h.render("idle",1,stopped);
    assert.match(stuckCard(h),/this session stopped/i);
    assert.ok(!/return to the terminal/i.test(h.container.textContent??""),"the card replaces the terminal hint");
    await h.click("Recover");assert.equal(recovered,1);assert.equal(h.requests.length,0,"Recover sends no prompt");
    h.recovery({onRecover(){recovered++;},pending:true});await h.render("idle",1,stopped);
    assert.equal(h.button("Recover")?.getAttribute("aria-busy"),"true","the Dashboard's pending resume shows on the button");
  }finally{await h.close();}
});

test("#921 no Recover card for a running, non-resumable, failed-startup or unreachable session, or without the Dashboard's resume",async()=>{
  const h=await mount();try{
    h.recovery({onRecover(){},pending:false});
    await h.render("idle",1,{status:"stopped",resumable:false} as Partial<Session>);
    assert.equal(stuckCard(h),"","not resumable: the terminal hint stays");assert.ok(!h.button("Recover"));
    await h.render("idle",2,{status:"stopped",resumable:true,startup:{schema_version:"agent-session.startup.v1",state:"failed",stage:"proxy",started_at:"2030-01-01T00:00:00Z",
      failure_code:"proxy-start-failed",message:"failed",occurred_at:"2030-01-01T00:00:01Z",retry_safe:true}} as Partial<Session>);
    assert.equal(stuckCard(h),"","a failed startup keeps its own Retry in the session view");
    await h.render("idle",3,{status:"stopped",resumable:true} as Partial<Session>,false,false);
    assert.equal(stuckCard(h),"","an unreachable machine cannot recover");
    await h.render("idle",4,{status:"running"} as Partial<Session>);
    assert.ok(!h.button("Recover"));
    h.recovery(undefined);await h.render("idle",5,{status:"stopped",resumable:true} as Partial<Session>);
    assert.equal(stuckCard(h),"","without the Dashboard's resume there is nothing to offer");
  }finally{await h.close();}
});

// #921: a turn that keeps working with no sign of activity may be stuck.
const MINUTE=60_000;
const workingSince=(revision:number,at:number)=>({turn_state:{schema_version:"agent-session.turn-state.v1",phase:"working",revision,
  phase_changed_at:new Date(at).toISOString(),source:{kind:"provider_hook",provider:"codex",confidence:"authoritative"},
  current_turn:{started_at:new Date(at).toISOString()}} as never});

test("#921 a turn working with no activity for 15 min shows Possibly stuck with how long, and sends nothing",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start));
    await h.transcript([{id:"u1",role:"user",text:"build the report",timestamp:new Date(start-5*MINUTE).toISOString()}]);
    assert.equal(stuckCard(h),"","a turn that just started is not stuck");
    await clock.advance(14*MINUTE,h.settle);
    await h.render("working",1,workingSince(1,start));
    assert.equal(stuckCard(h),"","14 minutes without activity is not yet stuck, even on a fresh render");
    await clock.advance(1*MINUTE,h.settle);
    assert.match(stuckCard(h),/^Possibly stuck: no activity for 15 min\./);
    await clock.advance(3*MINUTE,h.settle);
    assert.match(stuckCard(h),/no activity for 18 min/,"the card keeps counting");
    assert.match(stuckCard(h),/Check the terminal/,"without a terminal switch the card points to the terminal");
    assert.ok(!h.button("Open terminal"));
    assert.equal(h.requests.length,0,"nothing is sent or interrupted");
  }finally{await h.close();clock.restore();}
});

test("#921 new activity clears Possibly stuck: a turn state revision, a newer message, or the turn ending",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start));
    await clock.advance(16*MINUTE,h.settle);
    assert.match(stuckCard(h),/Possibly stuck/);
    await h.render("working",2,workingSince(2,start));
    assert.equal(stuckCard(h),"","a new turn state revision is activity, even with an old phase time");
    await clock.advance(16*MINUTE,h.settle);
    assert.match(stuckCard(h),/Possibly stuck/);
    await h.transcript([{id:"a1",role:"assistant",text:"still going",timestamp:new Date(Date.now()).toISOString()}]);
    assert.equal(stuckCard(h),"","a newer transcript message is activity");
    await clock.advance(16*MINUTE,h.settle);
    assert.match(stuckCard(h),/Possibly stuck/);
    await h.render("idle",3);
    assert.ok(!/Possibly stuck/.test(stuckCard(h)),"an idle session is not silent");
    const starting=workingSince(4,start) as {turn_state:Record<string,unknown>};
    await h.render("starting",4,{turn_state:{...starting.turn_state,phase:"starting"} as never});
    await clock.advance(16*MINUTE,h.settle);
    await h.render("starting",4,{turn_state:{...starting.turn_state,phase:"starting"} as never});
    assert.equal(stuckCard(h),"","only a working turn can be silent");
  }finally{await h.close();clock.restore();}
});

test("#169 a notice row is not activity: it does not reset the quiet duration of a working turn",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start));
    await clock.advance(16*MINUTE,h.settle);
    assert.match(stuckCard(h),/Possibly stuck/);
    const notice="<!-- agent-notice:v1 kind=mailbox source=fixture id=sample-1 -->\n\nSynthetic update";
    await h.transcript([{id:"n1",role:"notice",text:notice,timestamp:new Date(Date.now()).toISOString()}] as never);
    assert.match(stuckCard(h),/Possibly stuck/,"a newer notice row leaves the silent turn silent");
    await h.transcript([{id:"n1",role:"notice",text:notice,timestamp:new Date(Date.now()).toISOString()},
      {id:"a1",role:"assistant",text:"progress",timestamp:new Date(Date.now()).toISOString()}] as never);
    assert.equal(stuckCard(h),"","an assistant message after the notice is still activity");
  }finally{await h.close();clock.restore();}
});

test("#921 a page opened on a long-silent turn shows Possibly stuck at once",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start-40*MINUTE));
    await h.transcript([{id:"u1",role:"user",text:"build the report",timestamp:new Date(start-41*MINUTE).toISOString()}]);
    assert.match(stuckCard(h),/no activity for 40 min/,"opening the page is not activity");
  }finally{await h.close();clock.restore();}
});

test("#921 Possibly stuck offers Open terminal through the view's switch",async()=>{
  const clock=graceClock();const h=await mount();try{
    let opened=0;
    h.terminal(()=>{opened++;});
    const start=Date.now();
    await h.render("working",1,workingSince(1,start));
    await clock.advance(15*MINUTE,h.settle);
    assert.ok(!/Check the terminal/.test(stuckCard(h)),"the button replaces the pointer");
    await h.click("Open terminal");
    assert.equal(opened,1);assert.equal(h.requests.length,0);
  }finally{await h.close();clock.restore();}
});

test("Possibly stuck names no terminal for a session without a terminal view",async()=>{
  const clock=graceClock();const h=await mount();try{
    h.terminal(()=>{});
    await h.render("working",1,{...workingSince(1,Date.now()),terminal_input:"read_only"});
    await clock.advance(15*MINUTE,h.settle);
    assert.match(stuckCard(h),/no activity for 15 min/);
    assert.doesNotMatch(stuckCard(h),/terminal/i);
  }finally{await h.close();clock.restore();}
});

for(const [name,overrides] of [["without a safe reply target",{session_incarnation:undefined}],["whose provider takes no replies",{agent:"other",provider_resume:undefined}]] as const){
  test(`a session ${name} points to the terminal only when it has a terminal view`,async()=>{
    const h=await mount();try{
      const status=()=>h.container.querySelector(".conversation-composer")?.textContent??"";
      await h.render("idle",1,overrides as unknown as Partial<Session>);
      assert.match(status(),/(safe reply target|for this provider)\. Use the terminal\./);
      await h.render("idle",1,{...overrides,terminal_input:"read_only"} as unknown as Partial<Session>);
      assert.match(status(),/safe reply target\.|for this provider\./);
      assert.doesNotMatch(status(),/terminal/i);
    }finally{await h.close();}
  });
}

for(const timestampKind of ["missing","older"] as const){
  test(`#921 review F1 a newly observed message with ${timestampKind} timestamp clears silence after hydration`,async()=>{
    const clock=graceClock();const h=await mount();try{
      const start=Date.now();
      await h.render("working",1,workingSince(1,start));
      const initial={id:"u1",role:"user" as const,text:"build the report",timestamp:new Date(start-5*MINUTE).toISOString()};
      await h.transcript([initial]);
      await clock.advance(16*MINUTE,h.settle);
      assert.match(stuckCard(h),/no activity for 16 min/);
      const answer={id:"a1",role:"assistant" as const,text:"still going",
        ...(timestampKind==="older"?{timestamp:new Date(start-1*MINUTE).toISOString()}:{})};
      await h.transcript([initial,answer]);
      assert.equal(stuckCard(h),"","receiving a new message is activity regardless of its timestamp");
      await clock.advance(15*MINUTE,h.settle);
      assert.match(stuckCard(h),/no activity for 15 min/,"silence is measured from receipt");
      await h.transcript([{...initial},{...answer}]);
      assert.match(stuckCard(h),/no activity for 15 min/,"polling identical messages is not activity");
    }finally{await h.close();clock.restore();}
  });
}

test("#921 review F1 initial history hydration is not activity, including an empty conversation",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start-40*MINUTE));
    await clock.advance(1*MINUTE,h.settle);
    await h.transcript([]);
    assert.match(stuckCard(h),/no activity for 41 min/,"an empty initial snapshot does not reset silence");
    await h.transcript([{id:"a1",role:"assistant",text:"first live message"}]);
    assert.equal(stuckCard(h),"","a first live message after the empty snapshot is activity");
  }finally{await h.close();clock.restore();}
});

test("#921 review F1 delayed untimestamped history hydration does not hide a silent turn",async()=>{
  const clock=graceClock();const h=await mount();try{
    const start=Date.now();
    await h.render("working",1,workingSince(1,start-40*MINUTE));
    await clock.advance(1*MINUTE,h.settle);
    await h.transcript([{id:"a1",role:"assistant",text:"old history without a timestamp"}]);
    assert.match(stuckCard(h),/no activity for 41 min/);
  }finally{await h.close();clock.restore();}
});

for(const view of ["panel","phone","tile"] as const){
  for(const initiallyEmpty of [false,true]){
    test(`#921 R3 ${view}: failed initial history then ${initiallyEmpty?"empty":"old"} successful retry remains hydration`,async()=>{
      const clock=graceClock();const h=await mount();let reads=0;
      let history:HistoryMessagesResponse["messages"]=initiallyEmpty?[]:[{id:"old-answer",role:"assistant",text:"Previously recorded progress."}];
      globalThis.__outboxHistoryRead=async()=>++reads===1
        ? {ok:false,messages:[],error:"Fixture history read failed"}:{ok:true,messages:history};
      const refresh=()=>view==="panel"?h.click("Refresh conversation"):h.refreshLiveHistory();
      try{
        const start=Date.now();await h.render("working",1,workingSince(1,start-40*MINUTE));
        await h.renderLiveView(view);
        assert.equal(reads,1);
        assert.match(h.container.textContent??"",/Fixture history read failed/);
        assert.match(stuckCard(h),/no activity for 40 min/);
        await refresh();
        assert.equal(reads,2,"retry succeeds through the real history reader");
        assert.ok(!h.container.textContent?.includes("Fixture history read failed"));
        if(!initiallyEmpty)assert.match(h.container.textContent??"",/Previously recorded progress/);
        assert.match(stuckCard(h),/no activity for 40 min/,"first successful retry is history hydration, not activity");
        history=[...history,{id:"new-answer",role:"assistant",text:"New live progress."}];
        await refresh();
        assert.match(h.container.textContent??"",/New live progress/);
        assert.equal(stuckCard(h),"","a genuinely new message after successful hydration still clears silence");
        assert.equal(h.requests.length,0);
      }finally{await h.close();clock.restore();}
    });
  }
}

// #1043: Claude records a typed prompt that carried a paste as the whole user
// turn wrapped in <pasted_content id="…">, framed by newlines (a de-identified
// shape from a normal Claude Code transcript). The wrapper is markup, not text.
const pasteWrapped=(text:string,id="a1b2")=>`\n\n<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">\n`;
test("#1043 a paste-wrapped transcript turn proves the reply it wraps",async()=>{
  const h=await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(id:string,text:string)=>({id,text,requestId:id,incarnation:"inc-1",state:"unknown" as const,attemptedAt:at});
    const proven=(text:string,turn:string)=>transcriptProof([reply("r",text)],[userTurn("t",turn,at+1000)]).has("r");
    assert.equal(proven("check   the build",pasteWrapped("check the build")),true,"the wrapped turn proves it");
    assert.equal(proven("two\nlines",pasteWrapped("two\nlines")),true,"a multi-line paste");
    assert.equal(proven("check the build",pasteWrapped("check the build","a1b2").replace(/(<\/pasted_content id=")a1b2/,"$1ffff")),false,"ids that differ are not one wrapper");
    assert.equal(proven("check the build",`typed first ${pasteWrapped("check the build")}`),false,"text outside the wrapper proves nothing");
    assert.equal(proven("check the build",pasteWrapped(pasteWrapped("check the build","c3d4"))),false,"only one outer wrapper is removed");
    assert.equal(proven("check the build",pasteWrapped("check the build and more")),false,"other text proves nothing");
  }finally{await h.close();}
});

// #110: input sent mid-turn is recorded by Claude Code as a queued_command
// attachment that the history reader returns as an ordinary user turn. Its
// timestamp comes from the provider host, so it can precede the sender's clock.
test("#110 a user turn stamped slightly before the recorded attempt still proves the reply", async () => {
  const h = await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(text:string)=>({id:"r",text,requestId:"r",incarnation:"inc-1",state:"delivered" as const,attemptedAt:at});
    const proven=(turnAt:number,text="queued reply")=>transcriptProof([reply(text)],[userTurn("t",pasteWrapped(text),turnAt)]).has("r");
    assert.equal(proven(at-150),true,"stamped just before the attempt");
    assert.equal(proven(at-h.queueModule.TRANSCRIPT_CLOCK_SKEW_MS),true,"within the skew allowance");
    assert.equal(proven(at-h.queueModule.TRANSCRIPT_CLOCK_SKEW_MS-1),false,"an older identical turn is a different message");
    assert.equal(proven(at-150,"line one\nline two\n\nline three"),true,"a multi-line paste");
  }finally{await h.close();}
});
test("#110 typed text and a paste in one reply are proven by the turn that holds both", async () => {
  const h = await mount();try{
    const {transcriptProof}=h.queueModule,at=Date.now();
    const reply=(text:string)=>({id:"r",text,requestId:"r",incarnation:"inc-1",state:"delivered" as const,attemptedAt:at});
    const proven=(text:string,turn:string)=>transcriptProof([reply(text)],[userTurn("t",turn,at+1000)]).has("r");
    const paste=`<pasted_content id="a1b2">\npasted one\npasted two\n</pasted_content id="a1b2">`;
    assert.equal(proven("please check\npasted one\npasted two",`please check\n${paste}`),true,"typed text before the paste");
    assert.equal(proven("pasted one\npasted two\nthanks",`${paste}\nthanks`),true,"typed text after the paste");
    assert.equal(proven("please check\npasted one\npasted two",`other words\n${paste}`),false,"other typed text proves nothing");
    assert.equal(proven("please check\npasted one\npasted two",`please check\n${paste.replace(/(<\/pasted_content id=")a1b2/,"$1ffff")}`),false,"ids that differ are not one wrapper");
  }finally{await h.close();}
});

async function seedLegacyEchoes(h: Awaited<ReturnType<typeof mount>>, items: readonly QueuedReply[]) {
  const outbox = h.queueModule.conversationOutbox();
  await act(async () => (outbox as unknown as {
    change(session: Session, edit: (queue: { items: QueuedReply[] }) => void): Promise<void>;
  }).change(h.session(), queue => { queue.items.push(...items); }));
  await h.settle();
}

test("#86 stored legacy image echoes reconcile on load and history refresh without sends", async () => {
  const factory = new IDBFactory(); let h = await mount(factory);
  const at = Date.now() - 2 * 86_400_000;
  const states = ["queued", "dispatching", "unknown", "delivered"] as const;
  const rows = states.map((state, index) => ({ id: state, requestId: state, state,
    text: `'/attachments/example-${index}.png'`, incarnation: "older-incarnation",
    // A missing queuedAt explains the absent timestamp in older clients.
    ...(state === "queued" ? { queuedAt: at } : { attemptedAt: at + 2000 }) }));
  const history = rows.map((row, index) => ({ ...userTurn(`image-${index}`, `[Image #${index + 1}] [Image: source: /attachments/example-${index}.png]`, at + 3000 + index),
    images: [{ id: `synthetic-${index}` }] }));
  try {
    await h.render("idle"); await seedLegacyEchoes(h, rows);
    await h.close(); h = await mount(factory);
    // A single source-less label is unambiguous when only its candidate is old enough.
    globalThis.__outboxTranscript = [{ ...history[0]!, text: "[Image #1]", timestamp: new Date(at + 1000).toISOString() }];
    await h.render("idle"); await h.renderLivePanel();
    assert.equal(h.queueModule.conversationOutbox().items(h.session()).some(row => row.id === "queued"), false,
      "persisted queued image echo is reconciled on initial history load");
    globalThis.__outboxTranscript = history;
    await h.refreshLiveHistory();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), [], "history refresh clears stored attempted echoes too");
    assert.equal(h.requests.length, 0);
    globalThis.__outboxTranscript = [...history, { ...userTurn("late-image", "[Image #5] [Image: source: /attachments/late.png]", at + 5000), images: [{ id: "late-image" }] }];
    await h.refreshLiveHistory();
    // Storage can finish loading after history, with no further history change.
    await seedLegacyEchoes(h, [{ ...rows[0]!, id: "late-storage", requestId: "late-storage", text: "'/attachments/late.png'" }]);
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), [], "storage changes reconcile against already loaded history");
    await h.close(); h = await mount(factory); await h.render("idle");
    assert.equal(h.queueModule.conversationOutbox().items(h.session()).some(row => row.id === "queued"), false, "reconciliation persists across reload");
  } finally { delete globalThis.__outboxTranscript; await h.close(); }
});

test("#110 a fresh unproven echo is dismissed from its context menu with zero sends", async () => {
  const factory = new IDBFactory(); let h = await mount(factory);
  try {
    await h.render("idle");
    await seedLegacyEchoes(h, [
      { id: "stuck", requestId: "stuck", text: "stuck echo", incarnation: "older-incarnation", state: "unknown", attemptedAt: Date.now() },
      { id: "keep", requestId: "keep", text: "unsent echo", incarnation: "older-incarnation", state: "queued", queuedAt: Date.now() },
    ]);
    assert.equal(h.container.querySelectorAll('button[aria-label="Dismiss reply"]').length, 0, "no standing button");
    await openReplyMenu(h.container, "unsent echo");
    assert.equal(Boolean(replyMenuItem("Dismiss reply")), false, "an unsent reply has no dismiss action");
    await closeReplyMenu(h.container);
    await openReplyMenu(h.container, "stuck echo");
    assert.equal(replyMenuItem("Dismiss reply")?.textContent, "Dismiss reply");
    const sharedBefore = globalThis.__outboxSharedItems?.slice();
    await act(async () => replyMenuItem("Dismiss reply")!.click()); await h.settle();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()).map(row => row.id), ["keep"]);
    assert.equal(replyMenuItems().length, 0, "the menu closes");
    assert.deepEqual(globalThis.__outboxSharedItems, sharedBefore);
    assert.equal(h.requests.length, 0); assert.equal(h.inputs.length, 0);
    await h.close(); h = await mount(factory); await h.render("idle");
    assert.equal(h.status("stuck echo"), undefined, "dismissal persists");
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("#110 the menu opens from the keyboard and a touch long press, and closes without dismissing", async () => {
  const h = await mount();
  try {
    await h.render("idle");
    await seedLegacyEchoes(h, [{ id: "stuck", requestId: "stuck", text: "stuck echo", incarnation: "older-incarnation", state: "delivered", attemptedAt: Date.now() }]);
    assert.equal(replyBubble(h.container, "stuck echo").getAttribute("tabindex"), "0", "the bubble is reachable by keyboard");
    await longPressReply(h.container, "stuck echo", 250);
    assert.equal(replyMenuItems().length, 0, "a short touch is not a long press");
    await openReplyMenu(h.container, "stuck echo", "keyboard");
    assert.equal(replyMenuItem("Dismiss reply")?.textContent, "Dismiss reply");
    await act(async () => { document.dispatchEvent(new (document.defaultView as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    assert.equal(replyMenuItems().length, 0, "Escape closes the menu");
    assert.equal(h.queueModule.conversationOutbox().items(h.session()).length, 1, "closing dismisses nothing");
    await longPressReply(h.container, "stuck echo", 700);
    assert.equal(replyMenuItem("Dismiss reply")?.textContent, "Dismiss reply", "a long touch opens it");
    await act(async () => replyMenuItem("Dismiss reply")!.click()); await h.settle();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), []);
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("#86 untimed legacy image echoes reconcile older labelled image turns in stored order", async () => {
  const factory = new IDBFactory(); let h = await mount(factory);
  try {
    await h.render("idle");
    await seedLegacyEchoes(h, ["first", "second"].map(id => ({ id, requestId: id, text: `'/attachments/${id}.png'`,
      incarnation: "older-incarnation", state: "queued" as const })));
    await h.close(); h = await mount(factory);
    globalThis.__outboxTranscript = [{ ...userTurn("older-image-1", "[Image #1]", Date.now() - 2 * 86_400_000), images: [{ id: "first-image" }] }];
    await h.render("idle"); await h.renderLivePanel();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()).map(row => row.id), ["second"],
      "one older image turn clears only the first untimed image echo");
    globalThis.__outboxTranscript = [...globalThis.__outboxTranscript, { ...userTurn("older-image-2", "[Image #2]", Date.now() - 86_400_000), images: [{ id: "second-image" }] }];
    await h.refreshLiveHistory();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), []);
    assert.equal(h.requests.length, 0);
  } finally { delete globalThis.__outboxTranscript; await h.close(); }
});

test("#86 an unmatched untimed legacy echo is dismissible without sending", async () => {
  const h = await mount();
  try {
    await h.render("idle");
    await seedLegacyEchoes(h, [{ id: "untimed-image", requestId: "untimed-image", text: "'/attachments/unmatched-legacy.png'",
      incarnation: "older-incarnation", state: "unknown" }]);
    await openReplyMenu(h.container, "unmatched-legacy");
    await act(async () => replyMenuItem("Dismiss reply")!.click()); await h.settle();
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), []);
    assert.equal(h.requests.length, 0); assert.equal(h.inputs.length, 0);
  } finally { await h.close(); }
});

test("#86 Retry of a timed refused image keeps its new intention past already-loaded history", async () => {
  const h = await mount();
  try {
    await h.render("idle", 1, {}, false, false);
    const outbox = h.queueModule.conversationOutbox();
    const text = "'/attachments/timed-retry.png'", old = Date.now() - 2 * 86_400_000;
    await seedLegacyEchoes(h, [{ id: "timed-refusal", requestId: "old-attempt", text, incarnation: h.session().session_incarnation!,
      state: "refused", queuedAt: old, attemptedAt: old }]);
    const history = [{ ...userTurn("before-retry", "[Image #1]", old + 1000), images: [{ id: "timed-retry-image" }] }];
    await h.transcript(history);
    await h.render("idle", 1, {}, false, false);
    assert.equal(outbox.items(h.session())[0]?.state, "refused", "a definite refusal is not proven by history");
    await h.click("Retry reply");
    const retried = outbox.items(h.session())[0];
    assert.equal(retried?.state, "transferring", "the new shared admission survives older matching history");
    assert.equal(retried!.transferRequestId, null, "the edge will allocate a fresh attempt");
    assert.equal(h.requests.length, 0, "dispatch remains unavailable during this actual Retry action");
  } finally { await h.close(); }
});

test("an older-incarnation definite refusal can still be discarded without sending", async () => {
  const h = await mount();
  try {
    await h.render("idle");
    await seedLegacyEchoes(h, [{ id: "old-refused", requestId: "old-request", text: "Old refusal", incarnation: "older-incarnation",
      state: "refused", attemptedAt: Date.now() }]);
    await h.click("Discard refused reply");
    assert.deepEqual(h.queueModule.conversationOutbox().items(h.session()), []);
    assert.equal(h.requests.length, 0); assert.equal(h.inputs.length, 0);
  } finally { await h.close(); }
});

test("a missing old receipt stays lookup-only across reload", async () => {
  const factory = new IDBFactory(); let h = await mount(factory);
  try {
    h.lookup(async () => ({ ok: false, error: "Unavailable" }));
    await h.render("idle");
    await seedLegacyEchoes(h, [{ id: "old-unknown", requestId: "original-request", text: "Unconfirmed reply", incarnation: "older-incarnation",
      state: "unknown", attemptedAt: Date.now() }]);
    await act(async () => { await h.queueModule.conversationOutbox().reconcile(h.session(), true); }); await h.settle();
    assert.equal(h.queueModule.conversationOutbox().items(h.session())[0]?.state, "unknown");
    assert.ok(h.lookups.every(value => (value as { requestId: string }).requestId === "original-request"));
    assert.equal(h.requests.length, 0);
    await h.close(); h = await mount(factory); h.lookup(async () => ({ ok: false, error: "Unavailable" })); await h.render("idle");
    assert.equal(h.queueModule.conversationOutbox().items(h.session())[0]?.state, "unknown");
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("one transcript turn cannot prove two identical replies", async () => {
  const h = await mount();
  try {
    const now = Date.now();
    const items = ["first", "second"].map(id => ({ id, requestId: id, text: "Same reply", incarnation: "inc-1", state: "unknown" as const, attemptedAt: now }));
    const proof = h.queueModule.transcriptProof(items, [userTurn("one", "Same reply", now + 1000)]);
    assert.equal(proof.size, 1); assert.equal(proof.has("first"), true); assert.equal(proof.has("second"), false);
  } finally { await h.close(); }
});

test("a delivered legacy echo expires after a later completed turn without sending", async () => {
  const h = await mount();
  try {
    const old = Date.now() - 60_000, started = Date.now() - 10_000, completed = Date.now() - 5_000;
    await h.render("idle");
    await h.render("idle", 2, { turn_state: { ...h.session().turn_state!, phase: "idle", revision: 2,
      last_turn: { started_at: new Date(started).toISOString(), completed_at: new Date(completed).toISOString(), outcome: "completed" } } as Session["turn_state"] });
    await seedLegacyEchoes(h, [{ id: "delivered", requestId: "original", text: "Old reply", incarnation: "older-incarnation", state: "delivered", attemptedAt: old }]);
    await act(async () => { await h.queueModule.conversationOutbox().expire(h.session()); }); await h.settle();
    assert.equal(h.queueModule.conversationOutbox().items(h.session()).length, 0);
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("merged transcript parts are spent once and do not prove unrelated short replies", async () => {
  const h = await mount();
  try {
    const now = Date.now(), reply = (id: string, text: string) => ({ id, requestId: id, text, incarnation: "inc-1", state: "unknown" as const, attemptedAt: now });
    const items = [reply("first", "Use the smaller fixture"), reply("second", "Add the test")];
    const message = userTurn("merged", "Use the smaller fixtureAdd the test", now + 1000);
    const proof = h.queueModule.transcriptProof(items, [message]);
    assert.deepEqual([...proof.keys()], ["first", "second"]);
    const repeated = h.queueModule.transcriptProof([reply("third", "Add the test")], [message], [...proof.values()]);
    assert.equal(repeated.size, 0, "a spent transcript part cannot prove another reply after reload");
    assert.equal(h.queueModule.transcriptProof([reply("short", "yes")], [userTurn("other", "yesterday was fine", now + 1000)]).size, 0);
  } finally { await h.close(); }
});
