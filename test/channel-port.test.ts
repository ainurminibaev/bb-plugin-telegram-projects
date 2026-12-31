// С138: what the layer itself promises: buttons and refusals where the channel has none, nothing lost at a restart.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ChannelPort} from "../channels/port";
import {readChannelSettings} from "../channels/host";
import {splitHtml} from "../channels/html";
import {channelEvent, channelHello, remoteChannel} from "../channels/remote";
import {scopedStore} from "../channels/scope";
import type {Channel} from "../channels/channel";
import type {Store} from "../model";
import {PLAIN, TrainingChannel, said} from "./training-channel";
import {placeKey, telegramNumbers, telegramPlace} from "../place";

function memory(rows = new Map<string, string>()): Store {
  return {get: k => rows.has(k) ? JSON.parse(rows.get(k)!) : undefined, put: (k, v) => { rows.set(k, JSON.stringify(v)); }, del: k => { rows.delete(k); },
    list: p => [...rows.keys()].filter(k => k.startsWith(p)).sort().map(key => ({key, value: JSON.parse(rows.get(key)!)})), atomic: fn => fn()} as Store;
}
const spool = mkdtempSync(join(tmpdir(), "spool-"));
test.after(() => rmSync(spool, {recursive: true, force: true}));
const port = (channel: Channel, base = memory(), self = {id: "77", name: "Агент"}) => new ChannelPort({channel, base, self, owner: "7", spool, open: () => true});
const YES_NO = {inline_keyboard: [[{text: "Да", callback_data: "ask:1:yes"}, {text: "Нет", callback_data: "ask:1:no"}]]};

test("no buttons: the options are numbered, a number or the words in answer are the press; other words are a message", async () => {
  const c = new TrainingChannel(), p = port(c), sent: any = await p.transport(7)("sendMessage", {chat_id: 7, text: "Отправить?", reply_markup: YES_NO});
  assert.match(c.sent[0].text!, /1 — Да\n2 — Нет/);
  const press = p.update(said("7", "7", "2", {replyTo: {id: String(sent.message_id)}}))!;
  assert.equal(press.callback_query.data, "ask:1:no"); assert.equal(press.callback_query.message.message_id, sent.message_id);
  assert.equal(p.update(said("7", "7", "да."))!.callback_query.data, "ask:1:yes");
  assert.equal(p.update(said("7", "7", "а зачем?"))!.message.text, "а зачем?");
  assert.equal(p.update(said("7", "7", "3"))!.message.text, "3");
  // In a group only an answer to the question itself counts.
  await p.transport(-42)("sendMessage", {chat_id: -42, text: "Кто?", reply_markup: YES_NO});
  assert.equal(p.update(said("9", "42", "1"))!.message.text, "1");
});

test("a channel with buttons gets them as buttons", async () => {
  const c = new TrainingChannel("full", "Полный", {...PLAIN, buttons: true}), p = port(c);
  await p.transport(7)("sendMessage", {chat_id: 7, text: "Отправить?", reply_markup: YES_NO});
  assert.deepEqual(c.sent[0].buttons, ["Да", "Нет"]); assert.equal(c.sent[0].text, "Отправить?");
});

test("what the channel cannot do is refused in words, not lost", async () => {
  const p = port(new TrainingChannel("poor", "Бедный", {...PLAIN, edit: false}));
  for (const [method, body] of [["editMessageText", {message_id: 5, text: "x"}], ["createForumTopic", {name: "x"}], ["banChatMember", {user_id: 9}]] as const)
    await assert.rejects(p.transport(-42)(method, {chat_id: -42, ...body}), (e: any) => e.code === "channel_unsupported", method);
  await assert.rejects(p.transport(-42)("sendMessage", {chat_id: 7, text: "не туда"}), /telegram_chat_mismatch/);
});

test("a clip goes to a messenger without clips as a file, with its words", async () => {
  const c = new TrainingChannel(), sent: any = await port(c).transport(7)("sendVideo", {chat_id: 7, caption: "Ролик", video: new Blob(["clip"], {type: "video/mp4"}), video_filename: "week.mp4"});
  assert.equal(c.sent.length, 1); assert.match(c.sent[0].file!, /week\.mp4/); assert.match(c.sent[0].text!, /Ролик/);
  assert.equal(sent.document.file_name, "week.mp4");
});

test("a send that broke on the way is unknown, a refused one is a plain failure", async () => {
  const hello = new TrainingChannel().hello();
  const broken = remoteChannel({callRpc: async () => { throw Error("socket closed"); }} as any, "x", hello);
  const receipt = await broken.send({place: {chat: "7", topic: "0", direct: true}, body: {text: "привет"}});
  assert.equal(receipt.ok, false); assert.equal((receipt as any).unknown, true);
  const absent = remoteChannel({callRpc: async () => { throw Object.assign(Error("no such plugin"), {code: "not_found"}); }} as any, "x", hello);
  assert.equal((await absent.send({place: {chat: "7", topic: "0", direct: true}, body: {text: "привет"}}) as any).code, "unavailable");
  const hung = remoteChannel({callRpc: () => new Promise(() => {})} as any, "x", hello, 30);
  assert.equal((await hung.send({place: {chat: "7", topic: "0", direct: true}, body: {text: "привет"}}) as any).unknown, true);
});

test("events are kept until they are worked on: a restart neither loses nor repeats them", () => {
  const rows = new Map<string, string>(), c = new TrainingChannel(), event = said("7", "7", "важное");
  port(c, memory(rows)).receive([event, {...event, id: "не число"} as any]);
  const again = port(c, memory(rows));
  again.receive([event]);
  assert.deepEqual(again.inbox().map(r => r.value.message.text), ["важное"]);
});

test("each channel keeps its own records; shared settings are read and never written", () => {
  const base = memory(), a = port(new TrainingChannel("one"), base), b = port(new TrainingChannel("two"), base);
  base.put("rights:install-kind", "employee"); base.put("rights:5:group:-1", [{id: 9}]);
  a.store.put("rights:5:group:-1", [{id: 1}]);
  assert.deepEqual([a, b].map(p => p.store.get("rights:5:group:-1")), [[{id: 1}], undefined]); assert.notEqual(a.bot, b.bot);
  assert.equal(a.store.get("rights:install-kind"), "employee");
  assert.throws(() => a.store.put("rights:install-kind", "assistant"), /channel_setting_read_only/);
  a.store.put("group:thread:thr_1", "-42:0");
  assert.throws(() => b.store.put("group:thread:thr_1", "-42:0"), /thread_belongs_to_other_channel/);
  const scoped = scopedStore(base);
  assert.deepEqual(scoped.get("rights:5:group:-1"), [{id: 9}]);
  assert.deepEqual(a.run(() => scoped.get("rights:5:group:-1")), [{id: 1}]);
  // The list of access is Telegram's: a channel shows of it only the people whose accounts are written down.
  base.put("rights:5:access", [{id: 9}]);
  assert.deepEqual(a.store.get("rights:5:access"), []); assert.throws(() => a.store.put("rights:5:access", [{id: 1}]), /channel_setting_read_only/);
});

test("settings that cannot be read open nothing; an event of a wrong form is refused", () => {
  for (const raw of ["", "{", "[{\"plugin\":\"x\"}]", "[{\"plugin\":\"x\",\"owner\":\"7\",\"all\":true}]"]) assert.deepEqual(readChannelSettings(raw).list, []);
  assert.deepEqual(readChannelSettings("[{\"plugin\":\"x\",\"owner\":\"7\"}]"), {list: [{plugin: "x", owner: "7", chats: [], strangers: false, open: "named", outsiders: "chat"}], broken: []});
  // One wrong entry is named and does not take the others with it.
  const mixed = readChannelSettings("[{\"plugin\":\"x\",\"owner\":\"7\"},{\"plugin\":\"y\"}]");
  assert.deepEqual([mixed.list.length, mixed.broken], [1, ["y"]]); assert.match(mixed.error!, /y: owner/);
  assert.equal(channelEvent.safeParse(said("7", "7", "да")).success, true);
  assert.equal(channelEvent.safeParse({...said("7", "7", "да"), admin: true}).success, false);
  assert.equal(channelEvent.safeParse(said("7", "7", "да", {at: 1_800_000_000})).success, false, "секунды вместо миллисекунд");
  assert.equal(channelHello.safeParse({...new TrainingChannel().hello(), name: "telegram"}).success, false);
});

test("a long answer is cut between tags, every part is whole", () => {
  const parts = splitHtml("<b>" + "слово ".repeat(100) + "</b> и <a href=\"https://example.org\">ссылка</a>", 120);
  assert.ok(parts.length > 4);
  for (const part of parts) {
    assert.ok(part.replace(/<[^>]*>/g, "").length <= 120);
    assert.equal((part.match(/<b>/g) ?? []).length, (part.match(/<\/b>/g) ?? []).length);
  }
});

test("a place kept on disk names its channel and has string ids", () => {
  assert.deepEqual(telegramPlace(-1001, 3), {channel: "telegram", chat: "-1001", topic: "3"});
  assert.deepEqual(telegramNumbers(telegramPlace(-1001, 0, 12)), {chat: -1001, topic: 0, replyTo: 12});
  assert.throws(() => telegramNumbers({channel: "bitrix", chat: "7", topic: "0"}), /place_not_telegram/);
  assert.notEqual(placeKey({channel: "bitrix", chat: "7", topic: "0"}), placeKey(telegramPlace(7)));
});
