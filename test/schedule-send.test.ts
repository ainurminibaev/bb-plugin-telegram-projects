import test from "node:test";
import assert from "node:assert/strict";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import {storeAddress} from "../schedule-records";

// С147: `send` itself in a schedule's run — the ordinary tool: without a named place it writes to the recorded ones.
const BOT=201, OWNER=101, MIRA=102, GROUP=-902, OTHER=-903, AUTO="auto_demo", PROJECT="proj_demo";
async function host(o:{thread?:string;parent?:string;joined?:boolean;working?:string}={}) {
  const chat="thr_group", thread=o.thread ?? chat, turn={kind:"turn",turnId:"turn_run"};
  const events:any[]=[
    ...(o.joined ? [{seq:1,type:"client/turn/requested",data:{requestId:"req_work",...(o.working ? {originPluginId:"automations",initiator:"system"} : {initiator:"agent"}),input:[{type:"text",text:o.working ? `[bb automation due:${o.working}]\n\nWork` : "Work"}]}},
      {seq:2,scope:turn,type:"turn/started",createdAt:Date.now()-60_000},{seq:3,scope:turn,type:"turn/input/accepted",data:{clientRequestId:"req_work"}}] : []),
    {seq:5,createdAt:Date.now()-5000,type:"client/turn/requested",data:{requestId:"req_run",originPluginId:"automations",initiator:"system",
      input:[{type:"text",text:`[bb automation due:${AUTO}]\n\nReport`}]}},
    ...(o.joined ? [] : [{seq:6,scope:turn,type:"turn/started",createdAt:Date.now()-4000}]),
    {seq:7,createdAt:Date.now()-3000,scope:turn,type:"turn/input/accepted",data:{clientRequestId:"req_run"}}];
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:BOT+":fixture"},
    sdk:{threads:{get:async({threadId}:any)=>({id:threadId,projectId:PROJECT,title:"Demo",status:"active",
        ...(threadId===o.thread && {parentThreadId:o.parent})}),
      events:{list:async({types,order,limit,afterSeq,beforeSeq}:any)=>events
        .filter(e=>types.includes(e.type) && (afterSeq===undefined || e.seq>Number(afterSeq)) && (beforeSeq===undefined || e.seq<Number(beforeSeq)))
        .sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}},
    plugins:{callRpc:async({method,input}:any)=>{
      const row={id:input?.automationId ?? AUTO,name:"Отчёт",projectId:PROJECT,createdAt:105,createdByThreadId:thread,enabled:true,execution:{mode:"agent",targetThreadId:thread}};
      return method==="automations_list" ? [row] : row; }}}} as any);
  const prior=globalThis.fetch, sent:any[]=[];
  const f={failing:undefined as number|undefined,sent,put:(_:string,__:unknown)=>{},
    send:(...args:string[])=>harness.behavior.runCli(["send",...args],{threadId:thread,projectId:PROJECT} as any),
    end:async()=>{ globalThis.fetch=prior; await harness.lifecycle.dispose(); }};
  globalThis.fetch=async(url,init)=>{
    const body=JSON.parse(String(init?.body)), method=String(url).split("/").at(-1);
    if (method==="getChatMember") return Response.json({ok:true,result:{status:"member"}});
    if (method==="getChat") return Response.json({ok:true,result:{id:body.chat_id,type:"supergroup"}});
    assert.equal(method,"sendMessage");
    if (body.chat_id===f.failing) return Response.json({ok:false,error_code:403},{status:403});
    sent.push([body.chat_id,body.text]);
    return Response.json({ok:true,result:{chat:{id:body.chat_id},...(body.message_thread_id && {message_thread_id:body.message_thread_id}),message_id:sent.length,text:body.text}});
  };
  await plugin(bb);
  const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
  f.put=(key,value)=>{ write.run(key,JSON.stringify(value)); };
  f.put("bot:id",BOT); f.put("owner:id",OWNER);
  f.put(`rights:${BOT}:access`,[{id:MIRA,name:"Мира"}]); f.put(`employee:private:access:${BOT}:${OWNER}:${MIRA}`,{state:"approved"});
  f.put(`group:thread:${chat}`,`group:policy:${GROUP}:0`);
  for (const [id,at,title] of [[GROUP,chat,"Группа"],[OTHER,"thr_other","Отчёты"]] as const) {
    f.put(`group:policy:${id}:0`,{chatId:id,topicId:0,threadId:at,botId:BOT}); f.put(`visibility:${BOT}:group:${id}`,{title});
  }
  return {...f,fail:(chat:number|undefined)=>{ f.failing=chat; },
    bound:(by=MIRA)=>f.put(`schedule:req:${BOT}:${thread}:${AUTO}`,by),
    places:(...chats:number[])=>f.put(`schedule:to:${BOT}:${AUTO}`,address(chats)),
    other:(id:string,...chats:number[])=>f.put(`schedule:to:${BOT}:${id}`,address(chats))};
  function address(chats:number[]) { return (storeAddress({by:MIRA,home:{kind:"group",chat:GROUP,topic:0} as any,thread,at:1,
      places:chats.map(chat=>({channel:"telegram" as const,chat,topic:0,by:chat===OTHER ? OWNER : MIRA}))})); }
}
const json=(r:{stdout?:string})=>JSON.parse(r.stdout ?? "{}");

test("a schedule without a recorded place, its record of who asked lost: a bare send goes to its own chat",async()=>{
  const h=await host();
  try { const r=await h.send("--text","Отчёт готов"); assert.equal(r.exitCode,0,r.stderr); assert.equal(json(r).messageId,1); assert.deepEqual(h.sent,[[GROUP,"Отчёт готов"]]); }
  finally { await h.end(); }
});
test("one recorded place: a bare send goes there and returns the message number",async()=>{
  const h=await host();
  try { h.bound(); h.places(OTHER); const r=await h.send("--text","Отчёт"); assert.equal(r.exitCode,0,r.stderr); assert.equal(json(r).messageId,1); assert.deepEqual(h.sent,[[OTHER,"Отчёт"]]);
    // The run's last message does not go there any more: what it was to say besides must be sent now, or nobody hears it.
    assert.match(json(r).schedule,/само не уйдёт\..*чего в отправленном нет \(вопрос, вывод, файл\), — отправь это сейчас этой же командой, без повтора сказанного\..*NO_REPLY/); }
  finally { await h.end(); }
});
test("several recorded places: a bare send goes to each; one that refused is named and only it is repeated",async()=>{
  const h=await host();
  try {
    h.bound(); h.places(GROUP,OTHER); h.fail(OTHER);
    const r=await h.send("--text","Отчёт"); assert.equal(r.exitCode,1);
    assert.deepEqual(json(r).places.map((p:any)=>[p.chat,p.sent]),[[GROUP,true],[OTHER,false]]); assert.match(r.stderr!,/только для этих мест/);
    h.fail(undefined); const again=await h.send("--chat",String(OTHER),"--text","Отчёт"); assert.equal(again.exitCode,0,again.stderr);
    assert.deepEqual(h.sent,[[GROUP,"Отчёт"],[OTHER,"Отчёт"]]);
  } finally { await h.end(); }
});
test("a place that was refused at creation: the send says what to do and writes nowhere",async()=>{
  const h=await host();
  try { h.bound(); h.places(); const r=await h.send("--text","Отчёт"); assert.equal(r.exitCode,1); assert.match(r.stderr!,/schedule_place_not_set/); assert.deepEqual(h.sent,[]); }
  finally { await h.end(); }
});
test("another named place: the right is of the one written with the schedule, also when the older record is lost",async()=>{
  const h=await host();
  try {
    assert.equal((await h.send("--person",String(MIRA),"--text","Лично")).exitCode,1,"nobody is known to have asked");
    h.places(GROUP); const r=await h.send("--person",String(MIRA),"--text","Лично"); assert.equal(r.exitCode,0,r.stderr); assert.deepEqual(h.sent,[[MIRA,"Лично"]]);
  } finally { await h.end(); }
});
test("a run that joined the work of a busy subthread finds its schedule's place",async()=>{
  const h=await host({thread:"thr_sub",parent:"thr_group",joined:true});
  try { h.places(GROUP); const r=await h.send("--text","Статус: половина готова"); assert.equal(r.exitCode,0,r.stderr); assert.deepEqual(h.sent,[[GROUP,"Статус: половина готова"]]); }
  finally { await h.end(); }
});
test("a subthread's run without a recorded place: a clear answer instead of a refusal by rights; after three joined messages — the limit",async()=>{
  const h=await host({thread:"thr_sub",parent:"thr_group"});
  try { const r=await h.send("--text","Отчёт"); assert.match(r.stderr!,/schedule_place_not_set/); assert.deepEqual(h.sent,[]); } finally { await h.end(); }
  const j=await host({thread:"thr_sub",parent:"thr_group",joined:true});
  try {
    j.places(GROUP); for (let i=1;i<4;i++) assert.equal((await j.send("--text","Статус "+i)).exitCode,0);
    const r=await j.send("--text","Статус 4"); assert.match(r.stderr!,/schedule_joined_limit/); assert.equal(j.sent.length,3);
  } finally { await j.end(); }
});
test("runs of two schedules in one turn: a bare send asks for the place, a named one goes",async()=>{
  const h=await host({thread:"thr_sub",parent:"thr_group",joined:true,working:"auto_work"});
  try {
    h.other("auto_work",GROUP); h.places(OTHER);
    const r=await h.send("--text","Итог работы"); assert.match(r.stderr!,/schedule_place_ambiguous/); assert.match(r.stderr!,/Отчёты/); assert.deepEqual(h.sent,[]);
    const named=await h.send("--chat",String(OTHER),"--text","Статус"); assert.equal(named.exitCode,0,named.stderr); assert.deepEqual(h.sent,[[OTHER,"Статус"]]);
  } finally { await h.end(); }
});
