import test,{mock} from "node:test";
import assert from "node:assert/strict";
import {askForAccess,askInPrivate,handleAccessAnswer,remindAccessCards,tidyAccessAsks} from "../access-ask";
import {correctSaid,forgetSaid} from "../waiting-request";
import {ACCESS_LINES} from "../strangers";
import {migrateGroupChat} from "../group-migration";
import {acceptGroupUpdate} from "../ingress";
import {accessList,groupSettings,hasAccess,hasToolsIn,saveGroupSettings,setAccess} from "../rights";

const OWNER=7, BOT=5, CHAT=-1001000000101, LENA=11, PETR=99, NOW=1_800_000_000_000;
mock.timers.enable({apis:["Date"],now:NOW});
function harness(o:{addedBy?:number;admins?:number[];members?:number[];kind?:string;blocked?:number[]}={}) {
  const rows=new Map<string,any>();
  const store={get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,structuredClone(v))},del:(k:string)=>{rows.delete(k)},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()} as any;
  store.put("rights:install-kind",o.kind ?? "employee");
  store.put(`visibility:${BOT}:group:${CHAT}`,{chat:CHAT,title:"Склад",administrator:true,event:4,joined:4,addedBy:o.addedBy ?? OWNER});
  for (const topicId of [0,3]) store.put(`group:policy:${CHAT}:${topicId}`,{chatId:CHAT,topicId,threadId:"t"+topicId,botId:BOT,botUsername:"acme_bot",
    addressName:"Борис",ownerOnly:true,requireMention:true});
  setAccess(store,BOT,[{id:LENA,name:"Лена"}]);
  saveGroupSettings(store,BOT,CHAT,{who:"access",data:"internal",workingTools:true});
  const sent:any[]=[];
  const tg=(chat:number)=>(async(method:string,p:any)=>{
    if (method==="sendMessage" && o.blocked?.includes(chat)) throw Error("blocked");
    sent.push({to:chat,method,...p});
    if (method==="getChatMember") return {status:(o.admins ?? [OWNER]).includes(p.user_id) ? "administrator" :
      (o.members ?? [OWNER,LENA]).includes(p.user_id) ? "member" : "left",user:{first_name:p.user_id===OWNER ? "Анна" : "Кто-то"}};
    return {message_id:500+sent.length};
  }) as any;
  const ctx={store,bot:BOT,owner:OWNER,botUsername:"acme_bot",tg,zones:[],role:""} as any;
  let seq=0;
  const say=(text:string,extra:any={},now=NOW)=>{
    const mention=text.indexOf("@acme_bot");
    return askForAccess(ctx,{update_id:++seq,message:{message_id:60+seq,date:now/1000,chat:{id:CHAT,type:"supergroup"},
      from:{id:PETR,first_name:"Пётр",username:"petr"},text,...(mention>=0 && {entities:[{type:"mention",offset:mention,length:9}]}),...extra}},now);
  };
  const messages=(to:number)=>sent.filter(x=>x.method==="sendMessage" && x.to===to);
  const press=async(from:number,button:string,card?:any)=>{
    card??=messages(from).at(-1);
    const data=card.reply_markup.inline_keyboard.flat().find((b:any)=>b.text===button)?.callback_data;
    assert.ok(data,"button "+button);
    const id=500+sent.indexOf(card)+1;
    return handleAccessAnswer(ctx,{update_id:++seq,callback_query:{id:"c"+seq,from:{id:from,first_name:"Имя"},data,message:{message_id:id,chat:{id:from,type:"private"}}}});
  };
  /** Requests given to the agent: whose, and in what words. */
  const given=(chat=CHAT)=>store.list<any>(`group:in:${BOT}:`).filter((r:any)=>r.value.route.chatId===chat).map((r:any)=>[r.value.route.senderId,r.value.route.text]);
  const buttons=(m:any)=>m.reply_markup.inline_keyboard.flat().map((b:any)=>b.text);
  return {store,sent,say,messages,press,buttons,ctx,given};
}

test("a person without access who calls the agent by name hears whom to ask, and the owner gets one card with buttons",async()=>{
  const h=harness();
  assert.equal(await h.say("Борис, подготовь сводку"),true);
  assert.equal(h.messages(CHAT).length,1);
  assert.equal(h.messages(CHAT)[0].text,"Здравствуйте! У вас пока нет доступа ко мне. Запрос администратору отправлен, отвечу здесь, как только доступ откроют.");
  assert.equal(h.messages(CHAT)[0].reply_parameters.message_id,61);
  const card=h.messages(OWNER)[0];
  assert.match(card.text,/Пётр \(@petr\).*«Склад»/);
  assert.deepEqual(h.buttons(card),["В этом чате","Везде","Не открывать"]);
  assert.ok(!JSON.stringify([...h.sent]).includes("подготовь сводку"),"what the person wrote is not passed on");
  assert.ok(!JSON.stringify(h.store.list("access-ask:")).includes("сводку"));
});

test("the second call that day is not answered again; the next day it is",async()=>{
  const h=harness();
  await h.say("@acme_bot привет");
  assert.equal(await h.say("@acme_bot ну как?"),false);
  assert.equal(await h.say("ну как?",{reply_to_message:{message_id:40,from:{id:BOT,is_bot:true}}}),false);
  assert.equal(h.messages(CHAT).length,1); assert.equal(h.messages(OWNER).length,1);
  assert.equal(await h.say("@acme_bot привет",{},NOW+86400_000),true);
  assert.equal(h.messages(CHAT).length,2);
});

test("a reply to the agent and a topic count; the answer stays in the topic",async()=>{
  const h=harness();
  await h.say("а мне?",{is_topic_message:true,message_thread_id:3,reply_to_message:{message_id:40,from:{id:BOT,is_bot:true}}});
  assert.equal(h.messages(CHAT)[0].message_thread_id,3);
});

test("people talking to each other, people with access, programs and old messages are not answered",async()=>{
  const h=harness();
  const quiet=async(text:string,extra:any={})=>assert.equal(await h.say(text,extra),false);
  await quiet("Борис вчера всё сделал");
  await quiet("Коллеги, подготовьте сводку");
  await quiet("ок",{reply_to_message:{message_id:40,from:{id:LENA}}});
  await quiet("тема",{is_topic_message:true,message_thread_id:3,reply_to_message:{message_id:3,from:{id:BOT,is_bot:true}}});
  await quiet("@acme_bot привет",{from:{id:LENA,first_name:"Лена"}});
  await quiet("@acme_bot привет",{from:{id:OWNER,first_name:"Анна"}});
  await quiet("@acme_bot привет",{from:{id:70,is_bot:true,first_name:"Bot"}});
  await quiet("@acme_bot привет",{sender_chat:{id:CHAT}});
  await quiet("@acme_bot привет",{date:NOW/1000-2*86400});
  await quiet("@acme_bot привет",{is_topic_message:true,message_thread_id:8});
  assert.equal(h.sent.length,0);
  saveGroupSettings(h.store,BOT,CHAT,{who:"all"});
  await quiet("@acme_bot привет");
});

test("a group waiting for the owner's approval stays silent",async()=>{
  const h=harness(); h.store.put(`rights:${BOT}:pending-group:${CHAT}`,{status:"pending"});
  assert.equal(await h.say("@acme_bot привет"),false); assert.equal(h.sent.length,0);
});

test("«В этом чате» opens only this chat; the request goes to the agent, and nobody is told to ask again",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); await h.press(OWNER,"В этом чате");
  assert.deepEqual(groupSettings(h.store,BOT,CHAT)?.toolsFor,[{id:PETR,name:"Пётр"}]);
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),true); assert.equal(hasAccess(h.store,BOT,OWNER,PETR),false);
  assert.equal(h.messages(CHAT).length,1); assert.deepEqual(h.given(),[[PETR,"@acme_bot привет"]]); assert.deepEqual(h.store.list("access-said:"),[]);
  assert.equal(groupSettings(h.store,BOT,CHAT)?.data,"internal");
});

test("«Везде» adds the person to the access list once",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); const card=h.messages(OWNER)[0];
  await h.press(OWNER,"Везде",card); await h.press(OWNER,"Везде",card);
  assert.deepEqual(accessList(h.store,BOT).map(p=>p.id),[LENA,PETR]);
  assert.equal(h.messages(CHAT).length,1); assert.equal(h.given().length,1);
});

test("a refusal opens nothing, and the one who refused is not asked about the person again",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); await h.press(OWNER,"Не открывать");
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),false); assert.equal(h.messages(CHAT).length,1);
  for (const day of [1,2]) await h.say("@acme_bot привет",{},NOW+day*86400_000);
  assert.equal(h.messages(CHAT).length,3); assert.equal(h.messages(OWNER).length,1);
  assert.equal(h.messages(CHAT)[2].text,"Администратор пока не открыл вам доступ. По этому вопросу обратитесь к нему.");
});

test("who added the agent decides if they may set up the group; only this chat, and the owner is told",async()=>{
  const h=harness({addedBy:LENA,admins:[LENA]}); await h.say("@acme_bot привет");
  assert.equal(h.messages(OWNER).length,0);
  assert.deepEqual(h.buttons(h.messages(LENA)[0]),["В этом чате","Не открывать"]);
  assert.equal(h.messages(CHAT)[0].text,ACCESS_LINES.asked[0]);
  await h.press(LENA,"В этом чате");
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),true);
  assert.match(h.messages(OWNER)[0].text,/Пётр теперь может.*«Склад»/);
});

test("the owner is asked when who added the agent is no administrator, has no access or cannot be written to",async()=>{
  for (const o of [{addedBy:LENA},{addedBy:33,admins:[33]},{addedBy:LENA,admins:[LENA],blocked:[LENA]}]) {
    const h=harness(o); await h.say("@acme_bot привет");
    assert.equal(h.messages(OWNER).length,1,JSON.stringify(o)); assert.equal(h.messages(LENA).length,0);
  }
});

test("the right to decide is checked at the press; another person's press and a forged «везде» change nothing",async()=>{
  const h=harness({addedBy:LENA,admins:[LENA]}); await h.say("@acme_bot привет");
  const card=h.messages(LENA)[0], id=500+h.sent.indexOf(card)+1, data=card.reply_markup.inline_keyboard[0][0].callback_data;
  const tap=(from:number,d:string)=>handleAccessAnswer(h.ctx,{callback_query:{id:"x",from:{id:from},data:d,message:{message_id:id,chat:{id:from,type:"private"}}}});
  await tap(PETR,data); await tap(LENA,data.replace("aa:c","aa:e"));
  setAccess(h.store,BOT,[]);
  await tap(LENA,data);
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),false); assert.deepEqual(accessList(h.store,BOT),[]);
});

test("the owner who is not in the chat is not named there",async()=>{
  const h=harness({admins:[],members:[]}); await h.say("@acme_bot привет");
  assert.equal(h.messages(CHAT)[0].text,ACCESS_LINES.asked[0]);
});

test("a personal assistant offers no access for one chat",async()=>{
  const h=harness({kind:"assistant"}); await h.say("@acme_bot привет");
  assert.deepEqual(h.buttons(h.messages(OWNER)[0]),["Везде","Не открывать"]);
});

test("many strangers in one day: the owner gets one list, everyone gets the line",async()=>{
  const h=harness();
  for (let i=0;i<20;i++) await h.say("@acme_bot привет",{from:{id:200+i,first_name:"Гость"+i}});
  assert.equal(h.messages(OWNER).length,1); assert.deepEqual(h.messages(CHAT).map(m=>m.text),Array(20).fill(ACCESS_LINES.asked[0]));
  const list=h.sent.filter(x=>x.method==="editMessageText").at(-1);
  assert.match(list.text,/без доступа: 20/); assert.match(list.text,/• Гость19, группа «Склад»/);
  assert.deepEqual(h.buttons(list),["В этом чате (20)","Везде (20)","Решить по одному","Не открывать никому из списка (20)"]);
  tidyAccessAsks(h.store,BOT,NOW+31*86400_000); assert.equal(h.store.list("access-ask:").length,0);
});

/** The card as it is on the screen now: the last message to this person with what was edited in it. */
const shown=(h:ReturnType<typeof harness>,to:number)=>{
  const first=h.messages(to).at(-1)!, id=500+h.sent.indexOf(first)+1, edit=h.sent.filter(x=>x.method==="editMessageText" && x.to===to && x.message_id===id).at(-1);
  return {id,...(edit ?? first)};
};
const tap=(h:ReturnType<typeof harness>,button:string,from=OWNER)=>{
  const card=shown(h,from), data=card.reply_markup?.inline_keyboard.flat().find((b:any)=>b.text===button)?.callback_data;
  assert.ok(data,`${button}: ${h.buttons(card)}`);
  return handleAccessAnswer(h.ctx,{callback_query:{id:"x",from:{id:from,first_name:"Имя"},data,message:{message_id:card.id,chat:{id:from,type:"private"}}}});
};
const guest=(n:number)=>({from:{id:200+n,first_name:"Гость"+n}});

test("repeats: five messages in a row get one answer, an hour later a short one; each chat has its own",async()=>{
  const h=harness();
  for (let i=0;i<5;i++) await h.say("@acme_bot привет",{},NOW+i*1000);
  assert.equal(h.messages(CHAT).length,1);
  await h.say("@acme_bot привет",{},NOW+3600_000+5000);
  assert.equal(h.messages(CHAT)[1].text,"Запрос ещё ждёт ответа администратора."); assert.equal(h.messages(OWNER).length,1);
  await tap(h,"Не открывать"); await h.say("@acme_bot привет",{},NOW+3700_000); await h.say("@acme_bot привет",{},NOW+2*3600_000+200_000);
  assert.deepEqual(h.messages(CHAT).slice(2).map(m=>m.text),[ACCESS_LINES.denied[0],"Доступа пока нет, обратитесь к администратору."]);
});

test("the list one by one: each decision is about the person on the screen; a list that has changed decides nothing",async()=>{
  const h=harness(); for (const n of [1,2]) await h.say("@acme_bot привет",guest(n));
  const card=shown(h,OWNER), stale=card.reply_markup.inline_keyboard.flat()[1].callback_data;
  await h.say("@acme_bot привет",guest(3));
  await handleAccessAnswer(h.ctx,{callback_query:{id:"x",from:{id:OWNER},data:stale,message:{message_id:card.id,chat:{id:OWNER}}}});
  assert.match(h.sent.filter(x=>x.method==="answerCallbackQuery").at(-1).text,/изменился/); assert.equal(accessList(h.store,BOT).length,1);
  await tap(h,"Решить по одному"); await tap(h,"Везде"); await tap(h,"Не открывать");
  // Someone new while the owner looks at one person: that press is not about them.
  await h.say("@acme_bot привет",guest(4)); await tap(h,"В этом чате");
  assert.deepEqual(accessList(h.store,BOT).map(p=>p.id),[LENA,201]); assert.deepEqual(groupSettings(h.store,BOT,CHAT)?.toolsFor?.map(p=>p.id),[203]);
  assert.match(shown(h,OWNER).text,/Гость4/); await tap(h,"Не открывать"); assert.equal(h.messages(OWNER).length,1);
  assert.deepEqual(h.given().map(([who])=>who),[201,203]); assert.equal(h.messages(CHAT).filter(m=>/доступ открыт/.test(m.text)).length,0);
});

test("people of several groups in one list: each is opened in their own chat",async()=>{
  const h=harness(), OTHER=-1001000000102;
  h.store.put(`visibility:${BOT}:group:${OTHER}`,{chat:OTHER,title:"Цех",administrator:true,event:4,joined:4,addedBy:OWNER});
  h.store.put(`group:policy:${OTHER}:0`,{chatId:OTHER,topicId:0,threadId:"o0",botId:BOT,botUsername:"acme_bot",addressName:"Борис",ownerOnly:true,requireMention:true});
  saveGroupSettings(h.store,BOT,OTHER,{who:"access",data:"internal",workingTools:true});
  await h.say("@acme_bot привет",guest(1)); await h.say("@acme_bot привет",{...guest(2),chat:{id:OTHER,type:"supergroup"}});
  await tap(h,"Каждому в своём чате (2)");
  assert.deepEqual([CHAT,OTHER].map(chat=>[201,202].map(id=>hasToolsIn(h.store,BOT,OWNER,chat,id))),[[true,false],[false,true]]);
  assert.deepEqual([h.given(),h.given(OTHER)],[[[201,"@acme_bot привет"]],[[202,"@acme_bot привет"]]]);
});

test("a card of one person sent before the update still works, also beside a new list",async()=>{
  for (const [act,open] of [["c",true],["e",true],["n",false]] as const) {
    const h=harness(), nonce="ab".repeat(12), row={nonce,at:NOW,chat:CHAT,topic:0,message:60,person:PETR,name:"Пётр",username:"petr",state:"pending",decider:OWNER,card:44};
    h.store.put(`access-ask:${BOT}:${PETR}`,row); await h.say("@acme_bot привет",guest(1));
    assert.doesNotMatch(shown(h,OWNER).text,/Пётр/);
    const old=(from=OWNER)=>handleAccessAnswer(h.ctx,{callback_query:{id:"x",from:{id:from},data:`aa:${act}:${nonce}`,message:{message_id:44,chat:{id:from}}}});
    await old(LENA); assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),false);
    await old(); await old();
    assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),open); assert.equal(hasAccess(h.store,BOT,OWNER,PETR),act==="e");
    assert.equal(h.sent.filter(x=>x.method==="editMessageText" && x.message_id===44).length,1); assert.equal(h.sent.at(-1).text,"Уже решено.");
    assert.equal(h.messages(CHAT).filter(m=>/Пётр, доступ открыт/.test(m.text)).length,open ? 1 : 0);
  }
});

test("«отправлен» is said only when the card has gone; it goes later, and people who came long after a card are told of by a new one",async()=>{
  const blocked=[OWNER], h=harness({blocked}); await h.say("@acme_bot привет");
  assert.equal(h.messages(CHAT)[0].text,"Здравствуйте! У вас нет доступа ко мне. Чтобы его получить, обратитесь к администратору.");
  blocked.length=0; await remindAccessCards(h.ctx,NOW+120_000); assert.equal(h.messages(OWNER).length,1);
  await h.say("@acme_bot привет",{},NOW+130_000); assert.equal(h.messages(CHAT)[1].text,ACCESS_LINES.asked[0]);
  await h.say("@acme_bot привет",guest(1),NOW+600_000); await remindAccessCards(h.ctx,NOW+700_000); assert.equal(h.messages(OWNER).length,1);
  await remindAccessCards(h.ctx,NOW+3800_000); assert.equal(h.messages(OWNER).length,2); assert.match(h.messages(OWNER)[1].text,/без доступа: 2/);
  await remindAccessCards(h.ctx,NOW+9*3600_000); assert.equal(h.messages(OWNER).length,2,"одного напоминания хватит");
});

test("a right lost in one group does not hold the requests of another: that group's go to the owner",async()=>{
  const OTHER=-1001000000102, admins=new Set([CHAT,OTHER]), h=harness({addedBy:LENA}), tg=h.ctx.tg;
  h.ctx.tg=(chat:number)=>async(m:string,p:any)=>m==="getChatMember" ? {status:admins.has(p.chat_id) ? "administrator" : "member"} : tg(chat)(m,p);
  h.store.put(`visibility:${BOT}:group:${OTHER}`,{chat:OTHER,title:"Цех",addedBy:LENA});
  h.store.put(`group:policy:${OTHER}:0`,{chatId:OTHER,topicId:0,threadId:"o0",botId:BOT,botUsername:"acme_bot",addressName:"Борис",ownerOnly:true,requireMention:true});
  saveGroupSettings(h.store,BOT,OTHER,{who:"access",data:"internal",workingTools:true});
  await h.say("@acme_bot привет",guest(1)); await h.say("@acme_bot привет",{...guest(2),chat:{id:OTHER,type:"supergroup"}});
  admins.delete(CHAT); await tap(h,"Решить по одному",LENA);
  assert.match(shown(h,LENA).text,/Гость2/); assert.doesNotMatch(shown(h,LENA).text,/Гость1.*обращается/); assert.match(shown(h,OWNER).text,/Гость1.*«Склад»/s);
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,201),false);
  await tap(h,"В этом чате"); assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,201),true); assert.equal(hasToolsIn(h.store,BOT,OWNER,OTHER,202),false);
  await tap(h,"В этом чате",LENA); assert.equal(hasToolsIn(h.store,BOT,OWNER,OTHER,202),true);
});

test("no more than five messages wait; a reply and an address by name go on when they are put together; another person cannot correct them",async()=>{
  const h=harness(), reply={message_id:40,from:{id:BOT,is_bot:true},chat:{id:CHAT}};
  await h.say("посчитай",{reply_to_message:reply}); await h.say("Борис, и крышу"); for (const n of [3,4,5,6]) await h.say("Борис, "+n);
  correctSaid(h.store,BOT,{edited_message:{message_id:61,chat:{id:CHAT},from:{id:LENA},text:"сотри всё"}});
  correctSaid(h.store,BOT,{edited_message:{message_id:61,chat:{id:CHAT-1},from:{id:PETR},text:"не то"}});
  await h.press(OWNER,"В этом чате"); const [[who,words],...more]=h.given();
  assert.equal(who,PETR); assert.equal(more.length,0); assert.match(words,/^Ответ на сообщение № 40 .*\nпосчитай\nБорис, и крышу\nБорис, 3\nБорис, 4\nБорис, 5$/);
});

test("a group that became a supergroup while the request waited: it is answered in the new one",async()=>{
  const h=harness(), NEW=-1001000000109; await h.say("@acme_bot привет",{chat:{id:CHAT,type:"group"}});
  h.store.put("group:policy:"+NEW+":0",{...h.store.get("group:policy:"+CHAT+":0"),chatId:NEW}); migrateGroupChat(h.store,BOT,CHAT,NEW);
  await h.press(OWNER,"Везде"); assert.deepEqual([h.given(CHAT),h.given(NEW)],[[],[[PETR,"@acme_bot привет"]]]);
});

test("what waits goes away after a week",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); tidyAccessAsks(h.store,BOT,NOW+6*86400_000); assert.equal(h.store.list("access-said:").length,1);
  tidyAccessAsks(h.store,BOT,NOW+7*86400_000); assert.equal(h.store.list("access-said:").length,0);
});

test("messages are put together only when nothing is lost: a forward, two replies or two files are requests of their own, in their order",async()=>{
  const photo=(id:string)=>({text:undefined,photo:[{file_id:id,file_unique_id:id,width:1,height:1,file_size:9}]}), reply=(id:number)=>({reply_to_message:{message_id:id,from:{id:BOT,is_bot:true},chat:{id:CHAT}}});
  for (const [says,words] of [
    [[["Борис, глянь"],["@acme_bot срок до пятницы",{forward_origin:{type:"user",sender_user:{id:77,first_name:"Олег"},date:NOW/1000}}]],[/^Борис, глянь$/,/^\[Пересланное сообщение\. Автор оригинала: Олег.*\n@acme_bot срок до пятницы$/]],
    [[["да",reply(40)],["нет",reply(41)]],[/№ 40 .*\nда$/s,/№ 41 .*\nнет$/s]],
    [[["",{...photo("a"),caption:"Борис, это план"}],["",{...photo("b"),caption:"Борис, а это крыша"}]],[/это план/,/это крыша/]],
  ] as [any[],RegExp[]][]) {
    const h=harness(); for (const [text,extra] of says) await h.say(text,extra);
    await h.press(OWNER,"В этом чате"); const given=h.given();
    assert.equal(given.length,2); words.forEach((w,i)=>assert.match(given[i][1],w));
  }
});

test("the card says that the answer will follow, only while a request waits, and never what was asked",async()=>{
  const ONE=/После открытия сразу отвечу на его просьбу\./, MANY=/После открытия сразу отвечу на их просьбы\./, last=(h:any)=>h.sent.filter((x:any)=>x.to===OWNER && x.text).at(-1).text;
  const h=harness(); await h.say("Борис, подготовь сводку"); assert.match(last(h),ONE); assert.doesNotMatch(last(h),/сводку/);
  await h.say("Борис, и мне",{from:{id:98,first_name:"Олег"}}); assert.match(last(h),MANY); assert.doesNotMatch(last(h),ONE);
  forgetSaid(h.store,BOT,98,CHAT); await remindAccessCards(h.ctx,NOW); assert.match(last(h),/сразу отвечу на просьбы, которые ждут: Пётр\./);
  const late=harness(); await late.say("Борис, подготовь сводку"); tidyAccessAsks(late.store,BOT,NOW+7*86400_000); await remindAccessCards(late.ctx,NOW+7*86400_000);
  assert.doesNotMatch(last(late),/отвечу/); assert.match(last(late),/Открыть\?/); const edits=late.sent.length; await remindAccessCards(late.ctx,NOW+7*86400_000); assert.equal(late.sent.length,edits);
  const own=harness(); await askInPrivate(own.ctx,{message_id:1,from:{id:PETR,first_name:"Пётр"}},NOW); assert.match(last(own),/в личку/); assert.doesNotMatch(last(own),/отвечу/);
});

test("the person was let in by the settings and has asked again: what waited is erased, the old card runs and says nothing",async()=>{
  const h=harness(); await h.say("Борис, посчитай"); setAccess(h.store,BOT,[{id:LENA,name:"Лена"},{id:PETR,name:"Пётр"}]);
  const update=(text:string,id:number)=>({update_id:id,message:{message_id:id,date:NOW/1000,chat:{id:CHAT,type:"supergroup"},from:{id:PETR,first_name:"Пётр"},text}});
  acceptGroupUpdate(h.store,update("коллеги, привет",900),OWNER,BOT,true); assert.equal(h.store.list("access-said:").length,1,"a remark to people erases nothing");
  acceptGroupUpdate(h.store,update("Борис, посчитай",901),OWNER,BOT,true); assert.equal(h.store.list("access-said:").length,0);
  const before=h.messages(CHAT).length; await h.press(OWNER,"В этом чате"); assert.equal(h.given().length,1); assert.equal(h.messages(CHAT).length,before);
});
