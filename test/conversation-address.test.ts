import test from "node:test";
import assert from "node:assert/strict";
import {scheduleNames,conversationMoved,followConversations,formerThreads,followFormerMs,type ConversationAddress} from "../conversation-address";
import {bindGroupTopic} from "../group-worker";
import {scheduleRequesterKey} from "../send-command";
import {noteScheduleHomes,movedScheduleProject,permissionThreads,recoverSchedulePermissions} from "../legacy-group-schedules";

function memoryStore(){
  const rows=new Map<string,any>();
  return {rows,get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
}
const BOT=5;
const group:ConversationAddress={channel:"telegram",chat:-1001,topic:3};
const owner:ConversationAddress={channel:"telegram",chat:7,topic:0};

/** Schedules by target thread, as BB holds them; retarget moves one. */
function bbSchedules(initial:Record<string,string[]>,failing:string[]=[]){
  const target=new Map<string,string>();
  for (const [thread,ids] of Object.entries(initial)) for (const id of ids) target.set(id,thread);
  const calls:string[]=[];
  return {target,calls,
    schedulesOf:async(thread:string)=>{calls.push("list "+thread);return [...target].filter(([,t])=>t===thread).map(([id])=>({id,projectId:"proj"}));},
    retarget:async(s:{id:string},to:string)=>{calls.push("move "+s.id);if (failing.includes(s.id)) return false;target.set(s.id,to);return true;}};
}

test("С141: a group's and the owner's schedules follow the conversation to its new thread; other threads' stay", async () => {
  const store=memoryStore();
  const current=new Map<string,string>([["-1001:3","thr_group_new"],["7:0","thr_owner_new"]]);
  conversationMoved(store,group,"thr_group_old","thr_group_new",1000);
  conversationMoved(store,owner,"thr_owner_old","thr_owner_new",1000);
  store.put(scheduleRequesterKey(BOT,"thr_group_old","auto_digest"),22);
  const bb=bbSchedules({thr_group_old:["auto_digest"],thr_owner_old:["auto_morning"],thr_work:["auto_build"]});
  const notices:any[]=[];
  const moved=await followConversations({store,bot:BOT,now:2000,current:a=>current.get(a.chat+":"+a.topic),
    schedulesOf:bb.schedulesOf,retarget:bb.retarget,notice:(from,to,m,l)=>notices.push([from,to,scheduleNames(m),scheduleNames(l)])});
  assert.deepEqual(Object.fromEntries(bb.target),{auto_digest:"thr_group_new",auto_morning:"thr_owner_new",auto_build:"thr_work"});
  assert.equal(moved.length,2);
  assert.deepEqual(notices.sort(),[["thr_group_old","thr_group_new","auto_digest (--project proj)",""],["thr_owner_old","thr_owner_new","auto_morning (--project proj)",""]]);
  // Who asked for the schedule moves with it: edits stay protected (bind-schedule).
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_group_new","auto_digest")),22);
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_group_old","auto_digest")),undefined);
  // Done: nothing is left to follow, and an idle pass asks BB nothing.
  assert.deepEqual(formerThreads(store),[]);
  bb.calls.length=0;
  await followConversations({store,bot:BOT,current:()=>"x",schedulesOf:bb.schedulesOf,retarget:bb.retarget});
  assert.deepEqual(bb.calls,[]);
});

test("С141: after /new the schedules wait for the next thread; a schedule that would not move is retried and named once", async () => {
  const store=memoryStore();
  let current:string|undefined;
  conversationMoved(store,owner,"thr_owner_old",null,1000);
  const bb=bbSchedules({thr_owner_old:["auto_a","auto_b"]},["auto_b"]);
  const notices:any[]=[];
  const pass=()=>followConversations({store,bot:BOT,now:2000,current:()=>current,schedulesOf:bb.schedulesOf,retarget:bb.retarget,
    notice:(from,to,m,l)=>notices.push([scheduleNames(m),scheduleNames(l)])});
  await pass();
  assert.deepEqual(bb.calls,[]);   // no thread leads the chat yet: nothing moves
  current="thr_owner_new";
  conversationMoved(store,owner,null,"thr_owner_new",1500);
  await pass();
  assert.equal(bb.target.get("auto_a"),"thr_owner_new");
  assert.equal(bb.target.get("auto_b"),"thr_owner_old");
  await pass();
  assert.deepEqual(notices,[["auto_a (--project proj)","auto_b (--project proj)"]]);
  assert.equal(formerThreads(store).length,1);
  // A week later the former thread is no longer followed.
  await followConversations({store,bot:BOT,now:1000+followFormerMs+1,current:()=>current,schedulesOf:bb.schedulesOf,retarget:bb.retarget});
  assert.deepEqual(formerThreads(store),[]);
});

test("С141: a conversation that came back to its former thread does not move that thread's schedules away", async () => {
  const store=memoryStore();
  conversationMoved(store,group,"thr_a","thr_b",1000);
  conversationMoved(store,group,"thr_b","thr_a",1100);
  const bb=bbSchedules({thr_a:["auto_x"],thr_b:["auto_y"]});
  await followConversations({store,bot:BOT,now:2000,current:()=>"thr_a",schedulesOf:bb.schedulesOf,retarget:bb.retarget});
  assert.deepEqual(Object.fromEntries(bb.target),{auto_x:"thr_a",auto_y:"thr_a"});
});

test("С141: binding a group topic to another thread remembers the former one by the conversation's address", () => {
  const store=memoryStore();
  store.put("group:project:group-project",true);
  const policy={chatId:-1001,topicId:3,threadId:"thr_one",botId:BOT,botUsername:"bot",ownerOnly:true,requireMention:true,ownerId:7,revision:"one"};
  bindGroupTopic(store,policy,"group-project");
  assert.deepEqual(formerThreads(store),[]);
  bindGroupTopic(store,{...policy,threadId:"thr_two",revision:"two"},"group-project");
  assert.deepEqual(formerThreads(store).map(({threadId,channel,chat,topic})=>({threadId,channel,chat,topic})),
    [{threadId:"thr_one",channel:"telegram",chat:-1001,topic:3}]);
});

test("С141: BB moved the schedule but the answer was lost — the next pass brings its permissions, and only then forgets the former thread", async () => {
  const store=memoryStore();
  conversationMoved(store,group,"thr_old","thr_new",1000);
  store.put(scheduleRequesterKey(BOT,"thr_old","auto_digest"),22);
  store.put(`schedule:legacy-group:${BOT}:thr_old:auto_report`,{owner:7,chat:-1001,topic:3,createdAt:1});
  const bb=bbSchedules({thr_old:["auto_digest","auto_report"]});
  let offline=true;
  const pass=()=>followConversations({store,bot:BOT,now:2000,current:()=>"thr_new",projectOf:async()=>"proj",
    schedulesOf:async(t)=>{if (offline && t==="thr_new") throw Error("offline");return bb.schedulesOf(t);},
    retarget:async(s,to)=>{await bb.retarget(s,to);return false;}});
  await pass();
  assert.deepEqual([...bb.target.values()],["thr_new","thr_new"]);
  await pass();
  assert.equal(formerThreads(store).length,1,"not forgotten while the permissions are not checked");
  offline=false; await pass();
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_new","auto_digest")),22);
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_old","auto_digest")),undefined);
  assert.equal((store.get(`schedule:legacy-group:${BOT}:thr_new:auto_report`) as any).createdBy,"thr_old");
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_digest"),"proj");
  assert.deepEqual(formerThreads(store),[]);
});

test("С141: the bridge restarted between the move and its record; a schedule from elsewhere is not recognized after a move", async () => {
  const store=memoryStore();
  conversationMoved(store,owner,"thr_old","thr_new",1000);
  const target=new Map([["auto_own","thr_old"],["auto_guest","thr_old"]]);
  await followConversations({store,bot:BOT,now:2000,current:()=>"thr_new",projectOf:async()=>"proj",
    schedulesOf:async(t)=>[...target].filter(([,x])=>x===t).map(([id])=>({id,projectId:id==="auto_guest" ? "proj_guest" : "proj"})),
    retarget:async(s)=>{
      if (s.id==="auto_own") assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_own"),"proj","recorded before BB is asked");
      target.set(s.id,"thr_new"); return true;
    }});
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_own"),"proj");
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_guest"),undefined);
});

test("С141: permissions an earlier version left under a former thread are found once; BB is asked only for such a thread", async () => {
  const store=memoryStore();
  store.put(scheduleRequesterKey(BOT,"thr_old","auto_digest"),22);
  store.put(scheduleRequesterKey(BOT,"thr_old","auto_deleted"),23);
  assert.deepEqual(permissionThreads(store as never,BOT),["thr_old"]);
  const bb=bbSchedules({thr_new:["auto_digest","auto_other"]});
  await recoverSchedulePermissions(store as never,BOT,"thr_old","thr_new",bb.schedulesOf);
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_new","auto_digest")),22);
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_new","auto_other")),undefined);
  bb.calls.length=0;
  await recoverSchedulePermissions(store as never,BOT,"thr_clean","thr_new",bb.schedulesOf);
  assert.deepEqual(bb.calls,[]);
});

test("С141: the former thread's project is not known now — nothing moves until it is; a deleted thread keeps what it created itself", async () => {
  const store=memoryStore();
  conversationMoved(store,owner,"thr_old","thr_new",1000);
  const target=new Map([["auto_own","thr_old"],["auto_guest","thr_old"]]);
  let answer:()=>Promise<string|null>=async()=>{throw Error("timeout");};
  const pass=()=>followConversations({store,bot:BOT,now:2000,current:()=>"thr_new",projectOf:()=>answer(),
    schedulesOf:async(t)=>[...target].filter(([,x])=>x===t).map(([id])=>({id,projectId:"proj_former",createdByThreadId:id==="auto_own" ? "thr_old" : "thr_guest"})),
    retarget:async(s)=>{target.set(s.id,"thr_new");return true;}});
  await pass();
  assert.deepEqual([...target.values()],["thr_old","thr_old"]);
  assert.equal(formerThreads(store).length,1);
  answer=async()=>null; await pass();
  assert.deepEqual([...target.values()],["thr_new","thr_new"]);
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_own"),"proj_former");
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_guest"),undefined);
  assert.deepEqual(formerThreads(store),[]);
});

test("С141: a move whose answer was lost is told as done, a refused one as left", async () => {
  const store=memoryStore();
  conversationMoved(store,group,"thr_old","thr_new",1000);
  const bb=bbSchedules({thr_old:["auto_lost","auto_refused"]},["auto_refused"]);
  const notices:any[]=[];
  await followConversations({store,bot:BOT,now:2000,current:()=>"thr_new",projectOf:async()=>"proj",schedulesOf:bb.schedulesOf,
    retarget:async(s,to)=>{await bb.retarget(s,to);return false;},notice:(_f,_t,m,l)=>notices.push([m.map(s=>s.id),l.map(s=>s.id)])});
  assert.deepEqual(notices,[[["auto_lost"],["auto_refused"]]]);
});

test("С141: a schedule 0.9.107 moved with its requester is recognized in its former project; one without a permission is not", () => {
  const store=memoryStore();
  store.put(scheduleRequesterKey(BOT,"thr_new","auto_bound"),22);
  noteScheduleHomes(store as never,BOT,"thr_new","proj_new",[{id:"auto_bound",projectId:"proj_former"},{id:"auto_foreign",projectId:"proj_guest"}]);
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_bound"),"proj_former");
  assert.equal(movedScheduleProject(store as never,BOT,"thr_new","auto_foreign"),undefined);
});

test("С141: BB finishes a move between the two list reads — the permissions still follow or the former thread is kept", async () => {
  const store=memoryStore();
  conversationMoved(store,group,"thr_old","thr_new",1000);
  store.put(scheduleRequesterKey(BOT,"thr_old","auto_slow"),22);
  let at="thr_old", asked=false, reads=0;
  const pass=()=>followConversations({store,bot:BOT,now:2000,current:()=>"thr_new",projectOf:async()=>"proj",
    schedulesOf:async(t)=>{
      const rows=t===at ? [{id:"auto_slow",projectId:"proj"}] : [];
      if (asked && ++reads===1) at="thr_new";   // applied right after the first read that follows the timeout
      return rows;
    },retarget:async()=>{asked=true;return false;}});
  await pass(); await pass();
  assert.equal(store.get(scheduleRequesterKey(BOT,"thr_new","auto_slow")),22);
  assert.deepEqual(formerThreads(store),[]);
});
