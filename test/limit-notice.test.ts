import test from "node:test";
import assert from "node:assert/strict";
import {failedTurnLine,TURN_FAILED} from "../limit-notice";
const NOW=Date.parse("2026-12-26T10:00:00Z"), RESET="2026-12-26T21:58:52Z";
function world(o:{category?:string;turn?:string;windows?:any[];silent?:boolean}={}) {
  const rows=new Map<string,any>(), sent:any[]=[]; let asked=0, now=NOW;
  const store={get:(k:string)=>rows.get(k),put:(k:string,v:any)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)}} as any;
  const sdk={threads:{get:async()=>({providerId:"codex",environmentId:"env"}),events:{list:async()=>[{type:"provider/error",scope:{kind:"turn",turnId:o.turn ?? "turn"},
    data:{errorInfo:{category:o.category ?? "rate-limit"}}}]}},environments:{get:async()=>({hostId:"host"})},
    system:{usageLimits:async()=>{asked++;return {codex:{status:"ok",windows:o.windows ?? [{usedPercent:100,resetsAt:RESET},{usedPercent:40,resetsAt:"2026-12-30T00:00:00Z"}]}};}}} as any;
  const transport=(chat:number)=>(async(_:string,p:any)=>{if (o.silent) throw Error("down"); sent.push({chat,text:p.text});return {message_id:1};}) as any;
  return {sent,asked:()=>asked,go:(turn="turn")=>failedTurnLine({store,sdk,bot:5,owner:7,transport,now:()=>now},"thr",turn),later:(ms:number)=>{now+=ms;},o};
}
test("a used-up limit is said with the time it opens; the owner hears once",async()=>{
  const w=world();
  for (let i=0;i<3;i++) assert.match(await w.go(),/Кончился лимит модели.*после 27 декабря.*00:59 МСК/);
  assert.equal(w.sent.length,1); assert.equal(w.sent[0].chat,7); assert.match(w.sent[0].text,/никому не отвечаю/); assert.equal(w.asked(),1);
  w.later(14*3600_000); w.o.windows=[{usedPercent:100,resetsAt:"2026-12-28T00:00:00Z"}];
  await w.go(); assert.equal(w.sent.length,2,"the next limit is news again");
});
test("another failure, or a limit of another turn, keeps the usual words",async()=>{
  assert.equal(await world({category:"overloaded"}).go(),TURN_FAILED);
  const w=world({turn:"earlier"}); assert.equal(await w.go(),TURN_FAILED); assert.equal(w.sent.length,0);
});
test("the time is not known: no time is promised, the owner hears once a day",async()=>{
  const w=world({windows:[{usedPercent:99,resetsAt:RESET}]});
  assert.match(await w.go(),/пока не знаю/); await w.go(); assert.equal(w.sent.length,1);
  w.later(25*3600_000); await w.go(); assert.equal(w.sent.length,2);
});
test("a line the owner did not get is tried again",async()=>{
  const w=world({silent:true}); await w.go(); w.o.silent=false; await w.go(); assert.equal(w.sent.length,1);
});
