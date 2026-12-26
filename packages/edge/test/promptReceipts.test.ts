import {strict as assert} from "node:assert";
import {after,before,test} from "node:test";
import {createServer as createHttpServer,type Server as HttpServer} from "node:http";
import type {Server} from "node:net";
import {createEdgeServer} from "../src/server.ts";
import {closeServers,listenOnLoopback,loginCookie,makeEdgeConfig} from "./support.ts";
let edge:Server,daemon:HttpServer,base="",cookie="";
const calls:{method:string;url:string;auth:string;body:unknown}[]=[];
const receipt=(outcome="submitted",code:string|null=null)=>({request_id:"attempt-1",session_id:"s1",session_incarnation:"inc-1",outcome,code});
let dropped="";
let status=200,payload:unknown={ok:true,data:{submitted:true,session_incarnation:"inc-1",receipt:receipt()}};
before(async()=>{
  daemon=createHttpServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const raw=Buffer.concat(chunks).toString();calls.push({method:req.method??"",url:req.url??"",auth:String(req.headers.authorization??""),body:raw?JSON.parse(raw):null});
    if(dropped&&req.url===dropped)return void req.socket.destroy();
    res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(payload));
  });
  const upstream=await listenOnLoopback(daemon);
  edge=createEdgeServer(makeEdgeConfig({openAccess:false,clientToken:"client-secret",machines:[{name:"host-a",url:upstream.base,token:"fixture-upstream"}]}));
  ({base}=await listenOnLoopback(edge));cookie=await loginCookie(base);
});
after(()=>closeServers(edge,daemon));
const submit=(body:unknown,origin=base)=>fetch(`${base}/api/sessions/host-a/s1/prompt/v2`,{method:"POST",headers:{cookie,origin,"content-type":"application/json"},body:JSON.stringify(body)});
const keyed={text:"queued task",expected_session_incarnation:"inc-1",request_id:"attempt-1",require_idle:true};
const lookup=()=>fetch(`${base}/api/sessions/host-a/s1/prompt/v2/receipts/attempt-1?expected_session_incarnation=inc-1`,{headers:{cookie}});
test("edge refuses a retired browser sender without dispatching its keyed reply",async()=>{
  calls.length=0;status=200;payload={ok:true,data:{submitted:true,session_incarnation:"inc-1",receipt:{...receipt(),private_debug:"must-not-leak"}}};
  const response=await submit(keyed);assert.equal(response.status,409);
  assert.equal((await response.json() as {error:{code:string}}).error.code,"outbox-sender-retired");
  assert.deepEqual(calls,[]);
});
test("edge receipt lookup preserves exact historical incarnation and typed not-found",async()=>{
  calls.length=0;status=200;payload={ok:true,data:{receipt:receipt()}};
  let response=await lookup();assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true,data:{receipt:receipt()}});
  assert.equal(calls[0]?.url,"/sessions/s1/prompt/v2/receipts/attempt-1?expected_session_incarnation=inc-1");
  status=404;payload={ok:false,error:{code:"prompt-receipt-not-found",message:"private detail"}};
  response=await lookup();assert.equal(response.status,404);const body=await response.json() as {error:{code:string}};assert.equal(body.error.code,"prompt-receipt-not-found");assert.doesNotMatch(JSON.stringify(body),/private detail/);
});
test("edge keeps auth CSRF and keyed-body validation before any daemon dispatch",async()=>{
  calls.length=0;const unauthorized=await fetch(`${base}/api/sessions/host-a/s1/prompt/v2/receipts/attempt-1?expected_session_incarnation=inc-1`);assert.equal(unauthorized.status,401);
  assert.equal((await submit(keyed,"https://different.invalid")).status,403);
  for(const extra of [{request_id:""},{request_id:"x".repeat(129)},{request_id:"unsafe\nkey"},{require_idle:"true"},{require_idle:null},{extra:true}])assert.equal((await submit({...keyed,...extra})).status,400);
  assert.equal(calls.length,0);
});
test("receipt lookup rejects mismatched identities", async () => {
  for (const change of [{ request_id: "other" }, { session_id: "other" }, { session_incarnation: "other" }, { code: "busy" }]) {
    status = 200; payload = { ok: true, data: { receipt: { ...receipt(), ...change }, debug: "must-not-leak" } };
    const response = await lookup(); assert.equal(response.status, 502); assert.doesNotMatch(await response.text(), /must-not-leak/);
  }
});

test("composer observation is projected from unkeyed refusals", async () => {
  for (const value of ["region-not-single-row", undefined, "pane text", "a".repeat(41)]) {
    const observation = value === "region-not-single-row" ? { observation: value } : {};
    status = 409; payload = { ok: false, error: { code: "composer-unobservable", details: { observation: value } } };
    const body = await (await submit({ text: "reply", expected_session_incarnation: "inc-1" })).json() as { error: { code: string; details?: unknown } };
    assert.equal(body.error.code, "composer-unobservable");
    assert.deepEqual(body.error.details, Object.keys(observation).length ? observation : undefined);
  }
});

test("edge projects the control-unavailable refusal from an unkeyed initial prompt", async () => {
  status = 409;
  payload = { ok: false, error: { code: "structured-prompt-unavailable", message: "private daemon detail" } };
  const response = await submit({ text: "initial prompt", expected_session_incarnation: "inc-1" });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: { code: "structured-prompt-unavailable", message: "provider prompt submission failed" },
  });
});

test("edge forwards pending and command-dispatched lookup receipts", async () => {
  for (const value of [receipt("pending"), receipt("command_dispatched")]) {
    status = 200; payload = { ok: true, data: { receipt: value } };
    const response = await lookup(); assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, data: { receipt: value } });
  }
});

// A new session's first prompt and older clients use the direct routes, which skip the outbox (#991).
for (const route of ["prompt", "prompt/v2"]) {
  const send = async (text: string) => {
    calls.length = 0;
    const response = await fetch(`${base}/api/sessions/host-a/s1/${route}`, { method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ text, ...(route === "prompt/v2" ? { expected_session_incarnation: "inc-1" } : {}) }) });
    const { error } = await response.json() as { error?: { code: string; message: string } };
    return { status: response.status, error, urls: calls.map(call => call.url) };
  };
  const listed = (session: object) => {
    status = 200; payload = { ok: true, data: { sessions: [{ id: "s1", ...session }], submitted: true, session_incarnation: "inc-1" } };
  };
  const refusedUnchecked = async () => {
    const unread = await send("!ls");
    assert.deepEqual([unread.status, unread.error?.code, unread.urls], [503, "outbox-target-unavailable", ["/sessions"]]);
    assert.match(unread.error!.message, /nothing was sent/);
  };

  test(`the ${route} route never forwards a Codex shell reply`, async () => {
    for (const codex of [{ agent: "codex" }, { agent: "claude", provider_resume: { provider: "codex", session_id: "thread" } }]) {
      listed(codex);
      const refused = await send("  !ls");
      assert.deepEqual([refused.status, refused.error?.code, refused.urls], [409, "outbox-shell-unavailable", ["/sessions"]]);
      assert.match(refused.error!.message, /terminal view/);
    }
    assert.deepEqual((await send("List the files!")).urls, [`/sessions/s1/${route}`], "other text needs no session list");
    for (const agent of ["claude", "agy"]) {
      listed({ agent });
      const forwarded = await send("!ls");
      assert.deepEqual([forwarded.status, forwarded.urls], [200, ["/sessions", `/sessions/s1/${route}`]], agent);
    }
    status = 503; payload = { ok: false };
    await refusedUnchecked();
  });

  test(`the ${route} route sends no shell reply to a session that is not listed`, async () => {
    listed({ id: "another", agent: "claude" });
    await refusedUnchecked();
  });

  test(`the ${route} route sends no shell reply to a session without a known provider`, async () => {
    listed({});
    await refusedUnchecked();
  });

  test(`the ${route} route reports a shell reply as not sent when the session check disconnects`, async t => {
    t.after(() => { dropped = ""; });
    listed({ agent: "claude" });
    dropped = "/sessions";
    await refusedUnchecked();
  });

  test(`the ${route} route keeps a shell reply uncertain when the prompt request disconnects`, async t => {
    t.after(() => { dropped = ""; });
    listed({ agent: "claude" });
    dropped = `/sessions/s1/${route}`;
    const uncertain = await send("!ls");
    assert.deepEqual([uncertain.status, uncertain.error?.code, uncertain.urls],
      [502, "machine-unreachable", ["/sessions", `/sessions/s1/${route}`]]);
  });
}
