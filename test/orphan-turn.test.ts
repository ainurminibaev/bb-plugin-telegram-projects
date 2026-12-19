// A group message whose own turn ended while the final went elsewhere (another request joined the turn and the turn
// became ambiguous) used to stay «submitted» for good: three weeks in a live installation, with its folder named as
// the current task's. It is now closed once the thread has been quiet a while; a day-old one silently.
import test from "node:test";
import assert from "node:assert/strict";
import {acceptGroupUpdate} from "../ingress";
import {LOST_OLD_MS,LOST_SUBMIT_MS,processGroupInputs,RESEND_LOST_NOTE} from "../group-worker";

const memory=()=>{
  const rows=new Map<string,any>();
  return {rows,store:{get:<T>(k:string)=>structuredClone(rows.get(k)) as T,put:(k:string,v:unknown)=>{rows.set(k,structuredClone(v))},
    del:(k:string)=>{rows.delete(k)},list:<T>(p:string)=>[...rows].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:structuredClone(value) as T})),
    atomic:(fn:()=>void)=>fn()}};
};

async function withClock<T>(fn:(shift:(ms:number)=>void)=>Promise<T>) {
  const real=Date.now; let offset=0;
  Date.now=()=>real()+offset;
  try {return await fn(ms=>{offset+=ms;});} finally {Date.now=real;}
}

/** Message 10 starts turn T; the agent writes «⏳…», works; another request with no route of its own joins the turn;
 * the agent ends with its final. Then the clock moves and the worker runs again. */
async function orphanTurn(replies:{message:number;replyTo?:number}[],shift:(ms:number)=>void) {
  const {rows,store}=memory();
  store.put("group:project:p",true);
  store.put("group:thread:t","group:policy:-1001:3");
  store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
  const events:any[]=[], submissions:any[]=[];
  let status="idle";
  const event=(type:string,data:any,turnId="T")=>events.push({type,data,seq:events.length+1,createdAt:Date.now(),scope:{kind:"turn",turnId}});
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"p",visibility:"visible",status}),
    events:{list:async(q:any)=>events.filter(e=>e.seq>Number(q.afterSeq??0) && e.seq<Number(q.beforeSeq??Infinity) &&
      (!q.types || q.types.includes(e.type))).sort((a,b)=>q.order==="desc" ? b.seq-a.seq : a.seq-b.seq).slice(0,Number(q.limit??100))},
    send:async(q:any)=>{
      submissions.push(q);
      const id="r"+submissions.length;
      event("client/turn/requested",{requestId:id,originPluginId:"telegram-projects",input:q.input},submissions.length===1 ? "T" : "later");
      if (submissions.length===1) event("turn/input/accepted",{clientRequestId:id});
    }}};
  const sent:any[]=[];
  let visible:{message:number;replyTo?:number}[]=[];
  const tick=()=>processGroupInputs(store as any,sdk as any,7,5,()=>async <T>(m:string,p:any)=>{
    if (m!=="setMessageReaction") sent.push([m,p.reply_parameters?.message_id,p.text]);
    return {message_id:100+sent.length} as T;
  },new AbortController().signal,undefined,undefined,undefined,false,undefined,undefined,undefined,undefined,undefined,undefined,
  ()=>visible);
  assert.ok(acceptGroupUpdate(store as any,{update_id:8,message:{message_id:10,chat:{type:"supergroup",id:-1001},from:{id:7},
    is_topic_message:true,message_thread_id:3,text:"Закрой задачу и сверь остальные"}},7,5));
  await tick();
  status="active";
  event("item/completed",{item:{type:"agentMessage",text:"Закрою задачу и сверю остальные."}});
  event("item/started",{item:{type:"commandExecution",command:"ls"}});
  // A request of this bridge without a Telegram message of its own joins the running turn: the turn turns ambiguous.
  event("client/turn/requested",{requestId:"joined",originPluginId:"telegram-projects",input:[{type:"text",text:"служебное"}]},"T");
  event("turn/input/accepted",{clientRequestId:"joined"});
  event("item/completed",{item:{type:"commandExecution",command:"ls"}});
  event("item/completed",{item:{type:"agentMessage",text:"Закрыл задачу, остальные сверил."}});
  event("turn/completed",{status:"completed"});
  status="idle";
  for (let i=0;i<3;i++) await tick();
  const before=structuredClone(rows.get("group:in:5:8"));
  visible=replies;   // the reply by another path is in the chat after the turn
  shift(LOST_SUBMIT_MS+60_000);
  for (let i=0;i<3;i++) await tick();
  return {rows,sent,submissions,before};
}

test("a message whose turn ended with the final given elsewhere is closed silently once the bot has replied to it",async()=>{
  await withClock(async shift=>{
    // The bot's reply to message 10 (it came by another path) — not the job's own «⏳» line.
    const {rows,sent,submissions,before}=await orphanTurn([{message:150,replyTo:10}],shift);
    assert.equal(before?.state,"submitted","before the fix it stays here for good");
    assert.equal(rows.get("group:in:5:8"),undefined,"closed");
    assert.equal(rows.get("group:receipt:5:8")?.state,"done");
    assert.equal(submissions.length,1,"not given to the thread again");
    assert.deepEqual(sent.filter(([m])=>m==="sendMessage"),[],"nothing more is written to the people");
  });
});

test("a fresh message left without any reply is given once more, honestly marked as lost",async()=>{
  await withClock(async shift=>{
    const {rows,submissions}=await orphanTurn([],shift);
    assert.equal(submissions.length,2,"given to the thread once more");
    assert.ok(submissions[1].input.some((b:any)=>b.text===RESEND_LOST_NOTE));
    assert.notEqual(rows.get("group:in:5:8")?.turnId,"T","the old turn is not taken for the new one");
  });
});

test("a message given more than a day ago whose turn is long over is closed silently, with a line in the log",async()=>{
  await withClock(async shift=>{
    const {rows,store}=memory();
    store.put("group:project:p",true);
    store.put("group:thread:t","group:policy:-1001:3");
    store.put("group:policy:-1001:3",{chatId:-1001,topicId:3,threadId:"t",botId:5,botUsername:"bot",requireMention:false,ownerOnly:true});
    const route={kind:"group",chatId:-1001,topicId:3,threadId:"t",senderId:7,updateId:8,messageId:10,text:"Закрой задачу"};
    // As found: started, its turn long over (the cursor is far past it), its «⏳» line 11 in the chat, no reply.
    store.put("group:in:5:8",{route,ownerId:7,revision:undefined,state:"submitted",submittedAt:Date.now()-LOST_OLD_MS-3600_000,
      started:true,acked:true,turnId:"T-old",answer:"Закрою задачу.",interim:true,progressId:11,progressText:"⏳ Закрою задачу.",cursor:500,
      taskId:"9c0d1e2f-0000-4000-8000-000000000000"});
    const later=[{type:"turn/completed",data:{status:"completed"},seq:501,createdAt:Date.now(),scope:{kind:"turn",turnId:"T-next"}}];
    const submissions:any[]=[], sent:any[]=[], warned:string[]=[];
    const sdk={threads:{get:async()=>({id:"t",projectId:"p",visibility:"visible",status:"idle"}),
      events:{list:async(q:any)=>later.filter(e=>e.seq>Number(q.afterSeq??0))},send:async(q:any)=>{submissions.push(q);}}};
    // The line goes to the plugin's log (bb.log in the service), not to the console nobody reads.
    for (let i=0;i<3;i++) await processGroupInputs(store as any,sdk as any,7,5,()=>async <T>(m:string,p:any)=>{
      if (m!=="setMessageReaction") sent.push([m,p]);
      return {message_id:300} as T;
    },new AbortController().signal,undefined,undefined,undefined,false,undefined,undefined,undefined,undefined,undefined,undefined,()=>[],
    undefined,line=>{warned.push(line);});
    assert.equal(rows.get("group:in:5:8"),undefined,"closed");
    assert.deepEqual(rows.get("group:receipt:5:8")?.state,"done");
    assert.equal(rows.get("group:receipt:5:8")?.reason,"lost_old");
    assert.deepEqual(sent,[],"nothing written, edited or deleted in the chat");
    assert.equal(submissions.length,0,"not given to the thread again");
    assert.equal([...rows.keys()].filter(k=>k.startsWith("group:cleanup:")).length,0,"its old «⏳» line is left alone");
    assert.equal(warned.length,1);
    assert.match(warned[0],/message=10 .*older than a day/);
  });
});
