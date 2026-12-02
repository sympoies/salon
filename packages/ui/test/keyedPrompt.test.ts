import {strict as assert} from "node:assert";
import {afterEach,test} from "node:test";
import * as api from "../src/api.ts";
import {jsonResponse,restoreFetch,setFetchMock} from "./fetchHelper.ts";
afterEach(restoreFetch);
const receipt=(outcome="submitted",code:string|null=null)=>({request_id:"attempt-1",session_id:"s1",session_incarnation:"inc-1",outcome,code});
test("keyed receipt lookup uses the exact historical incarnation and receipt identity",async()=>{
  const lookup=(api as unknown as {lookupSessionPromptReceipt?: (machine:string,id:string,requestId:string,incarnation:string)=>Promise<{ok:boolean;receipt?:unknown}>}).lookupSessionPromptReceipt;
  assert.equal(typeof lookup,"function");
  setFetchMock(async(url,init)=>{assert.equal(url,"/api/sessions/host-a/s1/prompt/v2/receipts/attempt-1?expected_session_incarnation=inc-1");assert.equal(init?.method??"GET","GET");return jsonResponse({ok:true,data:{receipt:receipt()}});});
  assert.deepEqual(await lookup!("host-a","s1","attempt-1","inc-1"),{ok:true,receipt:receipt()});
});

test("known queued replies block UI archive/delete before their receipts can be removed",async()=>{
  const {IDBFactory}=await import("fake-indexeddb");
  const {makeSession}=await import("./support/fixtures.ts");
  const saved=Object.getOwnPropertyDescriptor(globalThis,"indexedDB");
  const savedNavigator=Object.getOwnPropertyDescriptor(globalThis,"navigator");
  Object.defineProperty(globalThis,"navigator",{value:{locks:{}},configurable:true});
  Object.defineProperty(globalThis,"indexedDB",{value:new IDBFactory(),configurable:true});
  const {conversationOutbox}=await import("../src/conversationOutbox.ts");
  const {seedLegacyOutbox}=await import("./support/legacyOutbox.ts");
  const store=conversationOutbox(),session=makeSession({machine:"host-a",id:"retained",session_incarnation:"inc-1"});
  await seedLegacyOutbox(store,session,{id:"legacy",requestId:"legacy",text:"keep before archive",incarnation:"inc-1",state:"queued",queuedAt:1});let calls=0;
  setFetchMock(async()=>{calls++;return jsonResponse({ok:true});});
  try{
    await api.archiveSession("host-a","retained","inc-1");await api.killSession("host-a","retained");assert.equal(calls,0);
  }finally{
    savedNavigator?Object.defineProperty(globalThis,"navigator",savedNavigator):Reflect.deleteProperty(globalThis,"navigator");
    saved?Object.defineProperty(globalThis,"indexedDB",saved):Reflect.deleteProperty(globalThis,"indexedDB");
  }
});

test("unreadable durable state blocks archive and delete without a network request",async()=>{
  const saved=Object.getOwnPropertyDescriptor(globalThis,"indexedDB");
  Object.defineProperty(globalThis,"indexedDB",{value:undefined,configurable:true});
  let calls=0;setFetchMock(async()=>{calls++;return jsonResponse({ok:true});});
  try{
    for(const result of [await api.archiveSession("host-a","unreadable","inc-1"),await api.killSession("host-a","unreadable")]){
      assert.equal(result.ok,false);assert.match(result.error??"",/could not be verified/i);
    }
    assert.equal(calls,0);
  }finally{saved?Object.defineProperty(globalThis,"indexedDB",saved):Reflect.deleteProperty(globalThis,"indexedDB");}
});
