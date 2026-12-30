import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import {openArchive,withinChars,type FindTold} from "../archive";

// A big archive: what is asked for lies deep under newer messages that share a few letters with it. All names are made up.
const BOT=5, CHAT=-1001;
function big(n:number,text:(i:number)=>string,from=1000) {
  const db=new Database(":memory:"); const a=openArchive(db as any);
  const add=(id:number,said:string,more:any={})=>a.record(BOT,{message:{message_id:id,date:1_700_000_000+id,chat:{id:CHAT,type:"supergroup",title:"Стройка"},
    from:{id:9,first_name:"Вера"},text:said,...more}});
  db.transaction(()=>{ for (let i=0;i<n;i++) add(from+i,text(i)); })();
  return {a,add,find:(q:any,told?:FindTold)=>a.find(BOT,()=>true,q,"UTC",told)};
}

test("a message deeper than 5000 newer ones that share letters with the words is found",()=>{
  const s=big(6000,i=>"договорились о встрече "+i);
  s.add(1,"по договору решили: подрядчик Светлый знак");
  const told:FindTold={};
  assert.deepEqual(s.find({words:"договору подрядчик"},told).map(m=>m.message),[1]);
  assert.equal(told.exactBefore,undefined);
});

test("a message of one person deeper than 5000 newer ones is found by the name",()=>{
  const s=big(5200,i=>"обычное "+i);
  s.add(2,"моё слово",{from:{id:11,first_name:"Марк"}});
  assert.deepEqual(s.find({author:"марк"}).map(m=>m.message),[2]);
});

test("where the tolerant search stops, older messages are looked for by exact words, and the search says so",()=>{
  // Every newer message passes the first selection of the word and fails the check itself.
  const s=big(30_000,i=>"подряд идут дни "+i);
  s.add(3,"подрядчик найден"); s.add(4,"подрятчик с опечаткой");
  const told:FindTold={};
  assert.deepEqual(s.find({words:"подрядчик"},told).map(m=>m.message),[3]);
  assert.ok(told.exactBefore! > 1_700_000_000);
  const near:FindTold={}; s.add(40_000,"подрятчик рядом");
  assert.deepEqual(s.find({words:"подрядчик",last:1},near).map(m=>m.message),[40_000]);
  assert.equal(near.exactBefore,undefined);   // enough was found before the stop
});

test("the answers to a message, and to the answers, by time; the newest when there are many",()=>{
  const s=big(3,i=>"рядом "+i), to=(id:number)=>({reply_to_message:{message_id:id}});
  s.add(10,"берём синий"); s.add(11,"согласен",to(10)); s.add(20,"нет, берём белый",to(11)); s.add(21,"ок",to(20)); s.add(22,"другое",to(12));
  const got=s.a.replies(BOT,CHAT,10,50)!;
  assert.deepEqual([got.message.message,got.replies.map(r=>[r.message,r.replyTo]),got.total],[10,[[11,10],[20,11],[21,20]],3]);
  assert.deepEqual(s.a.replies(BOT,CHAT,10,2)!.replies.map(r=>r.message),[20,21]);
  assert.equal(s.a.replies(BOT,CHAT,10,2)!.total,3);
  assert.equal(s.a.replies(BOT,CHAT,999,5),undefined);
  assert.equal(s.a.replies(BOT,-1002,10,5),undefined);
  s.add(30,"петля",to(31)); s.add(31,"петля",to(30));   // cannot happen in Telegram; must not hang
  assert.equal(s.a.replies(BOT,CHAT,30,5)!.total,1);
});

test("a list keeps to its characters: the newest stay, the hidden are counted, one always comes",()=>{
  const rows=Array.from({length:10},(_,i)=>({i,text:"x".repeat(100)}));
  const got=withinChars(rows,450);
  assert.equal(got.rows.length+got.hidden,10); assert.equal(got.rows.at(-1)!.i,9); assert.ok(got.rows.length===3);
  assert.deepEqual(withinChars(rows,5).rows.map(r=>r.i),[9]);
  assert.deepEqual(withinChars([],5),{rows:[],hidden:0});
});
