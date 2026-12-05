import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {openArchive} from "../archive";
import {coverageScope,resolveReadableChats,searchCoverage} from "../archive-access";

// Mycelium step 1 («не вижу ≠ нет»). Invented IDs only.
const BOT=5, OWNER=7, TEAM=-1001, OTHER=-1002, ALICE=21, BOB=22;
let id=100;
const msg=(chat:number,from:number,text:string,date=1_795_300_000)=>({update_id:++id,message:{message_id:++id,date,
  chat:{id:chat,type:chat<0?"supergroup":"private",title:chat===TEAM?"Команда":chat===OTHER?"Склад":undefined,
    first_name:chat>0?"Лицо"+chat:undefined},from:{id:from,first_name:"Имя"+from},text}});

function fill() {
  const a=openArchive(new Database(":memory:") as any);
  a.record(BOT,msg(TEAM,ALICE,"поручение: сверить отчёт"));
  a.record(BOT,msg(ALICE,ALICE,"отчёт сверен, всё сделано"));
  a.record(BOT,msg(BOB,BOB,"привет"));
  a.record(BOT,msg(OTHER,BOB,"склад"));
  return a;
}

test("chatsIn lists the chats of a period by number and title, without text",()=>{
  const a=fill();
  a.record(BOT,msg(-1003,BOB,"давно",1_700_000_000));
  const all=a.chatsIn(BOT,{},"UTC").map(c=>c.chat).sort((x,y)=>x-y);
  assert.deepEqual(all,[-1003,OTHER,TEAM,ALICE,BOB]);
  const recent=a.chatsIn(BOT,{from:"2026-11-01"},"UTC").map(c=>c.chat);
  assert.ok(!recent.includes(-1003));
  for (const c of a.chatsIn(BOT,{},"UTC")) assert.deepEqual(Object.keys(c).sort(),["chat","title","type"]);
});

test("a group with separate memory: an empty search over closed places is incomplete, not «нет», without numbers",()=>{
  const a=fill();
  const readable=(chat:number)=>chat===TEAM;
  const messages=a.find(BOT,readable,{words:"сверен"},"UTC");
  assert.equal(messages.length,0);
  const cov=searchCoverage(a.chatsIn(BOT,{},"UTC"),readable,{kind:"group",chat:TEAM},messages.length);
  assert.equal(cov.complete,false);
  assert.deepEqual(cov.searched,{groups:1,privates:0});
  // Outside the owner's conversation: no counts and no titles of closed places — only that some exist.
  assert.equal(cov.closed,undefined);
  assert.match(cov.note!,/неполный.*не значит «нет».*в личках и других группах/);
  const json=JSON.stringify(cov);
  for (const secret of ["сверен","Склад","Лицо","Имя"]) assert.ok(!json.includes(secret),secret);
});

test("the owner's conversation: other people's private chats are named as closed, by title only",()=>{
  const a=fill();
  const readable=(chat:number)=>chat<0 || chat===OWNER;
  const cov=searchCoverage(a.chatsIn(BOT,{},"UTC"),readable,{kind:"owner"},0);
  assert.equal(cov.complete,false);
  assert.deepEqual(cov.searched,{groups:2,privates:0});
  assert.equal(cov.closed.privates,2);
  assert.equal(cov.closed.titles?.length,2);
  assert.ok(!JSON.stringify(cov).includes("сверен"));
});

test("everything readable: complete, no note",()=>{
  const a=fill();
  const cov=searchCoverage(a.chatsIn(BOT,{},"UTC"),()=>true,{kind:"owner"},1);
  assert.equal(cov.complete,true);
  assert.equal(cov.note,undefined);
  assert.equal(cov.closed,undefined);
});

test("review 2 · a filter by chat counts coverage over the same places: every group open → complete both ways",async()=>{
  // The reviewer's probe: a person's conversation, two groups in the archive, membership «member» for both.
  const a=openArchive(new Database(":memory:") as any);
  a.record(BOT,msg(TEAM,ALICE,"раз"));
  a.record(BOT,msg(OTHER,ALICE,"два"));
  const c={kind:"person" as const,subject:ALICE};
  const chatsIn=(q:any)=>a.chatsIn(BOT,q,"UTC");
  const store={get:()=>undefined,list:()=>[]} as any;
  const lookup=async()=>({status:"member"});
  // General search: rights for every candidate; filter by one group: rights resolved for that group only.
  const all=await resolveReadableChats(store,a,BOT,OWNER,c,lookup);
  const one=await resolveReadableChats(store,a,BOT,OWNER,c,lookup,undefined,[TEAM]);
  assert.equal(searchCoverage(coverageScope(chatsIn,c,{}),all,c,1).complete,true);
  assert.equal(searchCoverage(coverageScope(chatsIn,c,{chat:String(TEAM)}),one,c,1).complete,true);
  // A closed chat named by number is still reported closed.
  const shut=await resolveReadableChats(store,a,BOT,OWNER,c,async()=>({status:"left"}),undefined,[OTHER]);
  assert.equal(searchCoverage(coverageScope(chatsIn,c,{chat:String(OTHER)}),shut,c,0).complete,false);
});
