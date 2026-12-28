import test from "node:test";
import assert from "node:assert/strict";
import {acceptPrivateEmployeeUpdate,greetPendingApproved,letPersonIn,privatePolicyKey} from "../employee-private";
import {askForAccess,askInPrivate,handleAccessAnswer} from "../access-ask";
import {ACCESS_LINES} from "../strangers";
import {sendRefusal} from "../send-command";
import {acceptGroupUpdate} from "../ingress";
import {bindGroupTopic} from "../group-worker";
import {accessList,hasAccess} from "../rights";

const OWNER=7, BOT=5, ALICE=21, PROJECT="employee-project";
function memoryStore(){
  const rows=new Map<string,any>();
  return {rows,get:<T>(k:string)=>rows.get(k) as T,put:(k:string,v:unknown)=>{rows.set(k,v)},del:(k:string)=>{rows.delete(k)},
    list:<T>(prefix:string)=>[...rows].filter(([k])=>k.startsWith(prefix)).map(([key,v])=>({key,value:v as T})),atomic:(fn:()=>void)=>fn()};
}
function harness(greet=false){
  const store=memoryStore();
  store.put("rights:install-kind","employee");
  const sent:any[]=[];
  const binds:number[]=[];
  const greetings:{subject:number;talkedBefore:boolean}[]=[];
  const transport=(chat:number)=>(async(method:string,p:any)=>{sent.push({chat,method,...p});return {message_id:sent.length};}) as any;
  const ctx={store,bot:BOT,owner:OWNER,botUsername:"acme_bot",tg:transport,zones:[],role:"",letIn:(person:number,name:string)=>letPersonIn(d,person,name)} as any;
  const d:any={store:store as any,askAccess:(message:any)=>askInPrivate(ctx,message),owner:OWNER,bot:BOT,transport,current:()=>true,
    bindPerson:async(subject:number,name:string)=>{
      binds.push(subject);
      bindGroupTopic(store as any,{chatId:subject,topicId:0,threadId:"thr_"+subject,privateChat:true,ownerOnly:true,
        allowedSenderIds:[subject],requireMention:false,includeTopicContext:true,searchableHistory:true,retainFullHistory:true,
        botId:BOT,botUsername:"acme_bot",ownerId:OWNER,revision:"r-"+name},PROJECT);
      return true;
    },
    ...(greet && {greetPerson:async(subject:number,_name:string,talkedBefore:boolean)=>{greetings.push({subject,talkedBefore});return true;}})};
  let seq=0;
  const say=(from:number,text:string)=>{const u={update_id:++seq,message:{message_id:100+seq,date:2_000_000_000,
    chat:{id:from,type:"private"},from:{id:from,first_name:"Алиса"},text}};return {u,handled:acceptPrivateEmployeeUpdate(d,u)};};
  const tap=(from:number,data:string,messageId:number):Promise<boolean>=>{
    const u={update_id:++seq,callback_query:{id:"c"+seq,from:{id:from},data,message:{message_id:messageId,chat:{id:from,type:"private"}}}};
    return data.startsWith("aa:") ? handleAccessAnswer(ctx,u) : acceptPrivateEmployeeUpdate(d,u);
  };
  return {store,sent,binds,say,tap,d,greetings,ctx};
}

test("a stranger gets one notice and the owner one card with buttons",async()=>{
  const h=harness();
  assert.equal(await h.say(ALICE,"привет").handled,true);
  assert.match(h.sent.find(x=>x.chat===ALICE).text,/Запрос администратору отправлен, отвечу здесь/);
  const card=h.sent.find(x=>x.chat===OWNER);
  assert.match(card.text,/Алиса пишет мне в личку.*\n\nTelegram ID: 21/s);
  assert.deepEqual(card.reply_markup.inline_keyboard[0].map((b:any)=>b.text),["Открыть"]);
  assert.equal(await h.say(ALICE,"ещё раз").handled,true);
  assert.equal(h.sent.filter(x=>x.chat===OWNER).length,1,"no second card while the request waits");
  await h.say(ALICE,"и ещё").handled;
  assert.equal(h.sent.filter(x=>x.chat===ALICE).length,1,"several messages in a row — one answer");
  const back=(ms:number)=>{ for (const {key,value} of h.store.list<any>("")) if (typeof value?.at==="number") h.store.put(key,{...value,at:value.at-ms}); };
  back(3600_000); await h.say(ALICE,"прошёл час").handled;
  assert.equal(h.sent.at(-1).text,ACCESS_LINES.asked[1]); assert.equal(h.sent.filter(x=>x.chat===OWNER).length,1);
  back(86400_000); await h.say(ALICE,"прошли сутки").handled;
  assert.equal(h.sent.filter(x=>x.chat===OWNER && x.method==="editMessageText").length,1,"asked anew the next day");
  assert.equal(h.binds.length,0);
});

test("approval puts the person on the one access list; the chat goes to an ordinary employee thread",async()=>{
  const h=harness();
  await h.say(ALICE,"привет").handled;
  const card=h.sent.find(x=>x.chat===OWNER);
  const id=h.sent.indexOf(card)+1;
  const allow=card.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(await h.tap(ALICE,allow,id),true);
  assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),false,"only the owner decides");
  assert.equal(await h.tap(OWNER,allow,id),true);
  assert.deepEqual(accessList(h.store as any,BOT).map(p=>p.id),[ALICE]);
  assert.equal(h.sent.at(-1).chat,ALICE);
  assert.equal(h.sent.at(-1).text,"Доступ разрешён.");
  const {u,handled}=h.say(ALICE,"собери статус по задачам");
  assert.equal(await handled,false,"the message continues to the group pipeline");
  assert.deepEqual(h.binds,[ALICE]);
  const policy=h.store.get<any>(privatePolicyKey(ALICE));
  assert.equal(policy.privateChat,true);
  assert.equal(h.store.get("group:project:"+PROJECT),undefined,"the owner's project keeps its bridge commands");
  assert.equal(acceptGroupUpdate(h.store as any,u,OWNER,BOT),true);
  const job=h.store.list<any>(`group:in:${BOT}:`)[0].value;
  assert.equal(job.route.chatId,ALICE);
  assert.equal(job.route.threadId,"thr_"+ALICE);
  assert.match(job.route.text,/собери статус/);
  assert.equal(await h.say(ALICE,"и сроки").handled,false);
  assert.deepEqual(h.binds,[ALICE],"a second message reuses the binding");
});

/** A person asked about by a card of their own, as 0.9.120 sent it. */
function oldCard(h:ReturnType<typeof harness>,state="pending",at=Date.now()) {
  const nonce="0123456789abcdef".repeat(2);
  h.store.put(`employee:private:access:${BOT}:${OWNER}:${ALICE}`,{owner:OWNER,bot:BOT,subject:ALICE,nonce,state,name:"Алиса",at,noticeId:70});
  h.store.put(`employee:private:decision:${BOT}:${OWNER}:${nonce}`,ALICE);
  return (act:string,from=OWNER)=>h.tap(from,`ep:${act}:${nonce}`,70);
}
test("cards sent before the update still work: allow, then revoke; the thread and its history stay in BB",async()=>{
  const h=harness(), press=oldCard(h);
  await h.say(ALICE,"ну как?").handled; assert.equal(h.sent.at(-1).text,ACCESS_LINES.asked[0]); assert.equal(h.sent.filter(x=>x.chat===OWNER).length,0,"no second card beside the old one");
  await press("allow",ALICE); assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),false);
  await press("allow"); assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),true);
  await h.say(ALICE,"вопрос").handled;
  assert.match(h.sent.find(x=>x.method==="editMessageReplyMarkup").reply_markup.inline_keyboard[0][0].callback_data,/^ep:revoke:/);
  assert.equal(await press("revoke"),true);
  assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),false);
  assert.equal(h.store.get(privatePolicyKey(ALICE)),undefined);
  const {u,handled}=h.say(ALICE,"а теперь?");
  assert.equal(await handled,true,"a new request card instead of a reply");
  assert.equal(acceptGroupUpdate(h.store as any,u,OWNER,BOT),false);
  assert.match(h.sent.filter(x=>x.chat===OWNER && x.method==="sendMessage").at(-1).text,/Алиса пишет мне в личку/);
});

test("an old card: refused in the new words; undecided for a day, the person moves to the common list",async()=>{
  const h=harness(), press=oldCard(h); await press("deny");
  assert.equal(h.sent.filter(x=>x.chat===ALICE).at(-1).text,ACCESS_LINES.denied[0]); assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),false);
  const late=harness(), dead=oldCard(late,"pending",Date.now()-86400_000); await late.say(ALICE,"привет").handled;
  assert.equal(late.sent.filter(x=>x.chat===OWNER && x.method==="sendMessage").length,1); await dead("allow"); assert.equal(hasAccess(late.store as any,BOT,OWNER,ALICE),false);
});

test("several people in private are one list; a refusal is told at once and is final",async()=>{
  const h=harness(true); for (const id of [21,22,23]) await h.say(id,"привет").handled;
  const cards=h.sent.filter(x=>x.chat===OWNER && x.method==="sendMessage"); assert.equal(cards.length,1);
  const list=()=>h.sent.filter(x=>x.chat===OWNER && x.method==="editMessageText").at(-1), id=h.sent.indexOf(cards[0])+1;
  const press=(text:string)=>h.tap(OWNER,list().reply_markup.inline_keyboard.flat().find((b:any)=>b.text===text).callback_data,id);
  assert.match(list().text,/без доступа: 3/); await press("Решить по одному"); await press("Не открывать");
  assert.equal(h.sent.filter(x=>x.chat===21).at(-1).text,ACCESS_LINES.denied[0]); await press("‹ Назад"); await press("Везде (2)");
  assert.deepEqual(accessList(h.store as any,BOT).map(p=>p.id),[22,23]); assert.deepEqual(h.binds,[22,23]);
  await h.say(21,"ну пожалуйста").handled; assert.equal(h.sent.filter(x=>x.chat===OWNER && x.method==="sendMessage").length,1);
});

test("asked in a group and in private, in either order: each goes to the one who decides it; «everywhere» answers both",async()=>{
  const CHAT=-1001000000101, LENA=11;
  for (const first of ["group","private"]) {
    const h=harness(), tg=h.ctx.tg; h.ctx.tg=(chat:number)=>async(m:string,p:any)=>m==="getChatMember" ? {status:"administrator"} : tg(chat)(m,p);
    h.store.put(`rights:${BOT}:access`,[{id:LENA,name:"Лена"}]); h.store.put(`visibility:${BOT}:group:${CHAT}`,{title:"Склад",addedBy:LENA});
    h.store.put(`group:policy:${CHAT}:0`,{chatId:CHAT,topicId:0,threadId:"t0",botId:BOT,botUsername:"acme_bot",addressName:"Борис",ownerOnly:true,requireMention:true});
    const group=()=>askForAccess(h.ctx,{message:{message_id:5,date:Date.now()/1000,chat:{id:CHAT,type:"supergroup"},from:{id:ALICE,first_name:"Алиса"},text:"Борис, помоги"}});
    const alone=()=>h.say(ALICE,"привет").handled;
    if (first==="group") { await group(); await alone(); } else { await alone(); await group(); }
    const to=(who:number)=>h.sent.filter(x=>x.chat===who && x.method==="sendMessage");
    assert.deepEqual([to(LENA).length,to(OWNER).length],[1,1],first); assert.match(to(LENA)[0].text,/«Склад»/); assert.match(to(OWNER)[0].text,/в личку/);
    await h.tap(OWNER,to(OWNER)[0].reply_markup.inline_keyboard[0][0].callback_data,h.sent.indexOf(to(OWNER)[0])+1);
    assert.equal(hasAccess(h.store as any,BOT,OWNER,ALICE),true); assert.match(to(CHAT).at(-1).text,/Алиса, доступ открыт/);
    assert.match(h.sent.filter(x=>x.chat===LENA && x.method==="editMessageText").at(-1).text,/Решать больше нечего/);
  }
});

test("the owner's own chat is not touched",async()=>{
  const h=harness();
  assert.equal(await h.say(OWNER,"привет").handled,false);
  assert.equal(h.sent.length,0);
});

test("a private chat is never accepted as a group without a private binding",()=>{
  const h=harness();
  const u={update_id:1,message:{message_id:5,date:2_000_000_000,chat:{id:ALICE,type:"private"},from:{id:ALICE},text:"x"}};
  assert.equal(acceptGroupUpdate(h.store as any,u,OWNER,BOT),false);
  h.store.put(`group:policy:${ALICE}:0`,{chatId:ALICE,topicId:0,threadId:"t",botId:BOT,botUsername:"b",ownerOnly:false,requireMention:false});
  assert.equal(acceptGroupUpdate(h.store as any,u,OWNER,BOT),false,"a group binding cannot capture a private chat");
});

test("С62: on approval the person gets a conversation at once and the agent is asked to write first, once",async()=>{
  const h=harness(true);
  await h.say(ALICE,"/start").handled;
  const card=h.sent.find(x=>x.chat===OWNER);
  const allow=card.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(await h.tap(OWNER,allow,h.sent.indexOf(card)+1),true);
  assert.deepEqual(h.binds,[ALICE],"the conversation exists before the person writes again");
  assert.deepEqual(h.greetings,[{subject:ALICE,talkedBefore:false}]);
  assert.equal(h.sent.some(x=>x.chat===ALICE && x.text==="Доступ разрешён."),false,"the agent's greeting replaces the plain notice");
  assert.equal((await sendRefusal(h.store as any,BOT,OWNER,{kind:"person",subject:ALICE},{chat:ALICE,topic:0},()=>[])),undefined);
  await greetPendingApproved(h.d as any);
  assert.equal(h.greetings.length,1,"no second greeting");
});

test("С62: people approved earlier get one greeting once; whoever already talked to the agent gets nothing",async()=>{
  const h=harness(true);
  const BOB=22;
  for (const [who,talked] of [[ALICE,false],[BOB,true]] as const) {
    h.store.put(`employee:private:access:${BOT}:${OWNER}:${who}`,{owner:OWNER,bot:BOT,subject:who,nonce:"n"+who,state:"approved",name:"P"+who});
    if (talked) await h.d.bindPerson(who,"P"+who);
  }
  h.store.put(`rights:${BOT}:access`,[{id:ALICE,name:"P21"},{id:BOB,name:"P22"}]);
  // Approved but not bound yet: writing first is allowed.
  assert.equal((await sendRefusal(h.store as any,BOT,OWNER,{kind:"owner"},{chat:ALICE,topic:0},()=>[])),undefined);
  await greetPendingApproved(h.d as any);
  // Bob already has a conversation: nothing is sent to him; Alice gets a plain greeting.
  assert.deepEqual(h.greetings,[{subject:ALICE,talkedBefore:false}]);
  await greetPendingApproved(h.d as any);
  assert.equal(h.greetings.length,1,"no repeat after a restart");
});
