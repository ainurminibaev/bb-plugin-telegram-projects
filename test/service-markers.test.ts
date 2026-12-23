import test from "node:test";
import assert from "node:assert/strict";
import {ReplyRoutes,splitChildResultClaims,stripTelegramMarkers} from "../reply-routing";
import {cleanAssistantText} from "../telegram-ux";
import {editFormatted,formattedCaption,sendFormattedText} from "../outbound-message";

const uuid="0f0f0f0f-1111-4222-8333-444444444444";

test("a service marker never reaches a person, however broken",()=>{
  // 23.12: the agent left the numbers empty and the line stayed in the owner's message.
  assert.equal(stripTelegramMarkers("Готово.\n<!-- bb-telegram-child-result:: -->").trim(),"Готово.");
  for (const marker of ["<!-- bb-telegram-child-result:: -->","<!--bb-telegram-child-result:thr_a:turn-->",
      "<!-- bb-telegram-child-result:thr_a: -->","<!-- bb-telegram-child-result: thr_a : turn : extra -->",
      "<!--   bb-telegram-child-result   -->","<!--\nbb-telegram-child-result:thr_a:turn\n-->","<!- bb-telegram-child-result:a:b ->",
      "<!-- bb-telegram-child-result:thr_a:turn","bb-telegram-child-result:thr_a:turn","bb-telegram-child-result::",
      "bb-telegram-child-result: thr_a : turn",`[bb-telegram-reply-route:${uuid}]`,"[bb-telegram-reply-route:]","[ bb-telegram-reply-route: 12 34 ]",
      `[bb-telegram-answer:${uuid}]`,"[bb-telegram-promise-note]","[telegram-answer:]","[/telegram-answer]","[ telegram-answer: ab12 ]",
      "`<!-- bb-telegram-child-result:: -->`"]) {
    assert.equal(stripTelegramMarkers(`Начало.\n\n${marker}\nКонец.`),"Начало.\n\nКонец.",marker);
    // Inside a sentence inline code is an example; alone on its line it is the marker itself.
    if (!marker.startsWith("`")) assert.equal(stripTelegramMarkers(`Начало. ${marker}`).trim(),"Начало.",marker);
    if (!/^<!--(?!.*->)/.test(marker) && !marker.startsWith("`"))
      assert.equal(stripTelegramMarkers(`Начало ${marker} и конец.`),"Начало и конец.",marker);
  }
});

test("ordinary comments, words about the marker and code stay exactly as written",()=>{
  for (const text of ["Обычный <!-- комментарий --> в тексте.  Два пробела.","a\n\n\n<!-- TODO -->\n\n\nb  ",
      "```html\n<!-- bb-telegram-child-result:thr_a:turn -->\n```","~~~\n[telegram-answer:ab]\n~~~",
      "Метка `<!-- bb-telegram-child-result:: -->` служебная.","Метка bb-telegram-child-result служебная.",
      "bb-telegram-child-result: это служебная метка.","[ссылка](https://example.test) и [список]"])
    assert.equal(stripTelegramMarkers(text),text);
  // Only the marker outside the code goes.
  assert.equal(stripTelegramMarkers("```\n<!-- bb-telegram-child-result:: -->\n```\n<!-- bb-telegram-child-result:: -->\nИтог"),
    "```\n<!-- bb-telegram-child-result:: -->\n```\nИтог");
});

test("every outgoing path drops it: a message, an edit, a caption",async()=>{
  const text="Готово <!-- bb-telegram-child-result:: --> и проверено.\n<!-- bb-telegram-child-result:thr_a: -->";
  const sent:any[]=[]; const tg=(async(method:string,body:any)=>{sent.push([method,body]);return {message_id:sent.length,text:body.text,chat:{id:body.chat_id}};}) as any;
  await sendFormattedText(tg,{chatId:-1001,topicId:0,markdown:text});
  await editFormatted(tg,{chatId:-1001,messageId:1,markdown:text});
  await editFormatted(tg,{chatId:-1001,messageId:1,markdown:text,caption:true});
  assert.equal(sent.length,3);
  for (const [method,body] of sent) assert.equal(body.text ?? body.caption,"Готово и проверено.",method);
  assert.equal(formattedCaption(text),"Готово и проверено.");
  assert.equal(cleanAssistantText(text).trim(),"Готово и проверено.");
});

test("a marker with spaces or in mid-line still names its result; a broken one is told apart",()=>{
  const said=splitChildResultClaims("Итог. <!--  bb-telegram-child-result: thr_a : turn-1  --> Дальше.\n<!-- bb-telegram-child-result:: -->\n<!-- bb-telegram-child-result:thr_b: -->");
  assert.deepEqual(said.claims,[{threadId:"thr_a",turnId:"turn-1"}]);
  assert.deepEqual(said.broken,[[],["thr_b"]]);
  assert.equal(said.body,"Итог. Дальше.");
  assert.deepEqual(splitChildResultClaims("```\n<!-- bb-telegram-child-result:thr_a:t -->\n```").claims,[]);
});

function ledger() {
  const data=new Map<string,any>();
  const store:any={get:(k:string)=>structuredClone(data.get(k)),put:(k:string,v:any)=>{data.set(k,structuredClone(v));},del:(k:string)=>{data.delete(k);},
    list:(p:string)=>[...data].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:structuredClone(value)})),atomic:(fn:()=>void)=>fn()};
  const route={kind:"telegram" as const,chatId:1001,topicId:0,updateId:1,messageId:1};
  const child=(id:string,at=200)=>{
    store.put("reply:outcome:"+JSON.stringify([id,"t"]),{threadId:id,turnId:"t",status:"completed",route,consumedBy:null,completedAt:at,parent:"thr_p"});
    store.put("reply:pending-child:"+JSON.stringify(["thr_p",id,"t"]),{parent:"thr_p",threadId:id,turnId:"t",status:"completed",route});
  };
  const routes=new ReplyRoutes(store);
  const final=(broken:string[][],writtenAt=300)=>{routes.claimBroken("thr_p","turn",broken,{route,outboxKey:"out",writtenAt});routes.finalDelivered("out");};
  return {child,final,asked:()=>routes.reserveChildReports("thr_p",1001,0).map(r=>r.value.threadId).sort()};
}
test("a broken marker: the result it can only mean is not asked for again; what is unclear is",()=>{
  let l=ledger(); l.child("thr_a"); l.final([[]]); assert.deepEqual(l.asked(),[],"one result waited, the marker meant it");
  l=ledger(); l.child("thr_a"); l.child("thr_b"); l.final([[]]); assert.deepEqual(l.asked(),["thr_a","thr_b"],"which of the two — unknown: not lost");
  l=ledger(); l.child("thr_a"); l.child("thr_b"); l.final([["thr_b"]]); assert.deepEqual(l.asked(),["thr_a"],"half a marker names its thread");
  l=ledger(); l.child("thr_a"); l.child("thr_b"); l.final([[],[]]); assert.deepEqual(l.asked(),[],"as many markers as results");
  l=ledger(); l.child("thr_a",400); l.final([[]]); assert.deepEqual(l.asked(),["thr_a"],"finished after the answer was written");
});

// 23.12, stand: a run that had sent its result ended with «NO_REPLY&ZeroWidthSpace;», which is not silence for an exact comparison.
test("NO_REPLY with invisible characters around it is silence; NO_REPLY among words is not",()=>{
  for (const word of ["NO_REPLY","NO_REPLY&ZeroWidthSpace;","\u200bNO_REPLY\u200b\n","NO_REPLY&#8203;","\ufeffNO_REPLY"]) assert.equal(stripTelegramMarkers(word),"NO_REPLY",JSON.stringify(word));
  for (const text of ["Я ответил NO_REPLY","NO_REPLY.","`NO_REPLY`","NO_REPLY\nИтог: 5"]) assert.equal(stripTelegramMarkers(text),text);
  // The bridge cleans every outgoing text with it: long runs of any of these characters take no time.
  const started=performance.now();
  for (const run of ["\ufeff"," ","\u200b","\n","&ZeroWidthSpace;"]) for (const text of [run.repeat(5000)+"Итог","NO_REPLY"+run.repeat(5000)+"Итог"]) assert.match(stripTelegramMarkers(text),/Итог$/);
  assert.ok(performance.now()-started<2000);
});
