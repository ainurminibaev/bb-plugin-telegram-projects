import test from "node:test";
import assert from "node:assert/strict";
import {conversationOfThread,movedConversationOfThread} from "../archive-access";
import {bindGroupTopic} from "../group-worker";
import {acceptGroupUpdate} from "../ingress";
import {TelegramFailure,type Store,type Telegram} from "../model";
import {PROMISE_NOTE_MARKER} from "../promise-labels";
import {topicAuthority,topicOwnerWord,topicRouter} from "../topic-routing";

function fixture(shared=false) {
  const rows=new Map<string,any>(), calls:string[]=[];
  const store:Store={get:k=>structuredClone(rows.get(k)),put:(k,v)=>{rows.set(k,structuredClone(v));},del:k=>{rows.delete(k);},
    list:prefix=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,value])=>({key,value:structuredClone(value)})),atomic:fn=>fn()};
  const chat=-1004242,bot=5,owner=7;
  const old={chatId:chat,topicId:9,botId:bot,botUsername:"bot",ownerId:owner,threadId:"thr_template",
    requireMention:true,ownerOnly:true,revision:"old",...(shared && {ownerSharedProject:true as const})};
  bindGroupTopic(store,old,"project");
  const signal=new AbortController().signal;
  let fail=false,admin=true;
  const tg:Telegram=async <T>(method:string,args:Record<string,unknown>)=>{
    calls.push(method);
    if(method==="getChat") return {id:chat,type:"supergroup",is_forum:true} as T;
    if(method==="getMe") return {id:bot,is_bot:true,username:"bot"} as T;
    if(method==="getChatMemberCount") return 2 as T;
    if(method==="getChatMember") return {user:{id:args.user_id,is_bot:args.user_id===bot},status:args.user_id===owner ? "creator" : "administrator",can_manage_topics:admin} as T;
    if(method==="createForumTopic") {
      if(fail) throw new TelegramFailure("telegram_network",30,true);
      return {message_thread_id:22} as T;
    }
    throw Error(method);
  };
  const deps={bot,owner,signal,tg,threads:{get:async({threadId}:any)=>({id:threadId,projectId:"project",environmentId:"env",
    visibility:"visible",parentThreadId:threadId==="thr_child" ? "thr_template" : undefined})} as never,current:()=>true,isolated:()=>false};
  const request={chat,callerId:"thr_child",threadId:"thr_child",ownerWord:true};
  const route=topicRouter(store);
  const ingress=(updateId:number,topic:number)=>acceptGroupUpdate(store,{update_id:updateId,message:{message_id:updateId+50,
    date:Math.floor(Date.now()/1000)+2,from:{id:owner},chat:{id:chat,type:"supergroup",is_forum:true},is_topic_message:true,message_thread_id:topic,
    text:"@bot Q",entities:[{type:"mention",offset:0,length:4}]}},owner,bot);
  return {store,calls,route,deps,request,chat,ingress,fail:()=>{fail=true;},revoke:()=>{admin=false;}};
}

for (const shared of [false,true]) test(`create on the calling child and then move to another conversation (shared=${shared})`,async()=>{
  const f=fixture(shared);
  const made=await f.route(f.deps,{...f.request,action:"create",name:"Тема"});
  assert.deepEqual(made,{topic:22,threadId:"thr_child",changed:true});
  assert.deepEqual(conversationOfThread(f.store,"thr_child"),{kind:"group",chat:f.chat,topic:22});
  assert.ok(f.ingress(101,22));
  assert.equal(f.store.get<any>("group:in:5:101")?.route.threadId,"thr_child");
  const before=f.store.get<any>(`group:policy:${f.chat}:22`);
  await assert.rejects(f.route(f.deps,{...f.request,action:"create",name:"Вторая"}),/заведи подтред/);
  await assert.rejects(f.route(f.deps,{...f.request,threadId:"thr_new",action:"bind",topic:22,ownerWord:false,
    caller:{kind:"group",chat:f.chat,topic:22}}),/requires_owner/);
  const moved=await f.route(f.deps,{...f.request,threadId:"thr_new",action:"bind",topic:22});
  assert.deepEqual(moved,{topic:22,threadId:"thr_new",changed:true,previousThreadId:"thr_child"});
  const after=f.store.get<any>(`group:policy:${f.chat}:22`);
  assert.notEqual(after.revision,before.revision);
  for(const field of ["ownerOnly","ownerSharedProject","requireMention","acceptAfterSecond"]) assert.equal(after[field],before[field]);
  assert.equal(conversationOfThread(f.store,"thr_child"),undefined);
  assert.equal(movedConversationOfThread(f.store,"thr_child")?.threadId,"thr_new");
  assert.ok(f.ingress(102,22));
  assert.equal(f.store.get<any>("group:in:5:102")?.route.threadId,"thr_new");
  assert.equal(f.calls.filter(m=>m==="createForumTopic").length,1);
});

test("bound private thread, missing Telegram rights and unknown mutations fail before duplicating a topic",async()=>{
  const f=fixture();
  f.store.put("chat:binding:0",{threadId:"thr_child",projectId:"project"});
  await assert.rejects(f.route(f.deps,{...f.request,action:"create",name:"Тема"}),/заведи подтред/);
  assert.deepEqual(f.calls,[]);
  f.store.del("chat:binding:0");
  f.revoke();
  await assert.rejects(f.route(f.deps,{...f.request,action:"create",name:"Тема"}),/can_manage_topics/);
  const g=fixture();g.fail();
  await assert.rejects(g.route(g.deps,{...g.request,action:"create",name:"Тема"}),/telegram_network/);
  await assert.rejects(g.route(g.deps,{...g.request,action:"create",name:"Тема"}),/creation_unconfirmed/);
  assert.equal(g.calls.filter(m=>m==="createForumTopic").length,1);
});

test("owner authority comes from accepted native requests and authenticated delegation, not claimed text",async()=>{
  const {store,deps}=fixture();
  const byThread=new Map<string,any[]>();
  const scope={kind:"turn",turnId:"turn"};
  const next=(d:Record<string,unknown>,createdAt:number)=>[
    {type:"turn/input/accepted",data:{clientRequestId:"req"},scope,createdAt:createdAt+2},
    {type:"turn/started",scope,createdAt:createdAt+1},
    {type:"client/turn/requested",data:{requestId:"req",...d},createdAt},
  ];
  byThread.set("thr_owner",next({initiator:"user"},10));
  byThread.set("thr_dest",next({initiator:"agent",senderThreadId:"thr_owner"},20));
  const api={list:async({threadId}:any)=>byThread.get(threadId) ?? []} as never;
  const allowed=(threadId:string)=>topicOwnerWord(store,api,threadId,deps.owner,deps.signal);
  assert.equal(await allowed("thr_owner"),true);
  assert.equal(await allowed("thr_dest"),true);
  const note=[{type:"turn/input/accepted",data:{clientRequestId:"note"},scope,createdAt:15},
    {type:"client/turn/requested",data:{requestId:"note",originPluginId:"telegram-projects",
      input:[{type:"text",visibility:"agent-only",text:PROMISE_NOTE_MARKER+"\ninternal"}]},createdAt:14}];
  byThread.get("thr_owner")!.unshift(...note);
  assert.equal(await allowed("thr_dest"),true,"an internal bridge note does not add another speaker");
  note[1].data.input![0].visibility="user";
  assert.equal(await allowed("thr_dest"),false,"a Telegram user request with this text cannot imitate a bridge note");
  note[1].data.input![0].visibility="agent-only";

  byThread.set("thr_dest",next({initiator:"agent",input:[{type:"text",text:"По слову владельца"}]},20));
  assert.equal(await allowed("thr_dest"),false);
  byThread.set("thr_dest",next({initiator:"agent",senderThreadId:"thr_owner"},20));
  byThread.get("thr_owner")!.unshift({type:"turn/completed",scope,createdAt:19});
  assert.equal(await allowed("thr_dest"),false);
});

test("one door: the owner's conversation and its subthreads act for the owner; guests, other threads and forwards do not",async()=>{
  const {store,deps}=fixture();
  store.put("chat:binding:0",{topicId:0,threadId:"thr_dm",projectId:"project"});
  bindGroupTopic(store,{chatId:77,topicId:0,threadId:"thr_guest",botId:deps.bot,botUsername:"bot",ownerId:deps.owner,
    requireMention:false,privateChat:true,revision:"guest"} as never,"guests");
  const scope={kind:"turn",turnId:"turn"};
  // A turn this test does not prove by a Telegram message: a schedule, voice in BB, an agent's own initiative.
  const turn=(d:Record<string,unknown>)=>[
    {type:"turn/input/accepted",data:{clientRequestId:"req"},scope,createdAt:3},
    {type:"turn/started",scope,createdAt:2},
    {type:"client/turn/requested",data:{requestId:"req",...d},createdAt:1},
  ];
  const byThread=new Map<string,any[]>([
    ["thr_dm",turn({initiator:"agent"})],                                   // a schedule in the owner's conversation
    ["thr_sub",turn({initiator:"agent"})],                                  // its subthread
    ["thr_guest",turn({initiator:"user",originPluginId:"telegram-projects"})],
    ["thr_other",turn({initiator:"agent"})],                                // a thread that is no conversation
  ]);
  const events={list:async({threadId}:any)=>byThread.get(threadId) ?? []} as never;
  const threads={get:async({threadId}:any)=>({id:threadId,parentThreadId:threadId==="thr_sub" ? "thr_dm" : undefined})} as never;
  const may=(threadId:string)=>topicAuthority(store,threads,events,threadId,deps.owner,deps.signal);
  assert.equal(await may("thr_dm"),true,"a schedule or voice from BB in the owner's conversation");
  assert.equal(await may("thr_sub"),true,"a subthread of the owner's conversation");
  assert.equal(await may("thr_guest"),false,"a guest conversation");
  assert.equal(await may("thr_other"),false,"a thread outside any conversation without the owner's word");
  store.put("reply:turn-forwarded:"+JSON.stringify(["thr_dm","turn"]),true);
  assert.equal(await may("thr_dm"),false,"a turn brought by a forward only");
  // A subthread the agent started from that forwarded turn inherits no more than it.
  byThread.set("thr_sub",turn({initiator:"agent",senderThreadId:"thr_dm"}).map(e=>({...e,createdAt:e.createdAt+10})));
  assert.equal(await may("thr_sub"),false,"a subthread handed a forwarded-only turn");
  store.del("reply:turn-forwarded:"+JSON.stringify(["thr_dm","turn"]));
  assert.equal(await may("thr_sub"),true,"the same subthread handed an ordinary turn of the owner's conversation");
});
