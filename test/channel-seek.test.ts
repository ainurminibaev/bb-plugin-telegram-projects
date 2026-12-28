// С174: mentions in the tasks the agent is not in. The portal tells it nothing of those; the adapter looks for them itself.
import test from "node:test";
import assert from "node:assert/strict";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../channel-bitrix/server";
import {BitrixChannel, type Kept, type Open} from "../channel-bitrix/bitrix";
import {Portal} from "../channel-bitrix/portal";
import {channelEvent, channelHello} from "../channels/remote";
import {readChannelSettings} from "../channels/host";
import {type ChannelEvent, NO_TOPIC, type Person} from "../channels/channel";
import {bridge, mention, until} from "./channel-bridge";
import {FakePortal, WEBHOOK} from "./fake-portal";
import {said, TrainingChannel} from "./training-channel";

const ME = "[USER=50]Агент[/USER] ", MIN = 60_000;
function setup(rows = new Map<string, unknown>(), portal = new FakePortal(), clock = {at: Date.parse("2026-12-28T09:00:00Z")}) {
  portal.subscribed = true; portal.now = () => clock.at;
  const log: string[] = [];
  const kept: Kept = {get: async k => structuredClone(rows.get(k)) as any, set: async (k, v) => { rows.set(k, structuredClone(v)); }, delete: async k => { rows.delete(k); }, list: async (p = "") => [...rows.keys()].filter(k => k.startsWith(p))};
  const channel = new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0}), kept, line => log.push(line), {now: () => clock.at, waitMs: 1});
  const open: Open = {owner: "7", chats: [], people: ["9"], mention: true, seek: true};
  const got: ChannelEvent[] = [];
  const step = (give?: () => void) => channel.seek(open, async events => { give?.(); got.push(...events.map(e => channelEvent.parse(e))); });
  /** The clock goes on by steps of the length of one batch, as the service's loop does. */
  const pass = async (minutes: number) => { for (let n = 0; n < minutes * 6; n++) { clock.at += 10_000; await step().catch(() => {}); } };
  const searches = () => portal.calls.filter(c => c.method === "batch").length;
  return {portal, channel, rows, log, open, got, step, pass, clock, searches, begin: () => step()};
}
const place = (n: number) => ({chat: "chat" + n, topic: NO_TOPIC});
type Message = Extract<ChannelEvent, {type: "message"}>;

test("a mention in a task the agent is not in comes as the event would: the task, the author, the words; once", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]);
  s.portal.say(71, 9, ME + "давнее"); s.clock.at += 10 * MIN; await s.begin();
  s.clock.at += MIN; s.portal.say(71, 7, "зарплата 100"); const id = s.portal.say(71, 9, ME + "какой срок?"); s.portal.say(71, 0, ME + "добавлен");
  await s.pass(10);
  assert.deepEqual(s.got.map((e: any) => [e.type, e.id, e.text, e.from.id]), [["message", String(id), "@Агент какой срок?", "9"]], "давнее, чужое и системное не пришло");
  assert.deepEqual([(s.got[0] as Message).about, (s.got[0] as Message).title], [{type: "TASKS_TASK", id: "601", kind: "задача"}, "Задача 601"]);
  assert.doesNotMatch(JSON.stringify([[...s.rows], s.log]), /зарплата|срок|Мира|Задача 601/, "чужих слов и имён в базе и журнале нет");
  assert.deepEqual(await s.channel.stillOpen(["chat71"]), ["chat71"]);
});

test("the list is asked for once in three minutes and nobody is searched while nothing has changed", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]); s.clock.at += 10 * MIN; await s.begin();
  await s.pass(12);
  assert.equal(s.portal.calls.filter(c => c.method === "tasks.task.list").length, 4); assert.equal(s.searches(), 0);
});

test("the tasks the agent is in are left to their events; a quoted mention, a program's and a forwarded one call nobody", async () => {
  const s = setup(); s.portal.users[13] = {id: 13, name: "Программа", type: "bot", bot: true};
  s.portal.task(601, 71, [7, 50]); s.portal.task(602, 72, [7, 9]); s.portal.task(603, 73, [7, 9]); s.portal.chats[73].users.push(50); await s.begin();
  s.clock.at += MIN; s.portal.say(71, 7, ME + "в своей"); s.portal.say(73, 9, ME + "в чате, но не в ролях");
  s.portal.say(72, 9, `[QUOTE]${ME}[/QUOTE] согласен`); s.portal.say(72, 13, ME + "программа"); s.portal.say(72, 9, ME + "чужое", {FORWARD_ID: "5"});
  await s.pass(7);
  assert.deepEqual(s.got, []); assert.equal(s.portal.calls.some(c => c.method === "batch:im.dialog.messages.search" && c.params.CHAT_ID === "71"), false);
});

test("a colleague without access is named without a word and opens nothing; a guest calls nobody", async () => {
  const s = setup(); s.portal.users[10] = {id: 10, name: "Коллега", type: "user"}; s.portal.task(601, 71, [7, 10, 11]); await s.begin();
  s.clock.at += MIN; s.portal.say(71, 10, ME + "секрет 1"); s.portal.say(71, 11, ME + "секрет 2");
  await s.pass(10);
  assert.deepEqual(s.got.map((e: any) => [e.type, e.from]), [["stranger", {id: "10"}]]);
  assert.deepEqual(await s.channel.stillOpen(["chat71"]), []); assert.doesNotMatch(JSON.stringify([s.got, [...s.rows]]), /секрет/);
});

test("the first answer goes by the call that makes the agent an observer, with its number and buttons; the next ones as usual", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; const asked = s.portal.say(71, 9, ME + "какой срок?"); await s.pass(4);
  assert.deepEqual(await s.channel.people({place: place(71)}), {people: [{id: "7", name: "Хозяин"}, {id: "9", name: "Мира"}]}, "люди известны, хотя агента в чате ещё нет");
  const sent = await s.channel.send({place: place(71), body: {text: "Перенести?"}, replyTo: String(asked), buttons: [[{text: "Да", data: "ask:1"}]]}); assert(sent.ok);
  const m = s.portal.messages.find(x => String(x.id) === sent.id)!;
  assert.deepEqual([m.author, m.text, m.params.KEYBOARD.BUTTONS[0].TEXT, s.portal.tasks[601].auditors], [50, "Перенести?", "Да", [50]]);
  assert((await s.channel.send({place: place(71), body: {text: "готово"}})).ok);
  assert.deepEqual(s.portal.calls.filter(c => /message\.(send|add)/.test(c.method)).map(c => c.method), ["v3:tasks.task.chat.message.send", "im.message.add"]);
  assert.equal([...s.rows.keys()].some(k => k.startsWith("away:")), false);
});

test("the first answer whose outcome or number is unknown is never «not done»; a refusal is a refusal", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "срок?"); await s.pass(4);
  s.portal.trouble["v3:tasks.task.chat.message.send"] = {line: "refused"}; assert.equal((await s.channel.send({place: place(71), body: {text: "a"}}) as any).unknown, undefined);
  s.portal.trouble["v3:tasks.task.chat.message.send"] = {error: "x"}; assert.equal((await s.channel.send({place: place(71), body: {text: "b"}}) as any).ok, false);
  const say = s.portal.say.bind(s.portal); s.portal.say = (chat, author, text, ...rest) => say(chat, author === 50 ? 0 : author, text, ...rest);
  assert.deepEqual(await s.channel.send({place: place(71), body: {text: "c"}}), {ok: false, unknown: true, reason: "number_not_told"});
  s.portal.say = say; delete s.portal.tasks[601]; s.portal.chats[71].users = [7, 9];
  assert.equal((await s.channel.send({place: place(71), body: {text: "d"}}) as any).code, "rights");
});

test("people of such a task are not learnt when its project is open to outsiders, is unknown, or somebody of the task is not in its chat", async () => {
  const s = setup(); const t = s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "срок?"); await s.pass(4);
  const people = () => { s.clock.at += 6 * MIN; return s.channel.people({place: place(71)}); };
  t.group = 5; await assert.rejects(people(), /task_people_unknown/); s.portal.groups[5] = {IS_EXTRANET: "Y"}; await assert.rejects(people(), /task_people_unknown/);
  s.portal.groups[5] = {IS_EXTRANET: "N"}; assert("people" in await people());
  t.auditors = [12]; await assert.rejects(people(), /task_people_unknown/);
  assert.deepEqual(await s.channel.people({place: place(44)}), {gone: true}, "чат, куда не звали, по-прежнему закрыт");
});

test("the project of a task counts after the agent has entered it too, and in a task it was always in", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9], 5); s.portal.groups[5] = {IS_EXTRANET: "Y"}; await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "срок?"); await s.pass(4);
  await assert.rejects(s.channel.people({place: place(71)}), /task_people_unknown/);
  assert((await s.channel.send({place: place(71), body: {text: "завтра"}})).ok);
  await assert.rejects(s.channel.people({place: place(71)}), /task_people_unknown/, "второй ход видит то же, что первый");
  s.portal.task(602, 72, [7, 9, 50], 5); await assert.rejects(s.channel.people({place: place(72)}), /task_people_unknown/);
  s.portal.task(603, 73, [7, 9, 50]); const got = await s.channel.people({place: place(73)}); assert("people" in got && got.people.length === 3);
});

test("called by somebody without access, the agent writes nothing in the task; after access is given, the kept request opens it and is answered there", async () => {
  const s = setup(); s.portal.users[10] = {id: 10, name: "Коллега", type: "user"}; s.portal.task(601, 71, [7, 10]); await s.begin(); s.clock.at += MIN; const id = String(s.portal.say(71, 10, ME + "срок?")); await s.pass(4);
  assert.deepEqual(s.got.map((e: any) => [e.type, e.outside]), [["stranger", true]]);
  for (const body of [{text: "нет доступа"}, {text: "ещё"}]) assert.equal((await s.channel.send({place: place(71), body}) as any).code, "rights");
  assert.deepEqual([s.portal.messages.some(m => m.author === 50), s.portal.tasks[601].auditors], [false, []]);
  s.open.people!.push("10"); const kept = await s.channel.message({place: place(71), id}); assert("event" in kept); assert.deepEqual(kept.event.about, {type: "TASKS_TASK", id: "601", kind: "задача"});
  assert((await s.channel.send({place: place(71), body: {text: "завтра"}})).ok); assert.deepEqual(s.portal.tasks[601].auditors, [50]);
});

test("taken out of the task after its first answer, the agent is gone and does not come back by itself; a new call brings it", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "срок?"); await s.pass(4);
  assert((await s.channel.send({place: place(71), body: {text: "завтра"}})).ok);
  s.portal.chats[71].users = [7, 9]; s.portal.tasks[601].auditors = [];
  assert.deepEqual(await s.channel.people({place: place(71)}), {gone: true}); assert.equal((await s.channel.send({place: place(71), body: {text: "ещё"}}) as any).code, "rights"); assert.deepEqual(s.portal.tasks[601].auditors, []);
  s.clock.at += MIN; s.portal.say(71, 9, ME + "вернись"); await s.pass(4); assert.equal(s.got.length, 2); assert((await s.channel.send({place: place(71), body: {text: "тут"}})).ok);
});

test("another account in the middle of a look: nothing of the former one stays, whatever was being written", async () => {
  for (const at of ["seek:wait:", "seek:since", "seek:given", "away:", "opened:"]) {
    const rows = new Map<string, unknown>(), s = setup(rows); s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "срок?"); s.clock.at += 4 * MIN;
    const set = rows.set.bind(rows); let changed: Promise<void> | undefined;
    rows.set = (k, v) => { if (!changed && k.startsWith(at)) changed = s.channel.forget().then(() => {}); return set(k, v); };
    await assert.rejects(s.step(), /webhook_changed/, at); await changed;
    assert.deepEqual([...rows.keys()], [], at);
  }
});

test("5000 tasks changed at once: three mentions among them are found once each, over a restart and a refusal by the limit, within the portal's limits", async () => {
  const first = setup(); for (let n = 1; n <= 5000; n++) first.portal.task(10_000 + n, 20_000 + n, [7, 9]);
  first.portal.searchCost = 0.1;
  await first.begin(); first.clock.at += MIN;
  for (const t of Object.values(first.portal.tasks)) t.at = first.clock.at;
  const ids = [3, 2500, 4999].map(n => String(first.portal.say(20_000 + n, 9, ME + "вопрос " + n)));
  await first.pass(6);
  assert.ok(first.channel.seeking().waiting > 3000); assert.equal(first.got.length, 1);
  await assert.rejects((async () => { for (;;) { first.clock.at += 10_000; first.portal.trouble["im.dialog.messages.search"] = {error: "OPERATION_TIME_LIMIT", always: true}; await first.step(); } })(), /OPERATION_TIME_LIMIT/);
  delete first.portal.trouble["im.dialog.messages.search"];
  const left = first.channel.seeking(), before = first.searches(); assert.equal(left.resting, true);
  await first.pass(4); assert.equal(first.searches(), before, "после отказа поиск стоит пять минут"); assert.ok(first.channel.seeking().waiting >= left.waiting);
  const again = setup(first.rows, first.portal, first.clock); await again.pass(60);
  assert.deepEqual([...first.got, ...again.got].map((e: any) => e.id).sort(), ids.sort()); assert.equal(again.channel.seeking().waiting, 0);
  for (const c of first.portal.calls) if (c.method === "batch") assert.ok(Object.keys(c.params.cmd).length <= 50);
});

test("no more than 150 seconds of the portal's work in ten minutes", async () => {
  const s = setup(); await s.begin(); s.clock.at += MIN; for (let n = 1; n <= 3000; n++) s.portal.task(n, 20_000 + n, [7, 9]);
  s.portal.searchCost = 1; await s.pass(9);
  assert.equal(s.searches(), 3, "три пакета по 50 секунд"); await s.pass(10); assert.ok(s.searches() <= 7);
});

test("what the bridge did not take is given again; a chat that cannot be read holds nobody; a long mention list is read to its end", async () => {
  const s = setup(); for (const n of [1, 2, 3]) s.portal.task(600 + n, 70 + n, [7, 9]); await s.begin(); s.clock.at += MIN;
  s.portal.say(71, 9, ME + "а"); s.portal.say(72, 9, ME + "б"); for (let n = 0; n < 70; n++) { s.clock.at += 100; s.portal.say(73, 9, ME + n); }
  s.portal.trouble["im.dialog.messages.search:71"] = {error: "ACCESS_ERROR", always: true}; s.clock.at += 3 * MIN;
  await assert.rejects(s.step(() => { throw Error("channel_not_connected"); })); assert.equal(s.got.length, 0); assert.equal(s.channel.seeking().waiting, 3);
  await s.pass(10);
  assert.equal(new Set(s.got.map((e: any) => e.id)).size, 71); assert.equal(s.got.length, 71); assert.equal(s.channel.seeking().waiting, 0);
});

test("one that never answers is let go after a few tries; switched off, everything is forgotten", async () => {
  const s = setup(); s.portal.task(601, 71, [7, 9]); await s.begin(); s.clock.at += MIN; s.portal.say(71, 9, ME + "а");
  s.portal.trouble["im.dialog.messages.search"] = {error: "INTERNAL", always: true}; await s.pass(40);
  assert.equal(s.channel.seeking().waiting, 0); assert.deepEqual(s.log, ["1 tasks could not be searched for mentions"]);
  s.open.seek = undefined; const calls = s.portal.calls.length; await s.pass(10);
  assert.equal(s.portal.calls.length, calls, "выключенный к порталу не обращается"); assert.equal([...s.rows.keys()].some(k => k.startsWith("seek:")), false);
});

test("the plugin looks only when the bridge says so, and tells it how the search goes only then", async () => {
  const portal = new FakePortal(), events: ChannelEvent[] = [], hellos: any[] = []; let seek = false, at = Date.now(); portal.now = () => at; portal.task(601, 71, [7, 9]);
  const {bb, harness} = createFakePluginHost({pluginId: "bitrix", settings: {webhook: WEBHOOK, receive: true}, sdk: {plugins: {callRpc: async (q: any) => {
    if (q.method === "channelConnect") { channelHello.parse(q.input.hello); hellos.push(q.input.hello); return {owner: "7", chats: [], people: ["9"], mention: true, opened: [], ...(seek && {seek: true})}; }
    events.push(...q.input.events.map((e: unknown) => channelEvent.parse(e))); return {taken: true};
  }}} as any});
  await plugin(bb, {fetch: portal.fetch, idleMs: 5, gapMs: 0, connectMs: 20, seekMs: 5, now: () => at});
  const service = harness.behavior.runService("bitrix");
  try {
    await until(() => hellos.length > 2, "связь с мостом"); assert.equal(hellos.some(h => h.seek) || portal.calls.some(c => /tasks/.test(c.method)), false);
    seek = true; await until(() => hellos.at(-1).seek, "состояние поиска"); await new Promise(r => setTimeout(r, 50));
    at += MIN; portal.say(71, 9, ME + "вопрос"); at += 4 * MIN; await until(() => events.length, "найденная отметка");
    portal.say(100, 7, "личное"); await until(() => events.length === 2, "обычное сообщение");
  } finally { service.controller.abort(); await service.done; await harness.lifecycle.dispose(); }
});

test("the setting: off by default, only with «mention», apart from the channel's own entry", () => {
  const row = (open: string) => JSON.stringify([{plugin: "p", owner: "7", open}]);
  assert.deepEqual([readChannelSettings(row("mention"), false, true), readChannelSettings(row("mention")), readChannelSettings(row("named"), false, true)].map(r => r.list[0].seek), [true, undefined, undefined]);
});

test("the bridge asks for the search when it is set, shows how it goes, and answers where the agent is not in the chat yet", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [{plugin: "plugin-training", owner: "7", chats: [], people: [{account: "9", person: 1009}], open: "mention"}]);
  try {
    b.put("rights:5:access", [{id: 1009, name: "Анна"}]);
    assert.equal("seek" in await b.connect(c), false);
    await b.harness.behavior.setSettings({channelSeekMentions: true}); assert.equal((await b.connect(c) as any).seek, true);
    await b.harness.behavior.callRpc("channelConnect", {hello: {...c.hello(), seek: {waiting: 3, resting: false}}, self: {id: c.me.id, name: c.me.name}}, {experimental_caller: {kind: "plugin", pluginId: "plugin-training"}} as any);
    assert.deepEqual(JSON.parse((await b.cli("thr_owner", "status")).stdout!).channels[0].seek, {waiting: 3, resting: false});
    // The people came without the agent among them, as from a task it was only called in.
    c.crowd.set("42", [{id: "7", name: "Коллега"}, {id: "9", name: "Коллега"}] as Person[]);
    await b.give(c, said("9", "42", "какой срок?", {...mention(c), about: {type: "TASKS_TASK", id: "501", kind: "задача"}}));
    await until(() => c.sent.length, "ответ");
    const before = c.sent.length; c.crowd.set("43", [{id: "7", name: "Коллега"}, {id: "30", name: "Коллега"}] as Person[]);
    await b.give(c, {type: "stranger", place: {chat: "43", topic: NO_TOPIC}, id: "m900", at: Date.now(), from: {id: "30"}, outside: true});
    await until(() => c.sent.length > before, "ответ в личке");
    assert.deepEqual([c.sent.at(-1)!.chat, "replyTo" in c.sent.at(-1)!, c.sent.some(m => m.chat === "43")], ["30", false, false]);
    // A guest of another organization: no line at all, neither there nor in private; the next colleague is answered after them.
    const said30 = c.sent.length;
    await b.give(c, {type: "stranger", place: {chat: "43", topic: NO_TOPIC}, id: "m901", at: Date.now(), from: {id: "31", external: true}, outside: true},
      {type: "stranger", place: {chat: "43", topic: NO_TOPIC}, id: "m902", at: Date.now(), from: {id: "32"}, outside: true});
    await until(() => c.sent.length > said30, "ответ следующему");
    assert.deepEqual(c.sent.slice(said30).map(m => m.chat), ["32"]);
  } finally { await b.close(); }
});
