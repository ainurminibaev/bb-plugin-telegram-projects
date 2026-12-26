import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {activeReader,awaitReader,noteGiven,quoted,readerAbove,readerChats,readerKey,readerStart,readerStatus,readerVerdict,tidyReaders} from "../reader";
import {openArchive} from "../archive";
import type {Store} from "../model";

const BOT=5, OWNER=7, FRIEND=8, STRANGER=9, HERE=10, CHAT=-901, OTHER=-902, NEW=-903;
function world(data:string|undefined="internal") {
  const rows=new Map<string,any>(), log=new Map<string,any[]>(), parents=new Map<string,string>(), made=new Map<string,number>(); let seq=0, n=0;
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,structuredClone(v));},del:(k:string)=>{rows.delete(k);},
    list:<T>(p:string)=>[...rows].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:value as T})),atomic:(f:()=>void)=>f()} as unknown as Store;
  const bind=(thread:string,chat:number,more:object={})=>{store.put("group:thread:"+thread,`group:policy:${chat}:0`);
    store.put(`group:policy:${chat}:0`,{threadId:thread,chatId:chat,topicId:0,botId:BOT,ownerId:OWNER,...more});};
  bind("thr_group",CHAT); bind("thr_friend",FRIEND,{privateChat:true}); bind("thr_gone",STRANGER,{privateChat:true});
  store.put("chat:binding:0",{threadId:"thr_owner"});
  store.put(`rights:${BOT}:group:${CHAT}`,{version:1,who:"all",workingTools:true,toolsFor:[{id:HERE,name:"Тут"}],...(data && {data})});
  store.put(`rights:${BOT}:access`,[{id:FRIEND,name:"Свой"}]); store.put(`rights:${BOT}:pending-group:${NEW}`,{status:"pending"});
  const add=(thread:string,type:string,turnId?:string,d:object={})=>{(log.get(thread) ?? log.set(thread,[]).get(thread)!).push({seq:++seq,type,createdAt:1000+seq,data:d,...(turnId && {scope:{kind:"turn",turnId}})});};
  for (const parent of ["thr_group","thr_friend","thr_owner","thr_gone","thr_work"]) {parents.set("read_"+parent,parent); add("read_"+parent,"client/turn/requested",undefined,{requestId:"r"});}
  const threads={get:async({threadId}:any)=>({id:threadId,parentThreadId:parents.get(threadId) ?? null,createdAt:made.get(threadId) ?? 0}),
    events:{list:async({threadId,order="asc",limit="100",types,afterSeq,beforeSeq}:any)=>{
      const found=(log.get(threadId) ?? []).filter(e=>(!types || types.includes(e.type)) && (afterSeq===undefined || e.seq>Number(afterSeq)) && (beforeSeq===undefined || e.seq<Number(beforeSeq)));
      return (order==="desc" ? found.reverse() : found).slice(0,Number(limit));}}} as any;
  const say=(by:number)=>{const turn="turn_"+ ++n, id="req_"+n;
    add("thr_group","client/turn/requested",undefined,{requestId:id,originPluginId:"telegram-projects",initiator:"user"}); add("thr_group","turn/started",turn); add("thr_group","turn/input/accepted",turn,{clientRequestId:id});
    store.put(`reply:turn:${JSON.stringify(["thr_group",turn])}`,{requestIds:[id]});
    store.put(`reply:request:${JSON.stringify(["thr_group",id])}`,{kind:"telegram",chatId:CHAT,topicId:0,updateId:7000+n,messageId:7000+n}); store.put(`group:turn-author:thr_group:${7000+n}`,by);};
  const start=(parent:string,everywhere=true,thread="read_"+parent)=>readerStart({store,bot:BOT,owner:OWNER,threads,everywhere},thread,parent);
  const reason=async(...a:Parameters<typeof start>)=>{const r=await start(...a); return r.ok ? "ok" : r.reason;};
  return {store,threads,parents,made,add,say,start,reason};
}

test("the owner's conversation may read at once; people and groups only when that is switched on",async()=>{
  const w=world(); w.say(FRIEND);
  assert.equal(await w.reason("thr_friend",false),"not_enabled"); assert.equal(await w.reason("thr_group",false),"not_enabled");
  assert.equal(await w.reason("thr_owner",false),"ok"); assert.equal(await w.reason("thr_friend"),"ok"); assert.equal(await w.reason("thr_group"),"ok");
});

test("a group: only «Только свои», only when people with access asked",async()=>{
  for (const [data,by,want] of [["internal",FRIEND,"ok"],["internal",OWNER,"ok"],["internal",STRANGER,"asker_without_access"],["internal",HERE,"asker_without_access"],
    ["insiders",FRIEND,"outsiders_in_chat"],["chat",FRIEND,"chat_only"]] as const) {
    const w=world(data); w.say(by); assert.equal(await w.reason("thr_group"),want,`${data} ${by}`);
  }
  const quiet=world(); assert.equal(await quiet.reason("thr_group"),"asker_unknown");
});

test("only a subthread of a conversation, once, and not one without access",async()=>{
  const w=world();
  assert.equal(await w.reason("thr_friend",true,"read_thr_owner"),"not_a_subthread"); assert.equal(await w.reason("thr_owner",true,"thr_group"),"not_a_subthread");
  assert.equal(await w.reason("thr_work"),"unknown_conversation"); assert.equal(await w.reason("thr_gone"),"asker_without_access");
  assert.equal(await w.reason("thr_owner"),"ok"); assert.equal(await w.reason("thr_owner"),"not_a_subthread");
});

test("the wider reading ends with the first turn, with anyone's second message, and in time",async()=>{
  const ask=(w:ReturnType<typeof world>,now=Date.now())=>activeReader(w.store,w.threads,"read_thr_owner",now);
  const a=world(); await a.start("thr_owner"); assert.ok(await ask(a)); assert.equal(await ask(a,Date.now()+11*60_000),undefined);
  a.add("read_thr_owner","turn/completed","t"); assert.equal(await ask(a),undefined);
  const b=world(); await b.start("thr_owner"); b.add("read_thr_owner","client/turn/requested",undefined,{requestId:"r2"}); assert.equal(await ask(b),undefined);
});

test("what it reads: groups and the asking chat; private chats of others when switched on, the owner's never for others",()=>{
  const w=world(), r=(chat:number,owner=false)=>({conversation:"c",chat,owner,at:0,until:1});
  const can=(rec:any,all:boolean)=>[OTHER,NEW,FRIEND,STRANGER,OWNER].filter(readerChats(w.store,BOT,OWNER,rec,all));
  assert.deepEqual(can(r(CHAT),true),[OTHER,FRIEND,STRANGER]); assert.deepEqual(can(r(FRIEND),false),[OTHER,FRIEND]);
  assert.deepEqual(can(r(OWNER,true),false),[OTHER,OWNER]); assert.deepEqual(can(r(OWNER,true),true),[OTHER,FRIEND,STRANGER,OWNER]);
});

test("a reading turn and its parts are known as such; the status command says no when in doubt",async()=>{
  const w=world(); w.parents.set("part","read_thr_friend"); w.parents.set("own","thr_owner");
  assert.equal(await readerAbove(w.store,w.threads,"part"),undefined);
  await w.start("thr_friend"); assert.ok(await readerAbove(w.store,w.threads,"part")); assert.equal(await readerAbove(w.store,w.threads,"thr_friend"),undefined);
  const status=async(t?:string)=>{const s=await readerStatus(w.store,w.threads,t); return [s.reader,s.owner,!!s.until];};
  assert.deepEqual(await status("read_thr_friend"),[true,false,true]); assert.deepEqual(await status("part"),[false,false,false]);
  assert.deepEqual(await status("thr_owner"),[false,true,false]); assert.deepEqual(await status("own"),[false,true,false]);
  for (const t of ["thr_group","thr_friend","thr_work",undefined]) assert.deepEqual(await status(t),[false,false,false],t);
  await w.start("thr_owner"); assert.deepEqual(await status("read_thr_owner"),[true,true,true]);
  assert.deepEqual(await readerStatus(w.store,{get:async()=>{throw Error("down");},events:w.threads.events} as any,"unknown"),{reader:false,owner:false,until:null});
});

test("the first search waits for the record only in a thread just made",async()=>{
  const w=world(); let slept=0; const sleep=async()=>{ if (++slept===3) await w.start("thr_friend"); };
  await awaitReader(w.store,w.threads,"read_thr_friend",{everywhere:true,now:()=>60_000,sleep}); assert.equal(slept,0,"an old subthread");
  w.made.set("read_thr_friend",55_000);
  await awaitReader(w.store,w.threads,"read_thr_friend",{everywhere:false,now:()=>60_000,sleep}); assert.equal(slept,0,"switched off");
  await awaitReader(w.store,w.threads,"read_thr_friend",{everywhere:true,now:()=>60_000,sleep}); assert.equal(slept,3);
});

test("the answer must not quote what is closed to the conversation; the owner's own reading is not checked",async()=>{
  const said:Record<string,string>={"-902:1":"Мы договорились с поставщиком на сорок тысяч рублей до конца марта","-902:2":"да, согласен","-901:3":"эту фразу все в этом чате и так уже читали сами"};
  const textOf=(c:number,m:number)=>said[`${c}:${m}`], w=world(); w.say(FRIEND);
  assert.equal(readerVerdict(w.store,"read_thr_group","что угодно",textOf).ok,false,"no record");
  await w.start("thr_group"); noteGiven(w.store,"read_thr_group",[{chat:OTHER,message:1},{chat:OTHER,message:2},{chat:CHAT,message:3}],c=>c!==CHAT);
  const v=(t:string)=>readerVerdict(w.store,"read_thr_group",t,textOf);
  assert.deepEqual(v("Он пишет: «мы договорились с поставщиком на СОРОК тысяч, рублей…»"),{ok:false,reason:"verbatim",count:1});
  assert.deepEqual(v("Цена с поставщиком — сорок тысяч, срок март. Да, согласен."),{ok:true});
  assert.deepEqual(v("эту фразу все в этом чате и так уже читали сами"),{ok:true});
  await w.start("thr_owner"); noteGiven(w.store,"read_thr_owner",[{chat:OTHER,message:1}],()=>true);
  assert.deepEqual(readerVerdict(w.store,"read_thr_owner",said["-902:1"],textOf),{ok:true});
  assert.equal(quoted("оплата прошла вчера вечером, ждём акт",["Оплата прошла вчера вечером"]),1);
});

test("the record outlives everything: the log of a reading turn never opens to the group; what it was given is forgotten",async()=>{
  const w=world(), late=Date.now()+31*86400_000; w.say(FRIEND); await w.start("thr_group");
  noteGiven(w.store,"read_thr_group",[{chat:OTHER,message:1}],()=>true); tidyReaders(w.store,Date.now()); assert.equal(w.store.list("reader:given:").length,1);
  tidyReaders(w.store,late); assert.equal(w.store.list("reader:given:").length,0); assert.ok(w.store.get(readerKey("read_thr_group")));
  assert.ok(await readerAbove(w.store,w.threads,"read_thr_group"));
  assert.deepEqual(readerVerdict(w.store,"read_thr_group","что угодно",()=>undefined,late),{ok:false,reason:"not_a_reader"});
});

test("neighbouring messages come from the same chat and topic, in order; an edited one says what it was",()=>{
  const a=openArchive(new Database(":memory:"));
  const rec=(id:number,text:string,topic=0,chat=OTHER)=>a.record(BOT,{message:{message_id:id,date:1_800_000_000+id,chat:{id:chat,type:"supergroup",title:"Склад"},from:{id:FRIEND,first_name:"Свой"},text,
    ...(topic && {is_topic_message:true,message_thread_id:topic})}});
  for (let i=1;i<=9;i++) rec(i,"слово "+i); rec(10,"другая тема",4); rec(11,"слово 11"); rec(6,"другой чат",0,CHAT);
  rec(5,"слово пять, исправлено");
  const got=a.around(BOT,OTHER,8,3)!; assert.deepEqual(got.map(m=>m.message),[5,6,7,8,9,11]);
  assert.equal(got[0].before,"слово 5"); assert.ok(got[0].edited); assert.equal("before" in got[1],false);
  assert.equal(a.around(BOT,OTHER,77,3),undefined);
  assert.equal(a.find(BOT,()=>true,{words:"исправлено"},"UTC")[0].before,"слово 5");
});
