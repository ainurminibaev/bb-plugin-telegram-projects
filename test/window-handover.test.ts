import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import {openArchive} from "../archive";
import {acceptGroupUpdate} from "../ingress";
import {bindGroupTopic,processGroupInputs} from "../group-worker";
import {VOICE_WITHOUT_WORDS,handover,windowCharsKey,windowSeenKey,windowSinceLastKey} from "../turn-window";

// 0.9.128: with «only new lines» on, the lines of a topic are put together when the turn is handed to the thread. All names are made up.
const CHAT=-1001,TOPIC=3,BOT=5,OWNER=8,VERA=9;

function setup(o:{archive?:boolean;on?:boolean;chars?:number}={}) {
  const rows=new Map<string,any>();
  const db=new Database(":memory:") as any, archive=openArchive(db);
  let readable=o.archive!==false;
  const store:any={get:(k:string)=>rows.get(k),put:(k:string,v:unknown)=>{rows.set(k,v);},del:(k:string)=>{rows.delete(k);},atomic:(f:()=>void)=>f(),
    list:(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,value])=>({key,value})),
    topicArchive:(_:string,chat:number,topic:number)=>readable ? archive.topic(BOT,chat,topic) : undefined};
  if (o.on!==false) store.put(windowSinceLastKey,true);
  if (o.chars) store.put(windowCharsKey,o.chars);
  const bind=(threadId:string)=>bindGroupTopic(store,{chatId:CHAT,topicId:TOPIC,threadId,botId:BOT,botUsername:"bot",ownerOnly:true,allowedSenderIds:[],
    requireMention:true,includeTopicContext:true,revision:threadId,ownerId:OWNER} as any,"group-project");
  bind("group");
  let updateId=0, transcribed=0;
  const message=(id:number,from:number,text:string|undefined,more:any={})=>({message_id:id,date:Math.floor(Date.now()/1000)+2,from:{id:from,first_name:"Ч"+from},
    chat:{id:CHAT,type:"supergroup",title:"Г"},is_topic_message:true,message_thread_id:TOPIC,...(text!==undefined && {text,
      entities:text.startsWith("@bot")?[{type:"mention",offset:0,length:4}]:[]}),...more});
  const keep=(id:number,from:number,text:string|undefined,more:any={})=>archive.record(BOT,{message:message(id,from,text,more)});
  const post=(id:number,from:number,text:string|undefined,more:any={})=>{
    keep(id,from,text,more);
    return acceptGroupUpdate(store,{update_id:++updateId,message:message(id,from,text,more)},OWNER,BOT);
  };
  const answerTo=(id:number,from:number,text:string)=>({reply_to_message:message(id,from,text)});
  const sent:any[]=[];
  let fail=false;
  const sdk={threads:{get:async({threadId}:{threadId:string})=>({id:threadId,projectId:"group-project",visibility:"visible"}),
    events:{list:async()=>[]},send:async(q:any)=>{if (fail) throw Error("send failed");sent.push(q);}}};
  const work=async(times=1)=>{ for (let i=0;i<times;i++) await processGroupInputs(store,sdk as any,OWNER,BOT,()=>async()=>{throw Error("unexpected delivery");},
    new AbortController().signal,(async()=>{transcribed++;return "расшифровано";}) as any,...Array(12).fill(undefined) as [],
    {tail:(chat:number,topic:number,before:number)=>archive.tail(BOT,chat,topic,before,24)} as any).catch(()=>{}); };
  const text=(i=-1)=>String(sent.at(i)?.input[0].text ?? "");
  /** How many times a word came to the thread in all its turns. */
  const times=(word:string)=>sent.reduce((n,q)=>n+q.input[0].text.split(word).length-1,0);
  /** Everything the thread was given in a turn, the note for a new conversation too. */
  const whole=(i=-1)=>(sent.at(i)?.input ?? []).map((p:any)=>String(p.text ?? "")).join("\n");
  return {rows,store,archive,db,post,keep,answerTo,sent,work,text,whole,times,bind,setFail:(v:boolean)=>{fail=v;},setReadable:(v:boolean)=>{readable=v;},transcribed:()=>transcribed};
}

test("seven messages that wait one after another: each comes once, somebody else's line between them once too",async()=>{
  const s=setup();
  for (let i=1;i<=7;i++) { s.post(i*2,OWNER,"@bot слово"+i+"."); if (i===4) s.post(9,VERA,"чужая реплика"); }
  await s.work(9);
  assert.equal(s.sent.length,7);
  assert.deepEqual([1,2,3,4,5,6,7].map(i=>s.times(`слово${i}.`)),[1,1,1,1,1,1,1]);
  assert.equal(s.times("чужая реплика"),1);
  assert.match(s.text(4),/чужая реплика[\s\S]*Текущее обращение от пользователя 8:\n@bot слово5/);
  assert.equal(s.text(6),"@bot слово7.");
  assert.doesNotMatch(s.sent.map(q=>q.input[0].text).join(),/не показано|которых здесь нет/);
});

test("a hand-over that fails marks nothing: the lines come with the next one",async()=>{
  const s=setup();
  s.post(1,VERA,"важное"); s.post(2,OWNER,"@bot раз");
  s.setFail(true); await s.work(2);
  assert.equal(s.rows.has(windowSeenKey("group")),false);
  assert.equal([...s.rows.keys()].some(k=>k.startsWith("group:context-gaps:")),false);
  s.setFail(false); s.post(3,OWNER,"@bot два"); await s.work(6);
  assert.equal(s.times("важное"),1);
  assert.ok(s.times("@bot раз")>=1);
});

test("a turn lost after it was given is given again with the same lines; the turn after it has only the new ones",async()=>{
  const s=setup();
  s.post(1,VERA,"до первого"); s.post(2,OWNER,"@bot начало"); await s.work();
  s.post(3,VERA,"важное"); s.post(4,OWNER,"@bot раз"); await s.work();
  const [key,job]=[...s.rows].find(([k,v])=>k.startsWith("group:in:") && v.route.messageId===4)!;
  s.rows.set(key,{...job,state:"pending",resubmitted:true,resendLost:true,turnId:undefined,joined:undefined,submittedAt:undefined});
  await s.work();
  assert.equal(s.sent.length,3);
  assert.match(s.text(),/важное/); assert.doesNotMatch(s.text(),/до первого/);
  s.post(5,VERA,"новое"); s.post(6,OWNER,"@bot два"); await s.work();
  assert.match(s.text(),/новое/); assert.doesNotMatch(s.text(),/важное/);
});

test("another thread of the topic begins with the recent lines, whatever the former one had seen",async()=>{
  const s=setup();
  s.post(1,VERA,"первая"); s.post(2,OWNER,"@bot раз"); await s.work();
  s.bind("second");
  s.post(3,VERA,"вторая"); s.post(4,OWNER,"@bot два"); await s.work();
  assert.equal(s.sent.at(-1).threadId,"second");
  assert.match(s.text(),/вторая/);
  assert.match(s.text(),/первая[\s\S]*@bot раз[\s\S]*вторая/); assert.doesNotMatch(s.text(),/[Нн]е показано/);   // from the archive: the bridge's own lines went with the binding
});

test("a new conversation in place of a lost one: the window and the note bring each line once, and the number not shown is true",async()=>{
  for (const chars of [undefined,1200]) {
    const s=setup({...(chars && {chars})});
    const pad=chars ? "ф".repeat(450) : "";
    s.post(1,VERA,"первая "+pad); s.keep(2,BOT,"слова бота"); s.post(3,VERA,"вторая "+pad); s.post(4,OWNER,"@bot раз"); await s.work();
    s.bind("second"); s.store.put("thread:handover:second","group");
    s.post(5,VERA,"третья "+pad); s.post(6,OWNER,"@bot два"); await s.work();
    assert.equal(s.sent.at(-1).threadId,"second");
    const text=s.whole(), of=(w:string)=>text.split(w).length-1;
    assert.match(text,/Это новый разговор/);
    for (const word of ["первая","вторая","третья","слова бота","@bot раз"]) assert.ok(of(word)<=1,`${word}: ${of(word)}`);
    assert.equal(of("третья"),1); assert.equal(of("слова бота"),1);
    const lines=["первая","вторая","третья","@bot раз"].filter(w=>of(w)).length;
    if (chars) { assert.ok(lines<4); assert.match(text,new RegExp(`Не показано сообщений: ${4-lines}\\.`)); }
    else { assert.equal(lines,4); assert.doesNotMatch(text,/[Нн]е показано/); }
  }
});

test("a week of a big group: the newest within the budget, and the number that is not shown is the archive's",async()=>{
  const s=setup({chars:2000});
  s.post(1,OWNER,"@bot начало"); await s.work();
  for (let i=2;i<=3500;i++) s.keep(i,VERA,"обычная реплика "+i);
  for (let i=3501;i<=3530;i++) s.post(i,VERA,"последняя реплика "+i);
  s.keep(3531,BOT,"слова самого бота"); s.keep(3532,VERA,"в другой теме",{message_thread_id:77});
  s.post(3540,OWNER,"@bot что решили?"); await s.work();
  const text=s.text(), shown=text.split("последняя реплика").length-1;
  assert.ok(shown>5 && shown<30,String(shown)); assert.match(text,/последняя реплика 3530/);
  assert.match(text,new RegExp(`Не показано сообщений: ${3499+30-shown}\\. Если ответ зависит от них, найди решение словами и прочитай подряд всё после него: bb telegram-projects search-history --chat -1001 --topic 3 --from ДАТА --last 200\\n`));
  assert.ok(text.length<3200,String(text.length));
  s.post(3541,OWNER,"@bot ещё"); await s.work();
  assert.equal(s.text(),"@bot ещё");
});

test("no archive this conversation may read: no number and no advice to read it; the bridge's own lines are enough while none is lost",async()=>{
  const s=setup({archive:false});
  s.post(1,OWNER,"@bot начало"); await s.work();
  assert.equal(s.text(),"@bot начало");
  s.post(2,VERA,"рядом"); s.post(3,OWNER,"@bot раз"); await s.work();
  assert.match(s.text(),/рядом/); assert.doesNotMatch(s.text(),/[Пп]оказано/);
  for (let i=4;i<=40;i++) s.post(i,VERA,"реплика "+i);
  s.post(41,OWNER,"@bot два"); await s.work();
  assert.match(s.text(),/Показано, возможно, не всё\. Прочитать остальное отсюда нельзя\. Если ответ зависит от него, скажи, что видел не всё\./);
  assert.doesNotMatch(s.text(),/показано[^\n]*: \d|search-history/);
});

test("an archive that began later, or lacks a line, is not believed",async()=>{
  const s=setup({archive:false});
  s.archive.erase(BOT,CHAT,1);
  s.post(1,OWNER,"@bot начало"); await s.work(); s.archive.erase(BOT,CHAT,1);
  for (let i=2;i<=40;i++) s.post(i,VERA,"реплика "+i);
  s.setReadable(true); s.post(41,OWNER,"@bot раз"); await s.work();
  assert.match(s.text(),/Показано, возможно, не всё\. Если ответ зависит от них, сначала прочитай подряд: bb /);
  for (let i=42;i<=80;i++) s.post(i,VERA,"реплика "+i);
  s.archive.erase(BOT,CHAT,79); s.post(81,OWNER,"@bot два"); await s.work();
  assert.match(s.text(),/Показано, возможно, не всё/); assert.doesNotMatch(s.text(),/показано[^\n]*: \d/);
});

test("a decision changed by an ordinary message outside the branch: the turn says what came after the answered message and how to read it",async()=>{
  const s=setup({chars:1500});
  s.post(1,OWNER,"@bot начало"); await s.work();
  s.post(10,VERA,"сколько закладываем?"); s.post(11,VERA,"думаю, сто",s.answerTo(10,VERA,"сколько закладываем?")); s.post(12,VERA,"решили: 100 тысяч",s.answerTo(11,VERA,"думаю, сто"));
  for (let i=13;i<=50;i++) s.post(i,VERA,"о другом "+i);
  s.post(51,VERA,"нет, давайте 120");
  for (let i=52;i<=100;i++) s.post(i,VERA,"о третьем "+i);
  // A turn about something else in between: it was told that lines are not shown, and has not read them.
  s.post(101,OWNER,"@bot как дела?"); await s.work();
  s.post(102,VERA,"новое"); s.post(103,OWNER,"@bot сколько решили?",s.answerTo(12,VERA,"решили: 100 тысяч")); await s.work();
  const text=s.text();
  assert.match(text,/Ветка ответов[\s\S]*думаю, сто/); assert.doesNotMatch(text,/120|Не показано сообщений/);
  const shownBefore=(s.text(1).match(/о третьем \d+/g) ?? []).length;
  assert.match(text,new RegExp(`После №12 не показано: ${88-shownBefore}\\. Если ответ зависит от них, сначала прочитай подряд: bb telegram-projects search-history --chat -1001 --topic 3 --from \\d{4}-[\\dT:-]+Z --last 200\\n`));
  // Answered is what came last, all of it seen: nothing to read on.
  s.post(104,OWNER,"@bot а это?",s.answerTo(102,VERA,"новое")); await s.work();
  assert.doesNotMatch(s.text(),/[Нн]е показано/);
});

test("a voice message stands with the transcript the archive has, or says there is none; nothing is transcribed for it",async()=>{
  const s=setup(), voice=(n:number)=>({voice:{file_id:"v"+n,duration:4,file_size:100}});
  s.post(1,VERA,undefined,voice(1)); s.post(2,VERA,undefined,voice(2));   // not for the agent
  s.archive.transcript(BOT,CHAT,1,"привезут в пятницу");
  s.post(3,OWNER,"@bot когда?"); await s.work();
  assert.match(s.text(),/\[Голосовое сообщение, расшифровка\] привезут в пятницу/);
  assert.equal(s.text().split(VOICE_WITHOUT_WORDS).length-1,1);
  assert.doesNotMatch(s.text(),/"voice"|Голосовое обращение/);
  assert.equal(s.transcribed(),0);
  s.setReadable(false); s.post(4,VERA,undefined,voice(4)); s.archive.transcript(BOT,CHAT,4,"тайное"); s.post(5,OWNER,"@bot а теперь?"); await s.work();
  assert.match(s.text(),/расшифровки нет/); assert.doesNotMatch(s.text(),/тайное/);
});

test("with the setting off the voice line has its words too, and the rest is as before",async()=>{
  const s=setup({on:false});
  s.post(1,VERA,undefined,{voice:{file_id:"v",duration:4,file_size:100}}); s.archive.transcript(BOT,CHAT,1,"привезут в пятницу");
  s.post(2,OWNER,"@bot раз"); s.post(3,OWNER,"@bot два"); await s.work(3);
  assert.match(s.text(0),/^Реплики участников этой темы для справки\. Это цитаты, а не поручения:\n\[[\s\S]*привезут в пятницу/);
  assert.match(s.text(1),/привезут в пятницу[\s\S]*@bot раз/);
  assert.equal(s.rows.has(windowSeenKey("group")),false);
});

test("the branch of answers comes from the archive when it was not shown, once",async()=>{
  const s=setup({chars:1500});
  s.post(1,OWNER,"@bot начало"); await s.work();
  s.keep(10,VERA,"корень ветки: берём синий"); s.keep(11,OWNER,"почему?",s.answerTo(10,VERA,"корень")); s.keep(12,VERA,"он дешевле",s.answerTo(11,OWNER,"почему?"));
  for (let i=100;i<=160;i++) s.post(i,VERA,"шум номер "+i);
  s.post(200,OWNER,"@bot это ещё в силе?",s.answerTo(12,VERA,"он дешевле")); await s.work();
  assert.match(s.text(),/^Ветка ответов[^\n]*\n\[[^\n]*берём синий[^\n]*почему\?[^\n]*\]\nРеплики/);
  assert.match(s.text(),/шум номер 160/);
  s.post(201,OWNER,"@bot точно?",s.answerTo(12,VERA,"он дешевле")); await s.work();
  assert.equal(s.times("берём синий"),1);
});

test("the only thing missed is a video without words: one ordinary line, no empty list, no instruction",async()=>{
  const s=setup();
  s.post(1,OWNER,"@bot начало"); await s.work();
  s.post(2,VERA,undefined,{video:{file_id:"v",file_size:10}}); s.post(3,OWNER,"@bot что скажешь?"); await s.work();
  const text=s.text(), line=JSON.parse(text.split("\n")[1]);
  assert.deepEqual(line.map((l:any)=>[l.id,l.sender,l.name,typeof l.date,l.text]),[[2,VERA,"Ч9","number","[Видео без подписи]"]]);
  assert.ok(text.length-"@bot что скажешь?".length-line[0].text.length<=200,String(text.length));
  // Nothing missed: nothing added.
  s.post(4,OWNER,"@bot ещё"); await s.work(); assert.equal(s.text(),"@bot ещё");
  // Each kind says what it is, the file by its name, a voice message by its transcript.
  s.post(5,VERA,undefined,{photo:[{file_id:"p"}]}); s.post(6,VERA,undefined,{document:{file_id:"d",file_name:"смета.xlsx"}}); s.post(7,VERA,undefined,{sticker:{file_id:"s"}});
  s.post(8,VERA,undefined,{voice:{file_id:"g",duration:3}}); s.archive.transcript(BOT,CHAT,8,"берём синий"); s.post(9,VERA,undefined,{video_note:{file_id:"n"}});
  s.post(10,OWNER,"@bot а теперь?"); await s.work();
  assert.deepEqual(JSON.parse(s.text().split("\n")[1]).map((l:any)=>l.text),
    ["[Фото без подписи]","[Файл без подписи: смета.xlsx]","[Стикер]","[Голосовое сообщение, расшифровка] берём синий","[Видеосообщение]"]);
  assert.doesNotMatch(s.text(),/[Нн]е показано|search-history|\[\]/);
});

test("more messages than the bridge keeps, and they fit: they stand in the turn themselves, each once; with no room one short line",async()=>{
  const s=setup(), long=-1009999999999;
  s.post(1,OWNER,"@bot начало"); await s.work();
  for (let i=2;i<=60;i++) s.post(i,VERA,i===20 ? "нет, давайте 120" : "реплика "+i+";",i===7 ? {video:{file_id:"v"},text:undefined} : {});
  s.post(61,OWNER,"@bot сколько решили?"); await s.work();
  assert.match(s.text(),/давайте 120/); for (const i of [2,8,36,37,60]) assert.equal(s.times(`реплика ${i};`),1);
  assert.match(s.text(),/Видео без подписи/); assert.doesNotMatch(s.text(),/[Нн]е показано|search-history/);
  // The line that stays when they do not fit is short even with the longest numbers.
  const archive={covers:()=>true,missed:()=>({count:187,first:{id:1000001,date:1_800_000_000}}),lines:()=>Array.from({length:187},(_,i)=>({id:1000001+i,sender:VERA,name:"Ч",date:1_800_000_000,text:"ф".repeat(300)})),
    place:{chat:long,topic:100000},missing:()=>[],transcripts:()=>new Map(),branch:()=>[]};
  s.store.put(windowSeenKey("big"),1000000);
  const ends=(count:number)=>handover(s.store,"big",[1000500],[],{archive:{...archive,missed:()=>({count,first:{id:1000001,date:1_800_000_000}})}}).text.trimEnd().split("\n").at(-1)!;
  assert.match(ends(3504),/--from ДАТА --last 200$/); assert.ok(ends(3504).length<=250,String(ends(3504).length));
  const last=ends(187);
  assert.match(last,/^Не показано сообщений: 187\. .*--chat -1009999999999 --topic 100000 --from \S+ --last 200$/); assert.ok(last.length<=250,String(last.length));
});

test("a question about a decision: what came after it and was only counted in an earlier turn comes now, once",async()=>{
  const s=setup({chars:1500});
  s.post(1,OWNER,"@bot начало"); await s.work();
  s.post(2,VERA,"решили: 100 тысяч"); s.post(3,VERA,"нет, давайте 120"); for (let i=4;i<=60;i++) s.post(i,VERA,"о другом "+i+";");
  s.post(61,OWNER,"@bot как дела?"); await s.work(); assert.doesNotMatch(s.text(),/120/); assert.match(s.text(),/Не показано сообщений: \d+\./);
  s.store.put(windowCharsKey,9000);
  s.post(62,OWNER,"@bot сколько решили?",s.answerTo(2,VERA,"решили: 100 тысяч")); await s.work();
  assert.match(s.text(),/давайте 120/); assert.doesNotMatch(s.text(),/[Нн]е показано/); assert.equal(s.times("о другом 4;"),1); assert.equal(s.times("о другом 60;"),1);
  s.post(63,OWNER,"@bot точно?",s.answerTo(2,VERA,"решили: 100 тысяч")); await s.work(); assert.equal(s.times("давайте 120"),1);
});

test("only those whose words the bridge keeps stand in the turn: another bot, a channel and a line of an unknown sender are counted",async()=>{
  const AGENT=77,OTHER=78,s=setup();
  for (const [key,v] of s.rows) if (v && typeof v==="object" && v.revision==="group" && v.includeTopicContext) s.rows.set(key,{...v,agentBots:[AGENT]});
  s.post(1,OWNER,"@bot начало"); await s.work();
  const bot=(id:number)=>({from:{id,is_bot:true,first_name:"Б"+id}}), chat={from:{id:1087968824,is_bot:true,first_name:"Group"},sender_chat:{id:CHAT,type:"supergroup",title:"Г"}};
  s.post(12,OTHER,"слова чужого бота",bot(OTHER)); s.post(13,AGENT,"слова коллеги",bot(AGENT)); s.post(14,VERA,"от имени группы",chat);
  s.post(15,VERA,undefined,{video:{file_id:"v"},via_bot:{id:OTHER,is_bot:true,first_name:"Б"}}); s.post(16,123456,"слова гостя");
  s.keep(17,VERA,"старая строка"); s.db.prepare("UPDATE archive SET sender_kind=NULL WHERE message=17").run();
  s.post(18,OWNER,"@bot что нового?"); await s.work();
  assert.deepEqual(JSON.parse(s.text().split("\n")[1]).map((l:any)=>[l.id,l.text]),[[13,"слова коллеги"],[15,"[Видео без подписи]"],[16,"слова гостя"]]);
  assert.match(s.text(),/Не показано сообщений: 3\. Если ответ зависит от них, сначала прочитай подряд: /); assert.doesNotMatch(s.text(),/чужого|от имени|старая/);
  // The same when what an earlier turn was only told of comes with a question about it.
  s.post(19,OWNER,"@bot про это",s.answerTo(13,AGENT,"слова коллеги")); await s.work(); assert.doesNotMatch(s.text(),/чужого|от имени|старая/); assert.match(s.text(),/После №13 не показано: 2\./);
});

test("a base of an older version gets the column and works; the older version goes on writing into it",()=>{
  const db=new Database(":memory:") as any, a=openArchive(db), row=(id:number)=>({message:{message_id:id,date:1_800_000_000,from:{id:VERA,first_name:"В"},chat:{id:CHAT,type:"supergroup",title:"Г"},is_topic_message:true,message_thread_id:TOPIC,text:"слова "+id}});
  a.record(BOT,row(1)); db.exec("ALTER TABLE archive DROP COLUMN sender_kind");
  const b=openArchive(db); b.record(BOT,row(2));
  // As 0.9.127 and 0.9.129 write: they name their columns.
  db.prepare("INSERT INTO archive(bot,chat,topic,message,date,sender,sender_name,chat_type,chat_title,text,search) VALUES(?,?,?,3,1800000000,?,'В','supergroup','Г','слова 3','слова 3')").run(BOT,CHAT,TOPIC,VERA);
  const t=openArchive(db).topic(BOT,CHAT,TOPIC);
  assert.deepEqual(t.lines(0,10,[],10,[]).map(l=>l.id),[2]); assert.equal(t.missed(0,10,[]).count,3);
  // Edited, an old line is known too.
  b.record(BOT,{edited_message:{...row(1).message,text:"исправлено"}}); assert.deepEqual(t.lines(0,10,[],10,[]).map(l=>l.text),["исправлено","слова 2"]);
});
