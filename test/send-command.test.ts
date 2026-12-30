import {rememberGroupTitle} from "../thread-titles";
import test from "node:test";
import assert from "node:assert/strict";
import {askNotes,ownerAskNotes,findGroup,findPerson,findTopic,openAsks,ownerReport,curatorTarget,conversationMayAttach,childMadeFile,rememberAsk,sendRefusal,sendTargets,askTerm,lateAsks,lateRefused,markLate,sentQuestion} from "../send-command";
import {setAccess} from "../rights";
import {learnTopicName} from "../forum-defaults";
import {migrateGroupChat} from "../group-migration";

const OWNER=7, BOT=5, TEAM=-1001, OTHER=-1002, ALICE=21, BOB=22;
function memoryStore(){
  const rows=new Map<string,any>();
  return {get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
}
function setup(){
  const store=memoryStore();
  store.put(`visibility:${BOT}:group:${TEAM}`,{chat:TEAM,title:"Штурвал"});
  store.put(`visibility:${BOT}:group:${OTHER}`,{chat:OTHER,title:"Склад"});
  setAccess(store as any,BOT,[{id:ALICE,name:"Алиса"},{id:BOB,name:"Боб"}]);
  store.put(`group:policy:${ALICE}:0`,{chatId:ALICE,topicId:0,threadId:"thr_alice",privateChat:true});
  return store;
}
const groupsOf=(p:number)=>p===ALICE ? [TEAM] : [];

test("who may send where follows the calling conversation",async()=>{
  const s=setup() as any;
  const no=(caller:any,t:any)=>sendRefusal(s,BOT,OWNER,caller,t,groupsOf);
  assert.equal((await no({kind:"owner"},{chat:OTHER,topic:3})),undefined,"owner: any group and topic");
  assert.equal((await no({kind:"owner"},{chat:ALICE,topic:0})),undefined,"owner: a person with access who started the bot");
  assert.match((await no({kind:"owner"},{chat:BOB,topic:0}))!,/person_has_not_started_the_bot/);
  assert.equal((await no({kind:"group",chat:TEAM},{chat:TEAM,topic:9})),undefined,"group: its own topics");
  assert.match((await no({kind:"group",chat:TEAM},{chat:OTHER,topic:0}))!,/group_not_allowed/);
  // С113: the owner asked in a coordination chat «представься там» — the first message to that group goes.
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:OTHER,topic:0},groupsOf,undefined,OWNER)),undefined,"group: another group on the owner's request");
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:OTHER,topic:0},groupsOf,undefined,999))!,/group_not_allowed/,"not on a member's request");
  // Valis 25.11: the owner's answer to this group's question (a turn the bridge gives) is no request to write elsewhere.
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:OTHER,topic:0},groupsOf,undefined,OWNER,false,false))!,/group_not_allowed/,"not on the owner's answer to a question");
  assert.equal((await sendTargets(s,BOT,OWNER,{kind:"group",chat:TEAM},groupsOf,OWNER,false)).groups.some((g:any)=>g.chat===OTHER),false);
  assert.ok((await sendTargets(s,BOT,OWNER,{kind:"group",chat:TEAM},groupsOf,OWNER)).groups.some((g:any)=>g.chat===OTHER),"listed in --targets on the owner's turn");
  // С44: from a group, a person's private chat only when the owner asked in this turn; otherwise answer in the group.
  assert.match((await no({kind:"group",chat:TEAM},{chat:ALICE,topic:0}))!,/person_only_on_the_owners_request_from_a_group/);
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:ALICE,topic:0},groupsOf,undefined,999))!,/person_only_on_the_owners_request/);
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:ALICE,topic:0},groupsOf,undefined,OWNER)),undefined,"group: the owner's own request");
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:ALICE,topic:0},groupsOf,undefined,ALICE)),undefined,"group: a person asks to be written to privately");
  // «Спишись с X» from the owner reaches an approved person who has not written in this group yet.
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:OTHER},{chat:ALICE,topic:0},groupsOf,undefined,OWNER)),undefined,"group: the owner's request, person not seen in this group");
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:OTHER},{chat:ALICE,topic:0},groupsOf,undefined,999))!,/person_not_allowed/);
  assert.match((await no({kind:"group",chat:OTHER},{chat:ALICE,topic:0}))!,/person_not_allowed/);
  assert.match((await no({kind:"person",subject:ALICE},{chat:TEAM,topic:0}))!,/group_not_allowed/);
  // П28: an ordinary BB thread (no Telegram conversation) writes only to the owner.
  assert.equal((await sendRefusal(s,BOT,OWNER,undefined,{chat:OWNER,topic:0},groupsOf)),undefined);
  assert.match((await sendRefusal(s,BOT,OWNER,undefined,{chat:ALICE,topic:0},groupsOf))!,/send_only_from_a_telegram_conversation/);
  assert.match((await sendRefusal(s,BOT,OWNER,undefined,{chat:TEAM,topic:0},groupsOf))!,/send_only_from_a_telegram_conversation/);
  // С43: a person's conversation asks the owner only with a question whose answer comes back;
  // a group's conversation may also send the owner a short report (text only, marked, not too often — server).
  assert.equal((await no({kind:"group",chat:TEAM},{chat:OWNER,topic:0})),undefined);
  assert.match((await no({kind:"person",subject:ALICE},{chat:OWNER,topic:0}))!,/owner_only_with_a_question: send --person owner --ask/);
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"person",subject:ALICE},{chat:OWNER,topic:0},groupsOf,undefined,undefined,true)),undefined);
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM},{chat:OWNER,topic:0},groupsOf,undefined,ALICE,true)),undefined);
  assert.match((await no({kind:"group",chat:TEAM},{chat:-1009,topic:0}))!,/bot_is_not_in_this_group/);
});

test("a remembered question lets the answer go back where it was asked, once",async()=>{
  const s=setup() as any;
  const ask=rememberAsk(s,BOT,ALICE,{chat:OWNER,topic:0},"когда будет макет?");
  assert.equal(openAsks(s,BOT,ALICE).length,1);
  assert.match(askNotes(s,BOT,ALICE),/«когда будет макет\?».*--answer /);
  assert.match(askNotes(s,BOT,ALICE),/просил содержание туда не передавать.*--kept.*--nothing-yet.*«По этому вопросу сообщить пока нечего».*о другом.*ничего не ставь/);
  assert.equal((await sendRefusal(s,BOT,OWNER,{kind:"person",subject:ALICE},{chat:OWNER,topic:0},groupsOf,ask.id)),undefined);
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"person",subject:BOB},{chat:OWNER,topic:0},groupsOf,ask.id))!,/no_open_question/);
});

test("an ordinary owner forum message does not answer an open legacy question or copy it to the owner's DM", async ()=>{
  const s=setup() as any;
  const topic=68;
  s.put(`group:policy:${TEAM}:${topic}`,{chatId:TEAM,topicId:topic,threadId:"topic",ownerId:OWNER,botId:BOT,
    ownerSharedProject:true,ownerOnly:true});
  const legacy=rememberAsk(s,BOT,TEAM,{chat:OWNER,topic:0},"Макет готов?");
  assert.equal(askNotes(s,BOT,TEAM,topic),"");
  assert.match((await sendRefusal(s,BOT,OWNER,{kind:"group",chat:TEAM,topic},{chat:OWNER,topic:0},groupsOf,legacy.id))!,
    /owner_question_requires_card_reply/);
  assert.equal(openAsks(s,BOT,TEAM)[0].id,legacy.id);
  assert.match(askNotes(s,BOT,TEAM,topic+1),new RegExp(legacy.id),"normal group behavior stays available outside the owner forum");
});

test("names are found by the agent; ambiguity is refused",()=>{
  const s=setup() as any;
  assert.equal(findPerson(s,BOT,"алис"),ALICE);
  assert.equal(findGroup(s,BOT,"склад"),OTHER);
  setAccess(s,BOT,[{id:ALICE,name:"Алиса Иванова"},{id:BOB,name:"Алиса Петрова"}]);
  assert.throws(()=>findPerson(s,BOT,"алиса"),/person_ambiguous/);
});

test("a topic is found by its name without the group; the agent can list where it may write",async()=>{
  const s=setup() as any;
  s.put(`group:topic-name:${BOT}:${TEAM}:64`,{name:"Стенд: этап 2"});
  s.put(`group:topic-name:${BOT}:${OTHER}:9`,{name:"Отчёты"});
  s.put(`group:topic-name:${BOT}:${TEAM}:10`,{name:"Отчёты"});
  assert.deepEqual(findTopic(s,BOT,undefined,"«Стенд: этап 2»"),{chat:TEAM,topic:64});
  assert.deepEqual(findTopic(s,BOT,OTHER,"отчеты"),{chat:OTHER,topic:9});
  assert.throws(()=>findTopic(s,BOT,undefined,"отчёты"),/topic_ambiguous: .*Штурвал \/ Отчёты/);
  assert.throws(()=>findTopic(s,BOT,undefined,"нет такой"),/topic_unknown; known topics: .*Стенд: этап 2/);
  assert.equal(findPerson(s,BOT,"Алисе"),ALICE,"a name in another case");
  const owner=await sendTargets(s,BOT,OWNER,{kind:"owner"},groupsOf);
  assert.deepEqual(owner.groups.map((g:any)=>g.title).sort(),["Склад","Штурвал"]);
  assert.ok(owner.groups.find((g:any)=>g.chat===TEAM).topics.some((t:any)=>t.name==="Стенд: этап 2"));
  assert.deepEqual(owner.people.map((p:any)=>[p.name,!!p.note]),[["Алиса",false],["Боб",true]]);
  const group=await sendTargets(s,BOT,OWNER,{kind:"group",chat:OTHER},groupsOf);
  assert.deepEqual(group.groups.map((g:any)=>g.title),["Склад"]);
  assert.deepEqual(group.people.map((p:any)=>p.name),["Боб"],"only people it may reach, and who to mention");
});

test("topic names are learned from any topic message of any group",()=>{
  const s=setup() as any;
  const chat={id:TEAM,type:"supergroup",is_forum:true};
  learnTopicName(s,BOT,{update_id:5,message:{chat,message_thread_id:64,message_id:70,text:"привет",
    reply_to_message:{message_id:64,forum_topic_created:{name:"Стенд: этап 2"}}}});
  assert.deepEqual(findTopic(s,BOT,undefined,"стенд"),{chat:TEAM,topic:64});
  learnTopicName(s,BOT,{update_id:6,message:{chat,message_thread_id:64,message_id:71,forum_topic_edited:{name:"Стенд: этап 3"}}});
  learnTopicName(s,BOT,{update_id:7,message:{chat,message_thread_id:64,message_id:72,text:"ещё",
    reply_to_message:{message_id:64,forum_topic_created:{name:"Стенд: этап 2"}}}});
  assert.deepEqual(findTopic(s,BOT,undefined,"этап 3"),{chat:TEAM,topic:64},"a rename wins over the old creation message");
  learnTopicName(s,BOT,{update_id:8,message:{chat,message_thread_id:65,message_id:73,text:"Стенд: подмена",
    reply_to_message:{message_id:60,text:"Стенд: подмена"}}});
  assert.throws(()=>findTopic(s,BOT,undefined,"подмена"),/topic_unknown/,"text never names a topic");
});

test("a group named by its number before it became a supergroup is found under the new number",()=>{
  const s=setup() as any;
  migrateGroupChat(s,BOT,TEAM,-1009000);
  s.put(`visibility:${BOT}:group:-1009000`,{chat:-1009000,title:"Штурвал"});
  assert.equal(findGroup(s,BOT,String(TEAM)),-1009000);
});

test("the same question asked again stays one open question",()=>{
  const s=setup() as any;
  const a=rememberAsk(s,BOT,ALICE,{chat:OWNER,topic:0},"когда будет смета?");
  const b=rememberAsk(s,BOT,ALICE,{chat:OWNER,topic:0},"когда будет смета?");
  assert.equal(a.id,b.id);
  assert.equal(openAsks(s,BOT,ALICE).length,1);
  rememberAsk(s,BOT,ALICE,{chat:OWNER,topic:0},"а макет?");
  assert.equal(openAsks(s,BOT,ALICE).length,2);
});

test("a question to the owner from a person's private chat reaches the owner's turn and its answer goes back",async()=>{
  const rows=new Map<string,any>();
  const s={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v);},del:(k:string)=>{rows.delete(k);},
    atomic:(f:()=>void)=>f(),list:<T>(p:string)=>[...rows].filter(([k])=>k.startsWith(p)).map(([key,value])=>({key,value:value as T}))};
  const OWNER=7, ALICE=11, BOT=5;
  const ask=rememberAsk(s as never,BOT,OWNER,{chat:ALICE,topic:0},"Вопрос из лички «Алиса»: закрыть задачу 12? да/нет");
  // 0.9.77: free text is not glued to the open question; a reply to its card is (owner-ask test).
  assert.equal(ownerAskNotes(s as never,OWNER),"");
  assert.equal((await sendRefusal(s as never,BOT,OWNER,{kind:"owner"},{chat:ALICE,topic:0},()=>[],ask.id)),undefined);
  assert.equal(ownerAskNotes(s as never,ALICE),"");
});

test("General of a forum is a send target like a topic; a group without topics has none; the group's name follows Telegram",async()=>{
  const s=setup() as any;
  s.put(`group:topic-name:${BOT}:${TEAM}:64`,{name:"Стенд: этап 2"});
  s.put(`group:policy:${TEAM}:0`,{chatId:TEAM,topicId:0,threadId:"thr_general"});
  s.put(`group:policy:${OTHER}:0`,{chatId:OTHER,topicId:0,threadId:"thr_other"});
  assert.deepEqual(findTopic(s,BOT,TEAM,"General"),{chat:TEAM,topic:0});
  const owner=await sendTargets(s,BOT,OWNER,{kind:"owner"},groupsOf);
  assert.ok(owner.groups.find((g:any)=>g.chat===TEAM).topics.some((t:any)=>t.topic===0 && t.name==="General"));
  assert.deepEqual(owner.groups.find((g:any)=>g.chat===OTHER).topics,[]);   // no topics: the group itself
  // Any group message carries the current title: a group renamed before is found by its new name.
  assert.equal(rememberGroupTitle(s,BOT,{message:{chat:{id:TEAM,type:"supergroup",title:"Новый штурвал"},text:"hi"}}),TEAM);
  assert.equal(findGroup(s,BOT,"новый штурвал"),TEAM);
  assert.equal(rememberGroupTitle(s,BOT,{message:{chat:{id:TEAM,type:"supergroup",title:"Новый штурвал"},text:"hi"}}),undefined);
});

test("a group's report to the owner: text only, marked with the group, one per few minutes",()=>{
  const s=setup() as any;
  s.put(`visibility:${BOT}:group:${TEAM}`,{chat:TEAM,title:"Команда"});
  const r=ownerReport(s,BOT,{kind:"group",chat:TEAM},"Готово: отчёт отправлен.",false,1_000_000) as {text:string};
  assert.equal(r.text,"Из группы «Команда»:\nГотово: отчёт отправлен.");
  assert.match((ownerReport(s,BOT,{kind:"group",chat:TEAM},"ещё",false,1_060_000) as any).error,/owner_report_too_soon/);
  assert.ok("text" in ownerReport(s,BOT,{kind:"group",chat:TEAM},"ещё",false,1_000_000+3*60_000));
  assert.match((ownerReport(s,BOT,{kind:"group",chat:TEAM,topic:5},"файл",true) as any).error,/owner_report_text_only/);
});



test("agents-in-chats п.6: the curator is asked like the owner — a question only, and only when named",()=>{
  assert.match((curatorTarget([],true) as any).error,/^no_curator/);
  assert.match((curatorTarget([555],false) as any).error,/^curator_only_with_a_question/);
  assert.deepEqual(curatorTarget([555,777],true),{chat:555,topic:0});
});

test("a group's or person's conversation attaches only its chat's received files and its own tasks' results",()=>{
  const where={inboxRoots:["/in"],bot:5,chat:-1001,taskDirs:["/dm/outputs/753a0807"]};
  assert.equal(conversationMayAttach("/dm/outputs/753a0807/report.pdf",where),true,"own task's PDF");
  assert.equal(conversationMayAttach("/in/groups/5/-1001/3/42/photo.jpg",where),true,"sent into this very group");
  assert.equal(conversationMayAttach("/in/archive/5/-1001/77/doc.pdf",where),true,"downloaded from this chat's memory");
  assert.equal(conversationMayAttach("/in/groups/5/7/0/7/owner.pdf",where),false,"the owner's private chat");
  assert.equal(conversationMayAttach("/in/groups/5/-1002/0/9/other.pdf",where),false,"another group");
  assert.equal(conversationMayAttach("/dm/outputs/security-audit/a.zip",where),false,"the shared outputs root");
  assert.equal(conversationMayAttach("/dm/outputs/753a0807x/a.txt",where),false,"a lookalike folder");
  assert.equal(conversationMayAttach("/etc/hostname",where),false);
});

test("0.9.74: a group named with brackets and dashes is found by its name as an agent writes it", () => {
  const rows = new Map<string, unknown>();
  const s: any = {get: (k: string) => rows.get(k), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value})), atomic: (fn: () => void) => fn()};
  s.put("visibility:5:group:-1009000000101", {chat: -1009000000101, title: "Стенд — прогоны (только тестовые боты)"});
  s.put("visibility:5:group:-1009000000102", {chat: -1009000000102, title: "Отдел — пилот (тестовая группа)"});
  for (const name of ["Стенд — прогоны (только тестовые боты)", "«Стенд — прогоны (только тестовые боты)»",
    "Стенд - прогоны (только тестовые боты)", "стенд прогоны только тестовые боты", "прогоны (только тестовые"])
    assert.equal(findGroup(s, 5, name), -1009000000101, name);
  assert.throws(() => findGroup(s, 5, "склад"), /group_unknown/);
});

test("0.9.74: several groups fit a name — a refusal naming them, never the first one", () => {
  const rows = new Map<string, unknown>();
  const s: any = {get: (k: string) => rows.get(k), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value})), atomic: (fn: () => void) => fn()};
  s.put("visibility:5:group:-1001", {chat: -1001, title: "Стенд — прогоны (только тестовые боты)"});
  s.put("visibility:5:group:-1002", {chat: -1002, title: "Стенд — прогоны (старый)"});
  assert.throws(() => findGroup(s, 5, "стенд прогоны"), /group_ambiguous: Стенд — прогоны \(только тестовые боты\) \(--chat -1001\), Стенд — прогоны \(старый\) \(--chat -1002\)/);
  assert.throws(() => findGroup(s, 5, "прогоны стенд"), /group_ambiguous/, "the words fallback refuses too");
  assert.equal(findGroup(s, 5, "прогоны (старый)"), -1002);
  // Two groups under one title are told apart by number; a group upgraded to a supergroup is one group.
  s.put("visibility:5:group:-1003", {chat: -1003, title: "Стенд — прогоны (старый)"});
  assert.throws(() => findGroup(s, 5, "прогоны (старый)"), /\(--chat -1002\).*\(--chat -1003\)/);
  s.put("group:moved:-1003", -1002);
  assert.equal(findGroup(s, 5, "прогоны (старый)"), -1002);
});

test("a long group report to the owner keeps its final paragraph", () => {
  const body = "Проверили макет.\n".repeat(300) + "Последняя запись.";
  const result = ownerReport(setup() as any, BOT, {kind:"group", chat:TEAM}, body, false);
  assert.ok("text" in result && result.text.endsWith(body));
});

test("С112 checks current membership for targets and each cross-group send",async()=>{
  const s=setup() as any;
  const group={kind:"group" as const,chat:TEAM};
  const privateChat={kind:"person" as const,subject:ALICE};
  let member={status:"member",is_member:true};
  const lookup=async(chat:number,id:number)=>{
    assert.equal(chat,OTHER);
    assert.equal(id,ALICE);
    if (member.status==="offline") throw Error();
    return member;
  };
  const send=(caller:typeof group|typeof privateChat=group,own=true,participants=[ALICE])=>
    sendRefusal(s,BOT,OWNER,caller,{chat:OTHER,topic:0},groupsOf,undefined,ALICE,false,own,lookup,participants);
  assert.ok((await sendTargets(s,BOT,OWNER,group,groupsOf,ALICE,true,lookup)).groups.some(g=>g.chat===OTHER));
  for (const status of ["member","creator","administrator","restricted"]) {
    member={status,is_member:true};
    assert.equal(await send(),undefined);
    assert.equal(await send(privateChat),undefined);
  }
  for (const status of ["left","kicked","restricted"]) {
    member={status,is_member:false};
    assert.equal((await sendTargets(s,BOT,OWNER,group,groupsOf,ALICE,true,lookup)).groups.some(g=>g.chat===OTHER),false);
    assert.equal(await send(),"писать в «Склад» по просьбе Алиса нельзя: его нет в этой группе");
  }
  member.status="offline";
  assert.equal(await send(),"не удалось проверить, состоит ли Алиса в «Склад»");
  assert.match((await send(group,false))!,/group_not_allowed/);
  assert.match((await send(group,true,[999,ALICE]))!,/group_not_allowed/);
});

test("С142: a subthread's result keeps the files the subthread made under its outputs/ and named in its answer", async () => {
  const made=2_000_000;
  const children=[
    {id:"thr_child",parentThreadId:"thr_talk",environmentId:"env_work",createdAt:1_000_000},
    {id:"thr_stranger",parentThreadId:"thr_other",environmentId:"env_work",createdAt:1_000_000},
  ];
  const deps=(over:Partial<Parameters<typeof childMadeFile>[2]>={})=>({
    children:async()=>children,
    root:async(env:string)=>env==="env_work" ? "/work/shop" : "",
    mtime:async()=>made,
    said:async(id:string)=>id==="thr_child" ? "[Выбор](/work/shop/outputs/pictures/choice-1.jpg)" : "",
    ...over,
  });
  const file="/work/shop/outputs/pictures/choice-1.jpg";
  assert.equal(await childMadeFile(file,"thr_talk",deps()),true);
  // Not this conversation's subthread, not named by the subthread, outside outputs/, older than the subthread: not attached.
  assert.equal(await childMadeFile(file,"thr_other",deps({said:async()=>"готово"})),false);
  assert.equal(await childMadeFile("/work/shop/outputs/pictures/choice-2.jpg","thr_talk",deps()),false);
  assert.equal(await childMadeFile("/work/shop/local/choice-1.jpg","thr_talk",deps()),false);
  assert.equal(await childMadeFile(file,"thr_talk",deps({mtime:async()=>500_000})),false);
  assert.equal(await childMadeFile(file,"thr_talk",deps({children:async()=>{throw Error("offline");}})),false);
});

// 23.12, stand: every address of api.telegram.org failed to connect within 0.35 s. Node reports ETIMEDOUT for the whole, so a
// scheduled result was held as «may have arrived» though the request never left.
test("a connection that was never made is certainly not sent; an answer that did not come is unknown",async()=>{
  const {telegram}=await import("../adapters"), {sendOutcome}=await import("../send-outcome");
  const at=(code:string,syscall?:string)=>Object.assign(new Error(code),{code,...(syscall && {syscall})});
  const all=(...errors:Error[])=>Object.assign(new AggregateError(errors),{code:"ETIMEDOUT"});
  const outcome=async(error:unknown)=>{
    const original=globalThis.fetch; globalThis.fetch=async()=>{ throw error; };
    try { await telegram(async()=>"token",new AbortController().signal,1000,()=>1)("sendMessage",{text:"x"}); }
    catch (e) { return sendOutcome(e); } finally { globalThis.fetch=original; }
  };
  const failed=(cause?:unknown)=>Object.assign(new TypeError("fetch failed"),{cause});
  for (const cause of [all(at("ETIMEDOUT","connect"),at("ENETUNREACH","connect")),at("ETIMEDOUT","connect"),at("ECONNREFUSED"),at("ENOTFOUND"),at("UND_ERR_CONNECT_TIMEOUT")])
    assert.equal(await outcome(failed(cause)),"rejected",String((cause as any).code));
  for (const cause of [at("ETIMEDOUT","read"),at("ETIMEDOUT"),at("ECONNRESET","read"),at("UND_ERR_SOCKET"),all(at("ETIMEDOUT","connect"),at("ECONNRESET","read")),all(),undefined])
    assert.equal(await outcome(failed(cause)),"unknown",String((cause as any)?.code));
  assert.equal(await outcome(new DOMException("timed out","TimeoutError")),"unknown");
});

test("a question takes an answer after its longest term too; a refused notice is tried a few times",()=>{
  const s=memoryStore(), DAY=86400_000, MIN=60_000, at=Date.now(), key=`send:ask:${BOT}:q1`;
  const ask={id:"q1",target:ALICE,origin:{chat:OWNER,topic:0},question:"Когда?",at,until:at+7*DAY,message:41,originThread:"thr_asker"};
  s.put(key,ask);
  assert.equal(openAsks(s,BOT,ALICE,at+9*DAY).length,1,"the asking conversation was promised a later answer");
  assert.equal(sentQuestion(s,BOT,ALICE,41,at+9*DAY)?.id,"q1");
  assert.equal(openAsks(s,BOT,ALICE,at+10*DAY).length,0);
  assert.equal(lateAsks(s,BOT,OWNER,at+7*DAY-1).length,0);
  let now=at+7*DAY, told=0;
  for (let minute=0;minute<3*24*60;minute++,now+=MIN) for (const one of lateAsks(s,BOT,OWNER,now)) {
    assert.ok(markLate(s,BOT,one,now)); assert.ok(!markLate(s,BOT,one,now),"taken once"); told++; lateRefused(s,BOT,one,now);
  }
  assert.equal(told,5,"a conversation that never takes it is left alone");
  assert.equal(openAsks(s,BOT,ALICE,at+9*DAY).length,1,"the question itself stays open");
  s.put(key,ask); s.del(key);
  assert.equal(markLate(s,BOT,ask as any,at+8*DAY),false,"answered meanwhile");
});
