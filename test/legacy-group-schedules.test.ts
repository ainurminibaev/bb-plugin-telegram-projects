import assert from "node:assert/strict";
import {test} from "node:test";
import type {Store} from "../model";
import {legacyScheduleChat,legacyScheduleMigrationKey,legacyScheduleTargetAllowed,migrateLegacyGroupSchedules,moveSchedulePermissions,movedScheduleProject,
  scheduleBindingCutoff,scheduleRequesterRefusal} from "../legacy-group-schedules";
import {recordScheduleRequester,resolveScheduleRequester,scheduleRequesterKey,sendRefusal} from "../send-command";
import {pendingGroupKey} from "../rights";

const bot=11,owner=22,chat=-333,topic=0,thread="thr_group",project="proj_group";
const caller={kind:"group",chat,topic} as const;
const policy={botId:bot,ownerId:owner,chatId:chat,topicId:topic,threadId:thread,projectId:project};
const policyKey=`group:policy:${chat}:${topic}`, visibility=`visibility:${bot}:group:${chat}`;
type AgentSchedule=Parameters<typeof legacyScheduleChat>[5];
const schedule:AgentSchedule={id:"auto_old",projectId:project,createdAt:scheduleBindingCutoff-1,createdByThreadId:thread,
  execution:{mode:"agent",targetThreadId:thread}};

function fixture(rows:unknown[]=[schedule]) {
  const map=new Map<string,any>();
  const store:Store={get:key=>map.get(key),put:(key,value)=>{map.set(key,value);},del:key=>{map.delete(key);},
    list:prefix=>[...map].filter(([key])=>key.startsWith(prefix)).map(([key,value])=>({key,value})),atomic:fn=>fn()};
  store.put(policyKey,policy);
  store.put("group:thread:"+thread,policyKey);
  store.put(visibility,{chat,title:"Test forum"});
  const calls:string[]=[];
  const sdk={plugins:{callRpc:async ({method,input,outputSchema}:any)=>{
    calls.push(input.targetThreadId);
    assert.equal(method,"automations_list");
    return outputSchema.parse(rows);
  }},threads:{get:async ({threadId}:any)=>{assert.equal(threadId,thread);return {projectId:project};}}} as any;
  const migrate=(current=()=>true)=>migrateLegacyGroupSchedules(store,sdk,bot,owner,current);
  const scope=(a=schedule)=>legacyScheduleChat(store,bot,owner,caller,thread,a);
  return {store,sdk,migrate,scope,calls};
}

test("pre-0.9.88 group schedule restores another topic, never becomes an owner request",async()=>{
  const {store,migrate,scope,calls}=fixture();
  assert.equal(scope(),undefined);
  await migrate();
  await migrate();
  assert.deepEqual(calls,[thread]);
  assert.equal(scope(),chat);
  assert.equal(resolveScheduleRequester(store,bot,owner,caller,thread,schedule.id),undefined);
  const target={chat,topic:888};
  assert.equal(legacyScheduleTargetAllowed(chat,target),true);
  assert.equal(await sendRefusal(store,bot,owner,caller,target,()=>[],undefined,undefined,false,undefined,[],true),undefined);
  assert.equal(legacyScheduleTargetAllowed(chat,{chat:-444}),false);
  assert.equal(legacyScheduleTargetAllowed(chat,{chat:owner}),false);
  assert.equal(legacyScheduleTargetAllowed(chat,{chat:55}),false);
  assert.equal(legacyScheduleTargetAllowed(chat,target,"ask_other"),false);
});

test("only old schedules created by and targeted to the real group thread in its project are migrated",async()=>{
  const bad=[
    {...schedule,id:"auto_new",createdAt:scheduleBindingCutoff},
    {...schedule,id:"auto_creator",createdByThreadId:"thr_other"},
    {...schedule,id:"auto_unknown",createdByThreadId:null},
    {...schedule,id:"auto_target",execution:{mode:"agent",targetThreadId:"thr_other"}},
    {...schedule,id:"auto_project",projectId:"proj_other"},
  ];
  const {migrate,scope}=fixture([schedule,...bad,{problem:"invalid-stored-data"},{execution:{mode:"script"}}]);
  await migrate();
  assert.equal(scope(),chat);
  for (const candidate of bad) assert.equal(scope(candidate as AgentSchedule),undefined,candidate.id);
  assert.equal(scope({...schedule,createdAt:scheduleBindingCutoff-2}),undefined);
});

test("existing binding wins; current moderation, membership record and direct thread claim are checked",async()=>{
  const {store,migrate,scope}=fixture();
  const bound={...schedule,id:"auto_bound"};
  const other=fixture([schedule,bound]);
  assert.ok(recordScheduleRequester(other.store,bot,owner,thread,owner,bound.id));
  await other.migrate();
  assert.equal(other.scope(bound),undefined);
  assert.equal(resolveScheduleRequester(other.store,bot,owner,caller,thread,bound.id),owner);
  await migrate();
  assert.equal(scope(),chat);
  store.put(pendingGroupKey(bot,chat),{state:"denied"});
  assert.equal(scope(),undefined);
  store.del(pendingGroupKey(bot,chat));
  store.del(visibility);
  assert.equal(scope(),undefined);
  store.put(visibility,{chat});
  store.put(policyKey,{...policy,threadId:"thr_moved"});
  assert.equal(scope(),undefined);
  store.put(policyKey,{...policy,ownerId:77});
  assert.equal(scope(),undefined);
});

test("pending group at startup gets no grant, even if later approved",async()=>{
  const {store,migrate,scope,calls}=fixture();
  store.put(pendingGroupKey(bot,chat),{state:"pending"});
  await migrate();
  store.del(pendingGroupKey(bot,chat));
  await migrate();
  assert.equal(scope(),undefined);
  assert.deepEqual(calls,[]);
});

test("RPC failure or identity change does not seal a partial migration",async()=>{
  const {store,sdk,migrate,scope}=fixture();
  const original=sdk.plugins.callRpc;
  sdk.plugins.callRpc=async ()=>{throw Error("unavailable");};
  await assert.rejects(migrate(),/unavailable/);
  assert.equal(store.get(legacyScheduleMigrationKey(bot,owner)),undefined);
  let current=true;
  sdk.plugins.callRpc=async (args:unknown)=>{current=false;return original(args);};
  await migrate(()=>current);
  assert.equal(store.get(legacyScheduleMigrationKey(bot,owner)),undefined);
  assert.equal(scope(),undefined);
  sdk.plugins.callRpc=original;
  await migrate();
  assert.equal(scope(),chat);
});

test("refusal describes recreation in the same Telegram conversation, binding and removing the old schedule",()=>{
  assert.match(scheduleRequesterRefusal,/^schedule_requester_not_allowed:/);
  assert.match(scheduleRequesterRefusal,/в этом же Telegram-разговоре.*bind-schedule.*после успешной привязки удали старое/);
});

test("С141: the permission of an old schedule goes with the conversation to a thread of another project",async()=>{
  const {store,migrate}=fixture();
  await migrate();
  const next="thr_next", moved={...schedule,execution:{mode:"agent",targetThreadId:next}} as AgentSchedule;
  const nextPolicy={...policy,threadId:next,projectId:"proj_next"};
  store.put(policyKey,nextPolicy); store.put("group:thread:"+next,policyKey);
  const scope=(a:AgentSchedule=moved)=>legacyScheduleChat(store,bot,owner,caller,next,a);
  assert.equal(scope(),undefined,"before the move it has no permission in the new thread");
  moveSchedulePermissions(store,bot,thread,next,moved);
  assert.equal(scope(),chat);
  assert.equal(legacyScheduleChat(store,bot,owner,caller,thread,schedule),undefined,"the former thread keeps none");
  assert.equal(scope({...moved,id:"auto_other"}),undefined,"only the schedule that had it");
  assert.equal(scope({...moved,createdAt:moved.createdAt!-1}),undefined);
  assert.equal(scope({...moved,projectId:"proj_foreign"}),undefined);
  assert.equal(scope({...moved,createdByThreadId:"thr_foreign"}),undefined);
  // A second move still knows the thread and the project the schedule was made in.
  store.put(policyKey,{...nextPolicy,threadId:"thr_third",projectId:"proj_third"}); store.put("group:thread:thr_third",policyKey);
  moveSchedulePermissions(store,bot,next,"thr_third",moved);
  assert.equal(legacyScheduleChat(store,bot,owner,caller,"thr_third",{...moved,execution:{mode:"agent",targetThreadId:"thr_third"}} as AgentSchedule),chat);
});

test("С141: a schedule without any permission gets none by moving; the requester moves as recorded",()=>{
  const {store}=fixture([]);
  moveSchedulePermissions(store,bot,thread,"thr_next",{id:"auto_plain",projectId:project});
  assert.deepEqual(store.list("schedule:"),[]);
  store.put(scheduleRequesterKey(bot,thread,"auto_bound"),55);
  moveSchedulePermissions(store,bot,thread,"thr_next",{id:"auto_bound",projectId:project});
  assert.equal(movedScheduleProject(store,bot,"thr_next","auto_bound"),project);
  assert.deepEqual(store.list<number>("schedule:req:").map(r=>[r.key.includes("thr_next"),r.value]),[[true,55]]);
});
