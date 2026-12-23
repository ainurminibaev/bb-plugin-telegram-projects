// С138: another messenger over the same common part. The whole plugin runs here; the channel is the training one, connected
// the way any other would be — by a setting and two calls, without a word about it in the bridge.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, realpathSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {PLAIN, TrainingChannel, said} from "./training-channel";
import {NO_TOPIC, type ChannelEvent} from "../channels/channel";

const OWNER = 7, BOT = 5;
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
  const parents = new Map<string, string>();
  let seq = 0, made = 0;
  const event = (thread: string, type: string, data: any, turn: string) =>
    events.set(thread, [...(events.get(thread) ?? []), {type, data, seq: ++seq, createdAt: Date.now(), scope: {kind: "turn", turnId: turn}}]);
  const sdk = {
    threads: {
      get: async ({threadId}: any) => ({id: threadId, title: threadId, projectId: "proj_owner", visibility: "visible", environmentId: "env", providerId: "codex", status: "idle",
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
  const {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {enabled: true, chatEnabled: true, botToken: "123:fake-token",
    telegramInboxRoot: dir, telegramFileHostId: "host_files", channels: setting.length ? JSON.stringify(setting) : ""}, sdk: sdk as any});
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    telegram.push({method: String(url).split("/").at(-1)!, body: JSON.parse(String(init?.body ?? "{}"))});
    return Response.json({ok: true, result: {message_id: telegram.length, chat: {id: 1}}});
  };
  await plugin(bb);
  const db = bb.storage.database();
  const put = (key: string, value: unknown) => db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  const rows = () => Object.fromEntries((db.prepare("SELECT key,value FROM state").all() as {key: string; value: string}[]).map(r => [r.key, JSON.parse(r.value)]));
  put("owner:id", OWNER); put("bot:id", BOT); put("bot:username", "sample_bot"); put("rights:install-kind", "employee"); put("chat:binding:0", {projectId: "proj_owner", threadId: "thr_owner"});
  trouble = () => JSON.stringify([Object.entries(harness.inspection).filter(([k]) => /log/i.test(k)), Object.keys(rows()).filter(k => k.startsWith("channel:")), turns, spawned.length], null, 1).slice(0, 3000);
  const as = (c: TrainingChannel) => ({experimental_caller: {kind: "plugin" as const, pluginId: "plugin-" + c.name}});
  const service = harness.behavior.runService("channels");
  return {turns, spawned, telegram, rows, put, harness, dir, parents,
    connect: (c: TrainingChannel) => harness.behavior.callRpc("channelConnect", {hello: c.hello(), self: {id: c.me.id, name: c.me.name}}, as(c)),
    give: (c: TrainingChannel, ...e: ChannelEvent[]) => harness.behavior.callRpc("channelEvents", {name: c.name, events: e}, as(c)),
    cli: (thread: string, ...argv: string[]) => harness.behavior.runCli(argv, {threadId: thread, projectId: "proj_owner"} as any),
    async close() { service.controller.abort(); await harness.lifecycle.dispose(); await service.done; globalThis.fetch = before; rmSync(dir, {recursive: true, force: true}); }};
}
const open = (c: TrainingChannel, chats: string[] = [], owner = "7") => ({plugin: "plugin-" + c.name, owner, chats, command: "bb " + c.name});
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
    const shown = JSON.stringify([b.spawned.map(q => [q.title, q.input]), b.turns]).replaceAll(/bb-telegram-(reply-route|child-result)/g, "");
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
    await b.harness.behavior.setSettings({channels: "не разобрать"});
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
