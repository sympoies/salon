import {strict as assert} from "node:assert";
import {test} from "node:test";
import {IDBFactory} from "fake-indexeddb";
import {Window} from "happy-dom";
import type {Plugin} from "vite";
import {makeSession} from "./support/fixtures.ts";
import {createUiSsrHarness} from "./support/ssr.ts";
import {seedLegacyOutbox} from "./support/legacyOutbox.ts";

declare global { var __principalTransport: ((url:string,init:RequestInit)=>Promise<Response>)|undefined; }

async function nativeQueue(uncertain=false) {
  const window=new Window({url:"http://tauri.localhost"});
  Object.defineProperty(window.navigator,"locks",{value:{request:async(_name:unknown,_options:unknown,callback:(lock:object)=>unknown)=>callback({})}});
  const globals={window,navigator:window.navigator,document:window.document,localStorage:window.localStorage,indexedDB:new IDBFactory()};
  const saved=new Map(Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const[key,value]of Object.entries(globals))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  const calls:{method:string;authorization:string|null;url:string}[]=[];
  let principal="principal-a",pendingAuth:Promise<Response>|undefined,finishAuth=()=>{};
  const authResponse=()=>new Response(JSON.stringify({authenticated:true,openAccess:false,principal:{id:principal,permissions:[]}}));
  globalThis.__principalTransport=async(url,init)=>{
    if(url.endsWith("/api/auth/status"))return pendingAuth??authResponse();
    const method=init.method??"GET";
    calls.push({method,authorization:new Headers(init.headers).get("Authorization"),url});
    if(method==="POST") {
      const body=JSON.parse(String(init.body));
      return Response.json({ok:true,data:{transferred:body.items.length}});
    }
    const receipt={request_id:"legacy-request",session_id:"native-principal",session_incarnation:"inc-1",outcome:"submitted",code:null};
    return Response.json({ok:true,data:{receipt}});
  };
  const boundary:Plugin={name:"principal-transport",enforce:"pre",resolveId(id){if(id==="@tauri-apps/plugin-http")return "\0principal-http";},load(id){if(id==="\0principal-http")return "export const fetch=(url,init)=>globalThis.__principalTransport(url,init);";}};
  const harness=createUiSsrHarness({plugins:[boundary],ssr:{noExternal:["@tauri-apps/plugin-http"]}});
  const runtime=await harness.loadModule<typeof import("../src/runtime.ts")>("/src/runtime.ts");
  const storage=await harness.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  const api=await harness.loadModule<typeof import("../src/api.ts")>("/src/api.ts");
  runtime.saveServerUrl("https://fixture-server.invalid");runtime.saveToken("fixture-token-a");
  const status=await api.getAuthStatus();assert.equal(status.authenticated,true);storage.setPrincipalStorageNamespace(status.principal!.id);
  const {conversationOutbox}=await harness.loadModule<typeof import("../src/conversationOutbox.ts")>("/src/conversationOutbox.ts");
  const store=conversationOutbox();await store.ready;
  const session=makeSession({machine:"fixture",id:"native-principal",agent:"claude",session_incarnation:"inc-1",turn_state:{schema_version:"agent-session.turn-state.v1",phase:"idle",revision:2,phase_changed_at:"2030-01-01T00:00:02Z",source:{kind:"provider_hook",provider:"claude",confidence:"authoritative"}}});
  await seedLegacyOutbox(store,session,{id:"legacy",requestId:"legacy-request",text:"old principal fixture task",incarnation:"inc-1",state:uncertain?"unknown":"queued",queuedAt:1,...(uncertain?{attemptedAt:2}:{})});
  const sharedModule=await harness.loadModule<typeof import("../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const shared=sharedModule.sharedOutboxClient();await shared.ready;
  const transfer=()=>store.transfer(session,items=>sharedModule.sharedOutboxClient().transferAdmissions(session,items));
  return {runtime,storage,api,store,session,calls,conversationOutbox,transfer,
    beginReplacement(){runtime.saveToken("fixture-token-b");principal="root";pendingAuth=new Promise(resolve=>{finishAuth=()=>resolve(authResponse());});return api.getAuthStatus();},
    finishReplacement(){finishAuth();pendingAuth=undefined;},
    async restore(){principal="principal-a";runtime.saveToken("fixture-token-a");const result=await api.getAuthStatus();storage.setPrincipalStorageNamespace(result.principal!.id);},
    async close(){finishAuth();shared.close();sharedModule.sharedOutboxClient().close();await harness.close();delete globalThis.__principalTransport;for(const[key,value]of saved)value?Object.defineProperty(globalThis,key,value):Reflect.deleteProperty(globalThis,key);await window.happyDOM.close();},
  };
}

test("#908 same-server token replacement keeps the old queue until its own principal is verified",async()=>{
  const h=await nativeQueue();let check:ReturnType<typeof h.api.getAuthStatus>|undefined;
  try{
    const saved=h.store.items(h.session)[0]!;
    check=h.beginReplacement();await assert.rejects(h.transfer());
    assert.deepEqual(h.calls,[],"no old-principal POST while replacement auth is pending");
    h.finishReplacement();const replacement=await check;assert.equal(replacement.principal?.id,"root");
    await assert.rejects(h.transfer());assert.deepEqual(h.calls,[],"verified root does not activate the still-rendered principal-a queue");
    h.storage.setPrincipalStorageNamespace(replacement.principal!.id);assert.equal(h.conversationOutbox().items(h.session).length,0);
    assert.equal(h.store.items(h.session)[0]?.requestId,saved.requestId,"old principal attempt identity remains untouched");
    await h.restore();await h.transfer();
    assert.equal(h.calls[0]?.authorization,"Bearer fixture-token-a");
    assert.deepEqual(h.store.items(h.session),[],"the confirmed transfer retires the local row");
  }finally{h.finishReplacement();await check;await h.close();}
});

test("#908 uncertain receipt lookup never uses a replacement principal credential",async()=>{
  const h=await nativeQueue(true);let check:ReturnType<typeof h.api.getAuthStatus>|undefined;
  try{
    const saved=h.store.items(h.session)[0]!;assert.equal(saved.state,"unknown");h.calls.length=0;
    check=h.beginReplacement();await h.store.reconcile(h.session,true);assert.deepEqual(h.calls,[]);
    h.finishReplacement();const replacement=await check;await h.store.reconcile(h.session,true);assert.deepEqual(h.calls,[]);
    h.storage.setPrincipalStorageNamespace(replacement.principal!.id);await h.store.reconcile(h.session,true);assert.deepEqual(h.calls,[]);assert.deepEqual(h.store.items(h.session),[saved]);
    await h.restore();await h.store.reconcile(h.session,true);
    assert.equal(h.calls.length,1);assert.equal(h.calls[0]?.method,"GET");assert.equal(h.calls[0]?.authorization,"Bearer fixture-token-a");assert.ok(h.calls[0]?.url.includes(saved.requestId));
    assert.deepEqual(h.store.items(h.session).map(item=>item.state),["delivered"],"settled as delivered (#969)");
  }finally{h.finishReplacement();await check;await h.close();}
});

test("#908 an old auth response cannot activate a newer credential generation",async()=>{
  const h=await nativeQueue();let check:ReturnType<typeof h.api.getAuthStatus>|undefined;
  try{
    const saved=h.store.items(h.session)[0]!;
    check=h.beginReplacement();await new Promise(resolve=>setTimeout(resolve,0));
    h.runtime.saveToken("fixture-token-a");h.finishReplacement();const stale=await check;
    assert.equal(stale.authenticated,false);assert.equal(stale.principal,null);
    await assert.rejects(h.transfer());assert.deepEqual(h.calls,[]);assert.equal(h.store.items(h.session)[0]?.requestId,saved.requestId);
    await h.restore();await h.transfer();
    assert.equal(h.calls[0]?.authorization,"Bearer fixture-token-a");
  }finally{h.finishReplacement();await check;await h.close();}
});
