import test from "node:test";
import assert from "node:assert/strict";
import {askForAccess,handleAccessAnswer,tidyAccessAsks} from "../access-ask";
import {accessList,groupSettings,hasAccess,hasToolsIn,saveGroupSettings,setAccess} from "../rights";

const OWNER=7, BOT=5, CHAT=-1001000000101, LENA=11, PETR=99, NOW=1_800_000_000_000;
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
  const buttons=(m:any)=>m.reply_markup.inline_keyboard.flat().map((b:any)=>b.text);
  return {store,sent,say,messages,press,buttons,ctx};
}

test("a person without access who calls the agent by name hears whom to ask, and the owner gets one card with buttons",async()=>{
  const h=harness();
  assert.equal(await h.say("Борис, подготовь сводку"),true);
  assert.equal(h.messages(CHAT).length,1);
  assert.match(h.messages(CHAT)[0].text,/Доступ открывает Анна\. Просьба уже отправлена/);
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

test("«В этом чате» opens only this chat; the person is told to ask again",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); await h.press(OWNER,"В этом чате");
  assert.deepEqual(groupSettings(h.store,BOT,CHAT)?.toolsFor,[{id:PETR,name:"Пётр"}]);
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),true); assert.equal(hasAccess(h.store,BOT,OWNER,PETR),false);
  assert.match(h.messages(CHAT)[1].text,/Пётр, доступ открыт/);
  assert.equal(groupSettings(h.store,BOT,CHAT)?.data,"internal");
});

test("«Везде» adds the person to the access list once",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); const card=h.messages(OWNER)[0];
  await h.press(OWNER,"Везде",card); await h.press(OWNER,"Везде",card);
  assert.deepEqual(accessList(h.store,BOT).map(p=>p.id),[LENA,PETR]);
  assert.equal(h.messages(CHAT).length,2);
});

test("a refusal opens nothing, and the one who refused is not asked about the person again",async()=>{
  const h=harness(); await h.say("@acme_bot привет"); await h.press(OWNER,"Не открывать");
  assert.equal(hasToolsIn(h.store,BOT,OWNER,CHAT,PETR),false); assert.equal(h.messages(CHAT).length,1);
  for (const day of [1,2]) await h.say("@acme_bot привет",{},NOW+day*86400_000);
  assert.equal(h.messages(CHAT).length,3); assert.equal(h.messages(OWNER).length,1);
  assert.doesNotMatch(h.messages(CHAT)[2].text,/отправлена/);
});

test("who added the agent decides if they may set up the group; only this chat, and the owner is told",async()=>{
  const h=harness({addedBy:LENA,admins:[LENA]}); await h.say("@acme_bot привет");
  assert.equal(h.messages(OWNER).length,0);
  assert.deepEqual(h.buttons(h.messages(LENA)[0]),["В этом чате","Не открывать"]);
  assert.match(h.messages(CHAT)[0].text,/Доступ открывает Лена/);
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
  assert.match(h.messages(CHAT)[0].text,/Доступ открывает мой куратор\. Просьба уже отправлена/);
});

test("a personal assistant offers no access for one chat",async()=>{
  const h=harness({kind:"assistant"}); await h.say("@acme_bot привет");
  assert.deepEqual(h.buttons(h.messages(OWNER)[0]),["Везде","Не открывать"]);
});

test("many strangers in one day: the owner gets ten cards, everyone gets the line",async()=>{
  const h=harness();
  for (let i=0;i<12;i++) await h.say("@acme_bot привет",{from:{id:200+i,first_name:"Гость"}});
  assert.equal(h.messages(OWNER).length,10); assert.equal(h.messages(CHAT).length,12);
  tidyAccessAsks(h.store,BOT,NOW+31*86400_000); assert.equal(h.store.list("access-ask:").length,0);
});
