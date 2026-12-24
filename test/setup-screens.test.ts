import test from "node:test";
import assert from "node:assert/strict";
import {CODEX_LOCK,groupScreen,handleSetupUpdate,notifyGroupsAdded,welcomeScreen,connectedLine} from "../setup-screens";
import {accessList,defaultGroupSettings,groupSettings,setAccess} from "../rights";

const OWNER=7, BOT=5, CHAT=-1004297046755, LENA=11, STRANGER=99;
function harness(provider="claude-code",admins=[OWNER],members=2){
  const rows=new Map<string,any>();
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
  store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:true,inviter:OWNER,event:4});
  store.put(`group:policy:${CHAT}:3`,{chatId:CHAT,topicId:3,threadId:"t",botId:BOT});
  store.put("rights:install-kind","employee");
  const sent:any[]=[];
  const tg=(chat:number)=>(async(method:string,p:any)=>{
    sent.push({chat,method,...p});
    if (method==="getChatMember") return {status:admins.includes(p.user_id)?"administrator":"member"};
    if (method==="getChatMemberCount") return members;
    return {message_id:sent.length};
  }) as any;
  const ctx={store:store as any,bot:BOT,owner:OWNER,botUsername:"acme_bot",tg,zones:["Проект ERP","Сроки задач","Финансы"],role:"Я — помощник проекта.",
    sdk:{threads:{get:async()=>({providerId:provider})}} as any};
  let seq=0;
  const tap=(from:number,data:string)=>handleSetupUpdate(ctx,{update_id:++seq,callback_query:{id:"c"+seq,from:{id:from},data,message:{message_id:50,chat:{id:from,type:"private"}}}});
  const say=(from:number,text:string,extra:any={})=>handleSetupUpdate(ctx,{update_id:++seq,message:{message_id:60+seq,chat:{id:from,type:"private"},from:{id:from},text,...extra}});
  const last=(method:string)=>sent.filter(x=>x.method===method).at(-1);
  return {store,sent,ctx,tap,say,last};
}
const visibleText=(screen:any)=>[screen.text,...screen.reply_markup.inline_keyboard.flat().map((b:any)=>b.text)].join("\n");

test("one group fits one screen: every button shows its current value and no IDs or versions",()=>{
  const screen=groupScreen("Склад",CHAT,defaultGroupSettings(),false);
  const text=visibleText(screen);
  assert.doesNotMatch(text,/\d{4,}|версия|ID/);
  assert.match(text,/Ко мне обращаются: только те, кто может мне поручать/);
  assert.match(text,/Обращаются: только кто может поручать/);
  assert.match(text,/Отвечаю: когда отметили/);
  assert.doesNotMatch(text,/Остальным:/,"the level for other members appears only when everyone may call");
});

test("a tap saves at once and the screen shows the new value",async()=>{
  const h=harness();
  assert.equal(await h.say(OWNER,"Мои группы"),true);
  assert.match(visibleText(h.last("sendMessage")),/Склад — отвечаю только своим/);
  await h.tap(OWNER,`rs:g:${CHAT}`);
  let screen=h.last("editMessageText");
  assert.match(visibleText(screen),/Обращаются: только кто может поручать/);
  await h.tap(OWNER,`rs:w:${CHAT}`);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.who,"all");
  screen=h.last("editMessageText");
  assert.match(visibleText(screen),/Обращаются: все участники/);
  assert.match(screen.text,/Все участники группы могут мне поручать/);
  await h.tap(OWNER,`rs:w:${CHAT}`);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.who,"access");
  screen=h.last("editMessageText");
  assert.match(visibleText(screen),/Обращаются: только кто может поручать/);
  await h.tap(OWNER,`rs:r:${CHAT}`);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.reply,"auto");
  await h.tap(OWNER,`rs:z:${CHAT}`);
  await h.tap(OWNER,`rs:zt:${CHAT}:1`);
  assert.deepEqual(groupSettings(h.store as any,BOT,CHAT)!.zones,["Сроки задач"]);
  assert.match(visibleText(h.last("editMessageText")),/✅ Сроки задач/);
  await h.tap(OWNER,`rs:n:${CHAT}`);
  assert.equal(await h.say(OWNER,"здесь кладовщики, отвечай проще"),true);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.note,"здесь кладовщики, отвечай проще");
  assert.match(h.last("sendMessage").text,/Заметка: здесь кладовщики/);
  assert.equal(await h.say(OWNER,"обычное поручение"),false,"after the note, ordinary messages go to the assistant again");
  for (const x of h.sent.filter(x=>x.method==="sendMessage"||x.method==="editMessageText"))
    assert.doesNotMatch(String(x.text),/-?100\d{6,}|версия/);
});

test("С55: «Поменять» switches the owner exception on and off for both install kinds", async () => {
  const chat = -1021;
  for (const kind of ["employee", "assistant"]) {
    const h = harness();
    h.store.put("rights:install-kind", kind);
    const toggle = () => h.last("editMessageText").reply_markup.inline_keyboard.flat()
      .find((button: { callback_data?: string }) => button.callback_data === `rs:co:${chat}`);
    await h.tap(OWNER, `rs:cd:${chat}`);
    const change = h.last("editMessageText").reply_markup.inline_keyboard[0][0];
    assert.equal(change.text, "Поменять");
    await h.tap(OWNER, change.callback_data);
    assert.match(h.last("editMessageText").text, /по отметке или ответу на моё сообщение/);
    assert.equal(toggle().text, "Владельцу без отметки: выкл");
    await h.tap(OWNER, toggle().callback_data);
    assert.equal(groupSettings(h.store, BOT, chat)?.ownerNoMention, true);
    assert.equal(toggle().text, "Владельцу без отметки: вкл");
    await h.tap(OWNER, toggle().callback_data);
    assert.equal(groupSettings(h.store, BOT, chat)?.ownerNoMention, false);
    assert.equal(toggle().text, "Владельцу без отметки: выкл");
  }
});

test("a Codex employee may open its group to all members like any employee",async()=>{
  const h=harness("codex");
  await h.tap(OWNER,`rs:g:${CHAT}`);
  assert.doesNotMatch(h.last("editMessageText").text,new RegExp(CODEX_LOCK.slice(0,30)));
  assert.match(visibleText(h.last("editMessageText")),/Обращаются: только кто может поручать/);
  await h.tap(OWNER,`rs:w:${CHAT}`);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.who,"all");
});

test("only people with access who administer the group can open its settings",async()=>{
  const h=harness("claude-code",[OWNER]);
  await h.tap(STRANGER,`rs:g:${CHAT}`);
  assert.match(h.last("answerCallbackQuery").text,/тем, кто может мне поручать/);
  assert.equal(await h.say(STRANGER,"Мои группы"),false);
  setAccess(h.store as any,BOT,[{id:LENA,name:"Лена"}]);
  await h.tap(LENA,`rs:g:${CHAT}`);
  assert.match(h.last("answerCallbackQuery").text,/администраторы/);
  const admin=harness("claude-code",[OWNER,LENA]);
  setAccess(admin.store as any,BOT,[{id:LENA,name:"Лена"}]);
  await admin.tap(LENA,`rs:g:${CHAT}`);
  assert.match(admin.last("editMessageText").text,/Группа «Склад»/);
});

test("the owner adds people with the Telegram contact picker and removes them by name",async()=>{
  const h=harness();
  assert.equal(await h.say(OWNER,"Кто может мне поручать"),true);
  assert.match(h.last("sendMessage").text,/Поручать мне могут:\n• вы/);
  await h.tap(OWNER,"rs:aa");
  const picker=h.last("sendMessage").reply_markup.keyboard[0][0];
  assert.equal(picker.request_users.user_is_bot,false);
  await h.say(OWNER,"",{users_shared:{request_id:1,users:[{user_id:LENA,first_name:"Лена",last_name:"Петрова"}]}});
  assert.deepEqual(accessList(h.store as any,BOT),[{id:LENA,name:"Лена Петрова"}]);
  assert.match(h.last("sendMessage").text,/• Лена Петрова/);
  await h.tap(OWNER,`rs:ar:${LENA}`);
  assert.deepEqual(accessList(h.store as any,BOT),[]);
  setAccess(h.store as any,BOT,[{id:LENA,name:"Лена"}]);
  await h.tap(LENA,"rs:aa");
  assert.match(h.last("answerCallbackQuery").text,/ведёт владелец/);
});

test("the owner is told once, in plain words, what happens if nothing is changed",async()=>{
  const h=harness("claude-code",[OWNER],3);
  h.store.put(`privacy:x`,true);
  h.store.put(`visibility:${BOT}:privacy`,true);
  h.store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:false,inviter:STRANGER,event:5});
  await notifyGroupsAdded(h.ctx as any);
  await notifyGroupsAdded(h.ctx as any);
  const notes=h.sent.filter(x=>x.method==="sendMessage");
  assert.equal(notes.length,1);
  assert.equal(notes[0].chat_id,OWNER,"the inviter cannot give tasks, so the owner is told");
  assert.match(notes[0].text,/^Подключился к «Склад»: отвечаю только вам, когда меня отметят или ответят мне; память только этой группы\./);
  assert.match(notes[0].text,/сделайте меня администратором группы/);
  assert.deepEqual(notes[0].reply_markup.inline_keyboard.map((r:any)=>r[0].text),
    ["Только свои","Есть внешние: своим — всё","Есть внешние: только этот чат","Поменять"],"С136: the data access is chosen on the same notice");
  assert.match(notes[0].text,/Доступ к данным в этом чате:/);
});

test("С136: the owner learns about a group a person with access connected, in one message, and about a later change of access",async()=>{
  const h=harness("claude-code",[LENA],5);
  setAccess(h.store as any,BOT,[{id:LENA,name:"Лена"}]);
  h.store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:true,inviter:LENA,event:4,joined:4,addedBy:LENA});
  const real=h.ctx.tg; let down=true;
  h.ctx.tg=(chat:number)=>(async(m:string,p:any)=>{ if (down && chat===OWNER && m==="sendMessage") throw Error("telegram_network"); return real(chat)(m,p); }) as any;
  await notifyGroupsAdded(h.ctx as any);
  down=false;
  await notifyGroupsAdded(h.ctx as any);
  const toOwner=()=>h.sent.filter(x=>x.chat_id===OWNER && x.method==="sendMessage");
  assert.equal(toOwner().length,1);
  assert.match(toOwner()[0].text,/^Меня добавили в группу «Склад»\.\n• Кто добавил: Лена\n• Доступ к данным: ещё не выбран[^]*Обращаться ко мне могут: только те, кто может мне поручать/);
  assert.ok(h.sent.some(x=>x.chat_id===LENA && /Доступ к данным в этом чате/.test(x.text ?? "")),"the one who added me chooses");
  await notifyGroupsAdded(h.ctx as any);
  await h.tap(LENA,`rs:cy:${CHAT}:s`);
  assert.equal(toOwner().length,1,"the same message is completed");
  const edited=h.sent.find(x=>x.method==="editMessageText" && x.chat_id===OWNER);
  assert.match(edited.text,/Кто добавил: Лена\n• Доступ к данным: Есть внешние: своим — всё[^]*Кто выбрал: Лена/);
  await h.tap(LENA,`rs:cy:${CHAT}:s`);
  await h.tap(OWNER,`rs:cy:${CHAT}:c`);
  assert.equal(toOwner().length,1,"nothing changed, or the owner did it");
  await h.tap(LENA,`rs:cy:${CHAT}:i`);
  assert.match(toOwner()[1].text,/^В группе «Склад» поменяли доступ к данным\.\n• Доступ к данным: Только свои[^]*Кто выбрал: Лена/);
  // The bot's rights there change: the same joining, no second message.
  h.store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:false,inviter:LENA,event:9,joined:4,addedBy:LENA});
  await notifyGroupsAdded(h.ctx as any);
  assert.equal(toOwner().length,2);
});

test("С136: the owner chose after someone else added me — a later change by them comes as a new message",async()=>{
  const h=harness("claude-code",[LENA],5);
  setAccess(h.store as any,BOT,[{id:LENA,name:"Лена"}]);
  h.store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:true,inviter:LENA,event:4,joined:4,addedBy:LENA});
  await notifyGroupsAdded(h.ctx as any);
  await h.tap(OWNER,`rs:cy:${CHAT}:c`);
  await h.tap(LENA,`rs:cy:${CHAT}:i`);
  const toOwner=h.sent.filter(x=>x.chat_id===OWNER && x.method==="sendMessage");
  assert.equal(toOwner.length,2);
  assert.match(toOwner[1].text,/поменяли доступ к данным[^]*Кто выбрал: Лена/);
});

test("a group the owner connected himself: another administrator changing the bot's rights is not a new group",async()=>{
  const h=harness("claude-code",[LENA],5), {rememberMembership}=await import("../group-visibility");
  setAccess(h.store as any,BOT,[{id:LENA,name:"Лена"}]);
  h.store.del(`visibility:${BOT}:group:${CHAT}`);
  const change=(id:number,from:number,status:string)=>rememberMembership(h.store as any,BOT,{update_id:id,my_chat_member:{chat:{id:CHAT,type:"supergroup",title:"Склад"},from:{id:from},new_chat_member:{user:{id:BOT},status}}});
  change(1,OWNER,"member"); await notifyGroupsAdded(h.ctx as any);
  change(2,LENA,"administrator"); await notifyGroupsAdded(h.ctx as any);
  assert.ok(!h.sent.some(x=>x.chat_id===OWNER && /Меня добавили/.test(x.text ?? "")));
  change(3,LENA,"left"); change(4,LENA,"member"); await notifyGroupsAdded(h.ctx as any);
  assert.equal(h.sent.filter(x=>x.chat_id===OWNER && /Кто добавил: Лена/.test(x.text ?? "")).length,1,"added again by someone else");
});

test("the welcome tells the owner what to do next",()=>{
  const screen=welcomeScreen({role:"Я — помощник проекта.",botUsername:"acme_bot"});
  assert.match(screen.text,/Сейчас поручения мне можете давать только вы/);
  assert.equal(screen.reply_markup.inline_keyboard[0][0].url,"https://t.me/acme_bot?startgroup=setup");
});

test("a personal assistant keeps «only who may give tasks» and says why",async()=>{
  const h=harness();
  h.store.put("rights:install-kind","assistant");
  h.store.put(`rights:${BOT}:group:${CHAT}`,{version:1,who:"all",reply:"auto",members:"read",zones:[],note:""});
  await h.say(OWNER,"Мои группы");
  assert.match(visibleText(h.last("sendMessage")),/Склад — отвечаю только своим/);
  await h.tap(OWNER,`rs:g:${CHAT}`);
  assert.match(h.last("editMessageText").text,/личный помощник/);
  await h.tap(OWNER,`rs:w:${CHAT}`);
  assert.equal(groupSettings(h.store as any,BOT,CHAT)!.version,1,"nothing is saved");
  assert.equal(h.last("answerCallbackQuery").show_alert,true);
});

test("three steps with examples, then one line and «Изменить»",async()=>{
  const h=harness();
  await h.tap(OWNER,`rs:s1:${CHAT}`);
  let screen=h.last("editMessageText");
  assert.match(screen.text,/^Шаг 1 из 3\. Кто может обращаться ко мне в «Склад»\?/);
  assert.match(screen.text,/например, любой попросит сводку/);
  await h.tap(OWNER,`rs:a1:${CHAT}:all`);
  screen=h.last("editMessageText");
  assert.match(screen.text,/^Шаг 2 из 3/);
  assert.match(screen.text,/«@acme_bot, какой срок у задачи\?»/);
  await h.tap(OWNER,`rs:a2:${CHAT}:mention`);
  screen=h.last("editMessageText");
  assert.match(screen.text,/^Шаг 3 из 3\. Память в «Склад»/);
  await h.tap(OWNER,`rs:a3:${CHAT}:shared`);
  screen=h.last("editMessageText");
  assert.equal(screen.text,"Готово. «Склад»: отвечаю всем участникам, когда меня отметят или ответят мне; память общая с другими разговорами.");
  assert.deepEqual(screen.reply_markup.inline_keyboard[0].map((b:any)=>b.text),["Изменить"]);
  const s=groupSettings(h.store as any,BOT,CHAT)!;
  assert.deepEqual([s.who,s.reply,s.memory],["all","mention","shared"]);
});

test("a personal assistant offers only «you» in step 1 and says why",async()=>{
  const h=harness();
  h.store.put("rights:install-kind","assistant");
  await h.tap(OWNER,`rs:s1:${CHAT}`);
  const screen=h.last("editMessageText");
  assert.deepEqual(screen.reply_markup.inline_keyboard[0].map((b:any)=>b.text),["Только вы"]);
  assert.match(screen.text,/Личный помощник работает с вашими файлами/);
});

test("shared memory is refused while other people are in the group",async()=>{
  const h=harness("claude-code",[OWNER],3);
  await h.tap(OWNER,`rs:a3:${CHAT}:shared`);
  assert.equal(h.last("answerCallbackQuery").text,"В группе есть другие люди: общая память недоступна.");
  assert.notEqual(groupSettings(h.store as any,BOT,CHAT)?.memory,"shared");
});

test("С102: an employee's welcome names the organization and has no setup details", () => {
  const w = welcomeScreen({ role: "", botUsername: "acmebot", privacy: true, employee: true, organization: "Свой ERP", name: "Ковальский" });
  assert.match(w.text, /^Ковальский подключён к организации «Свой ERP»\./);
  assert.doesNotMatch(w.text, /BB|приватност|BotFather|мост|тред/);
  assert.equal(connectedLine(undefined, undefined), "Готово, я подключён.");
  assert.equal(connectedLine("Ковальский", undefined), "Ковальский подключён.");
});
