import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {openArchive} from "../archive";
import {knowledgeCommand} from "../knowledge-command";

const BOT=501,OWNER=7,ANNA=11,GUEST=12,CHAT=-1009990001,OTHER=-1009990002,LEFT=-1009990003;
function setup() {
  const db=new DatabaseSync(":memory:") as any, archive=openArchive(db), rows=new Map<string,any>();
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)},
    list:<T>(p:string)=>[...rows].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:value as T})),atomic:(f:()=>void)=>f()};
  const status:Record<number,string>={[CHAT]:"administrator",[OTHER]:"error",[LEFT]:"left"};
  const tg=(chat:number)=>(async()=>{ if (status[chat]==="error") throw Error("telegram_network"); return {status:status[chat]}; }) as any;
  for (const [chat,topic] of [[CHAT,0],[CHAT,4],[OTHER,0],[LEFT,0]] as const)
    store.put(`group:policy:${chat}:${topic}`,{threadId:`thr${chat}_${topic}`,chatId:chat,topicId:topic,botId:BOT});
  store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад"});
  store.put(`rights:${BOT}:group:${CHAT}`,{version:1,data:"insiders"});
  store.put(`rights:${BOT}:access`,[{id:ANNA,name:"Анна"}]);
  const say=(chat:number,message:number,from:number,text:string,date:string,extra:any={},edited=false)=>archive.record(BOT,{[edited ? "edited_message" : "message"]:{
    chat:{id:chat,type:chat>0 ? "private" : "supergroup",title:chat>0 ? undefined : "Склад"},from:{id:from,first_name:"N"+from},message_id:message,date:Date.parse(date)/1000,text,...extra}});
  const ctx={store:store as any,bot:BOT,owner:OWNER,archive,tg};
  const run=async(...argv:string[])=>{const r=await knowledgeCommand(argv,ctx); return r.exitCode ? r : JSON.parse(r.stdout!);};
  return {db,archive,store,say,run};
}

test("С154: chats with their data access; one the bot left is absent, one Telegram did not answer about stays marked",async()=>{
  const h=setup();
  h.say(CHAT,1,ANNA,"срок пятница","2026-12-20T10:00:00Z");
  h.say(ANNA,2,ANNA,"личное","2026-12-20T10:00:00Z"); h.say(GUEST,3,GUEST,"привет","2026-12-20T10:00:00Z"); h.say(OWNER,4,OWNER,"поручение","2026-12-20T10:00:00Z");
  const chats=await h.run("chats") as any[];
  const of=(chat:number)=>chats.find(c=>c.chat===chat);
  assert.deepEqual([of(CHAT).kind,of(CHAT).title,of(CHAT).data,of(CHAT).checked],["group","Склад","insiders",undefined]);
  assert.deepEqual(of(CHAT).topics.map((t:any)=>[t.topic,t.thread]),[[0,`thr${CHAT}_0`],[4,`thr${CHAT}_4`]]);
  assert.equal(of(OTHER).checked,false);
  assert.equal(of(OTHER).data,null);
  assert.equal(of(LEFT),undefined);
  assert.deepEqual([OWNER,ANNA,GUEST].map(id=>[of(id).kind,of(id).whose]),[["owner","owner"],["person","access"],["person","stranger"]]);
});

test("the print of a day changes with an edit, a transcript and a removed message; other days keep theirs",async()=>{
  const h=setup(), days=async()=>Object.fromEntries((await h.run("days","--chat",String(CHAT)) as any[]).map(d=>[d.day,d]));
  h.say(CHAT,1,ANNA,"срок пятница","2026-12-20T23:59:59Z"); h.say(CHAT,2,GUEST,"ясно","2026-12-21T00:00:00Z");
  h.say(CHAT,3,BOT,"записал","2026-12-21T09:00:00Z",{reply_to_message:{message_id:2}});
  const first=await days();
  assert.deepEqual(Object.values(first).map((d:any)=>[d.day,d.count]),[["2026-12-20",1],["2026-12-21",2]]);
  h.say(CHAT,2,GUEST,"ясно, но в субботу","2026-12-21T00:00:00Z",{},true);
  const edited=await days();
  assert.equal(edited["2026-12-20"].sum,first["2026-12-20"].sum);
  assert.notEqual(edited["2026-12-21"].sum,first["2026-12-21"].sum);
  const page=await h.run("messages","--chat",String(CHAT),"--day","2026-12-21");
  assert.deepEqual(page.messages.map((m:any)=>[m.message,m.role,m.replyTo,m.text,m.edited]),[[2,"member",null,"ясно, но в субботу",true],[3,"bot",2,"записал",false]]);
  assert.equal(page.next,null);
  assert.deepEqual(h.db.prepare("SELECT text FROM archive_edits").all().map((r:any)=>r.text),["ясно"],"the earlier text is kept");
  h.say(CHAT,2,GUEST,"ясно, но в субботу","2026-12-21T00:00:00Z",{},true);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM archive_edits").get().n,1,"the same text again is not an edit");
  h.archive.transcript(BOT,CHAT,1,"расшифровка");
  assert.notEqual((await days())["2026-12-20"].sum,first["2026-12-20"].sum);
  h.store.put(`delete:log:${BOT}:1:${CHAT}:3`,{chat:CHAT,message:3});
  assert.equal((await days())["2026-12-21"].count,1,"removed through the bridge");
  h.archive.erase(BOT,CHAT,2);
  assert.equal((await days())["2026-12-21"],undefined);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM archive_edits").get().n,0,"earlier texts go with the message");
});

test("a long day comes in pages; a wrong call is an error, not an empty list",async()=>{
  const h=setup();
  for (let i=1;i<=5;i++) h.say(CHAT,i,ANNA,"м"+i,"2026-12-20T10:00:00Z");
  const got:number[]=[]; let after="0";
  for (;;) {
    const p=await h.run("messages","--chat",String(CHAT),"--day","2026-12-20","--after",after,"--limit","2") as any;
    got.push(...p.messages.map((m:any)=>m.message)); if (p.next===null) break; after=String(p.next);
  }
  assert.deepEqual(got,[1,2,3,4,5]);
  // History moved in from the earlier bridge has numbers below zero.
  for (const n of [-7,-6]) h.db.prepare("INSERT INTO archive(bot,chat,topic,message,date,sender,sender_name,chat_type,chat_title,text,search) VALUES(?,?,0,?,?,?,'А','supergroup','Склад','раньше','')").run(BOT,CHAT,n,Date.parse("2026-12-01T10:00:00Z")/1000,ANNA);
  const old=await h.run("messages","--chat",String(CHAT),"--day","2026-12-01","--limit","1") as any;
  assert.deepEqual([old.messages.map((m:any)=>m.message),old.next],[[-7],-7]);
  assert.deepEqual((await h.run("messages","--chat",String(CHAT),"--day","2026-12-01","--after","-7") as any).messages.map((m:any)=>m.message),[-6]);
  for (let i=11;i<=13;i++) h.say(CHAT,i,ANNA,"д".repeat(500_000),"2026-12-22T10:00:00Z");
  assert.equal((await h.run("messages","--chat",String(CHAT),"--day","2026-12-22") as any).next,11,"a page is bounded in size too");
  assert.deepEqual(await h.run("days","--chat",String(OTHER)),[],"a connected group nobody wrote in is really empty");
  assert.deepEqual(await h.run("days","--chat","-1"),{exitCode:1,stderr:"unknown_chat"});
  for (const bad of [[],["constructor"],["days"],["chats","--chat","1"],["messages","--chat",String(CHAT),"--day","2026-02-31"],["messages","--chat",String(CHAT),"--day","2026-12-20","--limit","0"]])
    assert.equal((await h.run(...bad) as any).exitCode,2,bad.join(" "));
});

test("no conversation's thread may call it, the owner's included; the installation itself may",async()=>{
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false},sdk:{threads:{get:async()=>({projectId:"p"})}}} as any);
  try {
    await plugin(bb);
    const db=bb.storage.database(), put=(k:string,v:unknown)=>db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)").run(k,JSON.stringify(v));
    put("bot:id",BOT); put("owner:id",OWNER); put("chat:binding:0",{threadId:"thr_owner",projectId:"p"});
    for (const threadId of ["thr_owner","thr_any"]) {
      const r=await harness.behavior.runCli(["knowledge","chats"],{threadId,projectId:"p"} as any);
      assert.equal(r.exitCode,1); assert.equal(r.stdout ?? "","");
    }
    const own=await harness.behavior.runCli(["knowledge","chats"],{} as any);
    assert.equal(own.exitCode,0,String(own.stderr)); assert.deepEqual(JSON.parse(String(own.stdout)),[]);
  } finally { await harness.lifecycle.dispose(); }
});
