import test from "node:test";
import assert from "node:assert/strict";
import {acceptGroupUpdate} from "../ingress";
import {processGroupInputs} from "../group-worker";

type Thread={archivedAt?:number|null;deletedAt?:number|null;missing?:boolean;archivedAfterTurn?:boolean;projectId?:string};

/** Two groups of one bot: thread a serves chat -1001, thread b serves chat -1002. */
function stand(threads:Record<string,Thread>,failUnarchive=false) {
  const rows=new Map<string,any>();
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v);},del:(k:string)=>{rows.delete(k);},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
  store.put("group:project:group-project",true);
  for (const [id,chat] of [["a",-1001],["b",-1002]] as const) {
    store.put("group:thread:"+id,`group:policy:${chat}:3`);
    store.put(`group:policy:${chat}:3`,{chatId:chat,topicId:3,threadId:id,botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  }
  const events:Record<string,any[]>={a:[],b:[]}, given:string[]=[], unarchived:string[]=[], sent:any[]=[];
  const gone=(id:string)=>{if (threads[id].missing) throw Object.assign(Error("Thread not found"),{code:"thread_not_found"});};
  const sdk={threads:{
    get:async({threadId:id}:{threadId:string})=>{gone(id);return {id,projectId:"group-project",visibility:"visible",...threads[id]};},
    unarchive:async({threadId:id}:{threadId:string})=>{if (failUnarchive) throw Error("busy");unarchived.push(id);threads[id].archivedAt=null;},
    events:{list:async(q:any)=>{gone(q.threadId);return events[q.threadId].filter(e=>e.seq>Number(q.afterSeq??0));}},
    send:async(q:any)=>{
      if (threads[q.threadId].archivedAt) throw Error("thread_archived");
      given.push(q.threadId);
      const event=(type:string,data:any)=>events[q.threadId].push({type,data,seq:events[q.threadId].length+1,scope:{kind:"turn",turnId:"g"}});
      event("client/turn/requested",{requestId:"g",originPluginId:"telegram-projects",input:q.input});
      event("turn/input/accepted",{clientRequestId:"g"});
      event("item/completed",{item:{type:"agentMessage",text:"Готово по "+q.threadId}});
      event("turn/completed",{status:"completed"});
      if (threads[q.threadId].archivedAfterTurn) threads[q.threadId].archivedAt=1;
    }}};
  const write=(update:number,chat:number)=>acceptGroupUpdate(store,{update_id:update,message:{message_id:update+100,chat:{type:"supergroup",id:chat},
    from:{id:7,first_name:"Анна"},is_topic_message:true,message_thread_id:3,text:"проверь срок"}},7,5);
  const tick=()=>processGroupInputs(store,sdk as any,7,5,()=>async <T>(method:string,p:any)=>{
    if (method==="sendMessage") sent.push(p); return {message_id:900+sent.length} as T;},new AbortController().signal);
  const texts=(chat:number)=>sent.filter(p=>p.chat_id===chat).map(p=>String(p.text));
  return {rows,store,threads,given,unarchived,write,tick,texts};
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

test("a thread that cannot be returned now keeps the message, tells the owner once and does not stop the other chats",async()=>{
  const s=stand({a:{archivedAt:1},b:{}},true);
  s.write(8,-1001); s.write(9,-1002);
  await s.tick(); await s.tick();
  assert.equal(s.rows.get("group:in:5:8").state,"pending");
  assert.ok(s.texts(-1002).some(t=>t.includes("Готово по b")));
  assert.equal(s.texts(7).length,1);
  s.threads.a.archivedAt=null;   // returned by hand
  s.store.put("group:in:5:8",{...s.rows.get("group:in:5:8"),reviveAt:0});
  await s.tick(); await s.tick();
  assert.deepEqual(s.given,["b","a"]);
});

test("an answer that is ready is delivered though its thread was archived meanwhile",async()=>{
  const s=stand({a:{archivedAfterTurn:true},b:{}});
  s.write(8,-1001);
  await s.tick(); await s.tick();
  assert.ok(s.texts(-1001).some(t=>t.includes("Готово по a")));
  assert.deepEqual(s.unarchived,[]);
});
