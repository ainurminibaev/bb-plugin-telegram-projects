import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { backfillDataAccess, DATA_ACCESS_LABEL, groupSettings, rulesNote, senderRole, saveDataAccess, saveGroupSettings } from "../rights";
import { dataAccessOfCode } from "../setup-screens";
import { scheduleRequesterKey } from "../send-command";
import type { Store } from "../model";

function memoryStore(): Store {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string) => data.get(key) as T | undefined,
    put: (key: string, value: unknown) => { data.set(key, value); },
    del: (key: string) => { data.delete(key); },
    list: <T>(prefix: string) => [...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: value as T })),
    atomic: <T>(run: () => T) => run(),
  } as unknown as Store;
}

// С136 (владелец, 21.12): one setting per chat — which data the agent brings into it.
test("the chat's data access comes with every group turn, and unset means judging by who is there", () => {
  const base = { title: "Пример", role: "access" as const, senderName: "Владелец" };
  const settings = { version: 1, who: "all" as const, reply: "mention" as const, members: "read" as const, zones: [], note: "" };
  assert.match(rulesNote({ ...base, settings: { ...settings, data: "internal" } }), /«Только свои» — внутренний чат, полный контекст\. Рабочие инструменты .* — по просьбе людей с доступом к тебе и агентов-коллег/);
  const insiders = rulesNote({ ...base, settings: { ...settings, data: "insiders" } });
  assert.match(insiders, /«Есть внешние: своим — всё»\. Если в этом ходе пишут только люди с доступом к тебе — им всё/);
  assert.match(insiders, /«что ты умеешь» — `bb telegram-projects intro`: мост отправит сюда представление/, "one introduction, the bridge's");
  const chat = rulesNote({ ...base, settings: { ...settings, data: "chat" } });
  assert.match(chat, /Всем, в том числе владельцу и людям с доступом, — только контекст этого чата/);
  assert.match(chat, /Поручения в рамках этого чата \(обещания, сводка, сроки\) выполняешь/);
  assert.match(chat, /остальным участникам отвечаешь на вопросы в пределах этого чата; ничего не меняешь/, "members get no data from connections");
  assert.doesNotMatch(chat, /в своих подключениях/);
  assert.match(rulesNote({ ...base, settings }), /владелец не выбирал: суди по составу чата\. Есть внешние люди или сомневаешься — данных подключений/);
  assert.match(rulesNote({ ...base, settings }), /сам смотришь данные в своих подключениях/, "an internal or unset chat keeps the members' rule");
});

test("a person named for the working tools of one chat is told apart from people with access", () => {
  const settings = { version: 1, who: "all" as const, reply: "mention" as const, members: "read" as const, zones: [], note: "", toolsFor: [{ id: 9, name: "Анна" }] };
  const note = (data: "insiders" | "chat" | undefined, sender: number) =>
    rulesNote({ title: "Пример", role: "access", senderName: "Анна", status: "member", sender, settings: { ...settings, data } });
  assert.match(note("insiders", 9), /разрешил этому человеку рабочие инструменты в этом чате[^]*Личного доступа к тебе, других чатов и твоей личной памяти это не открывает/);
  assert.match(note("insiders", 9), /личного доступа владелец ему не выдавал/);
  for (const other of [note("insiders", 8), note("chat", 9), note(undefined, 9)]) assert.doesNotMatch(other, /разрешил этому человеку/);
});

test("the three values fit a phone's button row; a card sent before them still works", () => {
  for (const label of Object.values(DATA_ACCESS_LABEL)) assert.ok(label.length <= 30, label);
  assert.deepEqual(["i", "s", "c", "w", "g", "x"].map(dataAccessOfCode), ["internal", "insiders", "chat", "internal", "chat", undefined]);
});

test("a chat's introduction chosen in 0.9.97–0.9.100 becomes its data access once, the stricter one for the general view", () => {
  const store = memoryStore(), bot = 201;
  store.put("rights:install-kind", "employee");
  store.put(`presentation:mode:${bot}:-901`, "work");
  store.put(`presentation:mode:${bot}:-902`, "general");
  store.put(`presentation:mode:${bot}:-903`, "general");
  saveDataAccess(store, bot, -903, "insiders");
  backfillDataAccess(store, bot);
  assert.deepEqual([-901, -902, -903].map((chat) => groupSettings(store, bot, chat)?.data), ["internal", "chat", "insiders"]);
  assert.deepEqual([groupSettings(store, bot, -902)?.workingTools, groupSettings(store, bot, -902)?.memory], [false, "separate"],
    "the fields the platform's older guard reads close the catalog too");
  saveDataAccess(store, bot, -902, "internal");
  backfillDataAccess(store, bot);
  assert.equal(groupSettings(store, bot, -902)?.data, "internal", "runs once: the owner's later choice stays");
  saveGroupSettings(store, bot, -901, { who: "access" });
  assert.equal(groupSettings(store, bot, -901)?.workingTools, true);
});

test("check-data-access lets a turn use data only when everyone writing in it has access", async () => {
  const thread = "thr_group_fixture", projectId = "proj_fixture", bot = 201, owner = 101, approved = 102, stranger = 104, chat = -902;
  let events: any[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "telegram-projects", settings: { enabled: false },
    sdk: { threads: { get: async () => ({ projectId }), events: { list: async ({ types, order, limit, afterSeq, beforeSeq }: any) => events
      .filter(e => types.includes(e.type) && (afterSeq === undefined || e.seq > Number(afterSeq)) && (beforeSeq === undefined || e.seq < Number(beforeSeq)))
      .sort((a, b) => order === "asc" ? a.seq - b.seq : b.seq - a.seq).slice(0, Number(limit)) } } } } as any);
  try {
    await plugin(bb);
    const db = bb.storage.database(), write = db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put = (key: string, value: unknown) => write.run(key, JSON.stringify(value));
    put("bot:id", bot); put("owner:id", owner);
    put(`rights:${bot}:access`, [{ id: approved, name: "A" }]);
    put(`group:thread:${thread}`, `group:policy:${chat}:0`);
    put(`group:policy:${chat}:0`, { threadId: thread, chatId: chat, topicId: 0, botId: bot });
    const check = async () => (await harness.behavior.runCli(["check-data-access"], { threadId: thread, projectId } as any));
    const turn = (turnId: string, update: number | undefined) => {
      events = [{ seq: 1, type: "client/turn/requested", data: { requestId: "req_" + turnId } },
        { seq: 2, type: "turn/started", scope: { kind: "turn", turnId }, createdAt: 100 },
        { seq: 3, type: "turn/input/accepted", scope: { kind: "turn", turnId }, data: { clientRequestId: "req_" + turnId } }];
      if (update === undefined) return;
      put(`reply:turn:${JSON.stringify([thread, turnId])}`, { requestIds: ["req_" + turnId] });
      put(`reply:request:${JSON.stringify([thread, "req_" + turnId])}`, { kind: "telegram", chatId: chat, topicId: 0, updateId: update, messageId: update });
    };
    turn("turn_approved", 7001);
    put(`group:turn-author:${thread}:7001`, approved);
    assert.equal((await check()).exitCode, 0, "a person with access wrote");
    put(`group:turn-participants:${thread}:turn_approved`, [stranger]);
    const mixed = await check();
    assert.equal(mixed.exitCode, 1, "someone without access joined the turn");
    assert.match(String(mixed.stderr), /только когда пишут люди с доступом/);
    turn("turn_stranger", 7002);
    put(`group:turn-author:${thread}:7002`, stranger);
    assert.equal((await check()).exitCode, 1, "a person without access wrote");
    // С152: the owner let this person use the working tools in this chat only.
    put(`rights:${bot}:group:${chat}`, { version: 8, who: "all", data: "insiders", memory: "separate", toolsFor: [{ id: stranger, name: "B" }] });
    assert.equal((await check()).exitCode, 0, "named by the owner for this chat");
    put(`rights:${bot}:group:-903`, { version: 8, who: "all", data: "insiders", toolsFor: [{ id: stranger, name: "B" }] });
    put(`rights:${bot}:group:${chat}`, { version: 8, who: "all", data: "insiders", memory: "separate" });
    assert.equal((await check()).exitCode, 1, "the word for another chat does not count here");
    assert.equal(senderRole({get:(k:string)=>k===`rights:${bot}:group:${chat}` ? {version:1,who:"access",toolsFor:[{id:stranger,name:"B"}]} : k==="rights:install-kind" ? "employee" : undefined} as any,bot,owner,chat,stranger),"access",
      "named for this chat: may call here where only people with access may");
    turn("turn_schedule", undefined);
    assert.equal((await check()).exitCode, 1, "a turn no person started (a schedule, a notice) brings no data into a chat with outsiders");
    // Another chat named in a turn of the owner alone: «Только свои» and «своим — всё» read it, «только этот чат» does not.
    const { openArchive } = await import("../archive");
    openArchive(db).record(bot, { message: { chat: { id: -903, type: "supergroup", title: "Другая" }, from: { id: owner }, message_id: 5, date: 1, text: "кодовое слово АРБУЗ" } });
    for (const [id, to, text] of [[6, 5, "нет, ДЫНЯ"], [7, 6, "всё-таки КИВИ"]] as const)
      openArchive(db).record(bot, { message: { chat: { id: -903, type: "supergroup", title: "Другая" }, from: { id: owner }, message_id: id, date: id, text, reply_to_message: { message_id: to } } });
    turn("turn_owner", 7003);
    put(`group:turn-author:${thread}:7003`, owner);
    for (const [data, sees] of [["internal", true], ["insiders", true], ["chat", false]] as const) {
      put(`rights:${bot}:group:${chat}`, { version: 8, who: "all", data, memory: "separate" });
      const found = await harness.behavior.runCli(["search-history", "--chat", "-903"], { threadId: thread, projectId } as any);
      assert.equal(String(found.stdout).includes("АРБУЗ"), sees, `${data}: ${found.stdout ?? found.stderr}`);
      // The answers to a message of another chat go by the same right, and a refusal does not say how many there are.
      const answers = await harness.behavior.runCli(["search-history", "--replies-to", "-903:5"], { threadId: thread, projectId } as any);
      assert.equal(answers.exitCode === 0, sees, `${data}: ${answers.stdout ?? answers.stderr}`);
      if (sees) { const got = JSON.parse(String(answers.stdout)); assert.deepEqual([got.message.message, got.replies.map((m: any) => m.message), got.notShown], [5, [6, 7], undefined]); }
      else assert.doesNotMatch(String(answers.stdout) + String(answers.stderr), /АРБУЗ|ДЫНЯ|КИВИ|notShown/);
    }
    // Without a chat it is this conversation's own; a message the archive does not have is said to be missing.
    const none = await harness.behavior.runCli(["search-history", "--replies-to", "5"], { threadId: thread, projectId } as any);
    assert.match(String(none.stdout), /"unavailable":true/);
    // A list that was cut says so.
    for (let i = 10; i < 20; i++) openArchive(db).record(bot, { message: { chat: { id: chat, type: "supergroup", title: "Эта" }, from: { id: owner }, message_id: i, date: i, text: "дыня " + "ф".repeat(3000) } });
    const long = JSON.parse(String((await harness.behavior.runCli(["search-history", "дыня"], { threadId: thread, projectId } as any)).stdout));
    assert.equal(long.messages.length + long.notShown, 10); assert.ok(long.notShown > 0);
    assert.match(long.cut, /Не поместилось в выдачу более старых из найденных: \d+/);
    // A long talk read one after another by what the answer says: every message, none passed over.
    const N = 700, seen = new Set<number>(); const kept = openArchive(db);
    for (let i = 1; i <= N; i++) kept.record(bot, { message: { chat: { id: chat, type: "supergroup", title: "Эта" }, message_thread_id: 9, is_topic_message: true, from: { id: owner }, message_id: 5000 + i, date: 1_700_000_000 + i * 60, text: "сообщение " + i + " " + "ф".repeat(i % 90) } });
    let to: string | undefined, calls = 0;
    do {
      const page = JSON.parse(String((await harness.behavior.runCli(["search-history", "--chat", String(chat), "--topic", "9", "--last", "200", ...(to ? ["--to", to] : [])], { threadId: thread, projectId } as any)).stdout));
      for (const m of page.messages) seen.add(m.message);
      const ways: string[] = [...String(page.cut ?? "").matchAll(/--to (\d{4}-[\dT:.-]+Z)/g)].map(m => m[1]); assert.ok(ways.length <= 1);
      to = ways[0]; calls++;
    } while (to && calls < 60);
    assert.equal(seen.size, N); assert.ok(calls > 3);
  } finally { await harness.lifecycle.dispose(); }
});

test("scheduleRights: a program has the rights of the conversation that set it, at the time it runs", async () => {
  const bot = 201, owner = 101, friend = 102, here = 103, stranger = 104, colleague = 105, other = 106, chat = -902;
  const parents: Record<string, string> = { thr_sub: "thr_group" };
  const { bb, harness } = createFakePluginHost({ pluginId: "telegram-projects", settings: { enabled: false },
    sdk: { threads: { get: async ({ threadId }: any) => ({ id: threadId, projectId: "p", parentThreadId: parents[threadId] ?? null }), events: { list: async () => [] } } } } as any);
  try {
    await plugin(bb);
    const db = bb.storage.database(), write = db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put = (key: string, value: unknown) => write.run(key, JSON.stringify(value));
    const set = (automation: string, by: number) => put(scheduleRequesterKey(bot, "script", automation), by);
    const ask = (automationId: string, threadId = "thr_group", pluginId = "personal-assistant") =>
      harness.behavior.callRpc("scheduleRights", { automationId, threadId }, { experimental_caller: { kind: "plugin", pluginId } } as any) as Promise<any>;
    const group = (rights: object) => put(`rights:${bot}:group:${chat}`, { version: 8, who: "all", ...rights });
    assert.equal((await ask("auto_friend")).reason, "unknown_conversation", "the bridge is not set up yet");
    put("bot:id", bot); put("owner:id", owner); put("rights:agent-bots", [colleague]); put("chat:binding:0", { threadId: "thr_owner" });
    put(`rights:${bot}:access`, [{ id: friend, name: "A" }, { id: other, name: "C" }]);
    put("group:thread:thr_group", `group:policy:${chat}:0`); put(`group:policy:${chat}:0`, { threadId: "thr_group", chatId: chat, topicId: 0, botId: bot });
    for (const [thread, person] of [["thr_friend", friend], ["thr_stranger", stranger]] as const) {
      put("group:thread:" + thread, `group:policy:${person}:0`); put(`group:policy:${person}:0`, { threadId: thread, chatId: person, topicId: 0, botId: bot, privateChat: true });
    }
    set("auto_owner", owner); set("auto_other", other); set("auto_friend", friend); set("auto_here", here); set("auto_stranger", stranger); set("auto_colleague", colleague);
    const got = async (automation: string, thread?: string) => { const said = await ask(automation, thread); return said.ok ? "ok" : said.reason; };
    group({ data: "insiders", toolsFor: [{ id: here, name: "B" }] });
    assert.deepEqual(await Promise.all(["auto_owner", "auto_friend", "auto_here", "auto_stranger", "auto_colleague", "auto_nobody"].map(a => got(a))),
      ["ok", "ok", "no_access", "no_access", "no_access", "author_unknown"]);
    assert.equal(await got("auto_friend", "thr_sub"), "ok", "a subthread is its conversation");
    group({ data: "internal" }); assert.equal(await got("auto_colleague"), "ok"); assert.equal(await got("auto_stranger"), "no_access");
    group({ data: "chat", workingTools: true }); assert.equal(await got("auto_owner"), "no_access", "only the chat's own context");
    group({ workingTools: false }); assert.equal(await got("auto_friend"), "no_access"); group({ workingTools: true }); assert.equal(await got("auto_friend"), "ok");
    assert.equal(await got("auto_friend", "thr_friend"), "ok"); assert.equal(await got("auto_stranger", "thr_stranger"), "no_access"); 
    // A private chat without a record: its one person's access decides; records that differ are not «no record».
    parents.thr_friend_sub = "thr_friend"; put(scheduleRequesterKey(bot, "a", "auto_two"), friend); put(scheduleRequesterKey(bot, "b", "auto_two"), stranger);
    for (const thread of ["thr_friend", "thr_friend_sub"]) {
      assert.deepEqual(await Promise.all(["auto_nobody", "auto_two", "auto_other", "auto_stranger"].map(a => got(a, thread))), ["ok", "author_unknown", "ok", "no_access"], thread);
    }
    assert.equal(await got("auto_nobody", "thr_stranger"), "no_access"); assert.equal(await got("auto_nobody"), "author_unknown", "a group has many people");
    put(`rights:${bot}:access`, [{ id: friend, name: "A" }]); assert.equal(await got("auto_other", "thr_friend"), "no_access", "the one who set it lost access");
    put(`rights:${bot}:access`, []); assert.equal(await got("auto_nobody", "thr_friend"), "no_access");
    assert.equal(await got("auto_friend"), "no_access", "access was taken away since"); assert.equal(await got("auto_friend", "thr_friend"), "no_access");
    // The owner's conversation and an ordinary thread: a program set for another person has that person's rights, not the owner's.
    const full = async (automation: string, thread: string) => { const said = await ask(automation, thread); return said.ok ? said.author : said.reason; };
    for (const [n, mark] of [{ ownerTopic: true }, { ownerSharedProject: "p" }].entries()) {
      put("group:thread:thr_topic" + n, `group:policy:-903:${n + 5}`); put(`group:policy:-903:${n + 5}`, { threadId: "thr_topic" + n, chatId: -903, topicId: n + 5, botId: bot, ...mark });
    }
    for (const people of [[{ id: other, name: "C" }], []]) for (const thread of ["thr_owner", "thr_plain", "thr_owner_sub", "thr_topic0", "thr_topic1"]) {
      parents.thr_owner_sub = "thr_owner"; put(`rights:${bot}:access`, people);
      assert.deepEqual(await Promise.all(["auto_nobody", "auto_owner", "auto_other", "auto_stranger", "auto_two"].map(a => full(a, thread))),
        ["none", "owner", people.length ? "other" : "no_access", "no_access", "author_unknown"], thread);
    }
    put("channel:thread:thr_training", "training"); parents.thr_training_sub = "thr_training"; put("group:thread:thr_former", "group:policy:-1:0");
    for (const thread of ["thr_training", "thr_training_sub", "thr_former"]) assert.equal(await full("auto_nobody", thread), "unknown_conversation", thread);
    group({ data: "insiders" }); assert.equal(await full("auto_owner", "thr_group"), "owner");
    // /new: the schedule keeps the thread it was set in, the same chat goes on in another; that one decides, with access as it is now.
    put(`rights:${bot}:access`, [{ id: friend, name: "A" }]); group({ data: "insiders" }); parents.thr_old_sub = "thr_group";
    put("group:thread:thr_new", `group:policy:${chat}:0`); put(`group:policy:${chat}:0`, { threadId: "thr_new", chatId: chat, topicId: 0, botId: bot });
    put("group:thread:thr_friend_new", `group:policy:${friend}:0`); put(`group:policy:${friend}:0`, { threadId: "thr_friend_new", chatId: friend, topicId: 0, botId: bot, privateChat: true });
    for (const thread of ["thr_group", "thr_old_sub", "thr_new"]) assert.deepEqual(await Promise.all(["auto_friend", "auto_nobody", "auto_stranger"].map(a => full(a, thread))), ["other", "author_unknown", "no_access"], thread);
    for (const thread of ["thr_friend", "thr_friend_sub"]) assert.equal(await full("auto_nobody", thread), "none", thread);
    group({ data: "chat" }); assert.equal(await full("auto_friend", "thr_group"), "no_access"); group({ data: "insiders" });
    put(`rights:${bot}:access`, []); for (const thread of ["thr_friend", "thr_friend_sub"]) assert.equal(await full("auto_nobody", thread), "no_access"); assert.equal(await full("auto_friend", "thr_group"), "no_access");
    // An ordinary topic may have become the owner's since: without a record its former thread has nobody's rights.
    parents.thr_topic_sub = "thr_topic0"; const topic = (more: object = {}) => put("group:policy:-903:5", { threadId: "thr_topic_new", chatId: -903, topicId: 5, botId: bot, ownerTopic: true, ...more });
    const both = async (automation: string) => [await full(automation, "thr_topic0"), await full(automation, "thr_topic_sub")], gone = ["unknown_conversation", "unknown_conversation"];
    topic(); assert.deepEqual(await both("auto_owner"), gone, "the new thread is not bound there");
    put("group:thread:thr_topic_new", "group:policy:-903:6"); assert.deepEqual(await both("auto_owner"), gone, "it is another topic's");
    put("group:thread:thr_topic_new", "group:policy:-903:5"); assert.deepEqual([await both("auto_nobody"), await both("auto_owner")], [["author_unknown", "author_unknown"], ["owner", "owner"]]);
    assert.equal(await full("auto_nobody", "thr_topic_new"), "none", "the present thread as before");
    put("channel:thread:thr_topic0", "training"); assert.deepEqual(await both("auto_owner"), gone, "another channel's first"); db.prepare("DELETE FROM state WHERE key=?").run("channel:thread:thr_topic0");
    put("conversation:closed:thr_topic_new", 1); assert.deepEqual(await both("auto_owner"), gone, "closed"); db.prepare("DELETE FROM state WHERE key=?").run("conversation:closed:thr_topic_new");
    topic({ threadId: undefined }); assert.deepEqual(await both("auto_owner"), gone, "no thread there now");
    topic({ chatId: -904 }); assert.deepEqual(await both("auto_owner"), gone, "the group has another number");
    db.prepare("DELETE FROM state WHERE key=?").run("group:policy:-903:5"); assert.deepEqual(await both("auto_owner"), gone, "no such topic any more");
    put("group:thread:thr_group", `group:deleted:${chat}:0`); assert.equal(await got("auto_owner"), "unknown_conversation", "the topic is deleted");
    await assert.rejects(ask("auto_owner", "thr_group", "automations"), /personal_assistant_plugin_required/);
    await assert.rejects(ask("не номер"));
  } finally { await harness.lifecycle.dispose(); }
});

test("a served group with no data access value gets one card with the three values in the owner's private chat", async () => {
  const { askMissingDataAccess } = await import("../setup-screens");
  const rows = new Map<string, any>(), BOT = 5, OWNER = 7;
  const store = { get: <T>(k: string) => rows.get(k) as T, put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: <T>(p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value: value as T })), atomic: (f: () => void) => f() };
  const group = (chat: number, title: string, settings: object | undefined, bound = true) => {
    store.put(`visibility:${BOT}:group:${chat}`, { chat, title, administrator: true, inviter: OWNER, event: 1 });
    if (settings) store.put(`rights:${BOT}:group:${chat}`, { version: 8, who: "access", reply: "mention", members: "silent", zones: [], note: "", ...settings });
    if (bound) store.put(`group:policy:${chat}:0`, { threadId: "thr_" + -chat, chatId: chat, topicId: 0, botId: BOT });
  };
  group(-901, "Руководители", { workingTools: true });
  group(-902, "Поставщики", { workingTools: true });
  group(-903, "Уже выбрано", { data: "chat", workingTools: false });
  group(-904, "Не привязана", { workingTools: true }, false);
  group(-905, "Как было", { workingTools: false, dataAsBefore: true });
  group(-906, "Молчит", { workingTools: true });
  store.put(`rights:${BOT}:data-asked:-901`, 1);   // the earlier card, which said nothing about the tools
  const sent: any[] = [];
  const tg = () => (async (method: string, p: any) => { sent.push({ method, ...p }); return { message_id: sent.length }; }) as any;
  const ctx = { store: store as any, bot: BOT, owner: OWNER, botUsername: "helper_bot", tg, zones: [], role: "Помощник", sdk: {} as any,
    lastMessage: (chat: number) => Date.now() - (chat === -906 ? 40 : 2) * 86400_000,
    workingTools: async () => ["Google Диск, документы и таблицы", "задачи в YouGile"] };
  await askMissingDataAccess(ctx as any);
  assert.deepEqual(sent.map((m) => m.text.match(/«(.+?)»/)?.[1]).sort(), ["Как было", "Поставщики", "Руководители"], "served groups without a value, those kept «as before» too; not the silent one");
  assert.match(sent.find((m) => m.text.includes("«Как было»")).text, /выключены или выключатся с ближайшим обновлением/);
  assert.match(sent.find((m) => m.text.includes("«Руководители»")).text, /прежняя настройка: рабочие инструменты там включены/);
  assert.match(sent[0].text, /Мои рабочие инструменты: Google Диск, документы и таблицы; задачи в YouGile\./);
  assert.match(sent[0].text, /Только свои — .*рабочие инструменты — по просьбе людей с доступом ко мне/);
  assert.match(sent[0].text, /только этот чат — .*рабочие инструменты выключены для всех/);
  assert.ok(sent.every((m) => m.chat_id === OWNER));
  assert.deepEqual(sent.find((m) => m.text.includes("Руководители")).reply_markup.inline_keyboard.slice(0, 3).map((r: any) => r[0].callback_data), ["rs:cy:-901:i", "rs:cy:-901:s", "rs:cy:-901:c"]);
  await askMissingDataAccess(ctx as any);
  assert.equal(sent.length, 3, "asked once per group");
  ctx.lastMessage = () => Date.now();
  ctx.workingTools = async () => { throw Error("the platform is older"); };
  await askMissingDataAccess(ctx as any);
  assert.match(sent[3].text, /«Молчит»[^]*Рабочие инструменты — это мои подключения к документам/, "someone wrote there again; no list — in general words");
});

test("the platform sets a group's data access on the owner's word: the log names who", async () => {
  const bot = 501, owner = 7, chat = -1009990001;
  const { bb, harness } = createFakePluginHost({ pluginId: "telegram-projects", settings: { enabled: false } } as any);
  try {
    await plugin(bb);
    const db = bb.storage.database(), write = db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const read = (key: string) => { const row = db.prepare("SELECT value FROM state WHERE key=?").get(key) as {value: string} | undefined; return row && JSON.parse(row.value); };
    write.run("bot:id", JSON.stringify(bot)); write.run("owner:id", JSON.stringify(owner));
    write.run(`rights:${bot}:group:${chat}`, JSON.stringify({ version: 1, who: "all", reply: "mention", members: "propose", zones: [], note: "", workingTools: false }));
    const saved = await harness.behavior.callRpc("rightsGroupSet", { chatId: chat, data: "chat", by: "координатор по слову владельца" }) as any;
    assert.equal(saved.data, "chat");
    assert.equal(read(`rights:${bot}:group:${chat}`).workingTools, false, "the other switches stay as they were");
    assert.equal(read(`rights:${bot}:group:${chat}`).memory, "separate", "the same as the owner's button");
    const log = read(`rights:${bot}:group-log:${chat}`);
    assert.deepEqual(log.at(-1).changes.data, [null, "chat"]);
    assert.equal(log.at(-1).by, "вызов платформы: координатор по слову владельца");
    await assert.rejects(harness.behavior.callRpc("rightsGroupSet", { chatId: chat, data: "everyone" }));
    // «Как было»: a group that worked with its own switches keeps them, without a value, a card or a line in turns.
    const other = -1009990002;
    write.run(`rights:${bot}:group:${other}`, JSON.stringify({ version: 1, who: "all", reply: "mention", members: "propose", zones: [], note: "", memory: "shared", workingTools: false, workingToolsCustomized: true }));
    const kept = await harness.behavior.callRpc("rightsGroupSet", { chatId: other, data: "as-before", by: "координатор" }) as any;
    assert.equal(kept.data, undefined);
    assert.equal(kept.dataAsBefore, true);
    const stored = read(`rights:${bot}:group:${other}`);
    assert.deepEqual([stored.workingTools, stored.memory], [false, "shared"], "its switches stay");
    assert.equal(read(`rights:${bot}:group-log:${other}`).at(-1).by, "вызов платформы: координатор");
    const base = { title: "Пример", role: "access" as const, senderName: "Владелец" };
    assert.doesNotMatch(rulesNote({ ...base, settings: stored }), /Доступ к данным/, "no line about data access, as before");
    assert.match(rulesNote({ ...base, settings: { ...stored, dataAsBefore: undefined } }), /владелец не выбирал: суди по составу/);
    // The owner's button later replaces «as before» with the value.
    await harness.behavior.callRpc("rightsGroupSet", { chatId: other, data: "internal" });
    assert.deepEqual([read(`rights:${bot}:group:${other}`).data, read(`rights:${bot}:group:${other}`).dataAsBefore], ["internal", undefined]);
  } finally { await harness.lifecycle.dispose(); }
});
