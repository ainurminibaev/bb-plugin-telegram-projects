// С138: the Bitrix24 adapter against a portal in memory. What it gives the bridge is checked by the bridge's own schema.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../channel-bitrix/server";
import {BitrixChannel, type Kept} from "../channel-bitrix/bitrix";
import {fromBb, toBb} from "../channel-bitrix/bbcode";
import {Portal} from "../channel-bitrix/portal";
import {channelEvent, channelHello} from "../channels/remote";
import type {ChannelEvent, Place} from "../channels/channel";
import {FakePortal, WEBHOOK} from "./fake-portal";

const dir = mkdtempSync(join(tmpdir(), "bitrix-"));
test.after(() => rmSync(dir, {recursive: true, force: true}));
const OWNER: Place = {chat: "7", topic: "0", direct: true}, GROUP: Place = {chat: "chat42", topic: "0"};
function kept(rows = new Map<string, unknown>()): Kept {
  return {get: async k => rows.get(k) as any, set: async (k, v) => { rows.set(k, structuredClone(v)); }, delete: async k => { rows.delete(k); }, list: async (p = "") => [...rows.keys()].filter(k => k.startsWith(p))};
}
function setup(chats = ["chat42"], rows = new Map<string, unknown>()) {
  const portal = new FakePortal(); portal.subscribed = true;
  const channel = new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0}), kept(rows));
  const take = async () => { const got: ChannelEvent[] = []; await channel.take({owner: "7", chats}, async e => { got.push(...e.map(x => channelEvent.parse(x))); }); return got; };
  return {portal, channel, take, rows};
}

test("a private message, a mention in a chat and an answer to the agent come with their place and author", async () => {
  const {portal, take} = setup();
  portal.say(100, 7, "сколько [B]осталось[/B]?");
  const asked = portal.say(42, 9, "[USER=50]Агент[/USER], привет");
  const own = portal.say(42, 50, "три дня");
  portal.say(42, 11, "а точнее?", {REPLY_ID: String(own)});
  const [direct, mention, answer, ...rest] = await take() as Extract<ChannelEvent, {type: "message"}>[];
  assert.deepEqual([direct.place, direct.text, direct.from], [OWNER, "сколько осталось?", {id: "7", name: "Хозяин"}]);
  assert.deepEqual([mention.place, mention.title, mention.id, mention.mentions, mention.text], [GROUP, "Стройка", String(asked), ["50"], "@Агент, привет"]);
  assert.deepEqual(answer.replyTo, {id: String(own), from: "50", text: "три дня"});
  assert.equal(answer.from.external, true, "гость другой организации отмечен");
  assert.equal(rest.length, 0, "свои сообщения агента не возвращаются");
});

test("other chats of the agent's account are dropped: not given, not kept, their files not asked for", async () => {
  const {portal, take, rows} = setup();
  portal.files["1"] = {name: "зарплаты.xlsx", body: "x"};
  portal.say(101, 9, "личное не владельца"); portal.say(43, 9, "[USER=50]Агент[/USER] чужой чат", {FILE_ID: ["1"]});
  assert.deepEqual(await take(), []);
  assert.doesNotMatch(JSON.stringify([...rows]), /личное|чужой/);
  assert.deepEqual(portal.calls.filter(c => /messages|File/.test(c.method)), []);
  await take(); assert.equal(portal.queue.length, 0, "из очереди они убраны");
});

test("events are confirmed only after the bridge took them", async () => {
  const {portal, channel, take} = setup();
  portal.say(100, 7, "важное");
  await assert.rejects(channel.take({owner: "7", chats: []}, async () => { throw Error("channel_not_connected"); }));
  assert.equal(portal.queue.length, 1);
  assert.equal((await take()).length, 1);
  assert.equal((await take()).length, 0);
});

test("an edit, a deletion and the agent's own coming into a chat", async () => {
  const {portal, take} = setup(["chat44"]);
  portal.say(44, 7, "[USER=50]Агент[/USER], посмотри");
  assert.deepEqual(await take(), [], "в задаче, где агент не участник, портал молчит");
  portal.join(44, 50);
  const id = portal.say(44, 7, "смета готова?"); portal.change(id, "смета готова? срочно"); portal.erase(id);
  assert.deepEqual((await take()).map(e => [e.type, e.place.chat, e.type === "member" ? e.person.id : e.id]), [["member", "chat44", "50"], ["message", "chat44", String(id)], ["edit", "chat44", String(id)], ["delete", "chat44", String(id)]]);
});

test("a press of a button is tied to its question by the code, for the one who pressed and in that chat only", async () => {
  const {portal, channel, take, rows} = setup(["chat42", "chat43"]);
  const sent = await channel.send({place: GROUP, body: {text: "Отправить смету?"}, buttons: [[{text: "Да", data: "ask:1:yes"}, {text: "Нет", data: "ask:1:no"}]]});
  assert.ok(sent.ok);
  await take(); portal.press(Number(sent.id), "Нет", 9);
  const again = new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0}), kept(rows)), got: ChannelEvent[] = [];
  const code = portal.messages.at(-1)!.text;
  portal.say(43, 9, code); portal.say(42, 9, "Да · 0000");
  await again.take({owner: "7", chats: ["chat42", "chat43"]}, async e => { got.push(...e); });   // after a restart of the adapter
  assert.deepEqual(got.map(e => e.type), ["button", "message", "message"]);
  const press = got[0] as Extract<ChannelEvent, {type: "button"}>;
  assert.deepEqual([press.messageId, press.data, press.from.id], [sent.id, "ask:1:no", "9"]);
  assert.ok((await channel.edit({place: GROUP, id: sent.id, body: {text: "Принято"}, buttons: []})).ok);
  assert.equal(portal.messages.find(m => String(m.id) === sent.id)!.params.KEYBOARD, undefined);
});

test("files both ways, a voice note is a voice note, one over the limit is refused", async () => {
  const {portal, channel, take} = setup();
  portal.files["1"] = {name: "отчёт.txt", body: "строка"}; portal.files["2"] = {name: "voice.mp3", body: "звук", extra: {isVoiceNote: true}};
  portal.say(100, 7, "", {FILE_ID: ["1", "2"]});
  const [m] = await take() as Extract<ChannelEvent, {type: "message"}>[];
  assert.deepEqual(m.attachments!.map(a => [a.kind, a.name]), [["file", "отчёт.txt"], ["voice", "voice.mp3"]]);
  const got = await channel.fetch({ref: m.attachments![0].ref, name: "../отчёт.txt", dir, maxBytes: 100});
  assert.ok("path" in got && got.path.startsWith(dir) && readFileSync(got.path, "utf8") === "строка");
  assert.deepEqual(await channel.fetch({ref: m.attachments![0].ref, name: "x", dir, maxBytes: 3}), {refused: "too_large"});
  assert.deepEqual(await channel.fetch({ref: "7:555", name: "x", dir, maxBytes: 3}), {refused: "missing"});
  writeFileSync(join(dir, "out.txt"), "ответ");
  assert.ok((await channel.send({place: OWNER, body: {text: "держи"}, file: {path: join(dir, "out.txt"), name: "итог.txt", image: false}})).ok);
  assert.deepEqual([portal.messages.at(-1)!.text, portal.files[portal.messages.at(-1)!.params.FILE_ID[0]].body], ["держи", "ответ"]);
});

test("the outcome of a send is honest: not sent, unknown or refused with a reason", async () => {
  const {portal, channel} = setup(), send = () => channel.send({place: OWNER, body: {text: "привет"}}) as Promise<any>;
  portal.trouble["im.message.add"] = {line: "refused"}; assert.equal((await send()).code, "unavailable");
  portal.trouble["im.message.add"] = {line: "lost"}; assert.equal((await send()).unknown, true);
  assert.equal(portal.messages.length, 1, "после обрыва отправка сама не повторяется");
  portal.trouble["im.message.add"] = {error: "QUERY_LIMIT_EXCEEDED"}; assert.deepEqual([(await send()).code, (await send()).ok], ["rate", true]);
  portal.trouble["im.message.add"] = {error: "ACCESS_ERROR"}; assert.equal((await send()).code, "rights");
  assert.equal((await channel.edit({place: GROUP, id: "1", body: {text: "x"}}) as any).code, "missing");
  assert.equal((await channel.react({place: GROUP, id: "1", emoji: "😢"}) as any).code, "unsupported");
  const unset = new BitrixChannel(new Portal({webhook: async () => "", fetch: portal.fetch}), kept());
  assert.equal((await unset.send({place: OWNER, body: {text: "привет"}}) as any).code, "unavailable");
});

test("marks go both ways, a member is told from a stranger", async () => {
  assert.equal(toBb("<b>Итог</b>: 5 &lt; 6, <a href=\"https://example.org/?a=1&amp;b=2\">план</a>\n<blockquote>раз\nдва</blockquote>"),
    "[B]Итог[/B]: 5 < 6, [URL=https://example.org/?a=1&b=2]план[/URL]\n\n>>раз\n>>два");
  assert.deepEqual(fromBb("[USER=9 REPLACE]Мира[/USER] и [URL=https://example.org]сайт[/URL], массив a[0]"), {text: "@Мира и сайт (https://example.org), массив a[0]", mentions: ["9"]});
  const {channel} = setup();
  assert.deepEqual(await Promise.all(["9", "77"].map(id => channel.member({place: GROUP, person: id}))), [true, false]);
});

test("the plugin collects nothing until it is switched on and let in, says it is off, and never shows the webhook", async () => {
  const portal = new FakePortal(), events: ChannelEvent[] = [];
  let allowed = false, connects = 0;
  const {bb, harness} = createFakePluginHost({pluginId: "bitrix", settings: {webhook: WEBHOOK}, sdk: {plugins: {callRpc: async (q: any) => {
    assert.equal(q.pluginId, "telegram-projects");
    if (!allowed) throw Error("channel_not_allowed");
    if (q.method === "channelConnect") { connects++; channelHello.parse(q.input.hello); return {owner: "7", chats: []}; }
    events.push(...q.input.events.map((e: unknown) => channelEvent.parse(e))); return {taken: true};
  }}} as any});
  await plugin(bb, {fetch: portal.fetch, idleMs: 5, gapMs: 0});
  const service = harness.behavior.runService("bitrix"), until = async (ready: () => boolean, what: string) => { for (let i = 0; i < 300; i++) { if (ready()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail(what); };
  try {
    await new Promise(r => setTimeout(r, 60)); assert.equal(portal.calls.length, 0, "выключенный не обращается к порталу");
    await harness.behavior.setSettings({receive: true});
    await until(() => /channel_not_allowed/.test(JSON.stringify(harness.inspection.logEntries)), "причина в журнале"); assert.equal(portal.subscribed, false);
    allowed = true; await until(() => portal.subscribed, "подписка");
    portal.say(100, 7, "привет"); await until(() => events.length === 1, "событие у моста");
    portal.trouble["im.v2.Event.get"] = {error: "INTERNAL_SERVER_ERROR"}; portal.say(100, 7, "после сбоя"); await until(() => events.length === 2, "событие после сбоя"); assert.ok(connects >= 2);
    const call = (by: object) => harness.behavior.callRpc("channelCall", {op: "self", input: {}}, {experimental_caller: by as any});
    await assert.rejects(call({kind: "client"}), /channel_caller_not_allowed/); await assert.rejects(call({kind: "plugin", pluginId: "other"}), /channel_caller_not_allowed/);
    assert.deepEqual(await call({kind: "plugin", pluginId: "telegram-projects"}), {id: "50", name: "Агент"});
    await harness.behavior.setSettings({receive: false}); await until(() => !portal.subscribed, "накопление выключено");
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /secretkey|привет/);
  } finally { service.controller.abort(); await service.done; await harness.lifecycle.dispose(); }
});
