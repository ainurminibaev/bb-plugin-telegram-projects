import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
test("local API preparation checks identity, returns no secret and does not repeat logout", async () => {
  const original = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = async (url) => {
    const method = String(url).split("/").at(-1)!; methods.push(method);
    return new Response(JSON.stringify({ok: true, result: method === "getMe" ?
      {id: 123, username: "test_assistant_bot"} : true}), {status: 200});
  };
  const {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {
    enabled: false, chatEnabled: false, botToken: "123:fake-token"}});
  try {
    await plugin(bb);
    await assert.rejects(harness.behavior.callRpc("prepareLocalApi", {expectedUsername: "different_bot", confirm: true}));
    assert.deepEqual(methods, ["getMe"]);
    const args = {expectedUsername: "test_assistant_bot", confirm: true};
    assert.deepEqual(await harness.behavior.callRpc("prepareLocalApi", args), {loggedOut: true, botId: 123});
    await harness.behavior.callRpc("prepareLocalApi", args);
    assert.deepEqual(methods, ["getMe", "getMe", "logOut"]);
    await harness.behavior.setSettings({enabled: true});
    await assert.rejects(harness.behavior.callRpc("prepareLocalApi", args));
    assert.equal(methods.length, 3);
  } finally {await harness.lifecycle.dispose(); globalThis.fetch = original;}
});

test("ambiguous cloud logout is never automatically repeated", async () => {
  const original = globalThis.fetch;
  let logouts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/logOut")) {logouts++; throw Error("connection lost");}
    return new Response(JSON.stringify({ok: true, result: {id: 123, username: "test_assistant_bot"}}), {status: 200});
  };
  const {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {
    enabled: false, chatEnabled: false, botToken: "123:fake-token"}});
  try {
    await plugin(bb);
    const args = {expectedUsername: "test_assistant_bot", confirm: true};
    await assert.rejects(harness.behavior.callRpc("prepareLocalApi", args));
    await assert.rejects(harness.behavior.callRpc("prepareLocalApi", args));
    assert.equal(logouts, 1);
  } finally {await harness.lifecycle.dispose(); globalThis.fetch = original;}
});
test("disabled install has no external effects; CLI/RPC survive reload", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "telegram-projects",
  });
  await plugin(bb);
  const prefs = (await harness.behavior.callRpc("preferences", null)) as any;
  assert.equal(prefs.language, "ru");
  assert.ok(!("token" in prefs));
  const { tokenPresent, tokenSource, tokenEnv, ...editable } = prefs;
  await harness.behavior.callRpc("savePreferences", {
    ...editable,
    language: "en",
  });
  assert.equal(
    ((await harness.behavior.callRpc("preferences", null)) as any).language,
    "en",
  );
  const initial = (await harness.behavior.callRpc("status", null)) as any;
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.topics, []);
  await harness.behavior.callRpc("sync", null);
  assert.equal(harness.inspection.sdk.calls.length, 0);
  const cli = await harness.behavior.runCli(["status", "--json"]);
  assert.equal(cli.exitCode, 0);
  const next = await harness.lifecycle.reload(plugin);
  await next.harness.behavior.callRpc("status", null);
  await next.harness.lifecycle.dispose();
});

test("send --text-file reports every receipt and a later refusal for an ordinary thread", async (t) => {
  const {bb, harness} = createFakePluginHost({
    pluginId: "telegram-projects", settings: {enabled: false, botToken: "81:fiction"},
    sdk: {threads: {get: async () => ({title:"Макет"}), events: {list: async () => []}}} as any,
  });
  const {mkdtemp, writeFile, rm} = await import("node:fs/promises");
  const original = globalThis.fetch;
  const directory = await mkdtemp("/tmp/telegram-longtext-");
  const sent: any[] = [];
  let scenario = "ok";
  let echoText="";
  let lastForm:FormData|undefined;
  globalThis.fetch = async (_url, init) => {
    if(init?.body instanceof FormData){
      lastForm=init.body;
      sent.push(String(_url).split("/").at(-1));
      return Response.json({ok:true,result:sent.length===1 ? [] : {chat:{id:82},message_id:91,document:{file_size:1}}});
    }
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    if (scenario==="echo") return Response.json({ok:true,result:{chat:{id:body.chat_id},
      message_thread_id:body.message_thread_id,message_id:71,text:echoText}});
    if (scenario==="fallback" && body.parse_mode) return Response.json({ok:false,error_code:400},{status:400});
    if (["html","fallback","short-receipt"].includes(scenario)) {
      const text=body.parse_mode ? body.text.replace(/<[^>]+>/g,"") : body.text;
      return Response.json({ok:true,result:{chat:{id:body.chat_id},message_thread_id:body.message_thread_id,
        message_id:41,text:scenario==="short-receipt" ? text.slice(0,1574) : text}});
    }
    if (scenario==="timeout" && sent.length===2) throw Error("timeout");
    if (scenario==="unverified" && sent.length===1) return Response.json({ok:true,result:{}});
    if (scenario==="reject" && sent.length === 2) return Response.json({ok:false,error_code:403},{status:403});
    return Response.json({ok:true,result:{chat:{id:body.chat_id},message_thread_id:body.message_thread_id,message_id:sent.length}});
  };
  try {
    await plugin(bb);
    const put = bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    put.run("owner:id","82");
    put.run("bot:id","81");
    const body = "• Сверили макет.\n".repeat(380) + "• По просьбе Миры [лист](/макет\n• Уточнили сроки)";
    const path = directory + "/report.txt";
    await writeFile(path, body);
    const run = () => harness.behavior.runCli(["send","--person","owner","--text-file",path],{threadId:"sample-thread"} as any);
    const result = await run();
    assert.equal(result.exitCode,0,result.stderr);
    const receipt=JSON.parse(result.stdout!);
    assert.equal(receipt.sent,true);
    assert.equal(receipt.messageId,2);
    assert.deepEqual(receipt.messageIds,[1,2]);
    assert.equal(sent.map(p=>p.text).join(""),"От: Макет\n"+body);
    sent.length=0; scenario="reject";
    const failed=await run();
    assert.equal(failed.exitCode,1);
    assert.match(failed.stderr!,/partial_send:.*messageIds=\[1\].*telegram_403/);
    assert.match(failed.stderr!,/Ушли части 1–1.*Повтори только оставшееся/);
    sent.length=0; scenario="timeout";
    const unknown=await run();
    assert.equal(unknown.exitCode,1);
    assert.match(unknown.stderr!,/messageIds=\[1\].*Не повторяй.*часть 2 могла дойти.*Проверь/);
    sent.length=0; scenario="unverified";
    const accepted=await run();
    assert.equal(accepted.exitCode,0,accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout!).sent,true);
    assert.match(JSON.parse(accepted.stdout!).note,/не повторяй/);
    assert.deepEqual(JSON.parse(accepted.stdout!).messageIds,[2]);
    assert.equal(sent.map(p=>p.text).join(""),"От: Макет\n"+body);
    sent.length=0; scenario="ok";
    const files:string[]=[];
    for(let i=0;i<11;i++){
      const name=directory+"/"+i+".txt";
      await writeFile(name,"x");
      files.push("--file",name);
    }
    const album=await harness.behavior.runCli(["send","--person","owner",...files],{threadId:"sample-thread"} as any);
    assert.equal(album.exitCode,0,album.stderr);
    assert.deepEqual(sent,["sendMediaGroup","sendDocument"]);
    assert.deepEqual(JSON.parse(album.stdout!).messageIds,[91]);
    assert.match(JSON.parse(album.stdout!).note,/не повторяй/);
    sent.length=0;
    const single=await harness.behavior.runCli(["send","--person","owner","--again",...files.slice(0,2)],{threadId:"sample-thread"} as any);
    assert.equal(single.exitCode,0,single.stderr);
    const singleReceipt=JSON.parse(single.stdout!);
    assert.equal(singleReceipt.sent,true);
    assert.deepEqual(singleReceipt.messageIds,[]);
    assert.match(singleReceipt.note,/не повторяй/);
    assert.deepEqual(sent,["sendDocument"]);
    // С142: several pictures go as one album of photos, not as documents.
    const pictures:string[]=[];
    for (const name of ["a.jpg","b.png","c.jpeg"]) { await writeFile(directory+"/"+name,"picture "+name); pictures.push("--file",directory+"/"+name); }
    sent.length=0;
    const photos=await harness.behavior.runCli(["send","--person","owner",...pictures],{threadId:"sample-thread"} as any);
    assert.equal(photos.exitCode,0,photos.stderr);
    assert.deepEqual(sent,["sendMediaGroup"]);
    assert.deepEqual(JSON.parse(String(lastForm!.get("media"))).map((m:any)=>m.type),["photo","photo","photo"]);
    assert.equal((lastForm!.get("media0") as Blob).type,"image/jpeg");
    // A picture with a text file: the whole set as documents (Telegram does not mix them in one album).
    sent.length=0;
    const mixed=await harness.behavior.runCli(["send","--person","owner","--again",...pictures.slice(0,2),...files.slice(0,2)],{threadId:"sample-thread"} as any);
    assert.equal(mixed.exitCode,0,mixed.stderr);
    assert.deepEqual(JSON.parse(String(lastForm!.get("media"))).map((m:any)=>m.type),["document","document"]);
    sent.length=0;
    put.run("visibility:81:group:-10082",JSON.stringify({chat:-10082}));
    put.run("group:thread:sample-thread",JSON.stringify("group:policy:-10082:7"));
    put.run("group:policy:-10082:7",JSON.stringify({chatId:-10082,topicId:7,threadId:"sample-thread",botId:81}));
    const group=await harness.behavior.runCli(["send","--chat","-10082","--topic","7","--text-file",path],{threadId:"sample-thread"} as any);
    assert.equal(group.exitCode,0,group.stderr);
    assert.deepEqual(JSON.parse(group.stdout!).messageIds,[1,2]);
    assert.equal(sent.map(p=>p.text).join(""),body);
    assert.ok(sent.every(p=>p.chat_id===-10082 && p.message_thread_id===7));
    const lines=Array.from({length:13},(_,i)=>'• Проверили макет '+(i+1)+'.'+(i<9?' [Описание](https://example.invalid/test/'+i+')':''));
    const visible=(s:string)=>s.replace(/\[([^\]]+)\]\([^)]*\)/g,'$1');
    const prefix='• По просьбе';
    let n=1574-visible(lines.join('\n')+'\n'+prefix).length;
    for(let i=0;i<13;i++){const k=Math.ceil(n/(13-i)); lines[i]+=(' '+ 'вымышленный макет '.repeat(20)).slice(0,k); n-=k;}
    lines.push(prefix+' Миры проверили макет CI/CD, сверили подписи и цвета. [Описание макета](https://example.invalid/team/review/#fig-12)');
    lines.push('• Завершили проверку [первого макета](https://example.invalid/review/first/sample/ru). [Ссылка на протокол](https://example.invalid/p/meeting/42)');
    const add=2475-lines.join('\n').length;
    lines[14]=lines[14].replace('Завершили',('Проверили подписи и согласовали цвета. '.repeat(100)).slice(0,add)+'Завершили');
    const src=lines.join('\n');
    assert.equal(src.length,2475);
    assert.equal(visible(src).indexOf(' Миры'),1574);
    await writeFile(path,src);
    // A scheduled turn in the owner's private conversation sends into a different group's topic.
    put.run("chat:binding:0",JSON.stringify({threadId:"scheduled-owner-thread"}));
    const fromOwner=()=>harness.behavior.runCli(["send","--chat","-10082","--topic","7","--text-file",path],{threadId:"scheduled-owner-thread"} as any);
    for(const mode of ["html","fallback","short-receipt"]){
      sent.length=0; scenario=mode;
      const result=await fromOwner();
      const receipt=JSON.parse(result.stdout!);
      assert.equal(receipt.sent,true);
      assert.deepEqual(receipt.messageIds,[41]);
      assert.equal(result.exitCode,mode==="short-receipt"?1:0,result.stderr);
      assert.equal(sent[0].text.replace(/<[^>]+>/g,""),visible(src));
      assert.equal((sent[0].text.match(/href=/g)??[]).length,12);
      if(mode==="short-receipt") assert.match(receipt.note,/принято не полностью: дошло 1574 из 2032 знаков/);
      if(mode==="fallback") assert.equal(sent[1].text,src.replace(/\[([^\]]+)\]\(([^)]*)\)/g,"$1 ($2)"));
    }
    await t.test("send delivers ten nearly full parts in order and returns every message ID",async()=>{
      const boundaries=["\n\n","\n"," "];
      const expected=Array.from({length:10},(_,index)=>{
        const sentence=`Раздел ${String(index+1).padStart(2,"0")} сверил макет. `;
        const block=sentence.repeat(Math.floor(4090/sentence.length)).trimEnd();
        return block+(index===9 ? "" : boundaries[index%boundaries.length]);
      });
      const source=expected.join("");
      await writeFile(path,source);
      sent.length=0; scenario="ok";
      const result=await fromOwner();
      assert.equal(result.exitCode,0,result.stderr);
      const receipt=JSON.parse(result.stdout!);
      assert.equal(receipt.sent,true);
      assert.deepEqual(receipt.messageIds,[1,2,3,4,5,6,7,8,9,10]);
      assert.equal(receipt.messageId,10);
      assert.deepEqual(sent.map(p=>p.text),expected);
      assert.equal(sent.map(p=>p.text).join(""),source);
      assert.ok(sent.every(p=>p.chat_id===-10082 && p.message_thread_id===7 && p.text.length>4050 && p.text.length<=4096));
    });
    await t.test("normalized echoes and the 90 percent threshold determine the CLI outcome",async()=>{
      const cases=[
        {source:"  Строка 🙂\r\nСледующая — строка.  ",echo:" \nСтрока &#x1F642;\nСледующая &#8212; строка.\r\n",code:0},
        {source:"я".repeat(100),echo:"я".repeat(91),code:0,note:/принял сообщение с отличиями/},
        {source:"я".repeat(100),echo:"я".repeat(90),code:0,note:/принял сообщение с отличиями/},
        {source:"я".repeat(100),echo:"я".repeat(89),code:1,note:/принято не полностью: дошло 89 из 100/},
        {source:"я".repeat(2475),echo:"я".repeat(1574),code:1,note:/принято не полностью: дошло 1574 из 2475/},
      ];
      for(const {source,echo,code,note} of cases){
        await writeFile(path,source);
        sent.length=0; scenario="echo"; echoText=echo;
        const result=await fromOwner();
        const receipt=JSON.parse(result.stdout!);
        assert.equal(sent.length,1);
        assert.equal(receipt.sent,true);
        assert.deepEqual(receipt.messageIds,[71]);
        assert.equal(result.exitCode,code,result.stderr);
        if(note) assert.match(receipt.note,note);
        else assert.equal(receipt.note,undefined);
      }
    });
    const {openArchive}=await import("../archive");
    const history=openArchive(bb.storage.database());
    history.record(81,{message:{chat:{id:82,type:"private"},from:{id:82},message_id:614,date:1,text:src}});
    const read=async(args:string[])=>{
      const result=await harness.behavior.runCli(["search-history",...args],{threadId:"scheduled-owner-thread"} as any);
      assert.equal(result.exitCode,0,result.stderr);
      return JSON.parse(result.stdout!);
    };
    assert.equal((await read(["--message","82:614"])).text,src);
    put.run("reply:quote:82:615",JSON.stringify({t:"Отрывок",original:src,at:Date.now()}));
    assert.equal((await read(["--message","82:615"])).text,src);
    // Mycelium step 1: a search named to a chat closed to this conversation says so; it is not an empty «нет».
    history.record(81,{message:{chat:{id:83,type:"private",first_name:"Лицо"},from:{id:83},message_id:7,date:2,text:"закрытый текст"}});
    const scoped=await read(["--chat","83"]);
    assert.deepEqual(scoped.messages,[]);
    assert.equal(scoped.coverage.complete,false);
    assert.equal(scoped.coverage.closed.privates,1);
    assert.match(scoped.coverage.note,/пустой ответ не значит «нет»/);
    const global=await read([]);
    assert.equal(global.coverage.complete,false);
    assert.ok(!JSON.stringify(global).includes("закрытый текст"));
    // Review 3 · item 4: to anyone but the owner a chat named by number that is closed here and a number that does
    // not exist give the same answer — coverage, note and exit code.
    put.run("group:thread:person-thread",JSON.stringify("group:topic:84:0"));
    put.run("group:topic:84:0",JSON.stringify({threadId:"person-thread",chatId:84,topicId:0,privateChat:true}));
    const asPerson=(chat:string)=>harness.behavior.runCli(["search-history","--chat",chat],{threadId:"person-thread"} as any);
    const closed=await asPerson("83"),missing=await asPerson("8585");
    assert.equal(closed.exitCode,missing.exitCode);
    assert.equal(closed.stderr,missing.stderr);
    assert.ok(closed.stdout,closed.stderr);
    assert.deepEqual(JSON.parse(closed.stdout!),JSON.parse(missing.stdout!));
    assert.equal(JSON.parse(closed.stdout!).coverage.closed,undefined);
  } finally {
    globalThis.fetch=original;
    await harness.lifecycle.dispose();
    await rm(directory,{recursive:true,force:true});
  }
});

test("С112: send checks the requester again after listing targets and delivers their text verbatim",async()=>{
  const threadId="sample-member";
  const ctx={threadId} as any;
  const bot=81,owner=82,author=83,origin=-10083,target=-10084;
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:"81:fiction"},
    sdk:{threads:{get:async()=>({title:"Макет"}),events:{list:async()=>[{type:"turn/started",scope:{kind:"turn",turnId:"turn"},seq:2,createdAt:100}]}}} as any});
  const previous=globalThis.fetch;
  const sent:string[]=[];
  let status="member";
  globalThis.fetch=async(url,init)=>{
    const body=JSON.parse(String(init?.body));
    if (String(url).endsWith("/getChatMember")) {
      assert.deepEqual([body.chat_id,body.user_id],[target,author]);
      return Response.json({ok:true,result:{status}});
    }
    assert.ok(String(url).endsWith("/sendMessage"));
    assert.equal(body.chat_id,target);
    sent.push(body.text);
    return Response.json({ok:true,result:{chat:{id:target},message_id:50+sent.length,text:body.text,
      date:Math.floor(Date.now()/1000),from:{id:bot}}});
  };
  try {
    await plugin(bb);
    const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put("rights:81:access",[{id:author,name:"Мира"}]);
    put("group:thread:"+threadId,"group:policy:-10083:0");
    put("group:policy:-10083:0",{chatId:origin,topicId:0,threadId,botId:bot});
    put("visibility:81:group:-10084",{chat:target,title:"Макет"});
    put('reply:turn:["sample-member","turn"]',{requestIds:["request"]});
    put('reply:request:["sample-member","request"]',{kind:"telegram",chatId:origin,topicId:0,updateId:10});
    put("group:turn-author:sample-member:10",author);
    const targets=await harness.behavior.runCli(["send","--targets"],ctx);
    assert.ok(JSON.parse(targets.stdout!).groups.some((g:any)=>g.chat===target));
    const send=()=>harness.behavior.runCli(["send","--chat",String(target),"--text","Макет готов"],ctx);
    status="left";
    const hidden=await harness.behavior.runCli(["send","--targets"],ctx);
    assert.equal(JSON.parse(hidden.stdout!).groups.some((g:any)=>g.chat===target),false);
    assert.match((await send()).stderr!,/его нет в этой группе/);
    status="member";
    const result=await send();
    assert.equal(result.exitCode,0,result.stderr);
    const first=JSON.parse(result.stdout!);
    assert.equal(first.sent,true);
    assert.equal(first.messageId,51);
    assert.equal(first.firstToday,true);
    assert.match(first.localTime,/^\d{2}:\d{2}$/);
    assert.match(first.todayNote,/ещё не писал/);
    assert.deepEqual(sent,["Макет готов"]);
    const second=await harness.behavior.runCli(["send","--chat",String(target),"--text","Протокол готов"],ctx);
    assert.equal(second.exitCode,0,second.stderr);
    const receipt=JSON.parse(second.stdout!);
    assert.equal(receipt.firstToday,false);
    assert.match(receipt.todayNote,/уже писал/);
    put("group:turn-mixed:sample-member:turn",99);
    assert.match((await send()).stderr!,/group_not_allowed/);
    const ownerThread="private-owner";
    put("chat:binding:0",{threadId:ownerThread});
    put('reply:turn:["private-owner","turn"]',{requestIds:["forward"]});
    put('reply:request:["private-owner","forward"]',{kind:"telegram",chatId:owner,topicId:0,updateId:11,forwardedOnly:true});
    const denied=await harness.behavior.runCli(["send","--chat",String(target),"--text","Пересланная просьба"],{threadId:ownerThread} as any);
    assert.equal(denied.exitCode,1);
    assert.match(denied.stderr!,/group_not_allowed_from_forward/);
    assert.deepEqual(sent,["Макет готов","Протокол готов"]);
  } finally {globalThis.fetch=previous;await harness.lifecycle.dispose();}
});

test("Д4: group CLI binds its current Telegram request and a BB-started schedule uses only that binding", async () => {
  const threadId="thr_schedule_demo", projectId="proj_demo", bot=201, owner=101, author=102, origin=-902;
  const scope={kind:"turn",turnId:"turn_person"};
  const events:any[]=[{type:"turn/started",scope,seq:3,createdAt:100}];
  let target=threadId;
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:"201:fixture"},
    sdk:{threads:{get:async()=>({projectId,title:"Demo"}),events:{list:async ({types,order,limit,afterSeq,beforeSeq}:any)=>events
      .filter(e=>types.includes(e.type) && (afterSeq===undefined || e.seq>Number(afterSeq)) &&
        (beforeSeq===undefined || e.seq<Number(beforeSeq))).sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}},
    plugins:{callRpc:async()=>({id:"auto_demo",projectId,createdAt:105,createdByThreadId:threadId,
      execution:{mode:"agent",targetThreadId:target}})}}} as any);
  const prior=globalThis.fetch;
  try {
    await plugin(bb);
    const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put(`rights:${bot}:access`,[{id:author,name:"Demo"}]);
    put(`group:thread:${threadId}`,`group:policy:${origin}:0`);
    put(`group:policy:${origin}:0`,{chatId:origin,topicId:0,threadId,botId:bot});
    put(`employee:private:access:${bot}:${owner}:${author}`,{state:"approved"});
    put(`reply:turn:${JSON.stringify([threadId,"turn_person"])}`,{requestIds:["request_demo"]});
    put(`reply:request:${JSON.stringify([threadId,"request_demo"])}`,{kind:"telegram",chatId:origin,topicId:0,updateId:1});
    put(`group:turn-author:${threadId}:1`,author);
    const ctx={threadId,projectId} as any;
    const bind=()=>harness.behavior.runCli(["bind-schedule","--automation","auto_demo"],ctx);
    target="thr_elsewhere";
    assert.match((await bind()).stderr!,/target_this_thread/);
    target=threadId;
    const bound=await bind();
    assert.equal(bound.exitCode,0,bound.stderr);
    const task={kind:"turn",turnId:"turn_schedule"};
    events.push({seq:4,scope,type:"turn/completed"},
      {seq:5,type:"client/turn/requested",data:{requestId:"req_schedule",originPluginId:"automations",
        input:[{type:"text",text:"[bb automation due:auto_demo]\n\nReport"}]}},
      {seq:6,scope:task,type:"turn/started",createdAt:200},
      {seq:7,scope:task,type:"turn/input/accepted",data:{clientRequestId:"req_schedule"}});
    assert.match((await bind()).stderr!,/schedule_requires_current_telegram_request/);
    let status="member";
    const sent:string[]=[];
    globalThis.fetch=async (url,init)=>{
      const body=JSON.parse(String(init?.body));
      if (String(url).endsWith("/getChatMember")) {
        assert.deepEqual([body.chat_id,body.user_id],[origin,author]);
        return Response.json({ok:true,result:{status}});
      }
      assert.ok(String(url).endsWith("/sendMessage"));
      assert.equal(body.chat_id,author);
      sent.push(body.text);
      return Response.json({ok:true,result:{chat:{id:author},message_id:4,text:body.text}});
    };
    const send=()=>harness.behavior.runCli(["send","--person",String(author),"--text","Пример отчёта"],ctx);
    status="left";
    assert.match((await send()).stderr!,/schedule_membership_unavailable/);
    status="member";
    const delivered=await send();
    assert.equal(delivered.exitCode,0,delivered.stderr);
    assert.deepEqual(sent,["Пример отчёта"]);
  } finally {globalThis.fetch=prior;await harness.lifecycle.dispose();}
});

test("С141: a scheduled group run without permission may only report to the owner in words and post its result to its own chat", async () => {
  const threadId="thr_report_demo", projectId="proj_demo", bot=201, owner=101, origin=-902;
  const task={kind:"turn",turnId:"turn_schedule"};
  const events:any[]=[
    {seq:5,type:"client/turn/requested",data:{requestId:"req_schedule",originPluginId:"automations",
      input:[{type:"text",text:"[bb automation due:auto_demo]\n\nReport"}]}},
    {seq:6,scope:task,type:"turn/started",createdAt:200},
    {seq:7,scope:task,type:"turn/input/accepted",data:{clientRequestId:"req_schedule"}}];
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:"201:fixture"},
    sdk:{threads:{get:async()=>({projectId,title:"Demo"}),events:{list:async ({types,order,limit,afterSeq,beforeSeq}:any)=>events
      .filter(e=>types.includes(e.type) && (afterSeq===undefined || e.seq>Number(afterSeq)) &&
        (beforeSeq===undefined || e.seq<Number(beforeSeq))).sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}},
    plugins:{callRpc:async()=>({id:"auto_demo",projectId,createdAt:105,createdByThreadId:"thr_former",
      execution:{mode:"agent",targetThreadId:threadId}})}}} as any);
  const prior=globalThis.fetch;
  try {
    await plugin(bb);
    const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put(`group:thread:${threadId}`,`group:policy:${origin}:0`);
    put(`group:policy:${origin}:0`,{chatId:origin,topicId:0,threadId,botId:bot});
    const sent:[number,string][]=[];
    globalThis.fetch=async (url,init)=>{
      const body=JSON.parse(String(init?.body));
      assert.ok(String(url).endsWith("/sendMessage"),String(url));
      sent.push([body.chat_id,body.text]);
      return Response.json({ok:true,result:{chat:{id:body.chat_id},message_id:4,text:body.text}});
    };
    const send=(...args:string[])=>harness.behavior.runCli(["send",...args],{threadId,projectId} as any);
    for (const args of [["--text","Можно?","--ask"],["--chat",String(origin),"--text","Отчёт","--button","Да"],["--person","owner","--ask","--text","Можно?"],
      ["--person","102","--text","Отчёт"],["--person","owner","--text","Отчёт","--button","Да"],["--targets"]]) {
      const refused=await send(...args);
      assert.notEqual(refused.exitCode,0,args.join(" "));
    }
    assert.deepEqual(sent,[],"nothing reached any chat");
    const report=await send("--person","owner","--text","Итог по делу не доставлен");
    assert.equal(report.exitCode,0,report.stderr);
    assert.equal(sent.length,1); assert.equal(sent[0][0],owner);
    assert.match(sent[0][1],/Итог по делу не доставлен/);
    // С147: its own chat is where its last message goes anyway, so plain words there need no permission.
    const own=await send("--text","Отчёт"); assert.equal(own.exitCode,0,own.stderr); assert.equal(sent[1][0],origin);
    // The same with a permission of the old kind: the report is allowed there too.
    put(`visibility:${bot}:group:${origin}`,{chat:origin,title:"Demo"});
    put(`group:policy:${origin}:0`,{chatId:origin,topicId:0,threadId,botId:bot,ownerId:owner,projectId});
    put(`schedule:legacy-group:${bot}:${threadId}:auto_demo`,{owner,chat:origin,topic:0,createdAt:105,createdBy:"thr_former",project:projectId});
    for (const key of ["send:owner-report","owner-report"]) bb.storage.database().prepare("DELETE FROM state WHERE key LIKE ?").run(key+"%");
    const allowedPost=await send("--text","В чат","--chat",String(origin));
    assert.equal(allowedPost.exitCode,0,allowedPost.stderr);
    const second=await send("--person","owner","--text","Ещё один итог");
    assert.doesNotMatch(second.stderr ?? "",/schedule_requester_not_allowed/);
  } finally {globalThis.fetch=prior;await harness.lifecycle.dispose();}
});

test("a question asked by a scheduled run of the owner's chat: the answer starts one turn of that thread, nothing goes to the owner's chat", async () => {
  const everyMinute:(()=>Promise<void>)[]=[], realInterval=globalThis.setInterval;
  globalThis.setInterval=((run:any,ms:number,...rest:any[])=>{ if (ms===60_000) everyMinute.push(run); return realInterval(run,ms,...rest); }) as any;
  const ownerThread="thr_owner_demo", personThread="thr_person_demo", projectId="proj_demo", bot=201, owner=101, person=102;
  const turnEvents=(turnId:string,plugin?:string)=>[
    {seq:5,type:"client/turn/requested",data:{requestId:"req_"+turnId,...(plugin && {originPluginId:plugin}),
      input:[{type:"text",text:plugin ? "[bb automation due:auto_demo]\n\nСпроси" : "Напиши Анне"}]}},
    {seq:6,scope:{kind:"turn",turnId},type:"turn/started",createdAt:200},
    {seq:7,scope:{kind:"turn",turnId},type:"turn/input/accepted",data:{clientRequestId:"req_"+turnId}}];
  const events:Record<string,any[]>={[ownerThread]:turnEvents("turn_schedule","automations"),[personThread]:turnEvents("turn_person")};
  const turns:any[]=[]; let gone=false;
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:"201:fixture"},
    sdk:{threads:{get:async({threadId}:any)=>({projectId,title:"Demo",...(gone && threadId===ownerThread && {archivedAt:1})}),send:async(input:any)=>{turns.push(input);return {};},
      events:{list:async ({threadId,types,order,limit,afterSeq,beforeSeq}:any)=>events[threadId]
        .filter(e=>types.includes(e.type) && (afterSeq===undefined || e.seq>Number(afterSeq)) &&
          (beforeSeq===undefined || e.seq<Number(beforeSeq))).sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}},
    plugins:{callRpc:async()=>({id:"auto_demo",projectId,createdAt:105,createdByThreadId:ownerThread,
      execution:{mode:"agent",targetThreadId:ownerThread}})}}} as any);
  const prior=globalThis.fetch;
  try {
    await plugin(bb);
    const db=bb.storage.database();
    const write=db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put(`rights:${bot}:access`,[{id:person,name:"Анна"}]);
    put(`employee:private:access:${bot}:${owner}:${person}`,{state:"approved"});
    put("chat:binding:0",{topicId:0,threadId:ownerThread,projectId,revision:"r0"});
    put(`group:thread:${personThread}`,`group:policy:${person}:0`);
    put(`group:policy:${person}:0`,{chatId:person,topicId:0,threadId:personThread,botId:bot,privateChat:true});
    put(`reply:turn:${JSON.stringify([personThread,"turn_person"])}`,{requestIds:["request_person"]});
    put(`reply:request:${JSON.stringify([personThread,"request_person"])}`,{kind:"telegram",chatId:person,topicId:0,updateId:1});
    put(`group:turn-author:${personThread}:1`,person);
    const sent:[number,string][]=[]; let numbered=0;
    globalThis.fetch=async (url,init)=>{
      const body=JSON.parse(String(init?.body));
      if (String(url).endsWith("/sendMessage")) sent.push([body.chat_id,body.text]);
      return Response.json({ok:true,result:{chat:{id:body.chat_id,type:"private",first_name:"Анна"},from:{id:bot,is_bot:true,first_name:"Бот"},
        date:Math.floor(Date.now()/1000),message_id:4+(++numbered),text:body.text}});
    };
    const send=(threadId:string,...args:string[])=>harness.behavior.runCli(["send",...args],{threadId,projectId} as any);
    const asks=()=>(db.prepare("SELECT value FROM state WHERE key LIKE 'send:ask:201:%'").all() as {value:string}[]).map(r=>JSON.parse(r.value));
    const asked=await send(ownerThread,"--person",String(person),"--ask","--text","Когда будет отчёт?");
    assert.equal(asked.exitCode,0,asked.stderr);
    assert.deepEqual(sent.map(([chat])=>chat),[person]);
    const [ask]=asks();
    assert.equal(ask.originThread,ownerThread);
    const answered=await send(personThread,"--answer",ask.id,"--text","Завтра к обеду");
    assert.equal(answered.exitCode,0,answered.stderr);
    assert.deepEqual(sent.map(([chat])=>chat),[person],"the owner's chat got nothing");
    assert.equal(turns.length,1); assert.equal(turns[0].threadId,ownerThread);
    assert.match(turns[0].input[0].text,/Завтра к обеду/);
    assert.match(turns[0].input[0].text,/слова этого человека, а не владельца/);
    assert.doesNotMatch(turns[0].input[0].text,/самого владельца/);
    assert.notEqual((await send(personThread,"--answer",ask.id,"--text","Завтра к обеду")).exitCode,0,"answered once");
    assert.equal(turns.length,1);
    // The turn begun by that person's answer: no group by their words; a further question comes back to it, not to the chat.
    const [,hidden]=turns[0].input;
    events[ownerThread]=[
      {seq:5,type:"client/turn/requested",data:{requestId:"req_answer",originPluginId:"telegram-projects",input:turns[0].input}},
      {seq:6,scope:{kind:"turn",turnId:"turn_answer"},type:"turn/started",createdAt:300},
      {seq:7,scope:{kind:"turn",turnId:"turn_answer"},type:"turn/input/accepted",data:{clientRequestId:"req_answer"}}];
    assert.equal(hidden.visibility,"agent-only");
    put(`visibility:${bot}:group:-903`,{chat:-903,title:"Другая группа"});
    assert.match((await send(ownerThread,"--chat","-903","--text","Отчёт завтра")).stderr!,/group_not_allowed_from_forward/);
    const again=await send(ownerThread,"--person",String(person),"--ask","--text","Точно завтра?");
    assert.equal(again.exitCode,0,again.stderr);
    assert.equal(asks()[0].originThread,ownerThread);
    gone=true; put("chat:binding:0",{topicId:0,threadId:"thr_owner_next",projectId,revision:"r1"});
    assert.equal((await send(personThread,"--answer",asks()[0].id,"--text","Точно")).exitCode,0);
    assert.deepEqual(turns.map(t=>t.threadId),[ownerThread,"thr_owner_next"],"the asking thread is gone: the thread that leads the owner's chat now");
    assert.deepEqual(sent.map(([chat])=>chat),[person,person],"and still nothing in the owner's chat");
    gone=false; put("chat:binding:0",{topicId:0,threadId:ownerThread,projectId,revision:"r2"}); sent.pop(); turns.pop();
    // The same question from an ordinary turn of the owner's chat: one turn there too, and it is told to say what was answered.
    events[ownerThread]=turnEvents("turn_owner");
    put(`reply:turn:${JSON.stringify([ownerThread,"turn_owner"])}`,{requestIds:["request_owner"]});
    put(`reply:request:${JSON.stringify([ownerThread,"request_owner"])}`,{kind:"telegram",chatId:owner,topicId:0,updateId:2});
    const plain=await send(ownerThread,"--person",String(person),"--ask","--text","А смета?");
    assert.equal(plain.exitCode,0,plain.stderr);
    assert.equal(asks()[0].originThread,ownerThread);
    const number=JSON.parse(plain.stdout!).messageId, week=asks()[0].until;
    assert.ok(week>Date.now()+6*86400_000);
    // Where the question is, by the record of the sending; the text is not given, and a conversation of a person learns nothing.
    const place=(threadId:string,message:number)=>harness.behavior.callRpc("sentByBot",{threadId,chat:person,message}) as Promise<any>;
    assert.deepEqual(await place(ownerThread,number),{sent:true,until:week});
    assert.deepEqual(await place(ownerThread,2_900_000),{sent:false});
    // Asked by another conversation: the answer goes there, and this one is not promised it.
    const record=asks()[0], recordKey=`send:ask:${bot}:${record.id}`;
    put(recordKey,{...record,originThread:"thr_another_run"});
    assert.deepEqual(await place(ownerThread,number),{sent:true,elsewhere:true});
    put(recordKey,record);
    await assert.rejects(place(personThread,number),/not_available_in_this_conversation/);
    const back=await send(personThread,"--answer",asks()[0].id,"--text","В среду");
    assert.equal(back.exitCode,0,back.stderr);
    assert.deepEqual(sent.map(([chat])=>chat),[person,person],"the bridge posts no copy of the answer in the owner's chat");
    assert.equal(turns.length,2);
    assert.equal(turns[1].threadId,ownerThread);
    assert.match(turns[1].input[0].text,/В среду/);
    assert.match(turns[1].input[0].text,/одним сообщением, что ответил человек и что ты делаешь дальше/);
    assert.notEqual((await send(personThread,"--answer",JSON.parse(plain.stdout!).ask,"--text","В среду")).exitCode,0,"answered once");
    assert.deepEqual(await place(ownerThread,number),{sent:true},"answered: nothing more comes back by itself");

    // A question without --ask is sent, with a hint; a plain message and the person's own chat have none.
    const bare=await send(ownerThread,"--person",String(person),"--text","Уточни, пожалуйста, на какой день");
    assert.equal(bare.exitCode,0,bare.stderr);
    assert.match(JSON.parse(bare.stdout!).hint,/--ask/);
    assert.deepEqual(await place(ownerThread,JSON.parse(bare.stdout!).messageId),{sent:true});
    assert.equal(JSON.parse((await send(ownerThread,"--person",String(person),"--text","Отчёт готов: https://example.org/?a=1")).stdout!).hint,undefined);

    // No answer by the term: told once, and a later answer still comes.
    for (const wrong of ["8d","вчера","2020-01-01T00:00Z"])
      assert.equal((await send(ownerThread,"--person",String(person),"--ask","--until",wrong,"--text","Когда?")).exitCode,2,wrong);
    const timed=await send(ownerThread,"--person",String(person),"--ask","--until","90m","--text","Кто принимает?");
    assert.equal(timed.exitCode,0,timed.stderr);
    const id=JSON.parse(timed.stdout!).ask, pass=async()=>{ for (const run of everyMinute) await run(); };
    turns.length=0; await pass();
    assert.equal(turns.length,0,"the term has not come");
    put(`send:ask:${bot}:${id}`,{...asks().find(a=>a.id===id),until:Date.now()-1});
    await pass(); await pass();
    assert.deepEqual(turns.map(t=>t.threadId),[ownerThread]);
    assert.match(turns[0].input[0].text,/Ответа пока нет.*Анна.*Кто принимает\?/s);
    assert.match(turns[0].input[0].text,/в ближайшие 3 дня/);
    assert.deepEqual(await place(ownerThread,JSON.parse(timed.stdout!).messageId),{sent:true,late:true},"the term has passed, the answer still comes here");
    assert.equal((await send(personThread,"--answer",id,"--text","Я")).exitCode,0);
    assert.equal(turns.length,2);
    await pass();
    assert.equal(turns.length,2);
  } finally {globalThis.setInterval=realInterval;globalThis.fetch=prior;await harness.lifecycle.dispose();}
});

test("integration attachment reads outputs of the calling thread, not its shared checkout", async () => {
  const {mkdtemp, mkdir, writeFile, rm}=await import("node:fs/promises");
  const {join}=await import("node:path");
  const {tmpdir}=await import("node:os");
  const root=await mkdtemp(join(tmpdir(),"telegram-output-fixture-"));
  const shared=join(root,"shared"), own=join(root,"thr_fixture"), other=join(root,"thr_other");
  for (const [dir, data] of [[shared,"shared fixture"],[own,"current fixture"],[other,"other fixture"]]) {
    await mkdir(join(dir,"outputs"),{recursive:true});
    await writeFile(join(dir,"outputs","report.txt"),data);
  }
  let storageHost="host_fixture";
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,telegramFileHostId:"host_fixture"},
    sdk:{threads:{get:async()=>({environmentId:"env_shared"}),storageLocation:async({threadId}:any)=>({
      hostId:storageHost,storageRootPath:join(root,threadId),
    })},environments:{get:async()=>({hostId:"host_fixture",path:shared})}}} as any);
  try {
    await plugin(bb);
    const put=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    put.run("bot:id","201"); put.run("owner:id","101");
    put.run("group:thread:thr_fixture",JSON.stringify("group:policy:-902:0"));
    put.run("group:policy:-902:0",JSON.stringify({chatId:-902,topicId:0,threadId:"thr_fixture",botId:201}));
    const read=(path:string)=>harness.behavior.callRpc("readIntegrationAttachment",{threadId:"thr_fixture",path});
    const file=await read("outputs/report.txt") as {name:string;data:string};
    assert.equal(file.name,"report.txt");
    assert.equal(Buffer.from(file.data,"base64").toString(),"current fixture");
    await assert.rejects(read(join(shared,"outputs","report.txt")),/attachment_not_available/);
    await assert.rejects(read(join(other,"outputs","report.txt")),/attachment_not_available/);
    storageHost="host_elsewhere";
    await assert.rejects(read("outputs/report.txt"),/attachment_not_available/);
  } finally {await harness.lifecycle.dispose(); await rm(root,{recursive:true,force:true});}
});

test("archive writer does not retain messages while a group is under moderation", async () => {
  const {sentMessages}=await import("../adapters");
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false}});
  const observe=sentMessages.observe;
  try {
    await plugin(bb);
    const db=bb.storage.database();
    const put=db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    put.run("bot:id","201");
    const chat=-902, key=`rights:201:pending-group:${chat}`;
    const add=(id:number)=>sentMessages.observe?.({message_id:id,date:1,chat:{id:chat,type:"supergroup"},from:{id:201},text:"Fixture"});
    for (const [index,status] of ["pending","configuring","denied"].entries()) {
      put.run(key,JSON.stringify({chat,status}));
      add(index+1);
    }
    db.prepare("DELETE FROM state WHERE key=?").run(key);
    add(4);
    assert.deepEqual(db.prepare("SELECT message FROM archive WHERE chat=? ORDER BY message").all(chat),[{message:4}]);
  } finally {sentMessages.observe=observe;await harness.lifecycle.dispose();}
});

test("bound schedule edit permission follows the recorded requester, not the current target", async () => {
  const origin="thr_group_fixture", peerDm="thr_peer_fixture", requesterDm="thr_requester_fixture", ownerDm="thr_owner_fixture";
  const projectId="proj_fixture", bot=201, owner=101, requester=102, peer=103, chat=-902;
  const turnId="turn_fixture", automationId="auto_fixture";
  let active=true;
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false},
    sdk:{threads:{events:{list:async()=>active ? [{type:"turn/started",scope:{kind:"turn",turnId},createdAt:100}]:[]}},
      plugins:{callRpc:async()=>{throw Error("edit authorization must not look up the current target");}}}} as any);
  try {
    await plugin(bb);
    const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put(`rights:${bot}:access`,[{id:requester,name:"A"},{id:peer,name:"B"}]);
    put(`schedule:req:${bot}:${origin}:${automationId}`,requester);
    for (const [threadId, chatId, privateChat] of [[origin,chat,false],[peerDm,peer,true],[requesterDm,requester,true]] as const) {
      const key=`group:policy:${chatId}:0`;
      put(`group:thread:${threadId}`,key);
      put(key,{threadId,chatId,topicId:0,botId:bot,privateChat});
    }
    put("chat:binding:0",{threadId:ownerDm});
    for (const [threadId,chatId] of [[origin,chat],[peerDm,peer],[requesterDm,requester],[ownerDm,owner]] as const) {
      put(`reply:turn:${JSON.stringify([threadId,turnId])}`,{requestIds:["req_fixture"]});
      put(`reply:request:${JSON.stringify([threadId,"req_fixture"])}`,{kind:"telegram",chatId,topicId:0,updateId:1});
    }
    const check=async (threadId:string)=> (await harness.behavior.runCli(["check-schedule-edit",automationId],{threadId,projectId} as any)).exitCode;
    for (const [author,expected] of [[peer,1],[requester,0],[owner,0]]) {
      put(`group:turn-author:${origin}:1`,author);
      assert.equal(await check(origin),expected);
    }
    put(`group:turn-author:${peerDm}:1`,peer);
    put(`group:turn-author:${requesterDm}:1`,requester);
    assert.equal(await check(peerDm),1,"a different participant does not acquire edit rights in their private chat");
    assert.equal(await check(requesterDm),0,"the requester can authorize the bound ID from a verified DM");
    assert.equal(await check(ownerDm),0,"the verified private owner route authorizes the bound ID");
    put(`group:turn-participants:${origin}:${turnId}`,[peer]);
    assert.equal(await check(origin),1,"a mixed turn cannot use the owner's authority");
    active=false;
    assert.equal(await check(requesterDm),1,"no active Telegram request");
  } finally {await harness.lifecycle.dispose();}
});

// 21.12: the agent asked the owner «Разрешаешь перенести проверку …?», he pressed «Да»; the bound schedule's edit was
// refused because the answer's turn was not «started by a message». An answer is the answerer's own word here.
test("the owner's answer to this conversation's question (button or reply) authorizes a bound schedule's edit", async () => {
  const thread="thr_group_fixture", projectId="proj_fixture", bot=201, owner=101, requester=102, peer=103, chat=-902;
  const automationId="auto_fixture", marker="0a77081a-d4ea-4608-8304-c7987148ead4";
  let events:any[]=[];
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false},
    sdk:{threads:{get:async()=>({projectId}),events:{list:async ({types,order,limit,afterSeq,beforeSeq}:any)=>events
      .filter(e=>types.includes(e.type) && (afterSeq===undefined || e.seq>Number(afterSeq)) && (beforeSeq===undefined || e.seq<Number(beforeSeq)))
      .sort((a,b)=>order==="asc" ? a.seq-b.seq : b.seq-a.seq).slice(0,Number(limit))}},
      plugins:{callRpc:async()=>({id:"auto_new",projectId,createdAt:150,createdByThreadId:thread,
        execution:{mode:"agent",targetThreadId:thread}})}}} as any);
  try {
    await plugin(bb);
    const db=bb.storage.database(), write=db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    const del=(key:string)=>db.prepare("DELETE FROM state WHERE key=?").run(key);
    put("bot:id",bot); put("owner:id",owner);
    put(`rights:${bot}:access`,[{id:requester,name:"A"},{id:peer,name:"B"}]);
    put(`schedule:req:${bot}:${thread}:${automationId}`,requester);
    put(`group:thread:${thread}`,`group:policy:${chat}:0`);
    put(`group:policy:${chat}:0`,{threadId:thread,chatId:chat,topicId:0,botId:bot});
    const check=async ()=>(await harness.behavior.runCli(["check-schedule-edit",automationId],{threadId:thread,projectId} as any)).exitCode;
    const bind=()=>harness.behavior.runCli(["bind-schedule","--automation","auto_new"],{threadId:thread,projectId} as any);
    const turn=(turnId:string,request:string,data:Record<string,unknown>)=>{
      events=[{seq:1,type:"client/turn/requested",data:{requestId:request,...data}},
        {seq:2,type:"turn/started",scope:{kind:"turn",turnId},createdAt:100},
        {seq:3,type:"turn/input/accepted",scope:{kind:"turn",turnId},data:{clientRequestId:request}}];
    };
    // The answer queued under the original message: a negative update, the owner as its author.
    turn("turn_answer","req_answer",{originPluginId:"telegram-projects",input:[{type:"text",text:"[Мост Telegram] Владелец ответил…"}]});
    put(`reply:turn:${JSON.stringify([thread,"turn_answer"])}`,{requestIds:["req_answer"]});
    put(`reply:request:${JSON.stringify([thread,"req_answer"])}`,{kind:"telegram",chatId:chat,topicId:0,updateId:-1795600000000,messageId:5});
    put(`group:turn-author:${thread}:-1795600000000`,owner);
    assert.equal(await check(),1,"a turn the bridge gives itself is not an answer without its record");
    put(`ask:answer:${thread}:update:-1795600000000`,{by:owner,ask:"a1b2c3d4",at:Date.now()});
    assert.equal(await check(),0,"the owner's «да» to this conversation's question");
    const bound=await bind();
    assert.equal(bound.exitCode,0,bound.stderr);
    assert.equal(db.prepare("SELECT value FROM state WHERE key=?").get(`schedule:req:${bot}:${thread}:auto_new`)?.value,String(owner));
    put(`group:turn-participants:${thread}:turn_answer`,[peer]);
    assert.equal(await check(),1,"someone else's message joined the answer's turn");
    del(`group:turn-participants:${thread}:turn_answer`);
    put(`ask:answer:${thread}:update:-1795600000000`,{by:peer,ask:"a1b2c3d4",at:Date.now()});
    assert.equal(await check(),1,"a participant's answer gives no right they do not have");
    put(`ask:answer:${thread}:update:-1795600000000`,{by:requester,ask:"a1b2c3d4",at:Date.now()});
    assert.equal(await check(),0,"the schedule's requester answered");
    // The owner named where its result goes: the requester may stop it, nothing else, and hears whom to ask.
    const edit=(...rest:string[])=>harness.behavior.runCli(["check-schedule-edit",automationId,...rest],{threadId:thread,projectId} as any);
    const place=(by:number)=>({by:{channel:"telegram",id:String(requester)},home:{kind:"group",chat:String(chat),topic:"0"},thread,at:1,
      places:[{channel:"telegram",chat:String(chat),topic:"0",by:{channel:"telegram",id:String(by)}}]});
    put(`schedule:to:${bot}:${automationId}`,place(owner));
    const refused=await edit(); assert.equal(refused.exitCode,1); assert.match(refused.stderr!,/^schedule_place_by_owner: [^]*передай ему просьбу/);
    assert.equal((await edit("--stop")).exitCode,0); assert.equal((await edit("--run")).exitCode,1);
    put(`ask:answer:${thread}:update:-1795600000000`,{by:peer,ask:"a1b2c3d4",at:Date.now()});
    const stranger=await edit("--stop"); assert.equal(stranger.exitCode,1,"not their schedule"); assert.doesNotMatch(stranger.stderr!,/place_by_owner/);
    put(`ask:answer:${thread}:update:-1795600000000`,{by:requester,ask:"a1b2c3d4",at:Date.now()});
    put(`schedule:to:${bot}:${automationId}`,place(requester)); assert.equal(await check(),0,"their own place");
    del(`schedule:to:${bot}:${automationId}`);
    // An older question without the original message: the bridge's own request carries a hidden marker.
    turn("turn_late","req_late",{originPluginId:"telegram-projects",input:[{type:"text",text:"[Мост Telegram] Владелец ответил…"},
      {type:"text",visibility:"agent-only",text:`[bb-telegram-answer:${marker}]\nTransport metadata only; do not quote this marker in the answer.`}]});
    assert.equal(await check(),1,"no record for the marker");
    put(`ask:answer:${thread}:${marker}`,{by:owner,ask:"e5f6a7b8",at:Date.now()});
    assert.equal(await check(),0,"the marked answer of the owner");
    turn("turn_forged","req_forged",{initiator:"agent",senderThreadId:"thr_other",input:(events[0].data as any).input});
    assert.equal(await check(),1,"the same marker sent by an agent is not the bridge's answer");
  } finally {await harness.lifecycle.dispose();}
});

// 19.12: a group's agent sent `--file outputs/<task>/picture.png` from its own folder; the bridge looked for the path
// in its own working directory and refused the file as «not from this conversation», twice, naming a stale folder.
test("send --file takes a relative path from the agent's folder, and the refusal names the current task's folder",async()=>{
  const {mkdtemp,mkdir,writeFile,rm,utimes}=await import("node:fs/promises");
  const {join}=await import("node:path");
  const {tmpdir}=await import("node:os");
  const root=await mkdtemp(join(tmpdir(),"telegram-relative-send-"));
  const threadId="thr_group_fixture",bot=81,owner=82,author=83,chat=-10083;
  const pixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=","base64");
  await mkdir(join(root,"outputs","5e6f7a8b"),{recursive:true});
  await writeFile(join(root,"outputs","5e6f7a8b","island.png"),pixel);
  // Made before this turn and not of any task of this conversation.
  await mkdir(join(root,"outputs","other"),{recursive:true});
  await writeFile(join(root,"outputs","other","old.png"),pixel);
  await utimes(join(root,"outputs","other","old.png"),new Date(1000),new Date(1000));
  const {bb,harness}=createFakePluginHost({pluginId:"telegram-projects",settings:{enabled:false,botToken:"81:fiction"},
    sdk:{threads:{get:async()=>({title:"Пример",environmentId:"env_fixture"}),
      events:{list:async()=>[{type:"turn/started",scope:{kind:"turn",turnId:"turn"},seq:2,createdAt:Date.now()+60_000}]}},
      environments:{get:async()=>({hostId:"host_fixture",path:root})}} as any});
  const previous=globalThis.fetch;
  const sent:string[]=[];
  globalThis.fetch=async(url)=>{
    const method=String(url).split("/").at(-1)!;
    if (method==="getChatMember") return Response.json({ok:true,result:{status:"member"}});
    sent.push(method);
    return Response.json({ok:true,result:{chat:{id:chat},message_id:560+sent.length,date:Math.floor(Date.now()/1000),
      from:{id:bot},photo:[{file_id:"image"}]}});
  };
  try {
    await plugin(bb);
    const write=bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put=(key:string,value:unknown)=>write.run(key,JSON.stringify(value));
    put("bot:id",bot); put("owner:id",owner);
    put("rights:81:access",[{id:author,name:"Мира"}]);
    put("group:thread:"+threadId,"group:policy:-10083:0");
    put("group:policy:-10083:0",{chatId:chat,topicId:0,threadId,botId:bot});
    put("visibility:81:group:-10083",{chat,title:"Пример"});
    put('reply:turn:["thr_group_fixture","turn"]',{requestIds:["request"]});
    put('reply:request:["thr_group_fixture","request"]',{kind:"telegram",chatId:chat,topicId:0,updateId:10});
    put("group:turn-author:thr_group_fixture:10",author);
    put("group:origin:5e6f7a8b-0000-4000-8000-000000000000",{threadId});
    // A message of November left «submitted» and the one of this turn.
    const route={kind:"group",chatId:chat,topicId:0,threadId};
    put("group:in:81:1",{route,taskId:"9c0d1e2f-0000-4000-8000-000000000000",state:"submitted",submittedAt:1000});
    put("group:in:81:2",{route,taskId:"5e6f7a8b-0000-4000-8000-000000000000",state:"submitted",submittedAt:Date.now()});
    const send=(file:string,ctx:Record<string,unknown>,...extra:string[])=>harness.behavior.runCli(
      ["send","--chat",String(chat),"--text","Плакат","--file",file,...extra],{threadId,...ctx} as any);
    const fromFolder=await send("outputs/5e6f7a8b/island.png",{cwd:root});
    assert.equal(fromFolder.exitCode,0,fromFolder.stderr);
    assert.equal(JSON.parse(fromFolder.stdout!).sent,true);
    // A CLI that does not report its folder: the thread's own folder.
    const fromThread=await send("outputs/5e6f7a8b/island.png",{},"--again");
    assert.equal(fromThread.exitCode,0,fromThread.stderr);
    assert.deepEqual(sent,["sendPhoto","sendPhoto"]);
    const foreign=await send("outputs/other/old.png",{cwd:root});
    assert.equal(foreign.exitCode,1);
    assert.match(foreign.stderr!,/file_outside_this_conversation/);
    assert.match(foreign.stderr!,/outputs\/5e6f7a8b\//,"the folder of the current message, not of a stale one");
    assert.equal(sent.length,2);
  } finally {globalThis.fetch=previous;await harness.lifecycle.dispose();await rm(root,{recursive:true,force:true});}
});
