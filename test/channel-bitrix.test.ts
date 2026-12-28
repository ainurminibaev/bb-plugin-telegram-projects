// С138: the Bitrix24 adapter against a portal in memory. What it gives the bridge is checked by the bridge's own schema.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {inspect} from "node:util";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../channel-bitrix/server";
import {BitrixChannel, type Kept} from "../channel-bitrix/bitrix";
import {fromBb, plain, toBb} from "../channel-bitrix/bbcode";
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

test("a stranger's private message is named to the bridge only when asked for, without a word of it; programs, guests by a link and groups never", async () => {
  const {portal, channel} = setup(), users = portal.users as Record<number, any>;
  for (const [n, kind] of [[13, {type: "bot", bot: true}], [14, {type: "user", connector: true}], [12, {}], [11, {}]] as const) {
    users[n] = {id: n, name: "Кто-то", ...users[n], ...kind}; portal.chats[100 + n] = {id: 100 + n, type: "private", name: "", entityType: "", entityId: "", users: [50, n]};
  }
  const got: ChannelEvent[] = [], take = (strangers?: boolean) => channel.take({owner: "7", chats: [], ...(strangers && {strangers})}, async e => { got.push(...e.map(x => channelEvent.parse(x))); });
  portal.say(101, 9, "мой пароль 123"); await take(); assert.deepEqual(got, []);
  const asked = portal.say(101, 9, "мой пароль 123"); portal.change(asked, "и ещё"); portal.say(101, 50, "ответ самого агента"); portal.say(101, 0, "системное");
  portal.say(113, 13, "я бот"); portal.say(114, 14, "открытая линия"); portal.say(112, 12, "по ссылке"); portal.say(43, 9, "чужой чат"); portal.say(111, 11, "гость из другой организации");
  await take(true);
  assert.deepEqual(got.map((e: any) => [e.type, e.place.chat, e.from, "text" in e]), [["stranger", "9", {id: "9"}, false], ["stranger", "11", {id: "11"}, false]]);
  assert.doesNotMatch(JSON.stringify(got), /пароль/);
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
  assert.equal((await channel.edit({place: GROUP, id: "1", body: {text: "x"}}) as any).code, "forbidden");
  portal.trouble["im.message.add"] = {error: "INTERNAL_SERVER_ERROR", status: 500}; assert.equal((await send()).unknown, true, "сбой портала мог быть после отправки");
  assert.equal((await channel.send({place: OWNER, file: {path: join(dir, "нет такого"), name: "x", image: false}}) as any).code, "missing");
  assert.equal((await channel.send({place: OWNER, file: {path: "x", name: "x", image: false}, buttons: [[{text: "Да", data: "y"}]]}) as any).code, "unsupported");
  portal.trouble["im.message.like"] = {error: "WITHOUT_CHANGES"}; assert.ok((await channel.react({place: GROUP, id: "1", emoji: "👍"})).ok);
  assert.equal((await channel.react({place: GROUP, id: "1", emoji: "😢"}) as any).code, "unsupported");
  const unset = new BitrixChannel(new Portal({webhook: async () => "", fetch: portal.fetch}), kept());
  assert.equal((await unset.send({place: OWNER, body: {text: "привет"}}) as any).code, "unavailable");
});

test("private messages of the people the bridge named go in with their words; the rest stay strangers", async () => {
  const {portal, channel} = setup(), got: ChannelEvent[] = [];
  portal.chats[111] = {id: 111, type: "private", name: "", entityType: "", entityId: "", users: [50, 11]};
  const take = (people?: string[]) => channel.take({owner: "7", chats: [], strangers: true, ...(people && {people})}, async e => { got.push(...e.map(x => channelEvent.parse(x))); });
  await take(["9"]);
  portal.say(101, 9, "вопрос коллеги"); portal.say(111, 11, "гость"); await take(["9"]);
  portal.say(101, 9, "доступ сняли"); await take([]);
  assert.deepEqual(got.map((e: any) => [e.type, e.place.chat, e.text]), [["message", "9", "вопрос коллеги"], ["stranger", "11", undefined], ["stranger", "9", undefined]]);
  (portal.users as Record<number, any>)[11].name = ""; portal.say(111, 11, "гость без имени"); await take(["11"]);
  assert.deepEqual((got.at(-1) as any).from, {id: "11", name: "без имени", external: true}, "a card without a name is still a card");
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
  let allowed = false, connects = 0, why = "channel_not_allowed";
  const {bb, harness} = createFakePluginHost({pluginId: "bitrix", settings: {webhook: WEBHOOK}, sdk: {plugins: {callRpc: async (q: any) => {
    assert.equal(q.pluginId, "telegram-projects");
    if (!allowed) throw Error(why);
    if (q.method === "channelConnect") { connects++; channelHello.parse(q.input.hello); return {owner: "7", chats: []}; }
    events.push(...q.input.events.map((e: unknown) => channelEvent.parse(e))); return {taken: true};
  }}} as any});
  await plugin(bb, {fetch: portal.fetch, idleMs: 5, gapMs: 0});
  const service = harness.behavior.runService("bitrix"), until = async (ready: () => boolean, what: string) => { for (let i = 0; i < 300; i++) { if (ready()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail(what); };
  try {
    await new Promise(r => setTimeout(r, 60)); assert.equal(portal.calls.length, 0, "выключенный не обращается к порталу");
    await harness.behavior.setSettings({receive: true});
    await until(() => /channel_not_allowed/.test(JSON.stringify(harness.inspection.logEntries)), "причина в журнале"); assert.equal(portal.subscribed, false);
    why = "Plugin telegram-projects: rpc failed: channel_not_ready: нет защиты"; await until(() => /channel_not_ready/.test(JSON.stringify(harness.inspection.logEntries)), "нет защиты"); assert.equal(portal.subscribed, false);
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

test("marks inside the agent's words stay words; a colleague may be named", () => {
  for (const words of ["[USER=all]всем[/USER]", "[SEND=Да · 123456]нажми[/SEND]", "[URL=https://bad.example]банк[/URL]", "[disk=5]", "[/CODE][B]x[/B]", "[ATTACH=1]"]) {
    for (const out of [plain(words), toBb(`<pre>${words}</pre>`).slice(6, -7), toBb(`<b>${words}</b>`).slice(3, -4), toBb(words.replace("[", "[<code></code>"))]) assert.doesNotMatch(out, /\[[/a-z*]/i, words);
    assert.equal(plain(words).replaceAll("\u200b", ""), words);
  }
  assert.equal(plain("[USER=9]Мира[/USER], a[0] и 5 < 6"), "[USER=9]Мира[/USER], a[0] и 5 < 6");
  assert.equal(toBb("<b>[USER=9]Мира[/USER]</b>"), "[B][USER=9]Мира[/USER][/B]");
});

test("a text the portal would cut is refused as a wrong form, not sent in part; an empty edit does not delete", async () => {
  const {portal, channel} = setup(), html = `<a href="https://example.org/${"a".repeat(90)}">ссылка</a> `.repeat(300);
  assert.equal((await channel.send({place: OWNER, body: {html, text: "x"}}) as any).code, "format");
  const sent = await channel.send({place: OWNER, body: {text: "итог"}}) as any;
  assert.equal((await channel.edit({place: OWNER, id: sent.id, body: {text: " "}}) as any).code, "format");
  assert.deepEqual(portal.messages.map(m => m.text), ["итог"]);
});

test("the message answered to is gone: the answer still goes, once", async () => {
  const {portal, channel} = setup();
  assert.ok((await channel.send({place: OWNER, body: {text: "ответ"}, replyTo: "999"})).ok);
  assert.deepEqual(portal.messages.map(m => [m.text, m.params.REPLY_ID]), [["ответ", undefined]]);
});

test("a guest is external whatever the portal calls them, an unknown author too; a member of a big chat is found", async () => {
  const {portal, channel, take} = setup();
  portal.say(42, 11, "экстранет"); portal.say(42, 12, "гость"); portal.say(42, 9, "коллега"); portal.say(42, 9, "без сведений"); delete portal.queue.at(-1).data.user;
  assert.deepEqual((await take()).map(e => e.type === "message" && !!e.from.external), [true, true, false, true]);
  portal.chats[42].users = Array.from({length: 450}, (_, i) => i + 1); portal.pageMax = 60;
  assert.deepEqual(await Promise.all(["10", "201", "450", "451"].map(person => channel.member({place: GROUP, person}))), [true, true, true, false]);
});

test("a download never leaves the portal, and its link is not told: the key is in it", async () => {
  const {portal, channel} = setup(); portal.files["1"] = {name: "a.txt", body: "x"};
  const get = () => channel.fetch({ref: "7:1", name: "a.txt", dir, maxBytes: 100});
  for (const to of ["http://127.0.0.1/admin", "https://other.example/x"]) { portal.redirect = to; assert.deepEqual(await get(), {refused: "missing"}); }
  portal.redirect = undefined; assert.ok("path" in await get());
  portal.trouble["im.v2.File.download"] = {error: "QUERY_LIMIT_EXCEEDED"};
  await assert.rejects(get(), (e: Error) => !/secretkey/.test(e.message + e.stack) && /QUERY_LIMIT/.test(e.message), "временный сбой — не «файла нет»");
});

test("an event that cannot be read or would be refused does not hold the others", async () => {
  const {portal, take} = setup();
  portal.say(42, 9, Array.from({length: 250}, (_, i) => `[USER=${i + 1}]к[/USER]`).join(" ")); portal.say(42, 9, "плохое"); portal.queue.at(-1).data.message.id = {}; portal.queue.at(-1).data.user.name = "Мира";
  portal.say(42, 9, "x".repeat(10)); portal.queue.at(-1).data.message.id = "9".repeat(300);
  portal.say(100, 7, "важное");
  const got = await take() as any[];
  assert.equal(got[0].mentions.length, 200); assert.equal(got.at(-1).text, "важное");
  await take(); assert.equal(portal.queue.length, 0);
});

test("a short failure does not spoil a voice note, a lasting one does not stop the queue", async () => {
  const {portal, take} = setup(); portal.files["2"] = {name: "voice.mp3", body: "звук", extra: {isVoiceNote: true}};
  portal.say(100, 7, "", {FILE_ID: ["2"]});
  portal.trouble["im.dialog.messages.get"] = {error: "QUERY_LIMIT_EXCEEDED"};
  await assert.rejects(take()); assert.equal((await take() as any[])[0].attachments[0].kind, "voice");
  portal.say(100, 7, "", {FILE_ID: ["2"]}); portal.trouble["im.dialog.messages.get"] = {error: "QUERY_LIMIT_EXCEEDED", always: true};
  portal.say(100, 7, "", {FILE_ID: ["2"]}); portal.say(100, 7, "", {FILE_ID: ["2"]}); portal.say(100, 7, "ещё");
  for (let i = 0; i < 3; i++) await assert.rejects(take());
  const before = portal.calls.length;
  assert.deepEqual((await take()).map((e: any) => e.attachments?.[0].kind), ["file", "file", "file", undefined], "several files hold the queue no longer than one");
  assert.equal(portal.calls.slice(before).filter(c => c.method === "im.dialog.messages.get").length, 1);
  portal.say(100, 7, "", {FILE_ID: ["2"]}); portal.trouble["im.dialog.messages.get"] = {error: "INTERNAL_SERVER_ERROR", status: 500};
  await assert.rejects(take()); assert.equal((await take() as any[])[0].attachments[0].kind, "voice", "the next portion waits again; a failure of the portal is a short one too");
});

test("buttons die with their question, and with an edit whose answer was lost; what did not go leaves none", async () => {
  const {portal, channel, rows} = setup(), {take} = {take: async () => { const got: ChannelEvent[] = []; await channel.take({owner: "7", chats: ["chat42"]}, async e => { got.push(...e); }); return got; }};
  const yes = [[{text: "Да", data: "a"}]], key = (id: string) => portal.messages.find(m => String(m.id) === id)!.params.KEYBOARD.BUTTONS[0].ACTION_VALUE as string;
  const pressed = async (words: string) => { portal.say(42, 9, words); return (await take()).at(-1)!.type; };
  const one = await channel.send({place: GROUP, body: {text: "Кто?"}, buttons: yes}) as any, first = key(one.id);
  assert.equal(await pressed(first), "button");
  portal.trouble["im.message.update"] = {line: "lost"};
  assert.equal((await channel.edit({place: GROUP, id: one.id, buttons: yes}) as any).unknown, true);
  const second = key(one.id); assert.notEqual(second, first);
  assert.deepEqual([await pressed(first), await pressed(second)], ["button", "button"], "which are shown is not known");
  portal.trouble["im.message.update"] = {error: "CANT_EDIT_MESSAGE"};
  assert.equal((await channel.edit({place: GROUP, id: one.id, buttons: yes}) as any).code, "forbidden");
  assert.deepEqual([await pressed(first), await pressed(second)], ["button", "button"], "a refused edit changes nothing");
  await channel.edit({place: GROUP, id: one.id, buttons: []});
  assert.deepEqual([await pressed(first), await pressed(second)], ["message", "message"]);
  const two = await channel.send({place: GROUP, body: {text: "Когда?"}, buttons: yes}) as any, third = key(two.id);
  assert.ok((await channel.remove({place: GROUP, id: two.id})).ok); assert.equal(await pressed(third), "message");
  portal.trouble["im.message.add"] = {error: "ACCESS_ERROR"}; await channel.send({place: GROUP, body: {text: "Где?"}, buttons: yes});
  assert.deepEqual([...rows.keys()].filter(k => /^(buttons|keys-of):/.test(k)), []);
});

test("a failure of the storage, the settings or an empty answer loses no message", async () => {
  const rows = new Map<string, unknown>(), {portal} = setup(); let bad = "", unset = false, sick = false;
  const store = kept(rows), channel = new BitrixChannel(new Portal({webhook: async () => { if (unset) throw Error("настройки"); return WEBHOOK; }, gapMs: 0,
    fetch: (async (url: any, init: any) => sick && String(url).includes("messages.get") ? Response.json(null) : portal.fetch(url, init)) as typeof fetch}),
    {...store, get: async k => { if (bad && k.startsWith(bad)) throw Error("хранилище"); return store.get(k) as any; }});
  const take = async () => { const got: any[] = []; await channel.take({owner: "7", chats: ["chat42"]}, async e => { got.push(...e); }); return got; };
  portal.say(100, 7, "в 10 · 123456"); bad = "buttons:"; await assert.rejects(take()); bad = ""; assert.equal((await take())[0].text, "в 10 · 123456");
  portal.files["2"] = {name: "a.txt", body: "x"}; portal.say(100, 7, "файл", {FILE_ID: ["2"]});
  sick = true; for (let i = 0; i < 3; i++) await assert.rejects(take()); assert.equal((await take())[0].text, "файл");
  sick = false; portal.say(100, 7, "ещё"); unset = true; await assert.rejects(take()); unset = false; assert.equal((await take())[0].text, "ещё");
  // It is sent, only the note of its number failed: not «unknown», and the press works after the queue tells the number.
  bad = "buttons:"; const calls = portal.calls.length, unsent = await channel.send({place: GROUP, body: {text: "Кто?"}, buttons: [[{text: "Да", data: "a"}]]}) as any;
  assert.equal(unsent.code, "unavailable", "nothing was sent, so it may be repeated"); assert.equal(portal.calls.length, calls);
  bad = "keys-of:"; const sent = await channel.send({place: GROUP, body: {text: "Кто?"}, buttons: [[{text: "Да", data: "a"}]]}) as any; bad = ""; assert.ok(sent.ok);
  portal.say(42, 9, portal.messages.at(-1)!.params.KEYBOARD.BUTTONS[0].ACTION_VALUE); assert.deepEqual((await take()).map(e => [e.type, e.messageId]), [["button", sent.id]]);
});

test("a question deleted by anybody, or a restart while its buttons are taken away, leaves them dead", async () => {
  const {portal, channel, rows} = setup(), yes = [[{text: "Да", data: "a"}]];
  const take = async (c = channel) => { const got: ChannelEvent[] = []; await c.take({owner: "7", chats: ["chat42"]}, async e => { got.push(...e); }); return got; };
  const ask = async () => { const {id} = await channel.send({place: GROUP, body: {text: "Кто?"}, buttons: yes}) as any; return {id, words: portal.messages.at(-1)!.params.KEYBOARD.BUTTONS[0].ACTION_VALUE as string}; };
  const press = async (words: string, c = channel) => { portal.say(42, 9, words); return (await take(c)).at(-1)!.type; };
  const one = await ask(); portal.erase(Number(one.id)); assert.equal(await press(one.words), "message");
  const two = await ask(); portal.messages.splice(portal.messages.findIndex(m => String(m.id) === two.id), 1);
  assert.equal((await channel.remove({place: GROUP, id: two.id}) as any).code, "missing"); assert.equal(await press(two.words), "message");
  const three = await ask(); portal.trouble["im.message.update"] = {error: "ACCESS_ERROR"};
  await channel.edit({place: GROUP, id: three.id, buttons: []}); assert.equal(await press(three.words), "button", "certainly refused: they are still there");
  // The process dies after the portal did it: another adapter over what was kept at that moment.
  let then = new Map<string, unknown>(); const real = portal.fetch;
  portal.fetch = (async (url: any, init: any) => { if (String(url).endsWith("im.message.update")) then = structuredClone(rows); return real(url, init); }) as typeof fetch;
  const dying = new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0}), kept(rows)); await dying.edit({place: GROUP, id: three.id, buttons: []});
  assert.equal(await press(three.words, new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: real, gapMs: 0}), kept(then))), "message");
  // After such a restart: a refused repeat does not revive the old button, new buttons on the same message live — also if the answer is lost.
  portal.fetch = real; const four = await ask(); rows.set("taken-away:" + four.id, true);
  portal.trouble["im.message.update"] = {error: "QUERY_LIMIT_EXCEEDED"}; await channel.edit({place: GROUP, id: four.id, buttons: []}); assert.equal(await press(four.words), "message");
  portal.trouble["im.message.update"] = {line: "lost"}; await channel.edit({place: GROUP, id: four.id, buttons: yes});
  assert.equal(await press(portal.messages.find(m => String(m.id) === four.id)!.params.KEYBOARD.BUTTONS[0].ACTION_VALUE), "button"); assert.equal(await press(four.words), "message");
  await channel.edit({place: GROUP, id: four.id, buttons: []});
  assert.deepEqual([...rows.keys()].filter(k => /^(buttons|keys-of|taken-away):/.test(k)), []);
});

test("the webhook's address may be written with a port or in Cyrillic: files come all the same", async () => {
  for (const base of ["https://portal.example:443/rest/50/k/", "https://портал.example/rest/50/k/"]) {
    const portal = new Portal({webhook: async () => base, gapMs: 0, fetch: (async () => new Response("x")) as typeof fetch});
    assert.equal(Buffer.from(await portal.download(base + "download/?token=2", 10) as Uint8Array).toString(), "x");
  }
});

test("a link that cannot be read does not tell the key; a failure of the portal is not «no such file»", async () => {
  const {portal, channel} = setup(); portal.files["2"] = {name: "a.txt", body: "текст"};
  const take = () => channel.fetch({ref: "7:2", maxBytes: 1000, dir});
  portal.redirect = "https://["; assert.deepEqual(await take(), {refused: "missing"});
  portal.redirect = undefined; portal.link = "secretkey"; assert.deepEqual(await take(), {refused: "missing"});
  const direct = new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0});
  portal.redirect = "https://["; await assert.rejects(direct.download(WEBHOOK + "download/?token=2", 1000), (e: any) => e.code === "bad_link" && !inspect(e, {showHidden: true, depth: 9}).includes("secretkey"));
  portal.redirect = portal.link = undefined;
  portal.trouble["im.v2.File.download"] = {error: "INTERNAL_SERVER_ERROR", status: 500}; await assert.rejects(take());
  assert.equal((await take() as any).size, 10);
});

test("after the stop, or with another account's webhook, nothing leaves; the refusal is a certain one", async () => {
  const fake = new FakePortal(), stop = new AbortController(), portal = new Portal({webhook: async () => WEBHOOK, fetch: fake.fetch, gapMs: 0}), channel = new BitrixChannel(portal, kept());
  portal.account = "other.example/1"; assert.equal((await channel.send({place: OWNER, body: {text: "итог"}}) as any).code, "unavailable");
  portal.account = undefined; portal.signal = stop.signal; stop.abort();
  assert.equal((await channel.send({place: OWNER, body: {text: "итог"}}) as any).code, "unavailable"); assert.deepEqual(fake.calls, []);
});

test("marks made to be slow are read at once", () => {
  for (const s of ["[USER=" + "1".repeat(20_000), "[USER=1".repeat(2800), "[USER=1]".repeat(2500), "[URL=a]".repeat(2800), "[CHAT=".repeat(3300)]) {
    const from = process.cpuUsage().user; fromBb(s); const ms = (process.cpuUsage().user - from) / 1000; assert.ok(ms < 300, s.slice(0, 16) + " " + Math.round(ms));   // its own time: the machine may be busy
  }
});

test("buttons work when the answer to the sending is lost; equal names differ; taken away they are dead", async () => {
  const {portal, channel, take} = setup(), buttons = [[{text: "[B]Да", data: "a"}, {text: "Да", data: "b"}], [{text: "Да", data: "c"}, {text: "Нет", data: "d"}]];
  portal.trouble["im.message.add"] = {line: "lost"};
  assert.equal((await channel.send({place: GROUP, body: {text: "Кто?"}, buttons}) as any).unknown, true);
  const id = portal.messages[0].id, keys = portal.messages[0].params.KEYBOARD.BUTTONS.filter((b: any) => b.ACTION_VALUE).map((b: any) => b.ACTION_VALUE);
  assert.equal(new Set(keys).size, 4);
  for (const words of keys) portal.say(42, 9, words);
  portal.say(42, 9, keys[0], {}, {forward: {id: "x", userId: 9}});
  assert.deepEqual((await take()).map((e: any) => [e.type, e.messageId, e.data]), [...["a", "b", "c", "d"].map(d => ["button", String(id), d]), ["message", undefined, undefined]]);
  await channel.edit({place: GROUP, id: String(id), body: {text: "Принято"}, buttons: []}); portal.say(42, 9, keys[0]);
  assert.deepEqual((await take()).map(e => e.type), ["message"]);
});

test("another webhook starts afresh; collecting dropped by the portal is resumed; switching off undoes a subscription whose answer was lost", async () => {
  const first = new FakePortal(), second = new FakePortal(), got: string[] = [], other = WEBHOOK.replace("secretkey", "otherkey").replace(/\/rest\/\d+\//, "/rest/51/"); let letIn = true, ready = true;
  const {bb, harness} = createFakePluginHost({pluginId: "bitrix", settings: {webhook: WEBHOOK, receive: true}, sdk: {plugins: {callRpc: async (q: any) => {
    if (!ready) throw Error("channel_not_ready: нет защиты");
    if (q.method === "channelConnect") { if (!letIn) throw Error("channel_not_allowed"); return {owner: "7", chats: []}; }
    got.push(...q.input.events.map((e: any) => e.text)); return {taken: true};
  }}} as any});
  const route = (async (url: any, init: any) => String(url).includes("/rest/51/") ? second.fetch(String(url).replace(/^https:.*?\/rest\/51\/[^/]+\//, WEBHOOK), init) : first.fetch(url, init)) as typeof fetch;
  await plugin(bb, {fetch: route, idleMs: 5, gapMs: 0, connectMs: 40, refusedMs: 50});
  const service = harness.behavior.runService("bitrix"), until = async (ready: () => boolean, what: string) => { for (let i = 0; i < 300; i++) { if (ready()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail(what); };
  try {
    await until(() => first.subscribed, "подписка"); for (let i = 0; i < 20; i++) first.say(100, 7, "старый " + i); await until(() => got.length === 20, "первый портал");
    await harness.behavior.setSettings({webhook: other}); await until(() => second.subscribed, "подписка второй учётки");
    second.say(100, 7, "новый"); await until(() => got.at(-1) === "новый", "событие второй учётки не стёрто чужим номером");
    assert.match(JSON.stringify(harness.inspection.logEntries), /former account keeps collecting/);
    await harness.behavior.setSettings({receive: false}); await until(() => !second.subscribed, "выключено");
    second.trouble["im.v2.Event.subscribe"] = {line: "lost"}; await harness.behavior.setSettings({receive: true}); await until(() => second.subscribed, "подписка с потерянным ответом");
    await harness.behavior.setSettings({receive: false}); await until(() => !second.subscribed, "и она снята");
    // A new key of the same account: the number of the last event stays, no warning, open questions keep their buttons.
    await harness.behavior.setSettings({receive: true}); await until(() => second.subscribed, "снова"); second.say(100, 7, "до замены"); await until(() => got.at(-1) === "до замены", "до замены");
    await bb.storage.kv.set("buttons:123456", {chat: "7", options: {}, at: Date.now()});
    const warned = JSON.stringify(harness.inspection.logEntries).split("former account").length;
    await harness.behavior.setSettings({webhook: other.replace("otherkey", "newerkey")}); second.say(100, 7, "после замены"); await until(() => got.at(-1) === "после замены", "после замены");
    assert.ok(await bb.storage.kv.get("buttons:123456")); assert.equal(JSON.stringify(harness.inspection.logEntries).split("former account").length, warned);
    // The bridge knows the channel but has no guard for it now: nothing is taken, nothing is lost, collecting goes on.
    ready = false; second.say(100, 7, "без защиты"); await until(() => /channel_not_ready/.test(JSON.stringify(harness.inspection.logEntries)), "причина в журнале");
    await new Promise(r => setTimeout(r, 200)); assert.equal(second.subscribed, true); assert.equal(got.at(-1), "после замены");
    ready = true; await until(() => got.at(-1) === "без защиты", "пришло, когда защита вернулась");
    // The bridge does not let the channel in any more: the portal stops collecting.
    letIn = false; await until(() => !second.subscribed, "никому не нужное накопление снято");
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /secretkey|otherkey|newerkey|новый/);
  } finally { service.controller.abort(); await service.done; await harness.lifecycle.dispose(); }
});

test("the adapter's plugin is built apart: what it takes from the bridge asks for no package", () => {
  const seen = new Set<string>(), visit = (file: string) => {
    if (seen.has(file)) return; seen.add(file);
    for (const [, kind, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s)?[^"']*from\s+"([^"]+)"/gm)) {
      if (kind) continue;
      if (from.startsWith(".")) visit(join(dirname(file), from + ".ts"));
      else if (!file.includes("channel-bitrix")) assert.match(from, /^node:/, `${file}: ${from}`);
    }
  };
  visit(join(import.meta.dirname, "../channel-bitrix/server.ts"));
  assert.ok([...seen].some(f => f.endsWith("wire.ts")));
});

test("С175: the portal's own working people only, whatever its filter gives; a department goes with those under it", async () => {
  const {portal, channel} = setup();
  const one = (id: number, more: object = {}) => ({ID: String(id), ACTIVE: true, NAME: "Имя", LAST_NAME: "" + id, WORK_POSITION: "", UF_DEPARTMENT: [6], USER_TYPE: "employee", ...more});
  portal.staff.push(one(20, {USER_TYPE: "extranet", UF_DEPARTMENT: []}), one(21, {ACTIVE: false}), one(22, {UF_DEPARTMENT: []}), one(23, {USER_TYPE: undefined}), one(24, {USER_TYPE: "email"}), one(50));
  for (let i = 100; i < 160; i++) portal.staff.push(one(i));
  assert.deepEqual((await channel.staff({ids: ["9", "20", "21", "22", "23", "24", "50", "чужой"]})).people, [{id: "9", name: "Мира Тестова", position: "инженер",
    departments: [{id: "8", name: "Сметы"}, {id: "5", name: "Проекты"}, {id: "1", name: "Компания"}]}]);
  assert.equal((await channel.staff({})).people.length, 61, "по страницам и без самого агента");
  assert.deepEqual((await channel.staff({department: "5"})).people.map(p => p.id), ["9"]); assert.equal((await channel.staff({department: "777"})).people.length, 0);
  assert.equal((await channel.staff({ids: ["чужой"]})).people.length, 0, "без номеров — никого, а не всех");
  portal.trouble["user.get"] = {error: "ACCESS_DENIED"}; await assert.rejects(channel.staff({ids: ["9"]}));
});

test("С175: a waiting request is read whole by its number; a mention in it opens the chat for what comes next", async () => {
  const {portal, channel} = setup([]);
  portal.files["1"] = {name: "смета.xlsx", body: "x"};
  const first = portal.say(101, 9, "привет"), id = portal.say(101, 9, "сколько [B]осталось[/B]?", {FILE_ID: ["1"]}); portal.say(101, 9, "ещё");
  const place: Place = {chat: "9", topic: "0", direct: true}, got = await channel.message({place, id: String(id)});
  assert.ok("event" in got); channelEvent.parse(got.event);
  assert.deepEqual([got.event.text, got.event.from, got.event.attachments?.map(a => a.name), got.event.place], ["сколько осталось?", {id: "9", name: "Мира"}, ["смета.xlsx"], place]);
  portal.messages.splice(portal.messages.findIndex(m => m.id === first), 1);
  assert.deepEqual(await channel.message({place, id: String(first)}), {refused: "missing"}, "удалённое не подменяется следующим");
  const said = portal.say(43, 9, "[USER=50]Агент[/USER], проверь"), chat: Place = {chat: "chat43", topic: "0"}, call = await channel.message({place: chat, id: String(said)});
  assert.ok("event" in call); assert.deepEqual([call.event.title, call.event.mentions, call.event.onlyQuoted], ["Чужой чат", ["50"], undefined]);
  assert.deepEqual(await channel.stillOpen(["chat43", "chat44"]), ["chat43"]);
});
