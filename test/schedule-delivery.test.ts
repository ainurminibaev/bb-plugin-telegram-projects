import test from "node:test";
import assert from "node:assert/strict";
import {deliverScheduledResults} from "../group-schedule";
import {migrateGroupChat} from "../group-migration";
import {moveSchedulePermissions} from "../legacy-group-schedules";
import {TelegramFailure} from "../model";
import {ReplyRoutes,routeMarker} from "../reply-routing";
import {bindSchedule,parseBindArgs} from "../schedule-bind";
import {HELD_NOTE,HELD_NOTE_MS,ScheduleDelivery,addressedRunActive,holdForSchedule,placeRight,placedByOthers,recordAddress} from "../schedule-delivery";
import {recordScheduleRequester,scheduleRequesterKey,toOwnChat} from "../send-command";
import {setAccess} from "../rights";

const BOT=5, OWNER=100, MIRA=201, GUEST=202, GROUP=-1001, OTHER=-1002, AUTO="auto_report";
const signal=new AbortController().signal;

function memoryStore() {
  const rows=new Map<string,string>();
  // Values go through JSON as in the real store.
  return {rows,get:<T>(k:string)=>(rows.has(k) ? JSON.parse(rows.get(k)!) : undefined) as T,put:(k:string,v:unknown)=>{rows.set(k,JSON.stringify(v));},
    del:(k:string)=>{rows.delete(k);},list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:JSON.parse(v) as T})),atomic:(fn:()=>void)=>fn()};
}
function fixture() {
  const store=memoryStore() as any;
  for (const [chat,title] of [[GROUP,"Проект"],[OTHER,"Отчёты"]] as const) store.put(`visibility:${BOT}:group:${chat}`,{chat,title});
  store.put(`group:policy:${GROUP}:7`,{chatId:GROUP,topicId:7,threadId:"t",botId:BOT,ownerId:OWNER});
  store.put("group:thread:t",`group:policy:${GROUP}:7`);
  const events:Record<string,any[]>={t:[{seq:1,type:"turn/completed",scope:{kind:"turn",turnId:"old"},data:{status:"completed"},createdAt:1}]};
  const f:any={store,events,sent:[] as any[],told:[] as any[],logged:[] as string[],fail:undefined as undefined|((method:string,body:any)=>unknown),time:1_000_000,right:async()=>({}),reachable:()=>true,filesOf:[] as any[],queue:[] as any[],known:[{id:AUTO}] as any[]};
  const ev=(thread:string,type:string,data:any,turnId?:string)=>(events[thread]??=[]).push({seq:(events[thread].length ?? 0)+1,type,data,createdAt:f.time,
    scope:turnId ? {kind:"turn",turnId} : {kind:"thread"}});
  const list=async(q:any)=>{
    if (q.threadId==="deleted") throw Error("404 thread not found");
    const found=(events[q.threadId] ?? []).filter(e=>e.seq>Number(q.afterSeq ?? 0) && e.seq<Number(q.beforeSeq ?? Infinity) && (!q.types || q.types.includes(e.type)));
    if (f.broken) throw Error("503");
    return (q.order==="desc" ? [...found].reverse() : found).slice(0,Number(q.limit ?? 100));
  };
  const tg=()=>(async(method:string,p:any)=>{
    const error=f.fail?.(method,p); if (error) throw error;
    f.sent.push({method,...p});
    const row={...p,message_id:f.sent.length,chat:{id:p.chat_id}};
    if (method==="sendMediaGroup") return JSON.parse(JSON.stringify(p.media)).map((_:any,i:number)=>({message_id:f.sent.length*10+i,chat:{id:p.chat_id},message_thread_id:p.message_thread_id,media_group_id:"g",photo:[{file_id:"x"}]}));
    if (method==="sendPhoto") return {...row,photo:[{file_id:"x"}]};
    if (method==="sendDocument") return {...row,document:{file_id:"d",file_size:p.document.size}};
    return row;
  }) as any;
  const make=()=>new ScheduleDelivery({store,bot:()=>BOT,owner:()=>OWNER,tg,events:list,now:()=>f.time,right:(a,p)=>f.right(a,p),reachable:p=>f.reachable(p),
    placeName:p=>`место ${p.chat}/${p.topic}`,scheduleName:async()=>"Отчёт",files:async(_t,_h,text)=>({text,files:f.filesOf}),log:(line:string)=>{ f.logged.push(line); },toAgent:async(thread:string,text:string,mark?:string)=>{ if (f.deaf) throw Error("404"); f.told.push([thread,text,mark]); },queued:async()=>f.queue,schedules:async()=>f.known,
    read:async x=>{ const data=new Blob(["data"]); return {name:x.name,kind:x.photo ? "photo" : "document",data,sha256:"0",bytes:data.size}; }});
  f.d=make(); f.restart=()=>{f.d=make();};
  f.read=()=>deliverScheduledResults(store,{threads:{events:{list},get:async()=>({id:"child",parentThreadId:"t"})}} as any,tg,signal,()=>true,undefined,f.d);
  f.pass=async()=>{ await f.read(); await f.d.pump(signal,()=>true); };
  f.ev=ev;
  f.start=(turn:string,o:any={})=>{ f.time+=1; const thread=o.thread ?? "t";
    // BB asks the bridge before every dispatch.
    if (!o.missed) f.d.admitted({thread:{id:thread},attempt:"start-turn",originPluginId:"automations",initiator:"user",queuedMessages:[],input:{blocks:[{type:"text",text:`[bb automation due:${o.automation ?? AUTO}]\nсделай`}]}});
    ev(thread,"client/turn/requested",{requestId:"r"+turn,originPluginId:"automations",input:[{type:"text",text:`[bb automation due:${o.automation ?? AUTO}]\nсделай`}],...o.request});
    ev(thread,"turn/input/accepted",{clientRequestId:"r"+turn},turn); };
  f.end=(turn:string,text:string,thread="t",status="completed")=>{ ev(thread,"item/completed",{item:{type:"agentMessage",text}},turn); ev(thread,"turn/completed",{status},turn); };
  f.run=async(turn:string,text:string,o:any={})=>{ f.start(turn,o); f.end(turn,text,o.thread); await f.pass(); };
  f.to=(places:any[],by=MIRA,thread="t")=>places.forEach((p,i)=>recordAddress(store,BOT,AUTO,{by,home:{kind:"group",chat:GROUP,topic:7},thread,place:{channel:"telegram",topic:0,...p},add:i>0},f.time));
  f.show=()=>f.d.show(AUTO).runs[0];
  // What `send` does in a run: the place's own run, Telegram's answers counted, then the end of the command.
  f.cmd=async(turn:string,place:any,text:string,o:any={})=>{
    const thread=o.thread ?? "t", run=o.run ?? (await f.d.commandRuns(thread,{id:turn,at:f.time},o.joined ? undefined : AUTO))[0];
    const c=f.d.command(thread,run,{channel:"telegram",topic:0,...place},text);
    const go=c.through(tg() as any)("sendMessage",{chat_id:place.chat,...(place.topic && {message_thread_id:place.topic}),text});
    if (o.hold) return {go,done:()=>c.done()};
    try { await go; return true; } catch { return false; } finally { c.done(); }
  };
  /** The note begins a turn of its own (or joins `into`), and the agent ends it with these words. */
  f.note=(turn:string,into=turn,thread="t")=>{ const [,text,mark]=f.told.at(-1); ev(thread,"client/turn/requested",{requestId:"n"+turn,originPluginId:"telegram-projects",input:[{type:"text",text},{type:"text",visibility:"agent-only",text:mark}]});
    ev(thread,"turn/input/accepted",{clientRequestId:"n"+turn},into); };
  f.reply=async(turn:string,text:string,thread="t")=>{ f.note(turn,turn,thread); f.end(turn,text,thread); await f.pass(); await f.pass(); };
  f.brief=()=>f.sent.map((p:any)=>[p.chat_id,p.message_thread_id ?? 0,p.text]);
  return f;
}
const refuse=(code:string,retry=30)=>new TelegramFailure(code,retry);
const noAnswer=()=>new TelegramFailure("network",1,true);

test("the result goes only to the recorded place, once",async()=>{
  for (const place of [{chat:GROUP,topic:9},{chat:OTHER},{chat:MIRA}]) {
    const f=fixture(); f.to([place]); await f.pass();
    await f.run("a","Итог"); await f.pass(); await f.pass();
    assert.deepEqual(f.brief(),[[place.chat,(place as any).topic ?? 0,"Итог"]]);
    assert.equal(f.show().state,"delivered"); assert.deepEqual(f.show().places[0].messageIds,[1]); assert.match(f.show().places[0].at+f.show().at,/^\d{4}-\d\d-\d\dT.*Z\d{4}-.*Z$/);
  }
});
test("without a record the result goes to its own chat as before, with its outcome kept",async()=>{
  const f=fixture(); await f.pass(); await f.run("a","Итог"); await f.pass();
  assert.deepEqual(f.brief(),[[GROUP,7,"Итог"]]);
  assert.equal(f.d.show(AUTO).placed,false); assert.equal(f.show().state,"delivered");
  await f.run("b","NO_REPLY"); assert.equal(f.show().state,"silent"); assert.equal(f.sent.length,1);
  f.fail=()=>new TelegramFailure("telegram_429",1); f.start("c"); f.end("c","Ещё"); await assert.rejects(f.read());
  assert.equal(f.show().state,"waiting"); f.fail=undefined; await f.pass();
  assert.equal(f.show().state,"delivered"); assert.equal(f.sent.length,2);
});
test("several places are independent: one refusal neither stops nor repeats the others",async()=>{
  const f=fixture(); f.to([{chat:OTHER},{chat:GROUP,topic:9},{chat:MIRA}]); await f.pass();
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? refuse("topic_missing") : undefined;
  await f.run("a","Итог"); await f.pass();
  assert.deepEqual(f.brief().slice(0,2),[[OTHER,0,"Итог"],[MIRA,0,"Итог"]]);
  assert.equal(f.sent.length,3); assert.equal(f.sent[2].chat_id,MIRA); assert.match(f.sent[2].text,/этой темы больше нет/);
  assert.equal(f.show().state,"failed"); assert.deepEqual(f.show().places.map((p:any)=>p.state),["delivered","failed","delivered"]);
  // The same lasting refusal is told once; after a recovery it is news again.
  await f.run("b","Итог 2"); assert.equal(f.sent.length,5);
  f.fail=undefined; await f.run("c","Итог 3"); assert.equal(f.sent.length,8);
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? refuse("topic_missing") : undefined;
  await f.run("d","Итог 4"); assert.equal(f.sent.length,11);
});
test("the bridge's own note joins a run while its result is being written: NO_REPLY to the note does not take the result back",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  const note=()=>{ f.ev("t","client/turn/requested",{requestId:"note",originPluginId:"telegram-projects",input:[{type:"text",text:"[bb-telegram-promise-note]"}]});
    f.ev("t","turn/input/accepted",{clientRequestId:"note"},"a"); };
  f.start("a"); note(); f.ev("t","item/completed",{item:{type:"agentMessage",text:"Отчёт готов"}},"a"); f.end("a","NO_REPLY"); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Отчёт готов"]]); assert.equal(f.show().state,"delivered");
});

test("NO_REPLY and an empty result are silent",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  await f.run("a","NO_REPLY"); assert.equal(f.show().state,"silent"); assert.equal(f.sent.length,0);
});
test("a run that sent its result itself and ended with «отправил» gives one message; the rest is kept, not posted",async()=>{
  for (const [last,unsent] of [["Отправил",true],["Итог готов.",false],["NO_REPLY",false],["Отправил.\n\nNO_REPLY",false]] as const) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
    assert.equal(await f.cmd("a",{chat:OTHER},"**Итог** готов"),true); assert.equal(f.show().state,"running");
    f.end("a",last); await f.pass(); await f.pass(); f.restart(); await f.pass();
    assert.deepEqual(f.brief(),[[OTHER,0,"**Итог** готов"]],last);
    const [place]=f.show().places; assert.equal(f.show().state,"delivered"); assert.deepEqual(place.messageIds,[1]); assert.equal(place.sentByRun,true);
    assert.equal(place.unsentText,unsent ? last : undefined);
    // The agent hears of it once; its NO_REPLY to that is the end.
    assert.equal(f.told.length,unsent ? 1 : 0,last);
    if (unsent) { f.ev("t","client/turn/requested",{requestId:"n",originPluginId:"telegram-projects",input:[{type:"text",text:f.told[0][1]}]}); f.ev("t","turn/input/accepted",{clientRequestId:"n"},"n"); f.end("n","NO_REPLY"); }
    await f.pass(); await f.pass(); assert.equal(f.sent.length,1); assert.equal(f.told.length,unsent ? 1 : 0);
  }
});
test("each place is counted apart: the last message goes only where the run did not write",async()=>{
  const f=fixture(); f.to([{chat:OTHER},{chat:MIRA}]); await f.pass(); f.start("a"); await f.pass();
  await f.cmd("a",{chat:OTHER},"Коротко"); f.end("a","Подробно"); await f.pass(); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Коротко"],[MIRA,0,"Подробно"]]);
  assert.deepEqual(f.show().places.map((p:any)=>[p.chat,p.state,p.unsentText]),[[OTHER,"delivered","Подробно"],[MIRA,"delivered",undefined]]);
});
test("a last message that differs from what the run sent is not posted, and the agent hears so once",async()=>{
  const last="Отчёт разобран. Кому его передать?";
  // With a recorded place and in the thread's own chat without a record.
  for (const [place,to] of [[{chat:OTHER},"--chat "+OTHER],[{chat:MIRA},"--person "+MIRA],[undefined,`--chat ${GROUP} --topic 7`]] as const) {
    const f=fixture(); if (place) f.to([place]); await f.pass(); f.start("a"); await f.pass();
    await f.cmd("a",place ?? {chat:GROUP,topic:7},"Дело закрыто"); f.end("a",last); await f.pass(); await f.pass(); f.restart(); await f.pass();
    assert.equal(f.sent.length,1); assert.equal(f.told.length,1,to); assert.equal(f.told[0][0],"t");
    assert.match(f.told[0][1],/не ушло: «Отчёт разобран\. Кому его передать\?».*NO_REPLY/); assert.match(f.told[0][1],/любой другой текст уйдёт в чат/);
    // Its plain answer goes to that place, once, and nothing is said after it.
    await f.reply("n","Кому передать отчёт?"); f.restart(); await f.pass(); assert.equal(f.told.length,1);
    assert.deepEqual(f.brief().slice(1),[[place?.chat ?? GROUP,place ? 0 : 7,"Кому передать отчёт?"]],to);
  }
});
test("the answer to the note: NO_REPLY, nothing and the words already sent do not go; a turn it only joined, a broken one and one that wrote itself say nothing",async()=>{
  const asked=async(places:any[]=[{chat:OTHER}])=>{ const f=fixture(); f.to(places); await f.pass(); f.start("a"); await f.pass(); for (const p of places) await f.cmd("a",p,"Дело закрыто"); f.end("a","Дело закрыто. Кому передать?"); await f.pass(); await f.pass();
    assert.equal(f.told.length,1); f.sent.length=0; return f; };
  for (const text of ["NO_REPLY","","**Дело** закрыто."]) { const f=await asked(); await f.reply("n",text); assert.deepEqual(f.brief(),[],text); assert.equal(f.told.length,1); }
  const joined=await asked(); joined.start("b",{automation:"auto_other"}); joined.note("n","b"); joined.end("b","Чужой итог"); await joined.pass(); await joined.pass(); assert.ok(!joined.brief().some((x:any)=>x[0]===OTHER));
  const broken=await asked(); broken.note("n"); broken.end("n","Кому?","t","failed"); await broken.pass(); assert.deepEqual(broken.brief(),[]);
  // BB repeats the broken turn: the answer is the same note's.
  broken.ev("t","client/turn/requested",{requestId:"again",originPluginId:null,initiator:"system",retryOfRequestId:"nn",input:[]}); broken.ev("t","turn/input/accepted",{clientRequestId:"again"},"n2"); broken.end("n2","Кому?"); await broken.pass(); await broken.pass();
  assert.deepEqual(broken.brief(),[[OTHER,0,"Кому?"]]);
  const wrote=await asked(); wrote.note("n"); wrote.store.put("group:sent-in-turn:t",{chat:OTHER,topic:0,sent:[{t:"кому передать",at:wrote.time+1}]}); wrote.time+=5; wrote.end("n","Спросил, кому передать."); await wrote.pass(); await wrote.pass();
  assert.deepEqual(wrote.brief(),[]); assert.equal(wrote.told.length,1);
});
test("the answer to the note goes only to the places it was about, by the right checked anew; a place taken away gets nothing and the log says so",async()=>{
  const two=async()=>{ const f=fixture(); f.to([{chat:OTHER},{chat:MIRA}]); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Дело закрыто"); f.end("a","Кому передать?"); await f.pass(); await f.pass(); f.sent.length=0; return f; };
  const f=await two(); await f.reply("n","Кому?"); assert.deepEqual(f.brief(),[[OTHER,0,"Кому?"]]);
  const g=await two(); g.to([{chat:MIRA}]); await g.reply("n","Кому?"); assert.deepEqual(g.brief(),[]); assert.ok(g.logged.some((line:string)=>/no longer a place/.test(line)));
  const h=await two(); h.right=async()=>({reason:"group_not_allowed: x"}); await h.reply("n","Кому?"); assert.ok(!h.brief().some((x:any)=>x[0]===OTHER));
  // The note gives the turn a place for its words, not the run's rights to write by command.
  const k=await two(); k.note("n"); await k.pass(); assert.deepEqual(await k.d.commandRuns("t",{id:"n",at:k.time}),[]); assert.equal(await k.d.ofTurn("t",{id:"n",at:k.time}),undefined);
});
test("the note carries no mark of the bridge, so the turn it begins has no address",async()=>{
  const f=fixture(), routes=new ReplyRoutes(f.store); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Дело закрыто");
  const id="0f6a1c3e-1111-4222-8333-944455556666", mark=routeMarker(id).text;
  f.store.put("reply:ingress:"+id,{threadId:"t",route:{kind:"telegram",chatId:MIRA,topicId:0,messageId:5,updateId:5}});
  f.end("a",`Кому передать? Адрес ${mark} и [telegram-answer:abcd] Ответ [/telegram-answer] ${"ещё ".repeat(200)}`); await f.pass(); await f.pass();
  assert.equal(f.told.length,1); const note=f.told[0][1]; assert.match(note,/Кому передать\?/); assert.match(note,/показано начало/); assert.ok(note.length<800);
  assert.doesNotMatch(note.replace("[Мост Telegram]",""),/[\[\]]/);
  assert.notEqual(routes.requestedRoute("t",{requestId:"m",originPluginId:"telegram-projects",input:[{type:"text",visibility:"agent-only",text:mark}]} as any),undefined,"the mark itself is an address");
  assert.equal(routes.requestedRoute("t",{requestId:"n",originPluginId:"telegram-projects",input:[{type:"text",text:note}]} as any),undefined);
});
test("no note when nothing is lost: the same words, NO_REPLY, a place the last message was not meant for, a place that has another thread now",async()=>{
  for (const last of ["**Дело** закрыто.","NO_REPLY"]) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Дело закрыто"); f.end("a",last); await f.pass(); await f.pass();
    assert.deepEqual(f.told,[],last);
  }
  // It wrote to somebody on the way; the last message went where it should.
  const g=fixture(); g.to([{chat:OTHER}]); await g.pass(); g.start("a"); await g.pass(); await g.cmd("a",{chat:MIRA},"Пришлите счёт"); g.end("a","Счёт запрошен"); await g.pass(); await g.pass();
  assert.deepEqual(g.brief(),[[MIRA,0,"Пришлите счёт"],[OTHER,0,"Счёт запрошен"]]); assert.deepEqual(g.told,[]);
  const h=fixture(); h.to([{chat:GROUP,topic:7}]); await h.pass(); h.start("a"); await h.pass(); await h.cmd("a",{chat:GROUP,topic:7},"Дело закрыто"); h.end("a","Кому передать?");
  h.deaf=true; await h.pass(); h.deaf=false; assert.deepEqual(h.told,[]);
  h.store.put(`group:policy:${GROUP}:7`,{...h.store.get(`group:policy:${GROUP}:7`),threadId:"new"}); h.time+=61_000; await h.pass(); await h.pass(); assert.deepEqual(h.told,[]);
});
test("a file named in the last message is not the words of the command; an unreachable thread is tried again, for a day",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Отчёт готов"); f.end("a","Отчёт готов [отчёт](outputs/a.pdf)");
  f.deaf=true; await f.pass(); await f.pass(); assert.deepEqual(f.told,[]); f.deaf=false; await f.pass(); assert.deepEqual(f.told,[]);
  f.time+=61_000; await f.pass(); await f.pass(); assert.equal(f.told.length,1); assert.equal(f.sent.length,1);
  const g=fixture(); g.to([{chat:OTHER}]); await g.pass(); g.start("a"); await g.pass(); await g.cmd("a",{chat:OTHER},"Коротко"); g.end("a","Подробно"); g.deaf=true; await g.pass();
  g.time+=25*60*60_000; await g.pass(); await g.pass(); assert.equal(g.logged.length,1); g.deaf=false; g.time+=61_000; await g.pass(); assert.deepEqual(g.told,[]);
});
test("a refused command does not count: it may be repeated, or the last message goes there",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  f.fail=()=>refuse("telegram_400"); assert.equal(await f.cmd("a",{chat:OTHER},"Итог"),false); f.fail=undefined;
  f.end("a","Итог"); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
  f.start("b"); await f.pass(); f.fail=()=>refuse("telegram_400"); await f.cmd("b",{chat:OTHER},"Второй"); f.fail=undefined; await f.cmd("b",{chat:OTHER},"Второй");
  f.end("b","Готово"); await f.pass(); assert.equal(f.sent.length,2);
});
test("no answer to a command: counted as possibly sent, never doubled by the last message, told once",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? noAnswer() : undefined; await f.cmd("a",{chat:OTHER},"Продажи выросли"); f.fail=undefined;
  f.end("a","Отправил"); await f.pass(); await f.pass(); f.restart(); await f.pass();
  assert.equal(f.show().state,"unknown"); assert.equal(f.sent.length,1); assert.equal(f.sent[0].chat_id,MIRA); assert.match(f.sent[0].text,/Продажи выросли/);
  // Sent again after a look at the chat: the place is served.
  f.start("b"); await f.pass(); f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? noAnswer() : undefined; await f.cmd("b",{chat:OTHER},"Два"); f.fail=undefined; await f.cmd("b",{chat:OTHER},"Два");
  f.end("b","NO_REPLY"); await f.pass(); assert.equal(f.show().state,"delivered"); assert.deepEqual(f.brief().slice(1),[[OTHER,0,"Два"]]);
});
test("the turn ends while Telegram still answers a command: the last message waits for the outcome",async()=>{
  for (const ok of [true,false]) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
    if (!ok) f.fail=(_m:string,p:any)=>p.text==="Командой" ? refuse("telegram_400") : undefined;
    const held=await f.cmd("a",{chat:OTHER},"Командой",{hold:true}); f.end("a","Итог"); const before=f.sent.length;
    await f.pass(); await f.pass(); assert.equal(f.sent.length,before,"nothing goes meanwhile"); assert.equal(f.show().state,"waiting");
    await held.go.catch(()=>{}); held.done(); await f.pass();
    assert.deepEqual(f.brief(),[[OTHER,0,ok ? "Командой" : "Итог"]]);
  }
  // The bridge stopped in the middle: what may have gone is not sent again.
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  await f.cmd("a",{chat:OTHER},"Командой",{hold:true}); f.end("a","Итог"); f.restart(); await f.pass(); await f.pass();
  assert.equal(f.show().state,"unknown"); assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OTHER,MIRA]);
});
test("without a record the run's own chat works the same: written by command, the last message is only kept",async()=>{
  const f=fixture(); await f.pass(); f.start("a"); await f.pass();
  await f.cmd("a",{chat:GROUP,topic:7},"Итог"); f.end("a","Отправил"); await f.pass(); await f.pass();
  assert.deepEqual(f.brief(),[[GROUP,7,"Итог"]]); assert.equal(f.show().state,"delivered"); assert.equal(f.show().places[0].unsentText,"Отправил");
  f.start("b"); await f.pass(); f.fail=()=>refuse("telegram_400"); await f.cmd("b",{chat:GROUP,topic:7},"Два"); f.fail=undefined;
  f.end("b","Два"); await f.pass(); assert.deepEqual(f.brief().slice(1),[[GROUP,7,"Два"]]);
  f.start("c"); await f.pass(); await f.cmd("c",{chat:GROUP,topic:7},"Три"); f.end("c","NO_REPLY"); await f.pass(); assert.equal(f.sent.length,3); assert.equal(f.show().state,"delivered");
});
test("the failed turn of a run that had written stays failed; the place shows what went",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Итог"); f.end("a","обрыв","t","failed"); await f.pass();
  assert.equal(f.show().state,"failed"); assert.equal(f.show().places[0].state,"delivered"); assert.equal(f.sent.length,1);
});
test("a turn a subthread's end began: its file waits out a refusal for now, is not repeated after a stop, and the agent is told",async()=>{
  const f=fixture(), child=(turn:string,text:string)=>{ f.time+=1; f.ev("t","client/turn/requested",{requestId:"r"+turn,initiator:"system",systemMessageKind:"child-completed",input:[]}); f.ev("t","turn/input/accepted",{clientRequestId:"r"+turn},turn); f.end(turn,text); };
  const sent=()=>f.sent.filter((m:any)=>m.method==="sendDocument").length;
  f.filesOf=[{path:"/x/a.pdf",name:"a.pdf",photo:false}]; await f.read();
  f.fail=(m:string)=>m==="sendDocument" ? new TelegramFailure("telegram_429",5) : undefined;
  child("a","Вот [смета](/x/a.pdf)"); await f.pass(); assert.equal(sent(),0); assert.equal(f.sent.filter((m:any)=>m.method==="sendMessage").length,1);
  f.fail=undefined; await f.pass(); assert.equal(sent(),0,"not before its time"); f.time+=31_000; f.restart(); await f.pass(); await f.pass();
  assert.equal(sent(),1); assert.equal(f.told.length,0); assert.equal(f.sent.filter((m:any)=>m.method==="sendMessage").length,1);
  child("b","Вот [смета](/x/a.pdf)"); await f.read(); const [row]=f.store.list("group:turn-files:"); f.store.put(row.key,{...row.value,sending:true});
  f.restart(); await f.pass(); await f.pass(); assert.equal(sent(),1); assert.deepEqual(f.told.map((t:any)=>t[0]),["t"]); assert.match(f.told[0][1],/a\.pdf: доставка не подтверждена, повтор не делался/);
  assert.equal(f.store.list("group:turn-files:").length,0);
  f.deaf=true; f.filesOf=[]; child("c","Вот [смета](/x/b.pdf)"); await f.pass(); f.time+=3600_000; await f.pass(); assert.equal(f.store.list("group:turn-files:").length,1,"the agent is told later");
  f.time+=24*3600_000; await f.pass(); assert.equal(f.store.list("group:turn-files:").length,0,"not for ever"); assert.equal(f.logged.length,1); assert.equal(f.told.length,1);
});
test("files go with the text: a caption, an album, a document",async()=>{
  const photo=(n:number)=>({path:`/x/${n}.png`,name:`${n}.png`,photo:true});
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  f.filesOf=[{path:"/x/a.pdf",name:"a.pdf",photo:false}]; await f.run("a","Отчёт");
  assert.deepEqual(f.sent.map((p:any)=>[p.method,p.caption]),[["sendDocument","Отчёт"]]);
  f.filesOf=[photo(1),photo(2),{path:"/x/a.pdf",name:"a.pdf",photo:false}]; await f.run("b","Макеты");
  assert.deepEqual(f.sent.slice(1).map((p:any)=>p.method),["sendMessage","sendMediaGroup","sendDocument"]);
  assert.equal(f.show().places[0].messageIds.length,4);
});
test("a reply target that is gone does not lose the result",async()=>{
  const f=fixture(); f.to([{chat:OTHER,replyTo:44}]); await f.pass();
  f.fail=(_m:string,p:any)=>p.reply_parameters ? refuse("telegram_400") : undefined;
  await f.run("a","Итог"); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("no answer from Telegram: never repeated, one message with the place and the beginning of the text",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  let tries=0; f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? (tries++,noAnswer()) : undefined;
  await f.run("a","Продажи выросли"); f.time+=7_200_000; await f.pass(); await f.pass();
  assert.equal(tries,1); assert.equal(f.show().state,"unknown"); assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].chat_id,MIRA); assert.match(f.sent[0].text,/место -1002\/0/); assert.match(f.sent[0].text,/Продажи выросли/);
});
test("Telegram asks to wait, or the request never left: repeated for an hour, then one message",async()=>{
  for (const error of [()=>refuse("telegram_429",20),()=>new TelegramFailure("network",1,true,undefined,true)]) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
    f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? error() : undefined;
    await f.run("a","Итог"); assert.equal(f.show().state,"waiting"); assert.equal(f.sent.length,0);
    f.fail=undefined; f.time+=400_000; await f.pass(); assert.equal(f.show().state,"delivered"); assert.equal(f.sent.length,1);
    f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? error() : undefined;
    await f.run("b","Итог 2"); for (let i=0;i<15;i++) { f.time+=400_000; await f.pass(); }
    assert.equal(f.show().state,"failed"); assert.equal(f.sent.length,2);
  }
});
test("a restart: a saved result is still sent; one caught in the middle of sending is not sent again",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  f.start("a"); f.end("a","Итог"); await f.read(); f.restart(); await f.pass(); await f.pass();
  assert.equal(f.sent.length,1);
  f.start("b"); f.end("b","Итог 2"); await f.read();
  const key=`schedule:run:${BOT}:t:b`, row=f.store.get(key); row.outs[0].sending=true; f.store.put(key,row);
  f.restart(); await f.pass(); await f.pass();
  assert.equal(f.show().state,"unknown"); assert.equal(f.sent.filter((p:any)=>p.chat_id===OTHER).length,1);
});
test("the right is asked before every send: withdrawn — nothing in the chat and one message; a check that failed is repeated",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  f.right=async()=>({retry:true}); await f.run("a","Итог"); assert.equal(f.show().state,"waiting");
  f.right=async()=>({reason:"group_not_allowed_from_this_conversation: x"}); f.time+=400_000; await f.pass();
  assert.equal(f.show().state,"no_right"); await f.run("b","Итог 2");
  assert.equal(f.sent.length,1); assert.equal(f.sent[0].chat_id,MIRA); assert.match(f.sent[0].text,/нет права/);
});
test("a failure is told to the requester, or to the owner when their chat is closed or is what failed",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.reachable=()=>false;
  f.fail=(_m:string,p:any)=>p.chat_id===OTHER ? refuse("telegram_403") : undefined;
  await f.run("a","Итог"); assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OWNER]);
  const g=fixture(); g.to([{chat:MIRA}]); await g.pass(); g.fail=(_m:string,p:any)=>p.chat_id===MIRA ? refuse("telegram_403") : undefined;
  await g.run("a","Итог"); assert.deepEqual(g.sent.map((p:any)=>p.chat_id),[OWNER]);
});
test("no place named: nothing goes anywhere, one message at the first run",async()=>{
  const f=fixture(); recordAddress(f.store,BOT,AUTO,{by:MIRA,home:{kind:"group",chat:GROUP,topic:7},thread:"t"}); await f.pass();
  await f.run("a","Итог"); await f.run("b","Итог 2");
  assert.equal(f.sent.length,1); assert.equal(f.sent[0].chat_id,MIRA); assert.match(f.sent[0].text,/не назначено/); assert.equal(f.show().state,"no_place");
});
test("a schedule in a subthread or in the owner's chat delivers to its place; another schedule there stays silent",async()=>{
  const f=fixture(); f.events.sub=[{seq:1,type:"turn/completed",scope:{kind:"turn",turnId:"old"},data:{status:"completed"},createdAt:1}];
  f.to([{chat:GROUP,topic:7}],MIRA,"sub"); await f.pass();
  await f.run("a","Статус",{thread:"sub"}); await f.run("b","Чужое",{thread:"sub",automation:"auto_other"});
  assert.deepEqual(f.brief(),[[GROUP,7,"Статус"]]);
});
test("the outcome of work the run handed to a subthread goes to the same place; other work goes as before",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  f.time+=1000; f.ev("child","client/turn/requested",{requestId:"c1",senderThreadId:"t"}); f.ev("child","turn/input/accepted",{clientRequestId:"c1"},"ct");
  f.end("a","NO_REPLY"); await f.pass(); f.time+=1000;
  const notice=(request:string,turnId:string)=>({requestId:request,initiator:"system",systemMessageKind:"child-completed",systemMessageSubject:{kind:"thread",threadId:"child",outcomes:[{threadId:"child",turnId,status:"completed"}]}});
  f.ev("t","client/turn/requested",notice("n1","ct")); f.ev("t","turn/input/accepted",{clientRequestId:"n1"},"tn"); f.end("tn","Посчитал"); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Посчитал"]]);
  f.time+=1000; f.ev("child","client/turn/requested",{requestId:"c2",senderThreadId:"t"}); f.ev("child","turn/input/accepted",{clientRequestId:"c2"},"ct2");
  f.ev("t","client/turn/requested",notice("n2","ct2")); f.ev("t","turn/input/accepted",{clientRequestId:"n2"},"tn2"); f.end("tn2","По просьбе в теме"); await f.pass();
  assert.deepEqual(f.brief().at(-1),[GROUP,7,"По просьбе в теме"]);
});
test("С142: a subthread working for a schedule with another place writes on the way: not said in the topic; ordinary work is",async()=>{
  for (const [places,ordinary,want] of [[[{chat:OTHER}],false,[]],[[{chat:GROUP,topic:7}],false,[[GROUP,7,"Посчитал"]]],[[{chat:OTHER}],true,[[GROUP,7,"Посчитал"]]]] as const) {
    const f=fixture(); f.to(places); await f.pass(); f.start("a"); await f.pass();
    if (!ordinary) { f.time+=1000; f.ev("child","client/turn/requested",{requestId:"c1",senderThreadId:"t"}); f.ev("child","turn/input/accepted",{clientRequestId:"c1"},"ct"); }
    f.end("a","NO_REPLY"); await f.pass(); f.time+=1000;
    if (ordinary) { f.ev("child","client/turn/requested",{requestId:"c1",senderThreadId:"t"}); f.ev("child","turn/input/accepted",{clientRequestId:"c1"},"ct"); f.time+=1000; }
    f.ev("t","client/turn/requested",{requestId:"w1",initiator:"agent",senderThreadId:"child"}); f.ev("t","turn/input/accepted",{clientRequestId:"w1"},"tw"); f.end("tw","Посчитал"); await f.pass();
    assert.deepEqual(f.brief(),want);
  }
});
test("a retry of the run after a provider failure is delivered to the same place",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); f.end("a","обрыв","t","failed"); await f.pass();
  f.ev("t","client/turn/requested",{requestId:"again",originPluginId:"provider-retry",retryOfRequestId:"ra"}); f.ev("t","turn/input/accepted",{clientRequestId:"again"},"a2"); f.end("a2","Итог"); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("a waiting person's message does not take the addressed result; a turn that is that person's keeps its answer",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  f.store.put(`group:in:${BOT}:77`,{state:"submitted",route:{threadId:"t"}});
  f.end("a","Итог"); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
  const routes=new ReplyRoutes(f.store); routes.record("t","person",{kind:"telegram",chatId:GROUP,topicId:7,updateId:3,messageId:3}); routes.accept("t","b","person");
  await f.run("b","Ответ человеку"); assert.equal(f.show().state,"with_answer"); assert.equal(f.sent.length,1);
});
const text=(id:string)=>({type:"text",text:`[bb automation due:${id}]\nсделай`});
const words=(t:string)=>({type:"text",text:t});
const ctx=(o:any)=>({thread:{id:"t"},attempt:"join-turn",originPluginId:"automations",initiator:"user",queuedMessages:[],input:{blocks:[text(AUTO)]},...o});
const person=ctx({originPluginId:"telegram-projects",input:{blocks:[words("привет")]}});
const childRow=(threadId:string,turnId?:string)=>({content:[words("итог")],systemNotice:{kind:"child-completed",subject:{kind:"thread",threadId,...(turnId && {outcomes:[{threadId,turnId,status:"completed"}]})}}});
const notice=(...a:[string,string?])=>ctx({originPluginId:null,initiator:"system",queuedMessages:[childRow(...a)],input:{blocks:[words("итог")]}});
/** Work given to a subthread by the thread itself, now. */
const handOver=(f:any,request:string,turn:string,child="child")=>{ f.ev(child,"client/turn/requested",{requestId:request,senderThreadId:"t"}); f.ev(child,"turn/input/accepted",{clientRequestId:request},turn); };
test("an addressed run has a turn of its own: it waits for the running one, and people's messages wait for it",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); const act=async(o:any)=>(await f.d.admit(o))?.action;
  assert.equal(await act(ctx({})),"wait"); assert.equal(await act(ctx({attempt:"start-turn"})),undefined);
  assert.equal(await act(ctx({input:{blocks:[text("auto_other")]}})),undefined); assert.equal(await act(person),undefined);
  assert.equal(await act(ctx({attempt:"start-turn",queuedMessages:[{content:[words("привет")]},{content:[text(AUTO)]}]})),"wait");
  assert.ok(f.store.get("reply:separate-queue:t"));
  f.d.admitted(ctx({attempt:"start-turn"}));
  assert.equal(await act(person),"wait"); assert.equal(await act(ctx({input:{blocks:[text("auto_other")]}})),"wait","another schedule does not join it either");
  assert.equal(await act(ctx({originPluginId:null,initiator:"agent",input:{blocks:[words("срочно")]}})),undefined,"another agent still joins");
  assert.equal(addressedRunActive(f.store,"t",f.time+3*60_000),false,"a start BB never accepted holds nobody");
});
test("runs of one schedule that gathered while the conversation was busy are one run with one result",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass();
  f.queue=[{content:[text(AUTO)]}]; assert.equal((await f.d.admit(ctx({})))?.action,"reject");
  assert.equal((await f.d.admit(ctx({queuedMessages:[{content:[text(AUTO)]}]})))?.action,"wait","the waiting one itself goes on waiting");
  const both={attempt:"start-turn",queuedMessages:[{content:[text(AUTO)]},{content:[text(AUTO)]}]}; assert.equal(await f.d.admit(ctx(both)),undefined);
  f.start("a"); f.ev("t","client/turn/requested",{requestId:"rb",originPluginId:"automations",input:[text(AUTO)]}); f.ev("t","turn/input/accepted",{clientRequestId:"rb"},"a");
  f.end("a","Итог"); await f.pass(); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]); assert.equal(f.d.show(AUTO).runs.length,1);
});
test("a subthread at work: a run joins it as before, the end of that work goes to nobody, unread runs do not pile up",async()=>{
  const f=fixture(); f.to([{chat:GROUP,topic:7}],OWNER,"sub"); f.time+=100_000;
  f.ev("sub","client/turn/requested",{requestId:"w",senderThreadId:"t"}); f.ev("sub","turn/input/accepted",{clientRequestId:"w"},"work"); await f.pass();
  const join=ctx({thread:{id:"sub"}});
  assert.equal(await f.d.admit(join),undefined); f.d.admitted(join);
  f.ev("sub","client/turn/requested",{requestId:"s1",originPluginId:"automations",input:[text(AUTO)]}); f.ev("sub","turn/input/accepted",{clientRequestId:"s1"},"work"); await f.pass();
  assert.equal(addressedRunActive(f.store,"sub",f.time),false); assert.equal(f.show().state,"silent"); assert.match(f.show().reason,/идущий ход/);
  // One long command is running: the agent has not seen the first request yet.
  f.time+=1_800_000; f.ev("sub","item/completed",{item:{type:"commandExecution"}},"work"); assert.equal((await f.d.admit(join))?.action,"reject");
  f.ev("sub","item/started",{item:{type:"commandExecution"}},"work"); assert.equal(await f.d.admit(join),undefined,"it has gone on: the next status is wanted");
  f.end("work","Итог всей задачи","sub"); await f.pass(); await f.pass(); assert.equal(f.sent.length,0);
  await f.run("own","Статус",{thread:"sub"}); assert.deepEqual(f.brief(),[[GROUP,7,"Статус"]]);
});
test("a subthread's outcome never shares a turn with a schedule that has a place",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.time+=1000; handOver(f,"m1","mira"); f.time+=1000;
  assert.equal(await f.d.admit(notice("child","mira")),undefined,"nothing is planned: as before");
  f.start("a"); await f.pass(); assert.equal((await f.d.admit(notice("child","mira")))?.action,"wait","somebody else's work waits for the run");
  f.time+=1000; handOver(f,"c1","mine"); f.time+=1000; f.end("a","NO_REPLY"); await f.pass();
  assert.equal((await f.d.admit(notice("child","mine")))?.action,"wait","the run's own work does not join a person's turn");
  assert.equal(await f.d.admit(notice("child","mira")),undefined);
  // «Needs attention» has no run number: the latest request to that subthread counts.
  f.ev("t","client/turn/requested",{requestId:"n",initiator:"system",systemMessageKind:"child-needs-attention",systemMessageSubject:{kind:"thread",threadId:"child"}});
  f.ev("t","turn/input/accepted",{clientRequestId:"n"},"tn"); f.end("tn","Нужен доступ"); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Нужен доступ"]]);
});
test("work a person hands over just after the run is theirs even when the bridge reads late; a deleted subthread stops nobody",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); f.end("a","NO_REPLY"); f.time+=1000; handOver(f,"m1","mira"); f.time+=30_000; await f.pass();
  const outcome=(request:string,threadId:string,turnId:string)=>{ f.ev("t","client/turn/requested",{requestId:request,initiator:"system",systemMessageKind:"child-completed",systemMessageSubject:{kind:"thread",threadId,outcomes:[{threadId,turnId}]}});
    f.ev("t","turn/input/accepted",{clientRequestId:request},"t"+request); f.end("t"+request,"Для Миры "+request); };
  outcome("n1","child","mira"); await f.pass(); outcome("n2","deleted","x"); await f.pass();
  assert.deepEqual(f.brief(),[[GROUP,7,"Для Миры n1"],[GROUP,7,"Для Миры n2"]]);
});
test("a chat that refuses its own result does not hold results with a place in other threads",async()=>{
  const f=fixture(); f.store.put(`group:policy:${OTHER}:0`,{chatId:OTHER,topicId:0,threadId:"u",botId:BOT}); f.store.put("group:thread:u",`group:policy:${OTHER}:0`);
  f.to([{chat:MIRA}],MIRA,"u"); f.ev("u","turn/completed",{status:"completed"},"old"); await f.pass();
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? new TelegramFailure("telegram_429",1) : undefined;
  f.start("x",{automation:"auto_plain"}); f.end("x","Обычный"); f.start("y",{thread:"u"}); f.end("y","С местом","u");
  await assert.rejects(f.read()); await f.d.pump(signal,()=>true); assert.deepEqual(f.brief(),[[MIRA,0,"С местом"]]);
});
test("a run that started before the bridge first read its subthread is still delivered",async()=>{
  const f=fixture(); f.ev("sub","turn/completed",{status:"completed"},"old"); f.time+=200_000; f.to([{chat:OTHER}],MIRA,"sub"); f.time+=5000;
  f.d.admitted(ctx({thread:{id:"sub"},attempt:"start-turn"})); f.start("a",{thread:"sub"}); await f.pass(); f.end("a","Итог","sub"); await f.pass(); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("threads are read only around their runs, and records of schedules BB no longer has go away",async()=>{
  const f=fixture(); f.to([{chat:OTHER}],MIRA,"sub"); await f.pass(); assert.deepEqual(f.d.threads(),[]); f.restart();
  f.time+=3*3_600_000; assert.deepEqual(f.d.threads(),["sub"],"after a start every one is read once, however late"); await f.pass(); assert.deepEqual(f.d.threads(),[]); f.d.admitted(ctx({thread:{id:"sub"},attempt:"start-turn"})); assert.deepEqual(f.d.threads(),["sub"]);
  await f.run("a","Итог",{thread:"sub"}); assert.equal(f.sent.length,1); f.time+=2*3_600_000; assert.deepEqual(f.d.threads(),[]);
  f.time+=100*86_400_000; f.known=[{id:AUTO}]; await f.pass(); assert.ok(f.store.get(`schedule:to:${BOT}:${AUTO}`),"BB still has it");
  f.time+=2*86_400_000; f.known=[]; await f.pass();
  for (const prefix of ["schedule:to:","schedule:run:","schedule:request:","schedule:watch:","schedule:open:","schedule:joined:"]) assert.equal(f.store.list(prefix).length,0,prefix);
});
test("a busy thread since the last read: the run is found at once, what went on meanwhile is not read through",async()=>{
  const f=fixture(); f.to([{chat:OTHER}],MIRA,"sub"); f.ev("sub","turn/completed",{status:"completed"},"old"); await f.pass(); await f.run("first","Итог 1",{thread:"sub"});
  f.time+=86_400_000; for (let i=0;i<5000;i++) f.ev("sub","item/completed",{item:{type:"commandExecution"}},"day"); f.time+=60_000;
  f.d.admitted(ctx({thread:{id:"sub"},attempt:"start-turn"})); await f.run("a","Итог 2",{thread:"sub"}); await f.pass();
  assert.deepEqual(f.brief().at(-1),[OTHER,0,"Итог 2"]); assert.equal(f.sent.length,2);
  // More than a page of steps inside the run itself is read on within the pass.
  f.d.admitted(ctx({thread:{id:"sub"},attempt:"start-turn"})); f.start("b",{thread:"sub"}); for (let i=0;i<900;i++) f.ev("sub","item/completed",{item:{type:"commandExecution"}},"b");
  f.end("b","Итог 3","sub"); await f.pass(); await f.pass(); assert.deepEqual(f.brief().at(-1),[OTHER,0,"Итог 3"]);
});
test("a run that passed while the bridge was away is delivered after its start",async()=>{
  const f=fixture(); f.to([{chat:OTHER}],MIRA,"sub"); f.ev("sub","turn/completed",{status:"completed"},"old"); await f.pass();
  f.time+=9*3_600_000; f.start("a",{thread:"sub",missed:true}); f.end("a","Итог","sub"); f.time+=3_600_000; f.restart(); await f.pass(); await f.pass();
  assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("a run repeated hours after its failure is delivered from a thread that is no longer read",async()=>{
  const f=fixture(); f.to([{chat:OTHER}],MIRA,"sub"); f.ev("sub","turn/completed",{status:"completed"},"old"); await f.pass();
  f.start("a",{thread:"sub"}); f.end("a","обрыв","sub","failed"); await f.pass(); f.time+=3*3_600_000; assert.deepEqual(f.d.threads(),[]);
  f.d.admitted(ctx({thread:{id:"sub"},attempt:"start-turn",originPluginId:null,queuedMessages:[{content:[words("продолжай")],payload:{kind:"retry",retryOfTurnRequestId:"ra"}}],input:{blocks:[words("продолжай")]}}));
  f.ev("sub","client/turn/requested",{requestId:"again",originPluginId:null,retryOfRequestId:"ra"}); f.ev("sub","turn/input/accepted",{clientRequestId:"again"},"a2"); f.end("a2","Итог","sub");
  await f.pass(); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("a run inside a subthread's work may write to its recorded places, a few times and nowhere else",async()=>{
  const f=fixture(); f.to([{chat:OTHER},{chat:MIRA}],MIRA,"sub"); f.ev("sub","client/turn/requested",{requestId:"w",senderThreadId:"t"}); f.ev("sub","turn/input/accepted",{clientRequestId:"w"},"work");
  const runs=(turn="work")=>f.d.commandRuns("sub",{id:turn,at:f.time});
  assert.deepEqual(await runs(),[],"no run has joined yet");
  f.ev("sub","client/turn/requested",{requestId:"s",originPluginId:"automations",input:[text(AUTO)]}); f.ev("sub","turn/input/accepted",{clientRequestId:"s"},"work");
  const [run]=await runs(); assert.deepEqual(run.places.map((p:any)=>[p.chat,p.by]),[[OTHER,MIRA],[MIRA,MIRA]]); assert.deepEqual(await runs("later"),[]);
  for (const n of [1,2,3]) { assert.equal(f.d.mayCommand("sub",run,{chat:OTHER,topic:0}),true); await f.cmd("work",{chat:OTHER},"Статус "+n,{thread:"sub",run}); }
  assert.equal(f.d.mayCommand("sub",run,{chat:OTHER,topic:0}),false); assert.equal(f.d.mayCommand("sub",run,{chat:MIRA,topic:0}),true);
  assert.equal(f.show().state,"delivered"); assert.deepEqual(f.show().places[0].messageIds,[1,2,3]);
  f.end("work","Работа готова","sub"); await f.pass(); await f.pass(); assert.equal(f.sent.length,3,"the end of the work itself goes nowhere"); assert.equal(f.show().state,"delivered");
});
test("outcomes BB joined into one message: the place gets nothing foreign, the requester is told once",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.time+=1000; handOver(f,"m1","mira"); f.time+=1000; f.start("a"); await f.pass(); f.time+=1000; handOver(f,"c1","mine","child2"); f.time+=1000; f.end("a","NO_REPLY"); await f.pass();
  f.ev("t","client/turn/requested",{requestId:"n",initiator:"system",systemMessageKind:"child-outcome-batch",systemMessageSubject:{kind:"thread-batch",outcomes:[{threadId:"child",turnId:"mira"},{threadId:"child2",turnId:"mine"}]}});
  f.ev("t","turn/input/accepted",{clientRequestId:"n"},"tn"); f.end("tn","Оба итога"); await f.pass(); await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[GROUP,MIRA]); assert.match(f.sent[1].text,/вместе с чужим/);
});
test("a BB that cannot be read, a failed queue row and a subagent's steps do not lose a run",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); f.end("a","NO_REPLY"); await f.pass();
  f.broken=true; assert.equal((await f.d.admit(notice("child","x")))?.action,"wait"); f.broken=false;
  f.queue=[{state:"failed_exhausted",content:[text(AUTO)]}]; assert.equal((await f.d.admit(ctx({})))?.action,"wait");
  const join=ctx({thread:{id:"sub"}}); f.d.admitted(join); f.time+=1000;
  f.ev("sub","item/started",{item:{type:"commandExecution",parentToolCallId:"x"}},"work"); assert.equal((await f.d.admit(join))?.action,"reject");
  f.broken=true; assert.equal(await f.d.admit(join),undefined);
});
test("the run's own subthread may finish into the run while it goes on",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.d.admitted(ctx({attempt:"start-turn"})); f.start("a"); await f.pass(); f.time+=1000; handOver(f,"c1","mine");
  assert.equal(await f.d.admit(notice("child","mine")),undefined);
  f.ev("t","client/turn/requested",{requestId:"n",initiator:"system",systemMessageKind:"child-completed",systemMessageSubject:{kind:"thread",threadId:"child",outcomes:[{threadId:"child",turnId:"mine"}]}});
  f.ev("t","turn/input/accepted",{clientRequestId:"n"},"a"); f.end("a","Итог с подтредом"); await f.pass(); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог с подтредом"]]);
});
test("a schedule aimed at another thread by BB itself is found by its next run",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.time+=3*60_000; f.ev("elsewhere","turn/completed",{status:"completed"},"old");
  f.d.admitted(ctx({thread:{id:"elsewhere"},attempt:"start-turn"})); await f.pass(); await f.run("a","Итог",{thread:"elsewhere"}); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]);
});
test("the owner sees which group a result comes from, other places do not get that line",async()=>{
  const f=fixture(); f.to([{chat:OTHER},{chat:OWNER}],OWNER); await f.pass(); await f.run("a","Итог");
  assert.deepEqual(f.sent.map((p:any)=>[p.chat_id,/^Из место -1001\/7/.test(p.text)]),[[OTHER,false],[OWNER,true]]);
});
test("the turn's schedule is known for a retry and a subthread's outcome too",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); f.end("a","обрыв","t","failed"); await f.pass();
  f.ev("t","client/turn/requested",{requestId:"again",originPluginId:null,retryOfRequestId:"ra"}); f.ev("t","turn/input/accepted",{clientRequestId:"again"},"a2");
  assert.equal(await f.d.ofTurn("t",{id:"a2",at:f.time,afterSeq:undefined}),AUTO);
  assert.equal(await f.d.ofTurn("t",{id:"unknown",at:f.time,afterSeq:undefined}),undefined);
});
test("a message that waits longer than ten minutes gets one line, and none when the run ends sooner",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  holdForSchedule(f.store,{thread:"t",chat:GROUP,topic:7,message:55},f.time);
  f.time+=HELD_NOTE_MS-1; await f.pass(); assert.equal(f.sent.length,0);
  holdForSchedule(f.store,{thread:"t",chat:GROUP,topic:7,message:57},f.time-HELD_NOTE_MS);
  f.time+=2; await f.pass(); await f.pass(); assert.equal(f.sent.length,1,"one line for the chat, not one for each message");
  assert.equal(f.sent[0].text,HELD_NOTE); assert.equal(f.sent[0].reply_parameters.message_id,55);
  f.end("a","NO_REPLY"); await f.pass(); assert.equal(f.store.list("schedule:held:").length,0); assert.equal(addressedRunActive(f.store,"t",f.time),false);
  holdForSchedule(f.store,{thread:"t",chat:GROUP,topic:7,message:56},f.time); f.time+=HELD_NOTE_MS+1; await f.pass(); assert.equal(f.sent.length,1);
});
test("the place survives a move of the conversation and an upgrade of the group",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); recordScheduleRequester(f.store,BOT,OWNER,"t",OWNER,AUTO);
  moveSchedulePermissions(f.store,BOT,"t","new",{id:AUTO,projectId:"p"});
  assert.deepEqual(f.d.threads(),["new"]);
  f.store.put(`group:policy:${GROUP}:7`,{chatId:GROUP,topicId:7,threadId:"new",botId:BOT}); f.events.new=[]; f.ev("new","turn/completed",{status:"completed"},"old");
  migrateGroupChat(f.store,BOT,OTHER,-1009); await f.pass(); await f.run("a","Итог",{thread:"new"});
  assert.deepEqual(f.brief(),[[-1009,0,"Итог"]]);
  f.fail=(_m:string,p:any)=>p.chat_id===-1009 ? new TelegramFailure("telegram_400",1,false,-1010) : undefined;
  await f.run("b","Итог 2",{thread:"new"}); f.time+=400_000; await f.pass(); assert.deepEqual(f.brief().at(-1),[-1010,0,"Итог 2"]);
});

// Naming the place.
const people=(store:any,...ids:number[])=>setAccess(store,BOT,ids.map(id=>({id,name:id===MIRA ? "Мира" : "Гость"})));
function binder(o:any={}) {
  const f=fixture();
  const schedule={id:AUTO,createdByThreadId:"t",createdAt:50,execution:{targetThreadId:o.target ?? "t"}};
  const c:any={store:f.store,bot:BOT,owner:OWNER,thread:"t",caller:{kind:"group",chat:GROUP,topic:7},turn:{id:"now",at:10,requester:OWNER},
    schedule:async(id:string,sub:boolean)=>id===AUTO && (schedule.execution.targetThreadId==="t" || sub) ? schedule : undefined,
    sameTurn:async()=>true,right:async()=>({}),delivery:f.d,...o.context};
  const bind=(...keys:string[])=>bindSchedule(["bind-schedule","--automation",AUTO,...keys],c);
  return {f,c,bind,schedule,address:()=>f.store.get(`schedule:to:${BOT}:${AUTO}`)};
}
test("bind-schedule: the old form is unchanged; a place is recorded in the agreed form",async()=>{
  const b=binder();
  assert.deepEqual(JSON.parse((await b.bind()).stdout!),{bound:true,automationId:AUTO}); assert.equal(b.address(),undefined);
  assert.deepEqual(JSON.parse((await b.bind("--here")).stdout!),{bound:true,automationId:AUTO,places:[{place:"место -1001/7",chat:GROUP,topic:7}]});
  const two=JSON.parse((await b.bind("--chat","Отчёты","--reply-to","12","--add")).stdout!);
  assert.deepEqual(two.places.map((p:any)=>[p.chat,p.replyTo]),[[GROUP,undefined],[OTHER,12]]);
  assert.equal(JSON.parse((await b.bind("--person","owner")).stdout!).places[0].chat,OWNER);
});
test("bind-schedule: wrong combinations are a usage error and change nothing",async()=>{
  const b=binder();
  for (const keys of [["--self-send"],["--show","--here"],["--here","--person","owner"],["--add"],["--reply-to","3"],["--here","--reply-to","0"],["--run","x"],["--chat"],["--unknown"]])
    assert.equal((await b.bind(...keys)).exitCode,2,keys.join(" "));
  assert.equal(b.address(),undefined); assert.equal(parseBindArgs(["bind-schedule","--automation=auto_x"])?.automation,"auto_x");
});
test("a refused place: the reason at once, the result nowhere; a place named before stays",async()=>{
  const b=binder(); b.c.right=async()=>({reason:"нет права"});
  const no=await b.bind("--chat","Отчёты"); assert.equal(no.exitCode,1);
  assert.deepEqual(JSON.parse(no.stdout!),{bound:false,code:"place_refused",reason:"нет права"}); assert.deepEqual(b.address().places,[]);
  b.c.right=async()=>({}); await b.bind("--here"); b.c.right=async()=>({reason:"нет права"});
  await b.bind("--chat","Отчёты"); assert.equal(b.address().places.length,1);
  assert.equal((await b.bind("--chat","Неизвестная")).exitCode,1);
  const old=binder(); old.schedule.createdAt=5; assert.equal((await old.bind("--chat","Неизвестная")).exitCode,1);
  assert.equal(old.address(),undefined,"a schedule that already worked goes on as it did");
});
test("a guest gets nothing about a foreign schedule by any key, and leaves no trace",async()=>{
  for (const keys of [[],["--here"],["--topic","7"],["--chat","Отчёты"],["--person","owner"],["--here","--reply-to","3"],["--here","--add"],["--show"],["--show","--run","a"]]) {
    const b=binder({context:{caller:{kind:"person",subject:GUEST},turn:{id:"now",at:10,requester:GUEST},schedule:async()=>undefined}});
    people(b.f.store,GUEST); b.f.to([{chat:OTHER}]); const before=[...b.f.store.rows];
    const no=await b.bind(...keys); assert.equal(no.exitCode,1,keys.join(" ")); assert.equal(no.stdout,undefined);
    assert.deepEqual([...b.f.store.rows],before,keys.join(" "));
  }
});
test("another participant of the same chat cannot redirect a schedule; its requester and the owner can",async()=>{
  const b=binder(); people(b.f.store,MIRA,GUEST); b.f.store.put(scheduleRequesterKey(BOT,"t",AUTO),MIRA); b.f.to([{chat:OTHER}]); b.schedule.createdAt=5;
  for (const [who,ok] of [[GUEST,false],[MIRA,true],[OWNER,true]] as const) for (const keys of [["--here"],["--topic","7"]]) {
    b.c.turn={id:"now",at:10,requester:who}; assert.equal((await b.bind(...keys)).exitCode===0,ok,who+keys[0]);
    b.f.to([{chat:OTHER}]);
  }
  b.c.turn=undefined; assert.equal((await b.bind("--here")).exitCode,1,"a scheduled run does not change the place");
  assert.equal((await b.bind("--show")).exitCode,0,"but reads its outcome");
});
test("a place the owner named is held by the owner's right; the requester's own places keep theirs",async()=>{
  const b=binder(); people(b.f.store,MIRA); b.f.store.put(scheduleRequesterKey(BOT,"t",AUTO),MIRA); b.f.to([{chat:GROUP,topic:7}]); b.schedule.createdAt=5;
  assert.equal(placedByOthers(b.f.store,BOT,AUTO,MIRA),false); await b.bind("--chat","Отчёты","--add");
  assert.deepEqual(b.address().places.map((p:any)=>[p.chat,p.by]),[[String(GROUP),{channel:"telegram",id:String(MIRA)}],[String(OTHER),{channel:"telegram",id:String(OWNER)}]]); assert.equal(b.address().by.id,String(MIRA));
  assert.equal(placedByOthers(b.f.store,BOT,AUTO,MIRA),true,"so Mira may not rewrite the task that posts there");
  const asked:number[]=[]; b.f.right=async(from:any)=>{ asked.push(from.by); return {}; }; await b.f.pass(); await b.f.run("a","Итог"); assert.deepEqual(asked,[MIRA,OWNER]);
});
test("what is kept on disk names the channel and holds ids as strings; what this version cannot serve does not stop the rest",async()=>{
  const f=fixture(); f.to([{chat:OTHER,topic:4,replyTo:12}]); await f.pass(); await f.run("a","Итог");
  const key=`schedule:to:${BOT}:${AUTO}`, row=f.store.get(key), telegram=(id:number)=>({channel:"telegram",id:String(id)});
  assert.deepEqual(row.by,telegram(MIRA));
  assert.deepEqual(row.places,[{channel:"telegram",chat:String(OTHER),topic:"4",replyTo:"12",by:telegram(MIRA)}]);
  const out=f.store.get(`schedule:run:${BOT}:t:a`).outs[0];
  assert.deepEqual([out.channel,out.chat,out.topic,out.by],["telegram",String(OTHER),"4",telegram(MIRA)]);
  assert.ok(out.messageIds.length && out.messageIds.every((id:any)=>typeof id==="string"));
  assert.ok(f.show().places.every((p:any)=>typeof p.chat==="number"),"commands answer with Telegram's numbers as before");
  f.store.put(key,{...row,places:[{channel:"bitrix",chat:"chat42",topic:"0",by:{channel:"bitrix",id:"7"}},...row.places]});
  const before=f.sent.length; await f.run("b","Итог 2"); assert.equal(f.sent.length,before+1);
});
test("--here in one of the owner's private topics is that topic",async()=>{
  const b=binder({context:{caller:{kind:"owner"}}}); b.f.store.put("chat:binding:12",{threadId:"t"});
  assert.deepEqual(JSON.parse((await b.bind("--here")).stdout!).places[0],{place:"место 100/12",chat:OWNER,topic:12});
});
test("a schedule of the conversation's own subthread may be bound and given a place",async()=>{
  const b=binder({target:"sub"}); assert.equal((await b.bind()).exitCode,0);
  assert.equal((await b.bind("--here")).exitCode,0); assert.equal(b.address().thread,"sub");
});
test("the right follows the requester: access, the first group, membership in the other one",async()=>{
  const f=fixture(), home={kind:"group" as const,chat:GROUP,topic:7};
  const ask=(by:number,chat:number,status="member",lookup?:any)=>placeRight(f.store,BOT,OWNER,{by,home},{chat,topic:0},()=>[],lookup ?? (async()=>({status})));
  assert.deepEqual(await ask(OWNER,OTHER),{}); assert.deepEqual(await ask(OWNER,GROUP),{}); assert.deepEqual(await ask(OWNER,OWNER),{});
  assert.ok((await ask(MIRA,OTHER)).reason,"no access"); 
  assert.ok((await ask(OWNER,-1999)).reason,"a group without the bot"); assert.ok((await ask(OWNER,777)).reason,"a person who never opened the bot");
  people(f.store,MIRA);
  assert.deepEqual(await ask(MIRA,OTHER),{}); assert.ok((await ask(MIRA,OTHER,"left")).reason,"left the first group");
  assert.ok((await ask(MIRA,OTHER,"",async(chat:number)=>({status:chat===OTHER ? "left" : "member"}))).reason,"not in the other group");
  assert.equal((await ask(MIRA,OTHER,"",async()=>{ throw noAnswer(); })).retry,true,"a check without an answer is not a refusal");
  assert.equal((await ask(MIRA,OTHER,"",async(chat:number)=>{ if (chat===OTHER) throw refuse("telegram_429"); return {status:"member"}; })).retry,true);
  f.store.del(`visibility:${BOT}:group:${GROUP}`); assert.ok((await ask(OWNER,OTHER)).reason,"the bot left the first group");
});
test("the conversation's own chat is recognized by any of its names",()=>{
  const f=fixture(), group={kind:"group" as const,chat:GROUP,topic:7}; people(f.store,MIRA);
  assert.equal(toOwnChat(f.store,BOT,group,{chat:"Проект",topic:"7"}),true); assert.equal(toOwnChat(f.store,BOT,group,{topic:"7"}),true);
  assert.equal(toOwnChat(f.store,BOT,group,{chat:"Проект"}),false); assert.equal(toOwnChat(f.store,BOT,group,{chat:"Отчёты",topic:"7"}),false);
  assert.equal(toOwnChat(f.store,BOT,{kind:"person",subject:MIRA},{person:"Мира"}),true); assert.equal(toOwnChat(f.store,BOT,{kind:"owner"},{person:"owner"}),false);
});

// The review before the stand.
test("--show asked by a person: only the one who asked for the schedule and the owner; a run and a later check have no person",async()=>{
  const b=binder(); people(b.f.store,MIRA); b.f.to([{chat:MIRA}]); await b.f.pass(); await b.f.run("a","Личный отчёт");
  for (const [requester,code] of [[GUEST,1],[undefined,1],[MIRA,0],[OWNER,0]] as const) {
    b.c.turn={id:"now",at:10,requester}; const r=await b.bind("--show"); assert.equal(r.exitCode,code,String(requester));
    if (code) assert.doesNotMatch((r.stdout ?? "")+(r.stderr ?? ""),/Личный|место/);
  }
  b.c.turn=undefined; assert.equal((await b.bind("--show")).exitCode,0);
});
test("without a record: a command that may have arrived holds the last message back, and the one who asked is told",async()=>{
  const f=fixture(); f.store.put(scheduleRequesterKey(BOT,"t",AUTO),MIRA); await f.pass(); f.start("a"); await f.pass();
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? noAnswer() : undefined; await f.cmd("a",{chat:GROUP,topic:7},"Итог"); f.fail=undefined;
  f.end("a","Итог целиком"); await f.pass(); await f.pass(); f.restart(); await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[MIRA]); assert.match(f.sent[0].text,/могло дойти/); assert.equal(f.show().state,"unknown");
});
test("without a record: a last message that may have arrived is not sent again on every pass",async()=>{
  const f=fixture(); await f.pass(); let tries=0;
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? (tries++,noAnswer()) : undefined;
  await f.run("a","Итог"); for (let i=0;i<3;i++) await f.pass();
  assert.equal(tries,1); assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OWNER]); assert.equal(f.show().state,"unknown");
});
test("the message to answer was deleted: a command still delivers",async()=>{
  const f=fixture(); f.to([{chat:OTHER,replyTo:12}]); await f.pass(); f.start("a"); await f.pass();
  const [run]=await f.d.commandRuns("t",{id:"a",at:f.time},AUTO), c=f.d.command("t",run,{channel:"telegram",chat:OTHER,topic:0,replyTo:12},"Итог"); let body:any;
  await c.through(async(_m:any,p:any)=>{ body=p; return {message_id:1,chat:{id:OTHER}}; })("sendMessage",{chat_id:OTHER,text:"Итог",reply_parameters:{message_id:12,allow_sending_without_reply:false}}); c.done();
  assert.equal(body.reply_parameters.allow_sending_without_reply,true);
});
test("a command that reaches Telegram only after the last message went there sends nothing",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  const [run]=await f.d.commandRuns("t",{id:"a",at:f.time},AUTO), late=f.d.command("t",run,{channel:"telegram",chat:OTHER,topic:0},"Итог");
  f.end("a","Итог"); await f.pass(); assert.equal(f.sent.length,1); let called=false;
  await assert.rejects(late.through(async()=>{ called=true; return {}; })("sendMessage",{chat_id:OTHER,text:"Итог"}),/schedule_result_sent/); late.done();
  assert.equal(called,false); assert.equal(f.show().state,"delivered");
});
test("of two commands at once one is refused and the other calls nothing: the last message is delivered",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  const [run]=await f.d.commandRuns("t",{id:"a",at:f.time},AUTO), idle=f.d.command("t",run,{channel:"telegram",chat:OTHER,topic:0},"Итог");
  f.fail=()=>refuse("telegram_400"); assert.equal(await f.cmd("a",{chat:OTHER},"Итог"),false); f.fail=undefined; idle.done();
  f.end("a","Итог"); await f.pass(); assert.deepEqual(f.brief(),[[OTHER,0,"Итог"]]); assert.equal(f.show().state,"delivered");
});
test("a long result repeated as the last message is not kept as something else",async()=>{
  const f=fixture(), long="Раздел отчёта, цифры и выводы. ".repeat(300); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
  await f.cmd("a",{chat:OTHER},long); f.end("a",long); await f.pass(); assert.equal(f.show().places[0].unsentText,undefined);
});
test("the owner named a place: the requester changes no place and is told whom to ask; the owner replaces all",async()=>{
  const b=binder(); people(b.f.store,MIRA); b.f.store.put(scheduleRequesterKey(BOT,"t",AUTO),MIRA); b.schedule.createdAt=5; b.f.to([{chat:GROUP,topic:7}]);
  await b.bind("--chat","Отчёты","--add"); b.c.turn={id:"now",at:10,requester:MIRA};
  const before=JSON.stringify(b.address());
  for (const keys of [["--here"],["--here","--add"],["--chat","Отчёты"]]) {
    const r=await b.bind(...keys); assert.equal(r.exitCode,1); assert.match(r.stderr!,/^schedule_place_by_owner: [^]*владелец[^]*bb automation pause/); }
  assert.equal(JSON.stringify(b.address()),before);
  b.c.turn={id:"now",at:10,requester:OWNER}; await b.bind("--here"); assert.equal(b.address().places.length,1);
});
test("binding a subthread's schedule without a place says that its last message goes nowhere",async()=>{
  assert.match(JSON.parse((await binder({target:"sub"}).bind()).stdout!).note,/назови место/); assert.equal(JSON.parse((await binder().bind()).stdout!).note,undefined);
});
test("trouble with one run does not stop the next ones",async()=>{
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.fail=()=>refuse("telegram_403"); f.start("a"); f.end("a","Один"); f.start("b"); f.end("b","Два"); await f.read();
  let first=true; f.fail=()=>first ? (first=false,refuse("telegram_403")) : undefined; f.reachable=()=>{ throw Error("боль"); };
  await assert.rejects(f.d.pump(signal,()=>true),/боль/); assert.deepEqual(f.brief(),[[OTHER,0,"Два"]]);
});
test("a command still being prepared when the run ended in silence goes through",async()=>{
  const f=fixture(); await f.pass(); f.start("a"); await f.pass();
  const [run]=await f.d.commandRuns("t",{id:"a",at:f.time},AUTO), late=f.d.command("t",run,{channel:"telegram",chat:GROUP,topic:7},"Итог");
  f.end("a","NO_REPLY"); await f.pass(); let called=false;
  await late.through(async()=>{ called=true; return {message_id:9,chat:{id:GROUP}}; })("sendMessage",{chat_id:GROUP,message_thread_id:7,text:"Итог"}); late.done();
  assert.equal(called,true); assert.equal(f.show().state,"delivered");
});
test("a restart while Telegram answered a command: another command that is refused or calls nothing does not clear the doubt",async()=>{
  for (const refused of [true,false]) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
    await f.cmd("a",{chat:OTHER},"Итог",{hold:true}); f.restart();
    if (refused) { f.fail=()=>refuse("telegram_400"); await f.cmd("a",{chat:OTHER},"Итог"); f.fail=undefined; }
    else { const [run]=await f.d.commandRuns("t",{id:"a",at:f.time},AUTO); f.d.command("t",run,{channel:"telegram",chat:OTHER,topic:0},"Итог").done(); }
    f.end("a","Итог"); await f.pass(); await f.pass();
    assert.equal(f.sent.filter((p:any)=>p.chat_id===OTHER).length,1,String(refused)); assert.equal(f.show().state,"unknown");
  }
});
test("a message of a turn without a schedule that may have arrived is not repeated; the owner is told",async()=>{
  const f=fixture(); f.d.undelivered("t","x",{chat:GROUP,topic:7},{state:"unknown",text:"Подтред закончил"}); await f.pass(); await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OWNER]); assert.match(f.sent[0].text,/Сообщение дошло не везде[^]*Подтред закончил/);
});
test("--show in a turn without a person: the words only for this schedule's own run",async()=>{
  const b=binder(); b.f.to([{chat:MIRA}]); await b.f.pass(); await b.f.run("a","Личный отчёт"); b.c.turn=undefined;
  const other=(await b.bind("--show")).stdout!; assert.doesNotMatch(other,/Личный отчёт/); assert.equal(JSON.parse(other).runs[0].places[0].state,"delivered");
  b.c.runOf=async(id:string)=>id===AUTO; assert.match((await b.bind("--show")).stdout!,/Личный отчёт/);
});
test("words written to a person's private chat are not quoted to the owner",async()=>{
  const f=fixture(); f.d.undelivered("t","x",{chat:MIRA,topic:0},{state:"unknown",text:"Мира, ваш личный результат"}); await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OWNER]); assert.match(f.sent[0].text,/могло дойти/); assert.doesNotMatch(f.sent[0].text,/личный результат|Начало сообщения/);
});
test("a doubt in a turn that a schedule joined keeps the record of its run",async()=>{
  const f=fixture(); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:OTHER},"Командой");
  f.d.undelivered("t","a",{chat:GROUP,topic:7},{state:"unknown",text:"Итог"}); await f.pass();
  const run=f.d.show(AUTO)!.runs[0] as any; assert.equal(run.run,"a"); assert.deepEqual(run.places.map((p:any)=>[p.chat,p.state]).sort(),[[GROUP,"unknown"],[OTHER,"delivered"]].sort());
});
test("without a record: a long result whose next part did not go continues from that part",async()=>{
  const f=fixture(), long=["а","б","в"].map(c=>(c+" ").repeat(1900).trim()).join("\n\n"); await f.pass(); let left=2;
  f.fail=(m:string)=>m==="sendMessage" && f.sent.length===1 && left-->0 ? new TelegramFailure("telegram_network",30,true,undefined,true) : undefined;
  f.start("a"); f.end("a",long); for (let i=0;i<4;i++) await f.pass().catch(()=>{});
  const firsts=f.sent.map((p:any)=>String(p.text).trim()[0]); assert.equal(new Set(firsts).size,firsts.length,"each part once"); assert.equal(firsts.join(""),"абв");
  assert.equal(f.show().state,"delivered"); assert.equal(f.show().places[0].messageIds.length,3);
  assert.equal(f.store.list("group:schedule-part:").length,0);
});
test("the owner names the place instead of the requester's: the requester hears whom to ask and still sees what was sent",async()=>{
  const b=binder(); people(b.f.store,MIRA); b.f.store.put(scheduleRequesterKey(BOT,"t",AUTO),MIRA); b.schedule.createdAt=5; b.f.to([{chat:GROUP,topic:7}]);
  await b.bind("--chat","Отчёты"); b.c.turn={id:"now",at:10,requester:MIRA};
  assert.match((await b.bind("--here")).stderr!,/^schedule_place_by_owner/); assert.equal((await b.bind("--show")).exitCode,0);
});
test("a doubt about the last message is told even when the run had written there by command",async()=>{
  const f=fixture(); await f.pass(); f.start("a"); await f.pass(); await f.cmd("a",{chat:GROUP,topic:7},"Командой");
  f.d.undelivered("t","a",{chat:GROUP,topic:7},{state:"unknown",text:"Итог"}); await f.pass(); await f.pass();
  const told=f.sent.filter((p:any)=>/могло дойти/.test(p.text ?? "")); assert.equal(told.length,1); assert.match(told[0].text,/Итог/);
});
test("without a record: a person who writes before the next attempt does not take the result's place",async()=>{
  for (const text of ["Итог",["а","б"].map(c=>(c+" ").repeat(1900).trim()).join("\n\n")]) {
    const f=fixture(); await f.pass(); let left=1; const last=text==="Итог" ? 0 : 1;
    f.fail=(m:string)=>m==="sendMessage" && f.sent.length===last && left-->0 ? new TelegramFailure("telegram_network",30,true,undefined,true) : undefined;
    f.start("a"); f.end("a",text); await f.pass().catch(()=>{});
    f.store.put("group:in:5",{state:"submitted",route:{threadId:"t"}}); await f.pass(); await f.pass();
    assert.equal(f.sent.length,last+1); assert.equal(f.show().state,"delivered"); assert.equal(f.store.list("group:schedule-part:").length,0);
  }
});
test("without a record: the bridge stopped while Telegram was answering — not repeated, told once",async()=>{
  const f=fixture(); await f.pass(); let state:any;
  f.fail=(m:string)=>{ if (m==="sendMessage" && !state) state=f.store.list("").map((r:any)=>[r.key,structuredClone(r.value)]); return undefined; };
  f.start("a"); f.end("a","Итог"); await f.pass(); assert.ok(state);
  for (const {key} of f.store.list("")) f.store.del(key); for (const [k,v] of state) f.store.put(k,v); f.sent.length=0; f.fail=undefined; f.restart();
  for (let i=0;i<3;i++) await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>p.chat_id),[OWNER]); assert.match(f.sent[0].text,/могло дойти/); assert.equal(f.show().state,"unknown");
});
test("without a record: a chat that refuses for good does not hold the next result, and is told once",async()=>{
  const f=fixture(); await f.pass(); const gone=new TelegramFailure("telegram_403"); let tries=0;
  f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? (tries++,gone) : undefined;
  await f.run("a","Итог"); await f.pass(); await f.pass(); assert.equal(tries,1); assert.equal(f.show().state,"failed");
  await f.run("b","Итог"); await f.pass();
  const told=f.sent.filter((p:any)=>/не отправлено/.test(p.text ?? "")); assert.equal(told.length,1,"the same refusal is told once"); assert.ok(told[0].chat_id>0);
  f.fail=undefined; await f.run("c","Снова идёт"); assert.equal(f.sent.at(-1).text,"Снова идёт"); assert.equal(f.show().state,"delivered");
});
test("without a record: no connection is retried for an hour, then settled",async()=>{
  const f=fixture(); await f.pass(); f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? new TelegramFailure("telegram_network",30,true,undefined,true) : undefined;
  f.start("a"); f.end("a","Итог"); for (let i=0;i<3;i++) await f.pass().catch(()=>{});
  assert.equal(f.show().state,"waiting"); assert.equal(f.sent.length,0);
  f.time+=61*60_000; await f.pass(); await f.pass(); assert.equal(f.show().state,"failed"); assert.equal(f.sent.length,1);
});
test("without a record: a place named before the next attempt does not take the result away; a failed note after sending does not repeat it",async()=>{
  const f=fixture(); await f.pass(); let left=1; f.fail=(m:string)=>m==="sendMessage" && left-->0 ? new TelegramFailure("telegram_429",1) : undefined;
  f.start("a"); f.end("a","Итог"); await f.pass().catch(()=>{}); f.to([{chat:OTHER}]); await f.pass(); await f.pass();
  assert.deepEqual(f.sent.map((p:any)=>[p.chat_id,p.text]),[[GROUP,"Итог"]]); assert.equal(f.show().state,"delivered");
  const g=fixture(); await g.pass(); let broken=1; g.store.waiting={completed(){},delivered(){ if (broken-->0) throw Error("database is locked"); }};
  g.start("a"); g.end("a","Итог"); for (let i=0;i<3;i++) await g.pass().catch(()=>{}); assert.equal(g.sent.filter((p:any)=>p.chat_id===GROUP).length,1);
});
test("no connection or an unknown bot for more than an hour: one notice still comes when it is back, with a recorded place and without",async()=>{
  for (const placed of [true,false]) for (const failure of [()=>new TelegramFailure("telegram_network",30,true,undefined,true),()=>new TelegramFailure("telegram_401")]) {
    const f=fixture(); if (placed) f.to([{chat:OTHER}]); await f.pass(); f.fail=failure;
    f.start("a"); f.end("a","Итог"); for (let i=0;i<16;i++) { await f.pass().catch(()=>{}); f.time+=10*60_000; }
    assert.equal(f.sent.length,0); f.fail=undefined; for (let i=0;i<4;i++) { await f.pass().catch(()=>{}); f.time+=10*60_000; }
    assert.equal(f.sent.length,1); assert.match(f.sent[0].text,/не отправлено/); assert.equal(f.show().state,"failed");
    const g=fixture(); if (placed) g.to([{chat:OTHER}]); await g.pass(); g.fail=failure; g.start("a"); g.end("a","Итог");
    for (let i=0;i<3;i++) { await g.pass().catch(()=>{}); g.time+=10*60_000; } g.fail=undefined; for (let i=0;i<3;i++) { await g.pass(); g.time+=10*60_000; }
    assert.deepEqual(g.sent.map((p:any)=>p.text),["Итог"]);
  }
});
test("without a record the same refusal is told once, also between silent runs and for turns without a schedule",async()=>{
  const f=fixture(); await f.pass(); f.fail=(_m:string,p:any)=>p.chat_id===GROUP ? new TelegramFailure("telegram_403") : undefined;
  for (const [turn,text] of [["a","Итог"],["b","NO_REPLY"],["c","Итог"],["d","NO_REPLY"],["e","Итог"]]) { await f.run(turn,text); await f.pass(); }
  assert.equal(f.sent.length,1);
  const g=fixture(); for (const turn of ["x","y","z"]) { g.time+=1; g.d.undelivered("t",turn,{chat:GROUP,topic:7},{state:"failed",reason:"нет доступа",text:"Итог подтреда"}); await g.pass(); }
  assert.equal(g.sent.length,1);
  g.time+=2*24*60*60_000; g.d.undelivered("t","w",{chat:GROUP,topic:7},{state:"failed",reason:"нет доступа",text:"Итог подтреда"}); await g.pass(); assert.equal(g.sent.length,2);
});
test("the word at the end of a run's result: a place it has not written to gets the words without it, and the file",async()=>{
  for (const elsewhere of [false,true]) {
    const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.start("a"); await f.pass();
    if (elsewhere) assert.equal(await f.cmd("a",{chat:MIRA},"Взял"),true);
    f.end("a","Итог готов\n\nNO_REPLY"); await f.pass(); await f.pass();
    assert.deepEqual(f.brief().filter((x:any)=>x[0]===OTHER),[[OTHER,0,"Итог готов"]]); assert.equal(f.told.length,0);
  }
  const f=fixture(); f.to([{chat:OTHER}]); await f.pass(); f.filesOf=[{path:"/x/смета.pdf",name:"смета.pdf",photo:false}]; f.start("a"); await f.pass();
  f.end("a","Смета готова\n\nNO_REPLY"); await f.pass(); await f.pass();
  assert.deepEqual(f.sent.map((m:any)=>[m.method,m.caption ?? m.text]),[["sendDocument","Смета готова"]]);
});
