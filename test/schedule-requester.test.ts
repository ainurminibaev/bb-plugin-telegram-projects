import assert from "node:assert/strict";
import {test} from "node:test";
import {activeTurn, automationInThread, automationOfRequest, automationStartingTurn, requestsOfTurn} from "../schedule-requester";

const legacy={originPluginId:"automations",input:[{type:"text",text:"[bb automation due:auto_first]\n\nReport"}]};

test("schedule provenance: structured ID wins; old BB fallback needs a trusted automation event", () => {
  assert.equal(automationOfRequest(legacy),"auto_first");
  assert.equal(automationOfRequest({...legacy, automationId:"auto_actual"}),"auto_actual");
  assert.equal(automationOfRequest({...legacy, automationId:""}),undefined);
  assert.equal(automationOfRequest({...legacy, originPluginId:"telegram-projects"}),undefined);
});

test("schedule provenance: a queued or joined request is not the first input of this turn", async () => {
  const scope={kind:"turn",turnId:"turn_now"};
  const events=[
    {type:"turn/completed",seq:1,scope:{kind:"turn",turnId:"turn_before"}},
    {type:"client/turn/requested",seq:2,data:{...legacy,requestId:"req_first"}},
    {type:"turn/started",seq:3,scope,createdAt:100},
    {type:"turn/input/accepted",seq:4,scope,data:{clientRequestId:"req_first"}},
    {type:"client/turn/requested",seq:5,data:{...legacy,automationId:"auto_joined",requestId:"req_joined"}},
    {type:"turn/input/accepted",seq:6,scope,data:{clientRequestId:"req_joined"}},
    {type:"client/turn/requested",seq:7,data:{...legacy,automationId:"auto_queued",requestId:"req_queued"}},
  ];
  const api={list:async ({types,order,limit,afterSeq,beforeSeq}:any)=>events.filter(e=>types.includes(e.type)
     && (afterSeq===undefined || e.seq>Number(afterSeq)) && (beforeSeq===undefined || e.seq<Number(beforeSeq)))
      .sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))} as any;
  const started=await activeTurn(api,"thr_demo");
  assert.ok(started);
  assert.deepEqual(await automationStartingTurn(api,"thr_demo",started),{id:"auto_first"});
});

test("schedule provenance: a BB automation must target the exact current thread", async () => {
  let target="thr_other";
  const sdk={threads:{get:async ()=>({projectId:"proj_demo"})}, plugins:{callRpc:async ()=>({
    id:"auto_first",projectId:"proj_demo",createdAt:101,createdByThreadId:"thr_demo",
    execution:{mode:"agent",targetThreadId:target},
  })}} as any;
  assert.equal(await automationInThread(sdk,"thr_demo","auto_first"),undefined);
  target="thr_demo";
  assert.equal((await automationInThread(sdk,"thr_demo","auto_first"))?.id,"auto_first");
});

test("С141: another project's schedule is this thread's only when the bridge moved it here with the conversation", async () => {
  let target="thr_demo";
  const sdk={threads:{get:async ()=>({projectId:"proj_demo"})}, plugins:{callRpc:async ({input}:any)=>{
    if (input.projectId!=="proj_former") throw Error("automation_not_found");
    return {id:"auto_moved",projectId:"proj_former",createdAt:101,createdByThreadId:"thr_former",execution:{mode:"agent",targetThreadId:target}};
  }}} as any;
  assert.equal(await automationInThread(sdk,"thr_demo","auto_moved"),undefined,"aimed here from elsewhere, not moved by the bridge");
  assert.equal((await automationInThread(sdk,"thr_demo","auto_moved",undefined,"proj_former"))?.projectId,"proj_former");
  assert.equal(await automationInThread(sdk,"thr_demo","auto_moved",undefined,"proj_third"),undefined);
  target="thr_other";
  assert.equal(await automationInThread(sdk,"thr_demo","auto_moved",undefined,"proj_former"),undefined,"the record itself must name this thread");
});

test("the requests of a turn are read from BB: all of them, none, or it cannot tell", async () => {
  const scope={kind:"turn",turnId:"now"};
  const api=(events:any[])=>({list:async ({types,order,limit,afterSeq,beforeSeq}:any)=>events.filter(e=>types.includes(e.type)
     && (afterSeq===undefined || e.seq>Number(afterSeq)) && (beforeSeq===undefined || e.seq<Number(beforeSeq)))
      .sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}) as any;
  const requested=(seq:number,requestId:string)=>({type:"client/turn/requested",seq,data:{requestId}});
  const accepted=(seq:number,clientRequestId:string,turnId="now")=>({type:"turn/input/accepted",seq,scope:{kind:"turn",turnId},data:{clientRequestId}});
  const before=[requested(1,"old"),accepted(2,"old","before"),{type:"turn/completed",seq:3,scope:{kind:"turn",turnId:"before"}}];
  const read=async (...events:any[])=>{ const a=api([...before,...events]);
    return (await requestsOfTurn(a,"thr_demo",(await activeTurn(a,"thr_demo"))!))?.map(r=>r.requestId); };
  const start={type:"turn/started",seq:200,scope,createdAt:1};
  assert.deepEqual(await read(requested(4,"first"),start,accepted(201,"first"),requested(202,"joined"),accepted(203,"joined"),requested(204,"waiting")),["first","joined"]);
  assert.deepEqual(await read(start),[],"the provider began it on its own");
  assert.equal(await read(requested(4,"first"),start),undefined,"handed over, not accepted yet");
  assert.equal(await read(start,accepted(201,"lost")),undefined,"an accepted request that is not in the journal");
  const many=Array.from({length:150},(_,i)=>[requested(300+2*i,`r${i}`),accepted(301+2*i,`r${i}`)]).flat();
  assert.equal((await read(requested(4,"first"),start,accepted(201,"first"),...many))?.length,151,"more than one page");
});
