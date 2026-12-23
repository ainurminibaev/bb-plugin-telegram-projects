// С138: another messenger over the same common part. The whole plugin runs here; the channel is the training one, connected
// the way any other would be — by a setting and two calls, without a word about it in the bridge.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, realpathSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFakePluginHost, makeMessageDispatchHookContext} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {ChannelHost} from "../channels/host";
import {conversationFolderName} from "../conversation-folder";
import type {Store} from "../model";
import {PLAIN, TrainingChannel, said} from "./training-channel";
import {NO_TOPIC, type ChannelEvent} from "../channels/channel";

const OWNER = 7, BOT = 5;
function memory(rows = new Map<string, string>()): Store {
  return {get: k => rows.has(k) ? JSON.parse(rows.get(k)!) : undefined, put: (k, v) => { rows.set(k, JSON.stringify(v)); }, del: k => { rows.delete(k); },
    list: p => [...rows.keys()].filter(k => k.startsWith(p)).sort().map(key => ({key, value: JSON.parse(rows.get(key)!)})), atomic: fn => fn()} as Store;
}
const until = async (ready: () => unknown, what: string, ms = 2500) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (await ready()) return;
  assert.fail("не дождались: " + what + "\n" + trouble());
};
let trouble = () => "";
type Turn = {thread: string; words: string; hidden: string; files: string[]};
/** The bridge installed with Telegram's owner 7 and agent 5, a scripted agent behind BB, and channels by the setting. */
async function bridge(channels: TrainingChannel[], setting: object[], agent: (t: Turn) => string = () => "Готово.") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "channels-")));
  const events = new Map<string, any[]>(), turns: Turn[] = [], spawned: any[] = [], telegram: {method: string; body: any}[] = [];
  const parents = new Map<string, string>(), broken = new Set<string>(), asked: string[] = [];
  let seq = 0, made = 0;
  const event = (thread: string, type: string, data: any, turn: string) =>
    events.set(thread, [...(events.get(thread) ?? []), {type, data, seq: ++seq, createdAt: Date.now(), scope: {kind: "turn", turnId: turn}}]);
  const sdk = {
    threads: {
      get: async ({threadId}: any) => (asked.push(threadId), broken.has(threadId)) ? Promise.reject(Error("no answer")) : ({id: threadId, title: threadId, projectId: "proj_owner", visibility: "visible", environmentId: "env", providerId: "codex", status: "idle",
        parentThreadId: parents.get(threadId) ?? null}),
      spawn: async (q: any) => { spawned.push(q); return {id: "thr_new" + ++made, projectId: q.projectId}; },
      events: {list: async (q: any) => {
        let rows = (events.get(q.threadId) ?? []).filter(e => (q.afterSeq === undefined || e.seq > Number(q.afterSeq)) && (q.beforeSeq === undefined || e.seq < Number(q.beforeSeq)) && (!q.types || q.types.includes(e.type)));
        if (q.order === "desc") rows = [...rows].reverse();
        return rows.slice(0, Number(q.limit ?? 100));
      }},
      send: async (q: any) => {
        const text = (v: string) => q.input.filter((b: any) => b.type === "text" && (b.visibility === "agent-only" ? "agent" : "all") === v).map((b: any) => b.text).join("\n");
        const turn: Turn = {thread: q.threadId, words: text("all"), hidden: text("agent"), files: q.input.filter((b: any) => b.type !== "text").map((b: any) => JSON.stringify(b))};
        turns.push(turn);
        const n = ++seq;
        event(q.threadId, "client/turn/requested", {requestId: "req" + n, originPluginId: "telegram-projects", initiator: "agent", input: q.input}, "turn" + n);
        event(q.threadId, "turn/input/accepted", {clientRequestId: "req" + n}, "turn" + n);
        event(q.threadId, "item/completed", {item: {type: "agentMessage", text: agent(turn)}}, "turn" + n);
        event(q.threadId, "turn/completed", {status: "completed"}, "turn" + n);
        return {};
      },
    },
    environments: {get: async () => ({id: "env", path: dir, hostId: "host_files"})},
    projects: {get: async () => ({id: "proj_owner", sources: []}), list: async () => []},
    plugins: {callRpc: async (q: any) => {
      const channel = channels.find(c => "plugin-" + c.name === q.pluginId);
      if (!channel || q.method !== "channelCall") throw Error("no such call");
      return q.outputSchema.parse(await channel.serve(q.input));
    }},
  };
  let {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {enabled: true, chatEnabled: true, botToken: "123:fake-token",
    telegramInboxRoot: dir, telegramFileHostId: "host_files", channels: setting.length ? JSON.stringify(setting) : ""}, sdk: sdk as any});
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
  let service = harness.behavior.runService("channels");
  return {turns, spawned, telegram, rows, put, get harness() { return harness; }, hook: async (ctx: unknown) => (harness.inspection as any).registrations.hooks["message.dispatch"](ctx), dir, parents, broken, asked,
    async reload() { service.controller.abort(); await service.done; ({bb, harness} = await harness.lifecycle.reload(plugin as any) as any); service = harness.behavior.runService("channels"); },
    connect: (c: TrainingChannel) => harness.behavior.callRpc("channelConnect", {hello: c.hello(), self: {id: c.me.id, name: c.me.name}}, as(c)),
    give: (c: TrainingChannel, ...e: ChannelEvent[]) => harness.behavior.callRpc("channelEvents", {name: c.name, events: e}, as(c)),
    cli: (thread: string, ...argv: string[]) => harness.behavior.runCli(argv, {threadId: thread, projectId: "proj_owner"} as any),
    async close() { service.controller.abort(); await harness.lifecycle.dispose(); await service.done; globalThis.fetch = before; rmSync(dir, {recursive: true, force: true}); }};
}
const open = (c: TrainingChannel, chats: string[] = [], owner = "7") => ({plugin: "plugin-" + c.name, owner, chats});
const mention = (c: TrainingChannel) => ({mentions: [c.me.id]});

test("the owner writes in a new channel: a conversation, an answer, and not a word about Telegram", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)], () => "Осталось **три дня**.");
  try {
    assert.deepEqual(await b.connect(c), {owner: "7", chats: []});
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

test("an assistant's installation without folders of conversations makes no thread and does not hold the rest", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    b.put("rights:install-kind", "assistant");
    await b.connect(c);
    await b.give(c, said("7", "7", "привет"));
    await until(() => /channel_needs_conversation_folders/.test(JSON.stringify(b.harness.inspection.logEntries)), "причина в журнале");
    assert.equal(b.spawned.length, 0); assert.equal(b.turns.length, 0);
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
    assert.deepEqual(b.asked, []);
    assert.equal((await dispatch("thr_x", "thr_lost") as any).action, "wait");
  } finally { await b.close(); }
});

test("2: conversations with equal numbers in two channels live in different folders", () => {
  assert.equal(conversationFolderName("person", 42), "person-42");
  assert.equal(new Set([conversationFolderName("person", 42), conversationFolderName("person", 42, "training"), conversationFolderName("person", 42, "other"), conversationFolderName("group", 42, "training")]).size, 4);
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
    assert.match(await shown(), /Иванов/);
    await b.harness.behavior.setSettings({channels: JSON.stringify([open(c), open(other)])}); await b.connect(c);
    assert.doesNotMatch(await shown(), /Иванов|настройка каналов/); await both("после");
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
    assert.deepEqual(host.list()[0].aside.map(a => a.reason), ["не разобрать"]); assert.match(log.join(), /put aside: не разобрать/);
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
    for (let i = 0; i < 2; i++) { const got = JSON.stringify(await b.cli(b.turns[0].thread, "search-history", "--files")); assert.match(got, /a\.txt/); }
  } finally { await b.close(); }
});
