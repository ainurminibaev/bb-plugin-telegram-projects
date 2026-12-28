// A message that joins a running turn is answered in a labelled block, and agents often put that block and the turn's
// own answer into one message (all text after the last tool comes as one message). Neither answer may be lost.
import test from "node:test";
import assert from "node:assert/strict";
import {acceptGroupUpdate} from "../ingress";
import {processGroupInputs,UNANSWERED_NOTE} from "../group-worker";
import {busyAnswerText,splitBusyAnswers} from "../reply-routing";
import {extractPromiseAnswer,extractPromiseAnswers,promiseLabelKey,promiseWatchKey,recordPromiseLabel} from "../promise-labels";
import {deliverScheduledResults} from "../group-schedule";
import {ScheduleDelivery,recordAddress} from "../schedule-delivery";

test("splitBusyAnswers: every closed block anywhere, the rest without markers, broken blocks lose nothing",()=>{
  const L="a1b2c3d4", M="0f0f0f0f";
  assert.deepEqual(splitBusyAnswers("просто ответ"),{answers:[],rest:"просто ответ"});
  assert.deepEqual(splitBusyAnswers(`[telegram-answer:${L}]\nответ B\n[/telegram-answer]\n\nответ A`),
    {answers:[{label:L,body:"ответ B"}],rest:"ответ A"});
  assert.deepEqual(splitBusyAnswers(`ответ A\n\n[telegram-answer:${L}]\nответ B\n[/telegram-answer]`),
    {answers:[{label:L,body:"ответ B"}],rest:"ответ A"});
  assert.deepEqual(splitBusyAnswers(`[telegram-answer:${L}]\nB\n[/telegram-answer]\nсреди\n[telegram-answer:${M}]C[/telegram-answer]\nконец`),
    {answers:[{label:L,body:"B"},{label:M,body:"C"}],rest:"среди\n\nконец"});
  assert.deepEqual(splitBusyAnswers(`[telegram-answer:${L}]\nответ B\n\nответ A`),{answers:[],rest:"ответ B\n\nответ A"});
  assert.deepEqual(splitBusyAnswers(`[telegram-answer:${L}]\n[telegram-answer:${M}]\n[/telegram-answer]`),{answers:[],rest:""});
  assert.equal(busyAnswerText(`ответ A\n[telegram-answer:${L}]\nответ B\n[/telegram-answer]`,L),"ответ B");
  assert.equal(busyAnswerText(`ответ A\n[telegram-answer:${L}]\nответ B\n[/telegram-answer]`,M),undefined);
  assert.deepEqual(extractPromiseAnswers(`[telegram-answer:${L}]\nB\n[/telegram-answer]\nA`),[{label:L,body:"B"}]);
  assert.equal(extractPromiseAnswer(`[telegram-answer:${L}]\nB\n[/telegram-answer]\nA`),undefined,"one block alone, as before");
});

const memory=()=>{
  const rows=new Map<string,any>();
  return {rows,store:{get:<T>(k:string)=>structuredClone(rows.get(k)) as T,put:(k:string,v:unknown)=>{rows.set(k,structuredClone(v))},
    del:(k:string)=>{rows.delete(k)},list:<T>(p:string)=>[...rows].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:structuredClone(value) as T})),
    atomic:(fn:()=>void)=>fn()}};
};

type Final=(labels:string[])=>string|null;
/** Message A (10) starts turn T; B (11) and, when asked, C (12) join it; the agent writes an interim line, works,
 * then ends with `final`. Returns what the bot sent and what the bridge submitted to the thread. */
async function groupTurn(final:Final,joined=1,interim=true) {
  const {rows,store}=memory();
  store.put("group:project:p",true);
  store.put("group:thread:t","group:policy:-1001:3");
  store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  const events:any[]=[], submissions:any[]=[], labels:string[]=[];
  let status="idle";
  const event=(type:string,data:any,turnId="T")=>events.push({type,data,seq:events.length+1,scope:{kind:"turn",turnId}});
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"p",visibility:"visible",status}),
    events:{list:async(q:any)=>events.filter(e=>e.seq>Number(q.afterSeq??0) && e.seq<Number(q.beforeSeq??Infinity) &&
      (!q.types || q.types.includes(e.type))).sort((a,b)=>q.order==="desc" ? b.seq-a.seq : a.seq-b.seq).slice(0,Number(q.limit??100))},
    send:async(q:any)=>{
      submissions.push(q);
      const id="r"+submissions.length;
      if (submissions.length===1 || q.mode==="steer-if-active") {
        event("client/turn/requested",{requestId:id,originPluginId:"telegram-projects",input:q.input});
        event("turn/input/accepted",{clientRequestId:id});
        const label=/\[telegram-answer:([a-f0-9-]+)\]/.exec(q.input.map((b:any)=>b.text??"").join("\n"))?.[1];
        if (label) labels.push(label);
      } else event("client/turn/requested",{requestId:id,originPluginId:"telegram-projects",input:q.input},"later");
    }}};
  const sent:any[]=[];
  const tick=()=>processGroupInputs(store as any,sdk as any,7,5,()=>async <T>(m:string,p:any)=>{
    if (m==="sendMessage") sent.push([p.reply_parameters?.message_id,p.text]);
    return {message_id:100+sent.length} as T;
  },new AbortController().signal);
  const message=(update:number,id:number,text:string)=>assert.ok(acceptGroupUpdate(store as any,{update_id:update,message:{message_id:id,
    chat:{type:"supergroup",id:-1001},from:{id:7},is_topic_message:true,message_thread_id:3,text}},7,5));
  message(8,10,"Что на фото?");
  await tick();
  status="active";
  message(9,11,"Что спросить, если непонятно?");
  await tick();
  if (joined>1) {message(10,12,"А цена?"); await tick();}
  assert.equal(labels.length,joined,"every joining message got its label");
  if (interim) event("item/completed",{item:{type:"agentMessage",text:"Смотрю скриншоты."}});
  event("item/started",{item:{type:"commandExecution",command:"ls"}});
  event("item/completed",{item:{type:"commandExecution",command:"ls"}});
  const text=final(labels);
  if (text!==null) event("item/completed",{item:{type:"agentMessage",text}});
  event("turn/completed",{status:"completed"});
  status="idle";
  for (let i=0;i<5;i++) await tick();
  return {sent:sent.sort((a,b)=>a[0]-b[0]),submissions,labels,rows};
}
const block=(label:string,body:string)=>`[telegram-answer:${label}]\n${body}\n[/telegram-answer]`;
const resent=(submissions:any[])=>submissions.slice(1).filter(q=>q.mode!=="steer-if-active");

test("5.1.1 group: the block first, the turn's answer after it — both go, each to its message",async()=>{
  const {sent,submissions,labels,rows}=await groupTurn(([L])=>`${block(L,"ответ B")}\n\nответ A`);
  assert.deepEqual(sent,[[10,"ответ A"],[11,"ответ B"]]);
  assert.equal(rows.get(promiseLabelKey("t",labels[0]))?.lastDeliveredWords,"ответ b","the label is delivered");
  assert.equal(resent(submissions).length,0,"B is not sent again");
});

test("5.1.2 group: the block at the end — the same",async()=>{
  const {sent,submissions}=await groupTurn(([L])=>`ответ A\n\n${block(L,"ответ B")}`);
  assert.deepEqual(sent,[[10,"ответ A"],[11,"ответ B"]]);
  assert.equal(resent(submissions).length,0);
});

test("5.1.3 group: two blocks and text — three answers, each to its own message",async()=>{
  const {sent,submissions}=await groupTurn(([L1,L2])=>`${block(L1,"ответ B")}\n${block(L2,"ответ C")}\n\nответ A`,2);
  assert.deepEqual(sent,[[10,"ответ A"],[11,"ответ B"],[12,"ответ C"]]);
  assert.equal(resent(submissions).length,0);
});

test("5.1.4 group: a block and NO_REPLY — only B's answer goes, A stays silent",async()=>{
  const {sent,submissions}=await groupTurn(([L])=>`${block(L,"ответ B")}\nNO_REPLY`);
  assert.deepEqual(sent,[[11,"ответ B"]]);
  assert.equal(resent(submissions).length,0);
});

test("5.1.5 group: an unclosed block — the whole text without markers goes once to A, nothing is lost",async()=>{
  const {sent,submissions}=await groupTurn(([L])=>`[telegram-answer:${L}]\nответ B\n\nответ A`);
  assert.deepEqual(sent,[[10,"ответ B\n\nответ A"]]);
  assert.equal(resent(submissions).length,1,"B, whose block was not found, goes again: only the agent knows whether the text above answers it");
  assert.ok(resent(submissions)[0].input.some((b:any)=>b.text===UNANSWERED_NOTE));
});

test("5.1.6 group regression: a message of the block only, and a turn without any text for A, stay as in 0.9.92",async()=>{
  const only=await groupTurn(([L])=>block(L,"ответ B"));
  assert.deepEqual(only.sent,[[11,"ответ B"]],"A stays silent: its interim line is not the answer");
  assert.equal(resent(only.submissions).length,0);
  const nothing=await groupTurn(()=>null,1,false);
  assert.deepEqual(nothing.sent,[],"the agent wrote nothing: NO_REPLY");
});

test("5.1.7 group: a message sent again because its labelled answer was not found says what did not arrive",async()=>{
  const {sent,submissions}=await groupTurn(()=>"ответ A");
  assert.deepEqual(sent,[[10,"ответ A"]]);
  const again=resent(submissions);
  assert.equal(again.length,1);
  assert.match(again[0].input[0].text,/Что спросить, если непонятно\?/);
  assert.ok(again[0].input.some((b:any)=>b.visibility==="agent-only" && b.text===UNANSWERED_NOTE));
  assert.ok(!submissions[0].input.some((b:any)=>b.text===UNANSWERED_NOTE),"a first submission has no such note");
});

// A scheduled run answers a promised message in a block and posts its own result in the same message.
for (const [name,final,topic,reply] of [
  ["5.1.1 block and the run's result",(l:string)=>`${block(l,"ответ B")}\n\nСводка за день`,"Сводка за день","ответ B"],
  ["5.1.4 block and NO_REPLY",(l:string)=>`${block(l,"ответ B")}\nNO_REPLY`,null,"ответ B"],
  ["5.1.5 unclosed block",(l:string)=>`[telegram-answer:${l}]\nответ B\n\nСводка за день`,"ответ B\n\nСводка за день",null],
] as const) test("schedule, mixed answer: "+name,async()=>{
  const {store}=memory();
  store.put("group:project:p",true);
  store.put("group:thread:t","group:policy:-1001:3");
  store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  const label=recordPromiseLabel(store as any,{threadId:"t",chatId:-1001,topicId:3,messageId:20,updateId:30,botId:5,ownerId:7,
    excerpt:"пришли позже",afterSeq:0,kind:"group"});
  const events:any[]=[];
  const ev=(type:string,data:any,turnId?:string)=>events.push({seq:events.length+1,type,data,scope:turnId?{kind:"turn",turnId}:{kind:"thread"}});
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"p",visibility:"visible",status:"idle"}),
    events:{list:async(q:any)=>{
      const list=events.filter(e=>e.seq>Number(q.afterSeq??0) && (!q.types || q.types.includes(e.type)));
      return q.order==="desc" ? list.reverse().slice(0,Number(q.limit)) : list;
    }},send:async()=>{}}};
  const posted:any[]=[], replies:any[]=[];
  const run=()=>deliverScheduledResults(store as any,sdk as any,()=>(async(_m:string,p:any)=>{posted.push(p.text);return {...p,message_id:posted.length,chat:{id:p.chat_id}};}) as any,
    new AbortController().signal,()=>true);
  await run();   // starts at the present
  store.put(promiseWatchKey(5,"t"),{threadId:"t",chatId:-1001,topicId:3,botId:5,ownerId:7,cursor:0,at:Date.now()});
  ev("client/turn/requested",{requestId:"s",originPluginId:"automations"});
  ev("turn/input/accepted",{clientRequestId:"s"},"ts");
  ev("item/completed",{item:{type:"agentMessage",text:final(label)}},"ts");
  ev("turn/completed",{status:"completed"},"ts");
  await run();
  for (let i=0;i<3;i++) await processGroupInputs(store as any,sdk as any,7,5,()=>async <T>(m:string,p:any)=>{
    if (m==="sendMessage") replies.push([p.reply_parameters?.message_id,p.text]);
    return {message_id:200+replies.length} as T;
  },new AbortController().signal);
  assert.deepEqual(posted,topic ? [topic] : [],"the run's own result goes to the topic, without blocks");
  assert.deepEqual(replies,reply ? [[20,reply]] : [],"the promised answer goes as a reply to its message");
});

test("С147: a message during a schedule's run with its own address waits for the end and gets its own answer",async()=>{
  const {store}=memory(), s=store as any;
  store.put("group:project:p",true); store.put("group:thread:t","group:policy:-1001:3");
  store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  const events:any[]=[], submissions:any[]=[], sent:any[]=[]; let status="active";
  const event=(type:string,data:any,turnId:string)=>events.push({type,data,createdAt:Date.now(),seq:events.length+1,scope:{kind:"turn",turnId}});
  const list=async(q:any)=>events.filter(e=>e.seq>Number(q.afterSeq??0) && e.seq<Number(q.beforeSeq??Infinity) && (!q.types || q.types.includes(e.type)))
    .sort((a,b)=>q.order==="desc" ? b.seq-a.seq : a.seq-b.seq).slice(0,Number(q.limit??100));
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"p",visibility:"visible",status}),events:{list},
    send:async(q:any)=>{submissions.push(q);}}};
  const tg=()=>(async(m:string,p:any)=>{ if (m==="sendMessage") sent.push([p.chat_id,p.reply_parameters?.message_id,p.text]); return {message_id:100+sent.length,message_thread_id:p.message_thread_id,chat:{id:p.chat_id}}; }) as any;
  const delivery=new ScheduleDelivery({store:s,bot:()=>5,owner:()=>7,tg,events:list,right:async()=>({}),reachable:()=>true,placeName:()=>"",scheduleName:async()=>undefined,
    files:async(_t,_h,text)=>({text,files:[]}),read:async()=>{throw Error("none");},queued:async()=>[],schedules:async()=>undefined});
  recordAddress(s,5,"auto_a",{by:7,home:{kind:"group",chat:-1001,topic:3},thread:"t",place:{channel:"telegram",chat:-1002,topic:0}});
  const signal=new AbortController().signal;
  const tick=async()=>{ await processGroupInputs(s,sdk as any,7,5,tg,signal); await deliverScheduledResults(s,sdk as any,tg,signal,()=>true,undefined,delivery); await delivery.pump(signal,()=>true); };
  event("turn/completed",{status:"completed"},"old"); await tick();
  event("client/turn/requested",{requestId:"s",originPluginId:"automations",input:[{type:"text",text:"[bb automation due:auto_a]\nсделай"}]},"S");
  event("turn/input/accepted",{clientRequestId:"s"},"S"); await tick();
  assert.ok(acceptGroupUpdate(s,{update_id:9,message:{message_id:11,chat:{type:"supergroup",id:-1001},from:{id:7},is_topic_message:true,message_thread_id:3,text:"Когда встреча?"}},7,5));
  await tick(); await tick();
  assert.equal(submissions.length,1); assert.equal(submissions[0].mode,"queue-if-active");
  assert.ok(!submissions[0].input.some((b:any)=>/\[telegram-answer:/.test(b.text ?? "")),"no block is asked for: it has its own turn");
  event("item/completed",{item:{type:"agentMessage",text:"Итог"}},"S"); event("turn/completed",{status:"completed"},"S"); await tick();
  event("client/turn/requested",{requestId:"m",originPluginId:"telegram-projects",input:submissions[0].input},"M"); event("turn/input/accepted",{clientRequestId:"m"},"M");
  event("item/completed",{item:{type:"agentMessage",text:"В пять"}},"M"); event("turn/completed",{status:"completed"},"M"); status="idle";
  for (let i=0;i<4;i++) await tick();
  assert.deepEqual(sent,[[-1002,undefined,"Итог"],[-1001,11,"В пять"]]); assert.equal(submissions.length,1,"not given twice");
});

for (const waiting of [true,false]) test("a message given twenty minutes ago "+(waiting ? "that still waits in BB's queue is not given again" : "and found nowhere is given once more"),async()=>{
  const {store}=memory(), s=store as any;
  store.put("group:project:p",true); store.put("group:thread:t","group:policy:-1001:3");
  store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  const submissions:any[]=[];
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"p",visibility:"visible",status:"idle"}),events:{list:async()=>[]},
    queuedMessages:{list:async()=>waiting ? [{id:"q",content:submissions[0].input}] : []},send:async(q:any)=>{submissions.push(q);}}};
  const tick=()=>processGroupInputs(s,sdk as any,7,5,()=>(async()=>({message_id:1})) as any,new AbortController().signal);
  assert.ok(acceptGroupUpdate(s,{update_id:9,message:{message_id:11,chat:{type:"supergroup",id:-1001},from:{id:7},is_topic_message:true,message_thread_id:3,text:"Когда встреча?"}},7,5));
  await tick(); assert.equal(submissions.length,1);
  const [{key,value}]=s.list("group:in:"); s.put(key,{...value,submittedAt:Date.now()-20*60_000});
  for (let i=0;i<3;i++) await tick();
  assert.equal(submissions.length,waiting ? 1 : 2);
});
