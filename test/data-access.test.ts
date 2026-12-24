import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { backfillDataAccess, DATA_ACCESS_LABEL, groupSettings, rulesNote, senderRole, saveDataAccess, saveGroupSettings } from "../rights";
import { dataAccessOfCode } from "../setup-screens";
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
    turn("turn_owner", 7003);
    put(`group:turn-author:${thread}:7003`, owner);
    for (const [data, sees] of [["internal", true], ["insiders", true], ["chat", false]] as const) {
      put(`rights:${bot}:group:${chat}`, { version: 8, who: "all", data, memory: "separate" });
      const found = await harness.behavior.runCli(["search-history", "--chat", "-903"], { threadId: thread, projectId } as any);
      assert.equal(String(found.stdout).includes("АРБУЗ"), sees, `${data}: ${found.stdout ?? found.stderr}`);
    }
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
  } finally { await harness.dispose?.(); }
});
