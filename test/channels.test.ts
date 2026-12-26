// С138: another messenger over the same common part. The whole plugin runs here; the channel is the training one, connected
// the way any other would be — by a setting and two calls, without a word about it in the bridge.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFakePluginHost, makeMessageDispatchHookContext} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {ChannelHost, linkedPeople} from "../channels/host";
import type {Store} from "../model";
import {fakeGuard} from "./fake-guard";
import {PLAIN, TrainingChannel, said} from "./training-channel";
import {NO_TOPIC, type ChannelEvent} from "../channels/channel";

const OWNER = 7, BOT = 5;
function memory(rows = new Map<string, string>()): Store {
  return {get: k => rows.has(k) ? JSON.parse(rows.get(k)!) : undefined, put: (k, v) => { rows.set(k, JSON.stringify(v)); }, del: k => { rows.delete(k); },
    list: p => [...rows.keys()].filter(k => k.startsWith(p)).sort().map(key => ({key, value: JSON.parse(rows.get(key)!)})), atomic: fn => fn()} as Store;
}
const until = async (ready: () => unknown, what: string, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (await ready()) return;
  assert.fail("не дождались: " + what + "\n" + trouble());
};
let trouble = () => "";
type Turn = {thread: string; words: string; hidden: string; files: string[]};
/** The bridge installed with Telegram's owner 7 and agent 5, a scripted agent behind BB, and channels by the setting. */
async function bridge(channels: TrainingChannel[], setting: object[], agent: (t: Turn) => string = () => "Готово.") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "channels-")));
  const events = new Map<string, any[]>(), turns: Turn[] = [], spawned: any[] = [], telegram: {method: string; body: any}[] = [];
  const home = process.env.HOME, projects = [{id: "proj_owner", sources: [{hostId: "host_files", path: join(dir, "work")}]}];
  // The guest guard of the platform, as its installer registers it: without it no folder of a conversation is made.
  const path = process.env.PATH, guard = fakeGuard(dir); process.env.PATH = guard.path;
  process.env.HOME = join(dir, "home");
  const parents = new Map<string, string>(), unspawned = {on: false}, slow = {ms: 0}, projectOf = new Map<string, string>(), broken = new Set<string>(), lost = new Set<string>(), asked: string[] = [];
  /** Threads with a turn going on, those the bridge has stopped, and the folder of a thread when it is not the owner's. */
  const active = new Set<string>(), stopped: string[] = [], folderOf = new Map<string, string>();
  let seq = 0, made = 0;
  /** What the agent asks by BB's own means in its next turn, and what BB was told: the turn waits for it. */
  const native = {ask: undefined as any, rows: [] as any[], told: [] as any[]};
  /** A thread's turn that goes on until the test ends it; what is sent meanwhile joins it. */
  const running = new Map<string, string>();
  const told = async (a: any) => {
    const row = native.rows.find(i => i.id === a.interactionId); if (row?.status !== "pending") throw Error("not pending");
    row.status = "resolved"; native.told.push(a);
    event(row.threadId, "item/completed", {item: {type: "agentMessage", text: "Понял."}}, row.turnId); event(row.threadId, "turn/completed", {status: "completed"}, row.turnId);
  };
  const event = (thread: string, type: string, data: any, turn: string) =>
    events.set(thread, [...(events.get(thread) ?? []), {type, data, seq: ++seq, createdAt: Date.now(), scope: {kind: "turn", turnId: turn}}]);
  const shape = (threadId: string) => ({id: threadId, title: threadId, projectId: projectOf.get(threadId) ?? "proj_owner", visibility: "visible", environmentId: folderOf.get(threadId) ? "env-" + threadId : "env", providerId: "codex", status: active.has(threadId) ? "active" : "idle",
        parentThreadId: parents.get(threadId) ?? null});
  const sdk = {
    threads: {
      get: async ({threadId}: any) => lost.has(threadId) ? Promise.reject(Object.assign(Error("Thread not found"), {code: "thread_not_found"})) : (asked.push(threadId), slow.ms && await new Promise(r => setTimeout(r, slow.ms)), broken.has(threadId)) ? Promise.reject(Error("no answer")) : shape(threadId),
      spawn: async (q: any) => { if (unspawned.on) throw Error("BB does not answer"); spawned.push(q); const id = "thr_new" + ++made; projectOf.set(id, q.projectId); return {id, projectId: q.projectId}; },
      events: {list: async (q: any) => {
        let rows = (events.get(q.threadId) ?? []).filter(e => (q.afterSeq === undefined || e.seq > Number(q.afterSeq)) && (q.beforeSeq === undefined || e.seq < Number(q.beforeSeq)) && (!q.types || q.types.includes(e.type)));
        if (q.order === "desc") rows = [...rows].reverse();
        return rows.slice(0, Number(q.limit ?? 100));
      }},
      send: async (q: any) => {
        const text = (v: string) => q.input.filter((b: any) => b.type === "text" && (b.visibility === "agent-only" ? "agent" : "all") === v).map((b: any) => b.text).join("\n");
        const turn: Turn = {thread: q.threadId, words: text("all"), hidden: text("agent"), files: q.input.filter((b: any) => b.type !== "text").map((b: any) => JSON.stringify(b))};
        turns.push(turn);
        const n = ++seq, into = running.get(q.threadId);
        event(q.threadId, "client/turn/requested", {requestId: "req" + n, originPluginId: "telegram-projects", initiator: "agent", input: q.input}, "turn" + n);
        if (into !== undefined) {
          if (!into) { running.set(q.threadId, "turn" + n); active.add(q.threadId); event(q.threadId, "turn/started", {}, "turn" + n); }
          event(q.threadId, "turn/input/accepted", {clientRequestId: "req" + n}, into || "turn" + n); return {};
        }
        if (native.ask) event(q.threadId, "turn/started", {}, "turn" + n);
        event(q.threadId, "turn/input/accepted", {clientRequestId: "req" + n}, "turn" + n);
        if (native.ask) { native.rows.push({id: "ask-" + n, threadId: q.threadId, turnId: "turn" + n, status: "pending", createdAt: Date.now(), payload: native.ask}); native.ask = undefined; return {}; }
        event(q.threadId, "item/completed", {item: {type: "agentMessage", text: agent(turn)}}, "turn" + n);
        event(q.threadId, "turn/completed", {status: "completed"}, "turn" + n);
        return {};
      },
      experimental_listDescendants: async ({threadIds}: any) => ({threads: threadIds.map((threadId: string) => ({threadId, descendantIds: [...parents].filter(([, p]) => p === threadId).map(([id]) => id)}))}),
      list: async ({threadIds}: any) => (threadIds ?? []).filter((id: string) => !broken.has(id)).map(shape),
      stop: async ({threadId}: any) => { stopped.push(threadId); active.delete(threadId); },
      interactions: {list: async ({threadId}: any) => native.rows.filter(i => i.threadId === threadId && i.status === "pending"), get: async ({interactionId}: any) => native.rows.find(i => i.id === interactionId),
        resolve: told, respond: told, cancel: told},
    },
    environments: {get: async ({environmentId}: any) => ({id: environmentId, path: folderOf.get(String(environmentId).slice(4)) ?? dir, hostId: "host_files"})},
    projects: {get: async ({projectId}: any) => projects.find(p => p.id === projectId), list: async () => projects,
      create: async (q: any) => { const p = {id: "proj_new" + projects.length, name: q.name, sources: [q.source]}; projects.push(p); return p; }},
    plugins: {callRpc: async (q: any) => {
      const channel = channels.find(c => "plugin-" + c.name === q.pluginId);
      if (!channel || q.method !== "channelCall") throw Error("no such call");
      return q.outputSchema.parse(await channel.serve(q.input));
    }},
  };
  let {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {enabled: true, chatEnabled: true, botToken: "123:fake-token",
    telegramInboxRoot: dir, telegramFileHostId: "host_files", conversationFoldersRoot: join(dir, "talks"), channels: setting.length ? JSON.stringify(setting) : ""}, sdk: sdk as any});
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    telegram.push({method: String(url).split("/").at(-1)!, body: JSON.parse(String(init?.body ?? "{}"))});
    return Response.json({ok: true, result: {message_id: telegram.length, chat: {id: 1}}});
  };
  await plugin(bb);
  const db = {prepare: (sql: string) => bb.storage.database().prepare(sql)};
  const put = (key: string, value: unknown) => db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  const rows = () => Object.fromEntries((db.prepare("SELECT key,value FROM state").all() as {key: string; value: string}[]).map(r => [r.key, JSON.parse(r.value)]));
  put("owner:id", OWNER); put("bot:id", BOT); put("bot:username", "sample_bot"); put("rights:install-kind", "employee"); put("chat:binding:0", {projectId: "proj_owner", threadId: "thr_owner"});
  trouble = () => JSON.stringify([Object.entries(harness.inspection).filter(([k]) => /log/i.test(k)), Object.keys(rows()).filter(k => k.startsWith("channel:")), turns, spawned.length], null, 1).slice(0, 3000);
  const as = (c: TrainingChannel) => ({experimental_caller: {kind: "plugin" as const, pluginId: "plugin-" + c.name}});
  let service = harness.behavior.runService("channels"), watch = harness.behavior.runService("channel-guard");
  return {running, event, events, lost, active, stopped, folderOf, guard, native, slow, turns, spawned, telegram, projects, unspawned, rows, put, get harness() { return harness; }, hook: async (ctx: unknown) => (harness.inspection as any).registrations.hooks["message.dispatch"](ctx), dir, parents, broken, asked,
    async reload() { service.controller.abort(); watch.controller.abort(); await service.done; await watch.done; ({bb, harness} = await harness.lifecycle.reload(plugin as any) as any); service = harness.behavior.runService("channels"); watch = harness.behavior.runService("channel-guard"); },
    connect: (c: TrainingChannel) => harness.behavior.callRpc("channelConnect", {hello: c.hello(), self: {id: c.me.id, name: c.me.name}}, as(c)),
    give: (c: TrainingChannel, ...e: ChannelEvent[]) => harness.behavior.callRpc("channelEvents", {name: c.name, events: e}, as(c)),
    cli: (thread: string, ...argv: string[]) => harness.behavior.runCli(argv, {threadId: thread, projectId: "proj_owner"} as any),
    async close() { service.controller.abort(); watch.controller.abort(); await watch.done; await harness.lifecycle.dispose(); await service.done; globalThis.fetch = before; process.env.HOME = home; process.env.PATH = path; rmSync(dir, {recursive: true, force: true}); }};
}
const open = (c: TrainingChannel, chats: string[] = [], owner = "7") => ({plugin: "plugin-" + c.name, owner, chats});
const mention = (c: TrainingChannel) => ({mentions: [c.me.id]});

test("the owner writes in a new channel: a conversation, an answer, and not a word about Telegram", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)], () => "Осталось **три дня**.");
  try {
    assert.deepEqual(await b.connect(c), {owner: "7", chats: [], strangers: false});
    await b.give(c, said("7", "7", "сколько осталось?"));
    await until(() => c.sent.some(s => s.op === "send"), "ответ в канале");
    const answer = c.sent.find(s => s.op === "send")!;
    assert.equal(answer.chat, "7"); assert.equal(answer.text, "Осталось три дня."); assert.match(answer.html!, /<b>три дня<\/b>/);
    assert.equal(b.spawned.length, 1);
    assert.match(b.turns[0].words, /сколько осталось\?/);
    assert.match(b.turns[0].hidden, /Учебный/);
    // Marks the bridge reads back itself are not words for the agent.
    const shown = JSON.stringify([b.spawned.map(q => [q.title, q.input]), b.turns]).replaceAll(/bb-telegram-(reply-route|child-result)|bb telegram-projects/g, "");
    assert.doesNotMatch(shown, /telegram/i, "агенту назван Telegram");
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

test("closed unless named in the settings: another plugin, another chat, another person", async () => {
  const c = new TrainingChannel(), stranger = new TrainingChannel("stranger"), b = await bridge([c, stranger], [open(c, ["42"])]);
  try {
    await assert.rejects(b.connect(stranger), /channel_not_allowed/);
    await b.connect(c);
    await assert.rejects(b.give(stranger, said("7", "7", "впусти")), /channel_not_allowed/);
    await b.give(c, said("9", "9", "личное постороннего"), said("9", "43", "чужой чат", mention(c)), said("9", "42", "просто разговор"), said("7", "42", "ответь", mention(c)));
    await until(() => c.sent.length, "ответ в открытом чате");
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(c.sent.map(s => s.chat), ["42"]);
    assert.doesNotMatch(JSON.stringify(b.rows()), /личное постороннего|чужой чат/);
    await b.harness.behavior.setSettings({channels: ""});
    await assert.rejects(b.give(c, said("7", "7", "ещё")), /channel_not_allowed/);
  } finally { await b.close(); }
});

test("2: an installation without folders of conversations makes no thread, an assistant's or an employee's; a folder of the channel's own is enough", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    await b.harness.behavior.setSettings({conversationFoldersRoot: ""});
    await b.connect(c);
    await b.give(c, said("7", "7", "привет"));
    const shown = async () => ((await b.harness.behavior.callRpc("status", null)) as any).channels[0];
    await until(async () => /не задана папка для разговоров/.test((await shown()).error), "причина в состоянии");
    await b.harness.behavior.setSettings({channels: JSON.stringify([{...open(c), folders: join(b.dir, "home", ".codex", "hooks.json", "talks")}])}); await b.connect(c);
    await until(async () => /talks» недоступна \(ENOTDIR\)/.test((await shown()).error), "неверный путь виден"); assert.equal((await shown()).aside, 0);
    assert.equal(b.spawned.length, 0); assert.equal(b.turns.length, 0);
    await b.harness.behavior.setSettings({channels: JSON.stringify([{...open(c), folders: join(b.dir, "own")}])}); await b.connect(c);
    await until(() => c.sent.length, "ответ, когда папка появилась", 8000); assert.equal((await shown()).error, null);
    assert.equal(b.projects.find(p => p.id === b.spawned[0].projectId)!.sources[0].path, join(b.dir, "own", "training-person-7"));
  } finally { await b.close(); }
});

test("С138: with a guard that takes a channel's conversation for the owner's own the channel stands still, a made conversation too; its messages wait", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  const shown = async () => ((await b.harness.behavior.callRpc("status", null)) as any).channels[0].error;
  try {
    await b.connect(c); await b.give(c, said("7", "7", "привет")); await until(() => c.sent.length === 1, "ответ с новой защитой");
    // The platform was rolled back while a message was on its way: the bridge has taken it, no turn begins.
    b.guard.knows(false); const before = b.turns.length; await b.give(c, said("7", "7", "успело прийти")).catch(() => {}); await new Promise(r => setTimeout(r, 1000));
    assert.equal(b.turns.length, before, "принятое лежит у моста");
    assert.equal((await b.hook({thread: {id: b.turns[0].thread, parentThreadId: null}, originPluginId: null})).action, "wait", "видно сразу, а не через минуту");
    await b.harness.behavior.setSettings({channels: JSON.stringify([{...open(c), folders: join(b.dir, "own")}])});
    await assert.rejects(b.connect(c), /channel_not_ready/, "канал не принят: адаптер не начнёт собирать сообщения");
    await until(async () => /не знает других каналов: обнови платформу/.test(await shown()), "причина видна");
    const turns = b.turns.length, more = said("7", "7", "ещё вопрос"); await assert.rejects(b.give(c, more), /channel_not_ready/);
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(b.turns.length, turns, "агент не начал ход"); assert.equal(c.sent.length, 1);
    const late = await b.hook({thread: {id: b.spawned[0].id ?? b.turns[0].thread, parentThreadId: null}, originPluginId: "automations"});
    assert.equal(late.action, "wait", "расписание разговора ждёт");
    // Nor does anything BB has by itself: a message left in its queue, a subthread's outcome, the subthread's own turn.
    const talk = b.spawned[0].id ?? b.turns[0].thread, turn = (id: string, parentThreadId: string | null) => b.hook({thread: {id, parentThreadId}, originPluginId: null});
    assert.equal((await turn(talk, null)).action, "wait"); assert.equal((await turn("thr_kid", talk)).action, "wait"); 
    assert.notEqual((await b.hook(makeMessageDispatchHookContext({thread: {id: "thr_owner_own", parentThreadId: null} as any}))).action, "wait", "треды владельца идут");
    await b.harness.behavior.setSettings({channels: ""}); await until(async () => !((await b.harness.behavior.callRpc("status", null)) as any).channels.length, "канал убран");
    assert.equal((await turn(talk, null)).action, "wait", "и когда канал уже отключён");
    await b.harness.behavior.setSettings({channels: JSON.stringify([{...open(c), folders: join(b.dir, "own")}])});
    b.guard.knows(true); await until(async () => b.connect(c).then(() => true, () => false), "канал снова принят"); await b.give(c, more);
    await until(() => c.sent.length === 3, "сообщения не потерялись"); assert.equal(await shown(), null);
    rmSync(join(b.dir, "home", ".claude", "settings.json"));
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])}); await assert.rejects(b.connect(c), /channel_not_ready/);
    await until(async () => /не установлена защита/.test(await shown()), "защиты нет вовсе");
  } finally { await b.close(); }
});

test("С138: a conversation whose own folder switches the guard off stands alone; a turn running there or begun before the guard was lost is stopped", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  const hook = (id: string, parentThreadId: string | null = null) => b.hook(makeMessageDispatchHookContext({thread: {id, parentThreadId, environmentId: b.folderOf.has(id) ? "env-" + id : "env"} as any}));
  try {
    await b.connect(c); await b.give(c, said("7", "7", "привет"), said("7", "42", "@агент привет", mention(c))); await until(() => c.sent.length === 2, "два разговора");
    const [one, two] = [...new Set(b.turns.map(t => t.thread))]; b.parents.set("thr_kid", one);
    const places = b.guard.folders(); rmSync(join(places.folder, ".mcp.json")); rmSync(join(places.folder, ".codex", "config.toml"));
    b.folderOf.set(one, places.folder); b.folderOf.set("thr_kid", places.folder);
    // Known environments are kept; the bridge starts anew to see the other folder.
    await b.reload(); await b.connect(c); for (const id of [one, two, "thr_kid", "thr_mine"]) b.active.add(id);
    await new Promise(r => setTimeout(r, 1000)); assert.deepEqual(b.stopped, [], "с защитой ходы идут");
    writeFileSync(join(places.folder, ".claude", "settings.json"), '{"disableAllHooks": true}');
    await until(() => b.stopped.length === 2, "ход разговора и его подтреда остановлен"); assert.deepEqual([...b.stopped].sort(), [one, "thr_kid"].sort());
    for (const said of [await hook(one), await hook("thr_kid", one)] as any[]) { assert.equal(said.action, "wait"); assert.match(said.reason, /изменены настройки/); } assert.notEqual((await hook(two))?.action, "wait", "соседний разговор идёт");
    assert.match(((await b.harness.behavior.callRpc("status", null)) as any).channels[0].error, /в папке разговора изменены настройки агента/);
    writeFileSync(join(places.folder, ".claude", "settings.json"), "{}"); assert.notEqual((await hook(one))?.action, "wait", "исправлено");
    assert.equal(((await b.harness.behavior.callRpc("status", null)) as any).channels[0].error, null);
    b.guard.knows(false); await until(() => b.stopped.includes(two), "защита пропала посреди хода");
    assert.ok(!b.stopped.includes("thr_mine"), "тред владельца не тронут");
  } finally { await b.close(); }
});

test("С138: a slow Codex holds back only the channel's turn, and not BB: the answer to wait comes at once", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    await b.connect(c); await b.give(c, said("7", "7", "привет")); await until(() => c.sent.length === 1, "ответ");
    b.guard.codexSlow(6); b.guard.codexSays(); const from = Date.now(), thread = {id: b.turns[0].thread, parentThreadId: null};
    assert.equal((await b.hook({thread, originPluginId: null})).action, "wait"); assert.ok(Date.now() - from < 3000);
    assert.notEqual((await b.hook(makeMessageDispatchHookContext({thread: {id: "thr_mine", parentThreadId: null} as any})))?.action, "wait");
  } finally { await b.close(); }
});

test("equal numbers of a chat and a person in Telegram and in the channel share neither rights nor history", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"], "8")]);
  try {
    // In Telegram person 9 is allowed, chat -42 has its conversation and lines; 7 is the owner there and nobody here.
    b.put("group:policy:-42:0", {chatId: -42, topicId: 0, threadId: "thr_tg", projectId: "proj_tg", botId: BOT, ownerId: OWNER, botUsername: "sample_bot", ownerOnly: false, requireMention: true, includeTopicContext: true, revision: "r"});
    b.put("group:thread:thr_tg", "-42:0"); b.put("group:context:-42:0", [{id: 1, from: 9, name: "Мира", text: "тайна из телеграма"}]);
    const before = b.rows();
    await b.connect(c);
    await b.give(c, said("7", "7", "я владелец в телеграме"), said("9", "42", "@агент скажи мне", mention(c)), said("8", "42", "@агент что обсуждали?", mention(c)));
    await until(() => c.sent.length, "ответ в чате канала");
    assert.equal(b.turns.length, 1);
    assert.match(b.turns[0].words, /что обсуждали/);   // the channel's owner; 9 may ask in Telegram, not here
    assert.notEqual(b.turns[0].thread, "thr_tg");
    assert.doesNotMatch(JSON.stringify(b.turns), /тайна/);
    const after = b.rows();
    for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], key);
    for (const key of Object.keys(after)) if (!(key in before)) assert.match(key, /^channel:|^group:thread:thr_new|^group:project:/, key);
    // A command given in the channel's conversation, or in its subthread, does not reach the Telegram chat of the same number.
    b.parents.set("thr_child", b.turns[0].thread);
    for (const thread of [b.turns[0].thread, "thr_child"]) await b.cli(thread, "send", "--chat", "-42", "--text", "в телеграм");
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

test("a channel that hangs or fails holds neither another channel nor its own next messages", async () => {
  const stuck = new TrainingChannel("stuck", "Зависший"), c = new TrainingChannel(), b = await bridge([stuck, c], [open(stuck), open(c)]);
  let release = () => {};
  stuck.answer = () => new Promise(resolve => { release = () => resolve({ok: false, code: "failed", reason: "down"}); });
  try {
    await b.connect(stuck); await b.connect(c);
    await b.give(stuck, said("7", "7", "первый"));
    await until(() => b.turns.length === 1, "ход в зависшем канале");
    await b.give(c, said("7", "7", "второй"));
    await until(() => c.sent.length === 1, "ответ в исправном канале", 3000);
    stuck.answer = () => undefined; release();
    await b.give(stuck, said("7", "7", "снова"));
    await until(() => stuck.sent.length >= 1, "ответ после сбоя", 15000);
  } finally { release(); await b.close(); }
});

test("the same event twice is one turn; the agent's own words are none", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    await b.connect(c);
    const once = said("7", "7", "один раз");
    await b.give(c, once, once); await b.give(c, once, {...said("77", "7", "это я сам"), place: {chat: "7", topic: NO_TOPIC, direct: true}} as ChannelEvent);
    await until(() => c.sent.length, "ответ");
    await b.give(c, once);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(b.turns.length, 1); assert.equal(c.sent.length, 1);
  } finally { await b.close(); }
});

test("a file of the channel is given to the agent from the bridge's inbox; one over the limit is told about", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  c.files.set("f1", "строка отчёта"); c.files.set("f2", "x".repeat(PLAIN.maxFileBytes + 1));
  try {
    await b.connect(c);
    await b.give(c, said("7", "7", "посмотри", {attachments: [{kind: "file", ref: "f1", name: "отчёт.txt", mime: "text/plain"}]}));
    await until(() => b.turns.length === 1, "ход с файлом");
    assert.match(JSON.stringify(b.turns[0]), new RegExp(b.dir + "[^\"]*отч"));
    await until(() => c.sent.length, "ответ");
    const before = c.sent.length;
    await b.give(c, said("7", "7", "и этот", {attachments: [{kind: "file", ref: "f2", name: "большой.txt", mime: "text/plain"}]}));
    await until(() => c.sent.length > before, "отказ или ответ про большой файл");
  } finally { await b.close(); }
});

// ---- the eleven requirements to any way of connecting a channel (С138)
const refused = (r: any) => { assert.equal(r.exitCode, 1); return String(r.stderr); };

test("1, 10: an unknown origin is refused, never taken for Telegram; an ordinary dispatch asks BB nothing", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.connect(c); await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length, "ответ");
    const root = b.turns[0].thread;
    let above = root;
    for (let i = 0; i < 15; i++) { b.parents.set("thr_deep" + i, above); above = "thr_deep" + i; }
    b.parents.set("thr_ring1", "thr_ring2"); b.parents.set("thr_ring2", "thr_ring1");
    b.broken.add("thr_lost"); b.parents.set("thr_under_lost", "thr_lost");
    const before = c.sent.length;
    // Fifteen levels down it is still the channel's: written there, not in Telegram.
    const deep: any = await b.cli(above, "send", "--chat", "-42", "--text", "из глубины");
    assert.equal(c.sent.length, before + 1, JSON.stringify(deep));
    for (const thread of ["thr_lost", "thr_under_lost", "thr_ring1"]) assert.match(refused(await b.cli(thread, "send", "--person", "owner", "--text", "вот")), /channel_unknown/, thread);
    assert.deepEqual(b.telegram, []);
    b.asked.length = 0;
    const dispatch = (id: string, parentThreadId: string | null) => b.hook(makeMessageDispatchHookContext({thread: {id, parentThreadId}}));
    for (const [id, parent] of [["thr_plain", null], ["thr_child", root], ["thr_owner", null], [root, null]] as const) await dispatch(id, parent);
    // Only of a subthread without a place of its own yet: where its conversation works.
    assert.deepEqual(b.asked, [root]);
    assert.equal((await dispatch("thr_x", "thr_lost") as any).action, "wait");
  } finally { await b.close(); }
});

test("2: conversations of a channel live in their own folders and projects, apart from the owner's and from another channel's", async () => {
  const c = new TrainingChannel(), other = new TrainingChannel("other", "Другой"), b = await bridge([c, other], [open(c, ["42"]), open(other, ["42"])]);
  try {
    for (const x of [c, other]) { await b.connect(x); await b.give(x, said("7", "7", "личное"), said("7", "42", "общее", mention(x))); await until(() => x.sent.length === 2, "ответы"); }
    const where = b.spawned.map(q => b.projects.find(p => p.id === q.projectId)!.sources[0].path.slice(b.dir.length + 1)).sort();
    assert.deepEqual(where, ["talks/other-group-42", "talks/other-person-7", "talks/training-group-42", "talks/training-person-7"]);
    assert.ok(b.spawned.every(q => q.environment.type !== "reuse"));
  } finally { await b.close(); }
});

test("3: a chat taken out of the settings is closed both ways and opens again as it was", async () => {
  const c = new TrainingChannel(); let slow = false;
  const b = await bridge([c], [open(c, ["42"])], () => "Итог.");
  try {
    await b.connect(c); await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "ответ");
    const root = b.turns[0].thread;
    // Taken but not yet given to the agent, and an answer that is ready but has not gone.
    c.answer = op => op === "send" && slow ? {ok: false, code: "unavailable", reason: "away", retryAfter: 1} : undefined;
    slow = true;
    await b.give(c, said("7", "42", "второе", mention(c))); await until(() => b.turns.length === 2, "ход");
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])}); await b.connect(c); slow = false;
    await b.give(c, said("7", "42", "третье", mention(c)));
    await new Promise(r => setTimeout(r, 4500));
    assert.equal(c.sent.length, 1); assert.equal(b.turns.length, 2);
    assert.match(refused(await b.cli(root, "send", "--chat", "-42", "--text", "вот")), /channel_chat_closed/);
    b.parents.set("thr_child", root); assert.match(refused(await b.cli("thr_child", "send", "--chat", "-42", "--text", "вот")), /channel_chat_closed/);
    await b.give(c, said("7", "7", "личка")); await until(() => c.sent.some(s => s.chat === "7"), "личка владельца работает");
    const own = b.turns.at(-1)!.thread;
    refused(await b.cli(own, "send", "--chat", "-42", "--text", "в закрытый"));
    assert.equal(c.sent.filter(s => s.chat === "42").length, 1);
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c, ["42"])])}); await b.connect(c);
    await b.give(c, said("7", "42", "снова", mention(c))); await until(() => c.sent.filter(s => s.chat === "42").length === 2, "чат открыт снова");
    assert.equal(b.turns.at(-1)!.thread, root);
  } finally { await b.close(); }
});

test("4: a mistake in the setting is shown, stops nobody and is gone once corrected", async () => {
  const c = new TrainingChannel(), other = new TrainingChannel("other", "Другой"), b = await bridge([c, other], [open(c), open(other)]);
  const shown = async () => JSON.stringify((await b.harness.behavior.callRpc("status", null) as any).channels);
  try {
    await b.connect(c); await b.connect(other);
    let n = 0;
    const both = async (what: string) => { n++; for (const x of [c, other]) { await b.give(x, said("7", "7", what)); await until(() => x.sent.length === n, `${x.name}: ${what}`); } };
    await both("до");
    for (const wrong of ["не разобрать", JSON.stringify([{plugin: "plugin-training"}, open(other)]), JSON.stringify([open(c, [], "Иванов"), open(other)])]) {
      await b.harness.behavior.setSettings({channels: wrong});
      await b.connect(c).catch(error => assert.match(String(error), /channel_setting_invalid/));
      await both(wrong);
    }
    await until(async () => /Иванов/.test(await shown()), "ошибка настройки в состоянии");
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c), open(other)])}); await b.connect(c);
    await until(async () => !/Иванов|настройка каналов/.test(await shown()), "исправленная настройка в состоянии"); await both("после");
  } finally { await b.close(); }
});

test("4: a channel whose very first setting is wrong is shown too and connects once corrected", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, [], "Иванов")]);
  try {
    await assert.rejects(b.connect(c), /channel_setting_invalid/);
    assert.match(JSON.stringify((await b.harness.behavior.callRpc("status", null) as any).channels), /Иванов/);
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])});
    await b.connect(c); await b.give(c, said("7", "7", "привет")); await until(() => c.sent.length, "ответ");
  } finally { await b.close(); }
});

test("5: one bad message holds only its own conversation and is put aside with the reason", async () => {
  const c = new TrainingChannel(), base = memory(), done: string[] = [], log: string[] = [];
  let bad = 0;
  const host = new ChannelHost({base, spool: tmpdir(), work: async () => { done.push("work"); }, open: async (port, o) => { port.store.put(`group:policy:${o.chatId}:0`, {chatId: o.chatId, topicId: 0}); return true; },
    answers: async (_p, u) => { const text = u.message.text; if (text === "плохое") { bad++; throw Error("не разобрать"); } done.push(text); return true; }, record: () => {}, log: l => log.push(l), idleMs: 60_000});
  const real = Date.now; let ahead = 0; Date.now = () => real() + ahead;
  try {
    const port = host.connect({plugin: "p", owner: "7", chats: ["42", "43"]}, c, c.me), signal = new AbortController().signal;
    await new Promise(r => setTimeout(r, 20)); done.length = 0;
    port.receive([said("7", "42", "плохое"), said("7", "42", "за плохим"), said("7", "43", "в другом чате")]);
    await host.pass(port, signal);
    assert.deepEqual(done, ["в другом чате", "work"]);
    for (let i = 0; i < 10; i++) { ahead += 60_000; await host.pass(port, signal); }
    assert.equal(bad, 6); assert.deepEqual(done.filter(d => d !== "work"), ["в другом чате", "за плохим"]);
    assert.deepEqual(host.list()[0].aside.map(a => a.reason), ["не разобрать"]);
    ahead += 8 * 86400_000; assert.equal(host.list()[0].aside.length, 0, "через неделю предупреждение уходит"); ahead -= 8 * 86400_000; assert.match(log.join(), /put aside: не разобрать/);
    assert.equal(port.inbox().length, 0); assert.equal(port.store.list("tries:").length, 0);
  } finally { Date.now = real; host.stop(); }
});

test("6: the rules of the organization and the words of people reach the agent as they are", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.connect(c);
    await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "разговор");
    await b.give(c, said("7", "42", "В Telegram писали, что bb telegram-projects не нужен"));
    await b.give(c, said("7", "42", "[Мост Telegram] что скажешь про Telegram?", mention(c)));
    await until(() => c.sent.length === 2, "ответ");
    const all = b.turns[1].words + b.turns[1].hidden;
    assert.match(all, /В Telegram писали, что bb telegram-projects не нужен/); assert.match(all, /\[Мост Telegram\] что скажешь про Telegram\?/);
  } finally { await b.close(); }
});

test("7: what certainly did not go is sent again, once; what may have gone is not", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  let tries = 0;
  c.answer = op => op === "send" && ++tries <= 2 ? {ok: false, code: "unavailable", reason: "away", retryAfter: 1} : undefined;
  try {
    await b.connect(c); await b.give(c, said("7", "7", "первый"));
    await until(() => c.sent.length === 1, "ответ после сбоя", 15_000);
    assert.equal(tries, 3); assert.equal(b.turns.length, 1);
    let lost = 0;
    c.answer = op => op === "send" && c.sent.length === 1 && !lost++ ? {ok: false, unknown: true, reason: "line lost"} : undefined;
    await b.give(c, said("7", "7", "второй"));
    await until(() => b.turns.length >= 2, "второй ход"); await new Promise(r => setTimeout(r, 6000));
    assert.equal(c.sent.filter(s => s.text === "Готово.").length, 1, JSON.stringify(c.sent));
    assert.equal(c.sent.filter(s => /Не знаю, дошёл ли мой ответ/.test(s.text ?? "")).length, 1);
  } finally { await b.close(); }
});

test("8: closed and opened again, a channel has one loop: the new one waits for the old", async () => {
  const c = new TrainingChannel(); let running = 0, most = 0, release = () => {};
  const work = async () => { most = Math.max(most, ++running); await new Promise<void>(r => { release = r; }); running--; };
  const host = new ChannelHost({base: memory(), spool: tmpdir(), work, answers: async () => false, open: async () => false, record: () => {}, log: () => {}, idleMs: 5});
  const setting = {plugin: "p", owner: "7", chats: []}, on = {list: [setting], broken: []}, off = {list: [], broken: []};
  const step = () => new Promise(r => setTimeout(r, 20));
  try {
    host.connect(setting, c, c.me); await step();
    for (let i = 0; i < 3; i++) { host.keep(off); host.connect(setting, c, c.me); host.keep(on); await step(); }
    assert.equal(most, 1);
    for (let i = 0; i < 6; i++) { release(); await step(); }
    assert.equal(most, 1); assert.equal(running, 1);
  } finally { host.stop(); release(); await step(); }
});

test("9: the bridge starts anew in the middle: a ready answer goes, a message taken before is answered once", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  let away = true;
  c.answer = op => op === "send" && away ? {ok: false, code: "unavailable", reason: "away", retryAfter: 1} : undefined;
  try {
    await b.connect(c); await b.give(c, said("7", "7", "первое")); await until(() => b.turns.length === 1, "ход");
    await new Promise(r => setTimeout(r, 300));
    await b.reload(); away = false;
    await b.connect(c);
    await until(() => c.sent.length === 1, "готовый ответ после перезапуска", 10_000);
    await new Promise(r => setTimeout(r, 2500));
    assert.equal(b.turns.length, 1); assert.equal(c.sent.length, 1);
  } finally { await b.close(); }
});

test("11: deleted before it was handled — the agent never sees it; a file may be asked for again", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  c.files.set("f1", "строка");
  try {
    await b.connect(c);
    const gone = said("7", "7", "ошибся чатом") as Extract<ChannelEvent, {type: "message"}>;
    await b.give(c, gone, {type: "delete", place: gone.place, id: gone.id}, gone, said("7", "7", "верное", {attachments: [{kind: "file", ref: "f1", name: "a.txt", mime: "text/plain"}]}));
    await until(() => c.sent.length, "ответ");
    assert.doesNotMatch(JSON.stringify([b.turns, b.rows()]), /ошибся чатом/);
    // Asked for again long after: the same words of the file, and no copy left on the way.
    const row = JSON.parse(((await b.cli(b.turns[0].thread, "search-history", "--files")) as any).stdout).messages[0];
    for (let i = 0; i < 2; i++) {
      const got: any = await b.cli(b.turns[0].thread, "search-history", "--file", `7:${row.message}`);
      assert.equal(got.exitCode ?? 0, 0, JSON.stringify(got)); assert.equal(readFileSync(JSON.parse(got.stdout).path, "utf8"), "строка");
    }
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

test("5: a message put off is not lost when a later one of another chat has gone in", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42", "43"])]);
  try {
    await b.connect(c); await b.give(c, said("7", "43", "начни", mention(c))); await until(() => c.sent.length === 1, "разговор в 43");
    b.unspawned.on = true;
    await b.give(c, said("7", "42", "ВАЖНОЕ", mention(c)), said("7", "7", "ЛИЧНОЕ")); await new Promise(r => setTimeout(r, 200));
    await b.give(c, said("9", "43", "обычная реплика"), said("7", "43", "второе", mention(c))); await until(() => c.sent.length === 2, "43 идёт дальше");
    b.unspawned.on = false;
    const real = Date.now; Date.now = () => real() + 11 * 60_000;   // an unconfirmed thread is made again in ten minutes
    try { await until(() => /ВАЖНОЕ/.test(JSON.stringify(b.turns)) && /ЛИЧНОЕ/.test(JSON.stringify(b.turns)), "отложенное дошло", 15_000); } finally { Date.now = real; }
    assert.equal(b.turns.filter(t => /ВАЖНОЕ/.test(t.words)).length, 1); assert.equal(b.turns.length, 4);
  } finally { await b.close(); }
});

test("8: a failure of the storage while cleaning stops neither the channel nor its new connection", async () => {
  const c = new TrainingChannel(), base = memory(), log: string[] = []; let busy = true, passes = 0;
  const store: Store = {...base, list: p => { if (busy && /:seen:$/.test(p)) throw Error("SQLITE_BUSY"); return base.list(p); }};
  const host = new ChannelHost({base: store, spool: tmpdir(), work: async () => { passes++; }, answers: async () => true, open: async () => false, record: () => {}, log: l => log.push(l), idleMs: 5});
  const step = () => new Promise(r => setTimeout(r, 40));
  try {
    host.connect({plugin: "p", owner: "7", chats: [], strangers: false}, c, c.me); await step();
    let was = passes; await step(); assert.ok(passes > was, "цикл идёт"); assert.match(log.join(), /cleaning: SQLITE_BUSY/);
    host.connect({plugin: "p", owner: "7", chats: ["42"], strangers: false}, c, c.me); await step(); was = passes; await step(); assert.ok(passes > was, "и с новой настройкой");
  } finally { busy = false; host.stop(); }
});

test("3: a schedule of a closed chat or of a channel switched off does not start; the owner is told once; people's turns go on", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  const fire = (id: string, more: object = {}, parentThreadId: string | null = null) => b.hook({...makeMessageDispatchHookContext({thread: {id, parentThreadId, title: "Сводка"}} as any), originPluginId: "automations", ...more}) as Promise<any>;
  const real = Date.now;
  try {
    await b.connect(c); await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "ответ");
    const root = b.turns[0].thread;
    assert.notEqual((await fire(root))?.action, "reject", "в открытом чате расписание идёт");
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])}); await b.connect(c);
    assert.equal((await fire(root)).action, "reject"); assert.equal((await fire("thr_child", {}, root)).action, "reject"); assert.equal((await fire(root)).action, "reject");
    assert.equal((await fire(root, {originPluginId: null})).action, "proceed");
    await until(() => c.sent.some(s => s.chat === "7"), "владелец узнал"); assert.equal(c.sent.filter(s => /Расписание в разговоре «Сводка» не запущено/.test(s.text ?? "") && s.chat === "7").length, 2, "по разу на тред");
    await b.harness.behavior.setSettings({channels: ""}); await b.connect(c).catch(() => {});
    await until(async () => (await fire(root)).action === "wait", "канал отключён: сначала ждёт", 8000);
    b.broken.add("thr_who"); assert.equal((await fire("thr_y", {}, "thr_who")).action, "wait");
    Date.now = () => real() + 16 * 60_000; assert.equal((await fire(root)).action, "reject"); assert.equal((await fire("thr_y", {}, "thr_who")).action, "reject", "чей тред — неизвестно");
  } finally { Date.now = real; await b.close(); }
});

test("4: the owner's corrected number: conversations made with the wrong one answer the right owner", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"], "70")]);
  try {
    await b.connect(c); await b.give(c, said("70", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "разговор с чужим номером");
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c, ["42"])])}); await b.connect(c);
    await b.give(c, said("70", "42", "я больше не владелец", mention(c)), said("7", "42", "а я владелец", mention(c)));
    await until(() => c.sent.length === 2, "ответ владельцу"); await new Promise(r => setTimeout(r, 200));
    assert.equal(b.turns.length, 2); assert.match(b.turns[1].words, /а я владелец/); assert.equal(b.turns[1].thread, b.turns[0].thread);
  } finally { await b.close(); }
});

test("4: a mistake in one channel's entry is shown while another works, and goes with the entry", async () => {
  const c = new TrainingChannel(), other = new TrainingChannel("other", "Другой"), b = await bridge([c, other], [open(c), {plugin: "plugin-other", owner: 7}]);
  const shown = async () => JSON.stringify((await b.harness.behavior.callRpc("status", null) as any).channels);
  try {
    await b.connect(c); await assert.rejects(b.connect(other), /channel_setting_invalid/);
    await until(async () => /plugin-other: owner/.test(await shown()), "ошибка видна", 7000);
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c), open(other, [], "Иванов")])}); await assert.rejects(b.connect(other), /channel_setting_invalid/);
    assert.match(await shown(), /Иванов/);
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])}); await until(async () => !/Иванов|plugin-other/.test(await shown()), "ошибка ушла", 7000);
  } finally { await b.close(); }
});

test("7: a refusal is named a refusal: the answer is not sent again and nobody is asked whether it came", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]); let refusals = 0;
  c.answer = op => op === "send" && refusals < 2 ? (refusals++, {ok: false, code: "failed", reason: "the portal says no"}) : undefined;
  try {
    await b.connect(c); await b.give(c, said("7", "42", "вопрос", mention(c)));
    await until(() => c.sent.length === 1, "строка владельцу"); await new Promise(r => setTimeout(r, 2500));
    assert.deepEqual(c.sent.map(s => [s.chat, s.text]), [["7", "Не смог отправить ответ в «Стройка» для Человек 7: сообщение не принято. Сам ответ есть в треде этого разговора."]]);
    assert.equal(b.turns.length, 1);
  } finally { await b.close(); }
});

test("1: other plugins do not get a channel's person or chat as Telegram's", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    await b.connect(c); await b.give(c, said("7", "7", "привет")); await until(() => c.sent.length, "ответ");
    const who: any = await b.harness.behavior.callRpc("resolveThreadCaller", {threadId: b.turns[0].thread});
    assert.deepEqual([who.channel, who.telegramUserId, who.chatId, who.isOwner], ["training", null, 0, true]);
  } finally { await b.close(); }
});

test("11: a line deleted before its question was given goes out of the question and of the search", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.connect(c); await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "разговор");
    const root = b.turns[0].thread, gone = said("9", "42", "секрет, не туда") as Extract<ChannelEvent, {type: "message"}>;
    b.broken.add(root);   // BB does not answer about the thread: the question waits
    await b.give(c, said("9", "42", "первая"), gone, said("9", "42", "третья"), said("7", "42", "что решили?", mention(c)));
    await until(() => /что решили/.test(JSON.stringify(Object.entries(b.rows()).filter(([k]) => /group:in:/.test(k)))), "вопрос ждёт");
    assert.match(JSON.stringify(b.rows()), /секрет, не туда/);
    await b.give(c, {type: "delete", place: gone.place, id: gone.id}); assert.doesNotMatch(JSON.stringify(b.rows()), /секрет, не туда/);
    b.broken.delete(root); await until(() => b.turns.length === 2, "ход", 15_000);
    assert.match(b.turns[1].words + b.turns[1].hidden, /первая[^]*третья[^]*что решили/); assert.doesNotMatch(JSON.stringify(b.turns), /секрет/);
    assert.doesNotMatch(JSON.stringify(await b.cli(root, "search-history", "--query", "секрет")), /не туда/);
  } finally { await b.close(); }
});

for (const [chat, name, several] of [["42", "«Стройка»"], ["42", "«Стройка»", true], ["7", "личном чате"], ["7", "личном чате", true]] as const)
  test(`the thread of a channel's chat ${chat} is deleted${several ? ", several messages wait" : ""}: the owner hears it once, the next message begins a new conversation`, async () => {
    const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42", "43"])]), ask = (text: string, to: string = chat) => b.give(c, said("7", to, text, mention(c)));
    try {
      await b.connect(c); await ask("раз"); await until(() => b.turns.length === 1 && c.sent.length === 1, "разговор"); await ask("там", "43"); await until(() => b.turns.length === 2 && c.sent.length === 2, "другой чат");
      const old = b.turns[0].thread; b.lost.add(old);
      if (several) await b.give(c, said("7", chat, "два", mention(c)), said("7", chat, "ещё", mention(c)), said("7", chat, "и ещё", mention(c))); else await ask("два");
      await until(() => c.sent.length === 3, "строка владельцу", 15_000);
      assert.equal(c.sent[2].chat, "7"); assert.ok(c.sent[2].text.startsWith("Не могу ответить в " + name), c.sent[2].text); assert.match(c.sent[2].text, chat === "42" ? /Следующее обращение ко мне там начнёт новый разговор\.$/ : /Следующее сообщение там начнёт новый разговор\.$/);
      assert.match(c.sent[2].text, several ? /Без ответа осталось сообщений: 3\./ : /Сообщение от [^.]+ осталось без ответа\./);
      await until(() => !Object.keys(b.rows()).some(k => /group:policy:/.test(k) && JSON.stringify(b.rows()[k]).includes(old)), "привязка снята");
      await ask("три"); await until(() => b.turns.length === 3 && c.sent.length === 4, "новый разговор", 15_000);
      assert.notEqual(b.turns[2].thread, old); assert.match(b.turns[2].words, /три/); assert.equal(c.sent[3].chat, chat);
      await ask("там же", "43"); await until(() => c.sent.length === 5, "другой чат прежний", 15_000); assert.equal(b.turns[3].thread, b.turns[1].thread);
      assert.equal(b.telegram.length, 0, "в Telegram ничего");
    } finally { await b.close(); }
  });

for (const chat of ["42", "7"]) test(`two answers of chat ${chat} wait for the messenger when their thread is deleted: they do not wait for each other`, async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]), ask = (text: string) => b.give(c, said("7", chat, text, mention(c)));
  const ready = () => Object.entries(b.rows()).filter(([k, v]) => /group:in:/.test(k) && JSON.stringify(v).includes("ready")).length;
  try {
    await b.connect(c); await ask("раз"); await until(() => c.sent.length === 1, "разговор");
    c.answer = op => op === "send" ? {ok: false, code: "unavailable", reason: "away", retryAfter: 2} : undefined;
    await ask("два"); await until(() => ready() === 1, "первый ответ ждёт", 15_000); await ask("ещё"); await until(() => ready() === 2, "второй ответ ждёт", 15_000);
    b.lost.add(b.turns[0].thread); c.answer = () => undefined;
    await until(() => c.sent.length === 2, "строка владельцу", 15_000);
    assert.equal(c.sent[1].chat, "7"); assert.match(c.sent[1].text!, /^Не могу ответить.*Без ответа осталось сообщений: 2\./s);
    const turns = b.turns.length; await ask("три"); await until(() => c.sent.length === 3, "новый разговор", 15_000);
    assert.equal(b.turns.length, turns + 1); assert.notEqual(b.turns.at(-1)!.thread, b.turns[0].thread); assert.equal(ready(), 0);
  } finally { await b.close(); }
});

test("a chat closed while its message waited makes no conversation", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.connect(c); b.unspawned.on = true; await b.give(c, said("7", "42", "вопрос", mention(c))); await new Promise(r => setTimeout(r, 200));
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c)])}); await b.connect(c); b.unspawned.on = false;
    await until(() => !Object.keys(b.rows()).some(k => /inbox:/.test(k)), "очередь пуста", 15_000); assert.equal(b.spawned.length, 0);
  } finally { await b.close(); }
});

test("a channel's name stays with its plugin after a restart, until that plugin is out of the settings", async () => {
  const c = new TrainingChannel(), thief = new TrainingChannel("other"), b = await bridge([c, thief], [open(c), open(thief)]);
  const steal = () => b.harness.behavior.callRpc("channelConnect", {hello: {...thief.hello(), name: "training"}, self: {id: "77"}}, {experimental_caller: {kind: "plugin", pluginId: "plugin-other"}});
  try {
    await b.connect(c); await b.reload(); await assert.rejects(steal(), /channel_name_taken/); await b.connect(c);
    await b.harness.behavior.setSettings({channels: JSON.stringify([{plugin: "plugin-training"}, open(thief)])}); await assert.rejects(steal(), /channel_name_taken/, "запись владельца имени сломана");
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(thief)])}); await steal();
  } finally { await b.close(); }
});

test("a stranger gets one polite line a day, only when it is switched on; nothing they wrote is kept, programs get none", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  const from = (id: string, more: object = {}): ChannelEvent => ({type: "stranger", place: {chat: id, topic: NO_TOPIC, direct: true}, id: "m" + Math.random(), at: Date.now(), from: {id, ...more}});
  const real = Date.now, settle = () => new Promise(r => setTimeout(r, 60));
  try {
    await b.connect(c); await b.give(c, from("9")); await settle(); assert.equal(c.sent.length, 0, "выключено");
    await b.harness.behavior.setSettings({channels: JSON.stringify([{...open(c), strangers: true}])}); assert.equal((await b.connect(c) as any).strangers, true);
    await b.give(c, from("9"), from("9"), from("10", {bot: true}), from("7")); await settle(); await b.give(c, from("9")); await settle();
    assert.deepEqual(c.sent.map(s => [s.chat, s.text]), [["9", "Здравствуйте! Я пока отвечаю не всем. Доступ открывает мой куратор."]]);
    assert.equal(b.turns.length + b.spawned.length, 0);
    c.answer = () => ({ok: false, code: "unavailable", reason: "away"}); await b.give(c, from("11")); await settle(); c.answer = () => undefined;
    await b.give(c, from("11")); await settle(); assert.equal(c.sent.length, 2, "точно не ушло — ответит в следующий раз");
    Date.now = () => real() + 25 * 3600_000; await b.give(c, from("9")); await settle(); assert.equal(c.sent.length, 3, "на следующий день снова");
    Date.now = real; await b.give(c, {...from("12"), at: real() - 2 * 86400_000} as ChannelEvent); await settle(); assert.equal(c.sent.length, 3, "на давнее не отвечает");
  } finally { Date.now = real; await b.close(); }
});

test("7: of a set only the first file went: it is not sent again, neither by an answer nor by the agent's repeat", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])], t => t.words.includes("файлы") ? `Вот оба.\n\n[a.csv](${file("a.csv")})\n[b.csv](${file("b.csv")})` : "Готово.");
  // The folder of the task the bridge gave this conversation.
  const file = (name: string) => { const task = Object.keys(b.rows()).find(k => k.includes("group:origin:"))!.split("group:origin:")[1].slice(0, 8), dir = join(b.dir, "outputs", task);
    mkdirSync(dir, {recursive: true}); const p = join(dir, name); writeFileSync(p, name); return p; };
  try {
    await b.connect(c);
    let n = 0; c.answer = () => ++n === 2 ? {ok: false, code: "rate", reason: "wait"} : undefined;
    await b.give(c, said("7", "42", "пришли файлы", mention(c))); await until(() => c.sent.some(s => /Вот оба/.test(s.text ?? "")), "слова ответа");
    assert.deepEqual(c.sent.filter(s => s.file).map(s => s.file), ["a.csv", "b.csv"], JSON.stringify([c.sent, b.turns.map(t => t.words)]));
    n = 0; const before = c.sent.length;
    const r = await b.cli(b.turns[0].thread, "send", "--chat", "Стройка", "--file", file("c.csv"), "--file", file("d.csv"));
    assert.deepEqual(c.sent.slice(before).map(s => s.file), ["c.csv"], r.stderr);
    assert.match(r.stderr!, /ушло: файлы 1–1 из 2; не ушли файлы начиная с \S+d\.csv/); assert.doesNotMatch(r.stderr!.split("Повтори")[1], /c\.csv/);
  } finally { await b.close(); }
});
test("a press is answered by a turn even though its confirmation stands under the question", async () => {
  const c = new TrainingChannel("training", "Учебный", {...PLAIN, buttons: true}), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.connect(c); await b.give(c, said("7", "42", "спроси", mention(c))); await until(() => c.sent.length, "ответ");
    const r = await b.cli(b.turns[0].thread, "send", "--chat", "Стройка", "--text", "Цвет?", "--button", "Красный", "--button", "Зелёный"); assert.equal(r.exitCode, 0, r.stderr);
    const card = c.sent.find(s => s.buttons)!, data = Object.entries(b.rows()).find(([k]) => /:action:btn:/.test(k)); assert.ok(data, Object.keys(b.rows()).join("\n"));
    const token = /[a-f0-9-]{8,36}/.exec(data[0].split(":").at(-1)!)![0];
    await b.give(c, {type: "button", id: "press1", place: {chat: "42", topic: NO_TOPIC}, from: {id: "7", name: "Человек 7"}, messageId: card.id!, data: `ab:${token}:1`} as ChannelEvent);
    await until(() => b.turns.length === 2, "ход по нажатию"); assert.match(b.turns[1].words, /Зелёный/);
    await until(() => c.sent.filter(s => s.text === "Готово.").length === 2, "ответ на нажатие");
  } finally { await b.close(); }
});

test("11: deleted while the question is being prepared, or after an edit, or quoted by somebody: the agent does not see it", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  type Said = Extract<ChannelEvent, {type: "message"}>;
  const gone = (e: Said): ChannelEvent => ({type: "delete", place: e.place, id: e.id});
  try {
    await b.connect(c); await b.give(c, said("7", "42", "начни", mention(c))); await until(() => c.sent.length === 1, "разговор");
    const root = b.turns[0].thread;
    // BB answers slowly about the thread: the worker already holds the question when the deletion comes.
    b.slow.ms = 700; b.asked.length = 0;
    const wrong = said("7", "42", "ОШИБСЯ ЧАТОМ", mention(c)) as Said; await b.give(c, wrong); await until(() => b.asked.includes(root), "работник взялся"); await b.give(c, gone(wrong));
    const line = said("9", "42", "ЧУЖОЕ") as Said; await b.give(c, line); b.asked.length = 0;
    await b.give(c, said("7", "42", "что нового?", mention(c))); await until(() => b.asked.includes(root), "работник взялся"); await b.give(c, gone(line));
    await until(() => b.turns.length === 2, "ход", 15_000); b.slow.ms = 0; assert.match(b.turns[1].words, /что нового/);
    const old = said("9", "42", "ПАРОЛЬ старый") as Said; b.broken.add(root); await b.give(c, old, said("7", "42", "а теперь?", mention(c)));
    await until(() => /а теперь/.test(JSON.stringify(Object.entries(b.rows()).filter(([k]) => /group:in:/.test(k)))), "вопрос ждёт");
    await b.give(c, {type: "edit", place: old.place, id: old.id, at: Date.now() + 3000, from: old.from, text: "ПАРОЛЬ новый"} as ChannelEvent, said("9", "42", "вот", {replyTo: {id: old.id, from: "9", text: "ПАРОЛЬ старый"}}));
    await until(() => Object.keys(b.rows()).some(k => k.includes("reply:quote:-42:" + old.id)), "цитата"); await b.give(c, gone(old)); b.broken.delete(root);
    await until(() => b.turns.length === 3, "ход", 15_000);
    assert.doesNotMatch(JSON.stringify(b.turns), /ОШИБСЯ|ЧУЖОЕ|ПАРОЛЬ/); assert.doesNotMatch(JSON.stringify(b.rows()), /ОШИБСЯ|ЧУЖОЕ|ПАРОЛЬ/);
  } finally { await b.close(); }
});

test("what the agent asks by BB's own means is shown in the channel, to the right person, and never in Telegram", async () => {
  const c = new TrainingChannel("training", "Учебный", {...PLAIN, buttons: true}), b = await bridge([c], [open(c, ["42"])]);
  const press = (id: string, who: string, chat: string, card: {id?: string}, data: string) => b.give(c, {type: "button", id, place: {chat, topic: NO_TOPIC, ...(chat === who && {direct: true as const})},
    from: {id: who, name: "Человек " + who}, messageId: card.id!, data} as ChannelEvent);
  try {
    await b.connect(c);
    b.native.ask = {kind: "user_question", questions: [{id: "colour", prompt: "Какой цвет?", options: [{label: "Красный", value: "red"}, {label: "Синий", value: "blue"}], multiSelect: false, allowFreeText: true}]};
    await b.give(c, said("7", "42", "покрась", mention(c)));
    await until(() => c.sent.some(s => /Какой цвет/.test(s.text ?? "")), "вопрос в чате");
    const card = c.sent.find(s => /Какой цвет/.test(s.text ?? ""))!, ask = b.native.rows[0].id;
    assert.equal(card.chat, "42"); assert.deepEqual(card.buttons, ["Красный", "Синий"]);
    await press("p1", "9", "42", card, "na:0:" + ask); await new Promise(r => setTimeout(r, 300)); assert.deepEqual(b.native.told, [], "ответил посторонний");
    await press("p2", "7", "42", card, "na:1:" + ask);
    await until(() => c.sent.some(s => s.op === "send" && s.text === "Понял."), "ответ после вопроса");
    assert.deepEqual(b.native.told[0].resolution, {kind: "user_answer", answers: {colour: {selected: ["blue"]}}});

    b.native.ask = {kind: "approval", subject: {kind: "command", command: "rm отчёт.txt"}, availableDecisions: ["allow_once", "deny"]};
    await b.give(c, said("7", "42", "удали", mention(c)));
    await until(() => c.sent.some(s => /Нужно разрешение/.test(s.text ?? "")), "просьба о разрешении");
    const permit = c.sent.find(s => /Нужно разрешение/.test(s.text ?? ""))!;
    assert.equal(permit.chat, "7", "разрешение — только в личку владельца"); assert.match(permit.text!, /Откуда: «Стройка»/); assert.doesNotMatch(permit.text!, /t\.me|telegram/i);
    await until(() => c.sent.some(s => s.chat === "42" && /Жду решения владельца/.test(s.text ?? "")), "строка в чате");
    await press("p3", "7", "7", permit, "na:y:" + b.native.rows[1].id);
    await until(() => b.native.told.length === 2, "решение"); assert.equal(b.native.told[1].resolution.decision, "allow_once");
    await until(() => c.sent.filter(s => s.op === "send" && s.text === "Понял.").length === 2, "итог");
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

test("the owner's private chat in a channel is a conversation too: a question and a permission are shown there, and «1» in passing allows nothing", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]), shown = (re: RegExp) => c.sent.filter(s => s.op === "send" && re.test(s.text ?? ""));
  try {
    await b.connect(c);
    b.native.ask = {kind: "user_question", questions: [{id: "colour", prompt: "Какой цвет?", options: [{label: "Красный", value: "red"}, {label: "Синий", value: "blue"}], multiSelect: false, allowFreeText: true}]};
    await b.give(c, said("7", "7", "покрась")); await until(() => shown(/Какой цвет/).length, "вопрос в личке");
    assert.doesNotMatch(shown(/Какой цвет/)[0].text!, /Ответить может владелец/);
    await b.give(c, said("7", "7", "2")); await until(() => shown(/^Понял/).length === 1, "ответ после вопроса");
    assert.deepEqual(b.native.told[0].resolution.answers, {colour: {selected: ["blue"]}});
    b.native.ask = {kind: "approval", subject: {kind: "command", command: "rm отчёт.txt"}, availableDecisions: ["allow_once", "deny"]};
    await b.give(c, said("7", "7", "удали")); await until(() => shown(/Нужно разрешение/).length, "просьба о разрешении");
    await b.give(c, said("7", "7", "1")); await new Promise(r => setTimeout(r, 1500)); assert.equal(b.native.told.length, 1, "«1» без ответа на просьбу разрешила команду");
    await b.give(c, said("7", "7", "1", {replyTo: {id: shown(/Нужно разрешение/)[0].id!, from: c.me.id}} as any)); await until(() => b.native.told.length === 2, "решение");
    assert.equal(b.native.told[1].resolution.decision, "allow_once"); assert.equal(shown(/Нужно разрешение/).length, 1); assert.equal(shown(/Жду решения/).length, 0);
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

const linked = (c: TrainingChannel, people: object[], chats: string[] = []) => ({...open(c, chats), people});
const access = (b: any, ...ids: number[]) => b.put(`rights:${BOT}:access`, ids.map(id => ({id, name: "Человек " + id})));

test("people with access write in the channel by the written link only; taken away in Telegram, access is gone here at once", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}, {account: "23", person: 102}, {account: "31", person: 103}])]);
  try {
    access(b, 101, 102, 555);
    assert.deepEqual((await b.connect(c) as any).people, ["17", "23"], "103 has no access");
    await b.give(c, said("17", "17", "вопрос Миры"));
    await until(() => b.turns.length === 1, "ход связанного человека");
    await b.give(c, said("23", "23", "вопрос Льва"), said("7", "7", "вопрос владельца"));
    await until(() => b.turns.length === 3, "у каждого свой ход");
    assert.equal(new Set(b.turns.map(t => t.thread)).size, 3, "a conversation of its own for everybody");
    for (const [mine, others] of [["Миры", /вопрос (Льва|владельца)/], ["Льва", /вопрос (Миры|владельца)/], ["владельца", /вопрос (Миры|Льва)/]] as const) {
      const of = b.turns.filter(t => t.words.includes("вопрос " + mine)); assert.equal(of.length, 1);
      assert.doesNotMatch(JSON.stringify(of), others);
      if (mine === "владельца") continue;
      const found = await b.cli(of[0].thread, "search-history", "вопрос");
      assert.match(found.stdout, new RegExp("вопрос " + mine), JSON.stringify(found)); assert.doesNotMatch(found.stdout, others, "a private chat of another is not found");
      for (const chat of mine === "Миры" ? ["23", "7"] : ["17", "7"]) {
        const named = await b.cli(of[0].thread, "search-history", "вопрос", "--chat", chat);
        assert.doesNotMatch(JSON.stringify(named), others, "nor by its number");
      }
    }
    // Not linked, linked without access, a Telegram number that is no account here.
    const before = b.turns.length, sent = c.sent.length;
    await b.give(c, said("40", "40", "тёзка Человек 101"), said("31", "31", "без доступа"), said("101", "101", "номер телеграма"));
    access(b, 102);
    await b.give(c, said("17", "17", "после снятия"));
    await new Promise(r => setTimeout(r, 200));
    assert.equal(b.turns.length, before); assert.equal(c.sent.slice(sent).filter(s => s.op === "send" && s.chat !== "7" && s.chat !== "23").length, 0);
    assert.deepEqual((await b.connect(c) as any).people, ["23"]);
    access(b, 101, 102);
    await b.give(c, said("17", "17", "снова можно"));
    await until(() => b.turns.length === before + 1, "доступ вернули");
    assert.ok(!Object.keys(b.rows()).some(k => /^channel:.*:rights:\d+:access$/.test(k)), "the list is not copied");
    assert.deepEqual(b.telegram, []);
  } finally { await b.close(); }
});

test("a guest of another organization is an outsider though linked; an author without a card keeps the access", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}])]);
  try {
    access(b, 101); await b.connect(c);
    const word = (text: string, from: object) => ({...said("17", "17", text), from: {id: "17", ...from}}) as ChannelEvent;
    await b.give(c, word("без карточки", {external: true}));
    await until(() => b.turns.length === 1, "без карточки");
    await b.give(c, word("гость", {name: "Гость", external: true}), word("гость ещё раз", {external: true}));
    await new Promise(r => setTimeout(r, 200));
    assert.equal(b.turns.length, 1);
    assert.deepEqual((await b.connect(c) as any).people, ["17"], "the adapter still passes the words on, or the mark would stay for good");
    assert.match(JSON.stringify(await b.cli("thr_owner", "status", "--json")), /гостями: 17/);
    await b.give(c, word("теперь сотрудник", {name: "Мира"}));
    await until(() => b.turns.length === 2, "снова свой");
  } finally { await b.close(); }
});

test("a link written twice, the owner's or a wrong one links nobody and is shown; the rest work", async () => {
  const setting = (people: object[]) => linkedPeople({plugin: "p", owner: "7", chats: [], strangers: false, people} as any, true, OWNER);
  const {links, wrong} = setting([{account: "17", person: 101}, {account: "17", person: 102}, {account: "18", person: 103}, {account: "19", person: 103},
    {account: "7", person: 104}, {account: "20", person: OWNER}, {account: "x", person: 105}, {account: 21, person: 106}, {account: "22", person: "107"},
    {account: "24", person: 0}, {person: 108}, null, {account: "25", person: 109, name: "Мира"}]);
  assert.deepEqual([...links], [["21", 106], ["25", 109]]); assert.equal(wrong.length, 10);
  assert.equal(setting([{account: "17", person: 101}, {account: "17", person: "102"}]).links.size, 0, "a slip in one of two does not make the other right");
  assert.equal(setting([{account: "17", person: 101}, {account: "", person: "101"}]).links.size, 0);
  const many = setting(Array.from({length: 501}, (_, i) => ({account: String(1000 + i), person: 5000 + i}))); assert.equal(many.links.size, 500); assert.match(many.wrong[0], /больше 500/);
  for (const people of [{}, "17", null]) { const got = linkedPeople({plugin: "p", owner: "7", chats: [], strangers: false, people} as any, false); assert.deepEqual([got.links.size, got.wrong.length], [0, 1]); }
  assert.equal(linkedPeople({plugin: "p", owner: "7", chats: [], strangers: false, people: [{account: "чат42", person: 5}]}, false).links.size, 0, "accounts are numbers there");
  assert.equal(linkedPeople({plugin: "p", owner: "ann", chats: [], strangers: false, people: [{account: "boris", person: 5}]}, false).links.size, 1);
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}, {account: "18", person: 101}, {account: 5}, {account: "23", person: 102}])]);
  try {
    access(b, 101, 102);
    assert.deepEqual((await b.connect(c) as any).people, ["23"]);
    assert.match(JSON.stringify(await b.cli("thr_owner", "status", "--json")), /связь людей не действует: .*запись 3.*17.*18/);
    b.put("rights:install-kind", "assistant");
    assert.deepEqual((await b.connect(c) as any).people, [], "an assistant works in private for the owner alone");
    await b.give(c, said("23", "23", "личка помощнику")); await new Promise(r => setTimeout(r, 150)); assert.equal(b.turns.length, 0);
  } finally { await b.close(); }
});

test("in an open chat the working tools serve the linked with access, and nobody else", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}], ["42"])]);
  try {
    access(b, 101); await b.connect(c); b.native.ask = {kind: "user_question", questions: []} as any;
    await b.give(c, said("17", "42", "@агент посмотри", mention(c)));
    await until(() => b.turns.length === 1, "ход в чате");
    const thread = b.turns[0].thread;
    const check = () => b.cli(thread, "check-data-access");
    assert.deepEqual([(await check()).exitCode, JSON.parse((await check()).stdout).people], [0, [{id: 17, name: "Человек 101"}]]);
    access(b);
    assert.match((await check()).stderr, /^tools_asked_by_outsider/, "taken away while the turn runs");
    access(b, 101);
  } finally { await b.close(); }
});

test("a repeat BB sends in a channel's conversation: its people are read and kept in the channel's own part", async () => {
  for (const joined of [false, true]) {
    const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}, {account: "23", person: 102}], ["42"])]);
    try {
      access(b, 101, 102); await b.connect(c);
      // The conversation is made first; the turns of the test begin after it.
      await b.give(c, said("17", "42", "@агент привет", mention(c))); await until(() => c.sent.length, "первый ответ");
      const thread = b.turns[0].thread, part = `channel:${c.name}:`, kept = () => Object.keys(b.rows()).filter(k => k.includes("group:repeat-people:"));
      b.running.set(thread, ""); await b.give(c, said("17", "42", "@агент посмотри", mention(c))); await until(() => b.running.get(thread), "ход в чате");
      if (joined) { const n = b.turns.length; await b.give(c, said("23", "42", "@агент и мне", mention(c))); await until(() => b.turns.length > n, "второй вошёл"); }
      access(b, 101);   // the second one has no access any more
      const first = b.events.get(thread)!.findLast(e => e.type === "turn/started").seq, original = b.events.get(thread)!.find(e => e.type === "turn/input/accepted" && e.seq > first).data.clientRequestId;
      const again = async (id: string, of: string, turn: string, parentThreadId: string | null = null) => {
        const row = {id: "q" + turn, content: [], payload: {kind: "retry", retryOfTurnRequestId: of}};
        assert.equal((await b.hook({...makeMessageDispatchHookContext({thread: {id, parentThreadId, environmentId: "env"} as any}), queuedMessages: [row]})).action, "proceed");
        b.event(id, "client/turn/requested", {requestId: "req-" + turn, originPluginId: "telegram-projects", initiator: "agent", input: [], retryOfRequestId: of}, turn);
        b.event(id, "turn/started", {}, turn); b.event(id, "turn/input/accepted", {clientRequestId: "req-" + turn}, turn);
      };
      b.event(thread, "turn/completed", {status: "failed"}, b.running.get(thread)!); b.active.delete(thread);
      await again(thread, original, "again");
      assert.equal(kept().length, 1); assert.ok(kept()[0].startsWith(part), kept()[0]);
      assert.deepEqual([b.rows()[kept()[0]].people.length, b.rows()[kept()[0]].unknown], [joined ? 2 : 1, undefined]);
      const check = async (id: string) => { const r = await b.cli(id, "check-data-access"); return r.exitCode ? /^tools_[a-z_]+/.exec(r.stderr!)?.[0] : "open"; };
      assert.equal(await check(thread), joined ? "tools_asked_by_outsider" : "open");
      // Its subthread, whose own first turn failed too.
      b.parents.set("thr_sub", thread);
      b.event("thr_sub", "client/turn/requested", {requestId: "req-sub", initiator: "agent", senderThreadId: thread, input: [{type: "text", text: "посчитай"}]}, "sub");
      b.event("thr_sub", "turn/started", {}, "sub"); b.event("thr_sub", "turn/input/accepted", {clientRequestId: "req-sub"}, "sub"); b.event("thr_sub", "turn/completed", {status: "failed"}, "sub");
      await again("thr_sub", "req-sub", "sub-again", thread);
      assert.equal(kept().length, 2); assert.ok(kept().every(k => k.startsWith(part)));
      assert.equal(await check("thr_sub"), joined ? "tools_asked_by_outsider" : "open");
      // A thread that is nobody's conversation writes nothing.
      b.event("thr_mine", "client/turn/requested", {requestId: "req-mine", initiator: "user", input: []}, "mine"); await again("thr_mine", "req-mine", "mine-again");
      assert.equal(kept().length, 2);
    } finally { await b.close(); }
  }
});
