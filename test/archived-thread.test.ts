import test from "node:test";
import assert from "node:assert/strict";
import {acceptGroupUpdate} from "../ingress";
import {groupTyping,processGroupInputs} from "../group-worker";

type Thread={archivedAt?:number|null;deletedAt?:number|null;missing?:boolean;archivedAfterTurn?:boolean;projectId?:string;
  /** BB removed the folder after archiving; restoring takes a while. */
  environmentId?:string;canRestoreEnvironment?:boolean;status?:string};

/** Two groups of one bot: thread a serves chat -1001, thread b serves chat -1002. */
function stand(threads:Record<string,Thread>,failUnarchive=0) {
  const rows=new Map<string,any>();
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v);},del:(k:string)=>{rows.delete(k);},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
  store.put("group:project:group-project",true);
  for (const [id,chat] of [["a",-1001],["b",-1002]] as const) {
    store.put("group:thread:"+id,`group:policy:${chat}:3`);
    store.put(`group:policy:${chat}:3`,{chatId:chat,topicId:3,threadId:id,botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  }
  const events:Record<string,any[]>={a:[],b:[]}, given:string[]=[], unarchived:string[]=[], sent:any[]=[], restored:string[]=[], said:string[]=[];
  const env={status:"destroyed"}, owner={reachable:true};
  const gone=(id:string)=>{if (threads[id].missing) throw Object.assign(Error("Thread not found"),{code:"thread_not_found"});};
  const sdk={threads:{
    get:async({threadId:id}:{threadId:string})=>{gone(id);return {id,projectId:"group-project",visibility:"visible",...threads[id]};},
    unarchive:async({threadId:id}:{threadId:string})=>{if (failUnarchive-->0) throw Error("busy");unarchived.push(id);threads[id].archivedAt=null;},
    restoreEnvironment:async({threadId:id}:{threadId:string})=>{restored.push(id);threads[id].canRestoreEnvironment=false;env.status="provisioning";},
    events:{list:async(q:any)=>{gone(q.threadId);return events[q.threadId].filter(e=>e.seq>Number(q.afterSeq??0));}},
    send:async(q:any)=>{
      if (threads[q.threadId].archivedAt || threads[q.threadId].environmentId && env.status!=="ready") throw Error("refused");
      said.push(...JSON.stringify(q.input).match(/проверь срок( \d+)?/g)!.slice(0,1));
      given.push(q.threadId);
      const id="g"+given.length;
      const event=(type:string,data:any)=>events[q.threadId].push({type,data,seq:events[q.threadId].length+1,scope:{kind:"turn",turnId:id}});
      event("client/turn/requested",{requestId:id,originPluginId:"telegram-projects",input:q.input});
      event("turn/input/accepted",{clientRequestId:id});
      event("item/completed",{item:{type:"agentMessage",text:"Готово по "+q.threadId}});
      event("turn/completed",{status:"completed"});
      if (threads[q.threadId].archivedAfterTurn) threads[q.threadId].archivedAt=1;
    }},environments:{get:async()=>env}};
  const write=(update:number,chat:number)=>acceptGroupUpdate(store,{update_id:update,message:{message_id:update+100,chat:{type:"supergroup",id:chat},
    from:{id:7,first_name:"Анна"},is_topic_message:true,message_thread_id:3,text:"проверь срок "+update}},7,5);
  const tick=(forum?:()=>Promise<boolean>)=>processGroupInputs(store,sdk as any,7,5,()=>async <T>(method:string,p:any)=>{
    if (method==="sendMessage" && p.chat_id===7 && !owner.reachable) throw Error("network");
    if (method==="sendMessage") sent.push(p); return {message_id:900+sent.length} as T;},new AbortController().signal,undefined,undefined,undefined,false,forum);
  /** The next try is due now; the wait began this long ago. */
  const later=(ago=0)=>{const k="thread:away:a",v=rows.get(k);if (v) rows.set(k,{...v,at:Date.now()-1,since:Date.now()-ago});};
  const due=()=>{const k="thread:away:a",v=rows.get(k);if (v) rows.set(k,{...v,at:Date.now()-1});};
  const texts=(chat:number)=>sent.filter(p=>p.chat_id===chat).map(p=>String(p.text));
  return {rows,store,threads,given,unarchived,restored,said,env,owner,write,tick,texts,later,due};
}

test("a message to a chat whose thread was archived returns the thread and reaches the agent",async()=>{
  const s=stand({a:{archivedAt:1},b:{}});
  assert.ok(s.write(8,-1001));
  await s.tick(); await s.tick();
  assert.deepEqual(s.unarchived,["a"]);
  assert.deepEqual(s.given,["a"]);
  assert.ok(s.texts(-1001).some(t=>t.includes("Готово по a")));
  assert.equal(s.texts(7).length,0);
});

test("a thread is not returned from the archive for a closed chat or a thread of another project",async()=>{
  const closed=stand({a:{archivedAt:1},b:{}});
  closed.write(8,-1001);
  closed.store.del("group:policy:-1001:3");
  await closed.tick();
  const foreign=stand({a:{archivedAt:1,projectId:"another-project"},b:{}});
  foreign.write(8,-1001);
  await foreign.tick();
  assert.deepEqual([...closed.unarchived,...foreign.unarchived],[]);
  assert.equal(closed.rows.get("group:receipt:5:8").state,"revoked");
  assert.equal(foreign.rows.get("group:receipt:5:8").state,"revoked");
});

for (const [name,lost] of [["gone from BB",{missing:true}],["marked deleted",{deletedAt:1}]] as const)
  test(`a thread ${name}: the owner gets one line per thread and the other chats are served`,async()=>{
    const s=stand({a:{...lost},b:{}});
    s.write(8,-1001); s.write(9,-1002); s.write(10,-1001);
    await s.tick(); await s.tick(); await s.tick();
    assert.ok(s.texts(-1002).some(t=>t.includes("Готово по b")));
    assert.equal(s.texts(7).length,1);
    assert.match(s.texts(7)[0],/удалён/);
    assert.match(s.texts(7)[0],/Анна/);
    assert.equal(s.rows.get("group:receipt:5:8").reason,"thread_gone");
    assert.equal(s.rows.has("group:in:5:10"),false);
  });

test("while people write to a chat with a deleted thread, the owner is reminded once a day with the number of messages",async()=>{
  const s=stand({a:{missing:true},b:{}});
  const dayLater=()=>{const v=s.rows.get("thread:away:a"); s.rows.set("thread:away:a",{...v,at:0,lost:{...v.lost,told:v.lost.told-25*3600_000}});};
  s.write(8,-1001); await s.tick();
  for (const n of [9,10]) {s.write(n,-1001); s.due(); await s.tick();}
  assert.equal(s.texts(7).length,1);
  dayLater();
  s.owner.reachable=false; s.write(11,-1001); await s.tick();
  assert.equal(s.rows.has("group:in:5:11"),false);
  s.owner.reachable=true; s.write(12,-1001); s.write(13,-1001); await s.tick(); await s.tick();
  assert.equal(s.texts(7).length,2);
  assert.match(s.texts(7)[1],/Напоминаю.*сообщений: 4\./);
  dayLater(); await s.tick();
  assert.equal(s.texts(7).length,2);          // nobody wrote: no reminder
  s.write(14,-1001); await s.tick();
  assert.match(s.texts(7)[2],/сообщений: 2\./);
});

test("a thread that cannot be returned now: messages wait in order, the owner hears once and only after a while, other chats go on",async()=>{
  const s=stand({a:{archivedAt:1},b:{}},3);
  s.write(8,-1001); s.write(9,-1002); s.write(10,-1001);
  await s.tick(); await s.tick();
  assert.equal(s.rows.get("group:in:5:8").state,"pending");
  assert.ok(s.texts(-1002).some(t=>t.includes("Готово по b")));
  assert.equal(s.texts(7).length,0);          // a short failure is not worth a line
  s.later(6*60_000); await s.tick();
  s.later(20*60_000); await s.tick();
  assert.equal(s.texts(7).length,1);
  assert.match(s.texts(7)[0],/ждёт/);
  s.later(20*60_000);
  for (let i=0;i<4;i++) await s.tick();
  assert.deepEqual(s.said,["проверь срок 9","проверь срок 8","проверь срок 10"]);
  assert.equal(s.rows.has("thread:away:a"),false);
});

test("a thread whose folder BB removed gets it back first; the message goes when the folder is ready",async()=>{
  const s=stand({a:{archivedAt:1,environmentId:"env",canRestoreEnvironment:true},b:{}});
  s.write(8,-1001);
  await s.tick();
  assert.deepEqual([s.unarchived,s.restored,s.given],[["a"],["a"],[]]);
  s.later(); await s.tick();
  assert.deepEqual([s.restored,s.given],[["a"],[]]);
  s.env.status="ready";
  s.later(); await s.tick(); await s.tick();
  assert.deepEqual(s.given,["a"]);
  assert.ok(s.texts(-1001).some(t=>t.includes("Готово по a")));
  assert.equal(s.texts(7).length,0);
});

for (const [name,thread,ago] of [["cannot be restored",{archivedAt:1,environmentId:"env",status:"idle"},6*60_000],
  ["did not come back in a day",{archivedAt:1,environmentId:"env",status:"starting"},25*3600_000]] as const)
  test(`a thread whose folder ${name} is lost: its messages are given up together, one line to the owner`,async()=>{
    const s=stand({a:{...thread},b:{}});
    s.write(8,-1001); s.write(9,-1002); s.write(10,-1001);
    await s.tick();
    assert.equal(s.rows.get("group:in:5:8").state,"pending");   // one look is not enough
    s.later(ago); await s.tick(); s.due(); await s.tick();
    if (ago<3600_000) {
      assert.equal(s.rows.get("group:in:5:8").state,"pending");   // the time counts from the first look at a removed folder
      const k="thread:away:a",v=s.rows.get(k); s.rows.set(k,{...v,at:Date.now()-1,removed:v.removed-ago});
      await s.tick(); s.due(); await s.tick();
    }
    for (const n of [8,10]) assert.equal(s.rows.get("group:receipt:5:"+n).reason,"thread_gone");
    s.write(11,-1001); s.due(); await s.tick(); s.later(3*24*3600_000); await s.tick();
    assert.equal(s.texts(7).filter(t=>/не восстанавливается/.test(t)).length,1);
    assert.ok(s.texts(7).length<=2);   // before it at most one "still waiting"
    assert.ok(s.texts(-1002).some(t=>t.includes("Готово по b")));
  });

for (const [name,mark] of [["an old record of a wait",{at:Date.now()-5*24*3600_000}],["a thread already counted as lost",{at:0,lost:{at:1,told:1}}]] as const)
  test(`${name} does not close a message whose folder is just being restored`,async()=>{
    const s=stand({a:{archivedAt:1,environmentId:"env",canRestoreEnvironment:true},b:{}});
    s.store.put("thread:away:a",{since:Date.now()-6*24*3600_000,...mark});
    s.write(8,-1001);
    await s.tick();
    assert.deepEqual(s.restored,["a"]);
    assert.equal(s.rows.get("group:in:5:8").state,"pending");
    s.env.status="ready"; s.due(); await s.tick(); await s.tick();
    assert.deepEqual(s.given,["a"]);
    assert.equal(s.texts(7).length,0);
    assert.equal(s.rows.has("thread:away:a"),false);
  });

test("an owner's topic whose forum is no longer private does not return its thread",async()=>{
  const s=stand({a:{archivedAt:1},b:{}});
  s.store.put("group:policy:-1001:3",{...s.rows.get("group:policy:-1001:3"),ownerSharedProject:true,projectId:"group-project",allowedUserIds:[7],ownerId:7});
  assert.ok(s.write(8,-1001));
  await s.tick(async()=>false);
  assert.deepEqual(s.unarchived,[]);
  assert.equal(s.rows.get("group:receipt:5:8").state,"revoked");
});

test("the line about a deleted thread that did not get through is sent again, the message is kept until then",async()=>{
  const s=stand({a:{missing:true},b:{}});
  s.owner.reachable=false;
  s.write(8,-1001);
  await s.tick();
  assert.ok(s.rows.has("group:in:5:8"));
  s.owner.reachable=true;
  s.later(); await s.tick();
  assert.equal(s.texts(7).length,1);
  assert.equal(s.rows.has("group:in:5:8"),false);
});

test("no typing while a message waits for its thread",async()=>{
  const s=stand({a:{archivedAt:1},b:{}},9);
  s.write(8,-1001);
  const seen:string[]=[], stop=new AbortController();
  const typing=()=>groupTyping(s.store as any,()=>7,()=>5,()=>async <T>(m:string)=>{seen.push(m);return {} as T;},stop.signal);
  await typing()();
  assert.equal(seen.length,1);
  await s.tick(); seen.length=0;
  await typing()();
  stop.abort();
  assert.equal(seen.length,0);
});

test("an answer that is ready is delivered though its thread was archived meanwhile",async()=>{
  const s=stand({a:{archivedAfterTurn:true},b:{}});
  s.write(8,-1001);
  await s.tick(); await s.tick();
  assert.ok(s.texts(-1001).some(t=>t.includes("Готово по a")));
  assert.deepEqual(s.unarchived,[]);
});
