// С173: the results of a meeting the portal's program writes into its chat. The words here are invented, the kinds of blocks are the live ones.
import test from "node:test";
import assert from "node:assert/strict";
import {BitrixChannel, type Kept, type Open} from "../channel-bitrix/bitrix";
import {Portal} from "../channel-bitrix/portal";
import {isResults, wordsOfResults} from "../channel-bitrix/results";
import {channelEvent} from "../channels/remote";
import {type ChannelEvent, NO_TOPIC} from "../channels/channel";
import {FakePortal, WEBHOOK} from "./fake-portal";

const MIN = 60_000;
const BLOCKS = [
  {MESSAGE: "[B]Созвон по смете[/B] от 1 марта"}, {MESSAGE: "Участники: [USER=9]Мира[/USER], [USER=7]Хозяин[/USER]"}, {MESSAGE: "[B]Эффективность[/B][BR]70%"},
  {DELIMITER: {SIZE: 200}}, {USER: [{NAME: "Краткий обзор", AVATAR_TYPE: "USER", AVATAR: "https://portal.example/a.svg"}]}, {MESSAGE: "[USER=9]Мира[/USER] рассказала про смету"},
  {DELIMITER: {SIZE: 200}}, {USER: [{NAME: "Итоги", AVATAR: "https://portal.example/b.svg"}]}, {MESSAGE: "[B]Решили[/B]"}, {MESSAGE: "1. Смету сдаём в пятницу"},
  {MESSAGE: "[B]Задачи[/B]"}, {MESSAGE: "1. [USER=9]Мира[/USER] шлёт смету, см. [URL=https://portal.example/x/1/]файл[/URL]"},
  {MESSAGE: "Создать следующую встречу[BR][URL=/bitrix/services/main/ajax.php?action=a&SITE_ID=s1]Создать[/URL]"},
  {DELIMITER: {SIZE: 200, COLOR: "#cccccc"}}, {MESSAGE: "[I]Программа может ошибаться. [URL=/open/code_1/]Подробнее[/URL][/I]"}, {NEW_KIND: "x"},
];
function setup(rows = new Map<string, unknown>(), portal = new FakePortal(), clock = {at: Date.parse("2026-12-28T09:00:00Z")}) {
  portal.subscribed = true;
  if (!portal.meetings[300]) portal.meeting(300, 81, [[7, "H"], [9, "Y"], [50, "Q"]]);
  const log: string[] = [];
  const kept: Kept = {get: async k => structuredClone(rows.get(k)) as any, set: async (k, v) => { rows.set(k, structuredClone(v)); }, delete: async k => { rows.delete(k); }, list: async (p = "") => [...rows.keys()].filter(k => k.startsWith(p))};
  const channel = new BitrixChannel(new Portal({webhook: async () => WEBHOOK, fetch: portal.fetch, gapMs: 0}), kept, line => log.push(line), {now: () => clock.at, waitMs: 1});
  const open: Open = {owner: "7", chats: [], people: ["9"], mention: true, results: true}, got: ChannelEvent[] = [], usual: ChannelEvent[] = [];
  const take = async () => { while (await channel.take(open, async events => { usual.push(...events); })); };
  /** Takes the events, then the clock goes on by minutes. */
  const pass = async (minutes: number, give?: () => void) => { await take(); for (let n = 0; n < minutes; n++) { clock.at += MIN; await channel.meetings(open, async events => { give?.(); got.push(...events.map(e => channelEvent.parse(e))); }).catch(() => {}); } };
  return {portal, channel, rows, log, open, got, usual, pass, clock};
}

test("the parts and lists of the results come as plain words: no links, no calls to people, nothing of the portal's own", () => {
  const said = wordsOfResults({params: {ATTACH: [{BLOCKS}]}});
  assert.equal(said, ["Созвон по смете от 1 марта", "Участники: Мира, Хозяин", "Эффективность\n70%", "\n## Краткий обзор", "Мира рассказала про смету", "\n## Итоги", "\nРешили", "1. Смету сдаём в пятницу", "\nЗадачи", "1. Мира шлёт смету, см. файл"].join("\n"));
  assert.doesNotMatch(said, /https?:|\[|@|ajax|ошибаться/);
  assert.equal(wordsOfResults({params: {ATTACH: [{BLOCKS: [{DELIMITER: {}}, {MESSAGE: 5}, null, {USER: [{}]}]}]}}), ""); assert.equal(wordsOfResults({}), "");
  assert.ok(wordsOfResults({params: {ATTACH: [{BLOCKS: [{MESSAGE: "я".repeat(50_000)}]}]}}).length <= 30_000);
});

test("only the portal's program with its own mark: a person's words, a quote and a forwarded copy are not results", () => {
  const params = {COMPONENT_PARAMS: {SYNC_MESSAGE_TYPE: "SYNC_ANALYSIS"}, ATTACH: [{BLOCKS}]}, bot = {id: 866, type: "bot", bot: true};
  assert.equal(isResults({authorId: 866, params}, bot), true);
  for (const [message, user] of [[{authorId: 9, params}, {id: 9, type: "user"}], [{authorId: 866, params}, {id: 9, type: "bot", bot: true}], [{authorId: 866, params}, undefined], [{authorId: 866, params, forward: {id: "1"}}, bot], [{authorId: 866, params: {...params, FORWARD_ID: "5"}}, bot],
    [{authorId: 866, params, isSystem: true}, bot], [{authorId: 866, params: {ATTACH: params.ATTACH}}, bot], [{authorId: 866, params: {COMPONENT_PARAMS: params.COMPONENT_PARAMS}}, bot], [{authorId: 866, text: "проанализировал звонок №5", params: {}}, bot]] as [any, any][])
    assert.equal(isResults(message, user), false, JSON.stringify(message).slice(0, 80));
});

test("results are given once, a quarter of an hour after they came, and never as somebody's message", async () => {
  const s = setup(); const id = s.portal.results(81, 5001, BLOCKS);
  await s.pass(14); assert.deepEqual(s.got, []);
  await s.pass(3);
  assert.deepEqual(s.got.map((e: any) => [e.type, e.id, e.place, e.about, e.from.bot]), [["results", String(id), {chat: "chat81", topic: NO_TOPIC}, {type: "CALENDAR", id: "300", kind: "встреча"}, true]]);
  assert.match((s.got[0] as any).text, /Смету сдаём в пятницу/);
  s.portal.change(id, "правка"); await s.pass(60); assert.equal(s.got.length, 1, "правка второго раза не даёт");
  assert.deepEqual(s.usual, []); assert.equal([...s.rows.keys()].some(k => k.startsWith("opened:")), false, "чат этим не открыт");
  assert.doesNotMatch(JSON.stringify([[...s.rows], s.log]), /смет|Мира|Встреча/i, "слов встречи в базе и журнале адаптера нет");
});

test("a newer analysis of the same call takes the place of the first; of another call it comes by itself", async () => {
  const s = setup(); s.portal.results(81, 5001); await s.pass(9);
  const second = s.portal.results(81, 5001, [{MESSAGE: "после звонка"}]), other = s.portal.results(81, 5002);
  await s.pass(10); assert.deepEqual(s.got, [], "звонок ещё мог идти"); await s.pass(8);
  assert.deepEqual(s.got.map((e: any) => e.id).sort(), [String(second), String(other)].sort());
});

test("waiting outlives a restart; a break after giving repeats the same number, not another one", async () => {
  const s = setup(); const id = s.portal.results(81, 5001); await s.pass(5);
  const again = setup(s.rows, s.portal, s.clock); let broken = 1;
  await again.pass(12, () => { if (broken-- > 0) throw Error("bridge_timeout"); });
  assert.deepEqual(again.got.map((e: any) => e.id), [String(id)]);
  const third = setup(s.rows, s.portal, s.clock); await third.pass(60); assert.deepEqual(third.got, []);
});

test("right before giving the portal is asked again: taken back, not invited, refused, outsiders, another kind of chat", async () => {
  for (const [why, spoil] of [
    ["message_changed", s => { s.portal.messages = []; }], ["not_invited", s => { s.portal.meetings[300].people.pop(); }], ["not_invited", s => { s.portal.meetings[300].people[2] = [50, "N"]; }],
    ["not_invited", s => { delete s.portal.meetings[300]; }], ["outsiders", s => { s.portal.chats[81].users.push(11); }], ["not_a_meeting", s => { s.portal.chats[81].entityType = "SONET_GROUP"; }], ["not_in_chat", s => { s.portal.chats[81].users = [7, 9]; }],
  ] as [string, (s: ReturnType<typeof setup>) => void][]) {
    const s = setup(); s.portal.results(81, 5001); await s.pass(5); spoil(s); await s.pass(90);
    assert.deepEqual(s.got, [], why); assert.deepEqual(s.log, ["results of a meeting not given: " + why]);
    assert.equal([...s.rows.keys()].some(k => k.startsWith("results:")), false);
  }
});

test("who is in the chat is not learnt: asked again for an hour, then left with a code only; a break of the line is waited out", async () => {
  const s = setup(); s.portal.results(81, 5001); s.portal.trouble["im.dialog.users.list"] = {error: "INTERNAL", status: 400, always: true};
  await s.pass(50); assert.deepEqual([s.got.length, s.log], [0, []]); delete s.portal.trouble["im.dialog.users.list"]; await s.pass(6); assert.equal(s.got.length, 1);
  const never = setup(); never.portal.results(81, 5001); never.portal.trouble["im.dialog.users.list"] = {error: "INTERNAL", status: 400, always: true};
  await never.pass(90); assert.deepEqual([never.got.length, never.log], [0, ["results of a meeting not given: INTERNAL"]]);
  const line = setup(); line.portal.results(81, 5001); line.portal.trouble["calendar.event.getbyid"] = {line: "refused", always: true};
  await line.pass(180); assert.deepEqual(line.log, []); delete line.portal.trouble["calendar.event.getbyid"]; await line.pass(6); assert.equal(line.got.length, 1);
  const lost = setup(); lost.portal.results(81, 5001); lost.portal.trouble["calendar.event.getbyid"] = {line: "refused", always: true};
  await lost.pass(25 * 60); assert.deepEqual([lost.got.length, lost.log], [0, ["results of a meeting not given: too_old"]]);
});

test("not more than three a day in one chat, counted by messages: a meeting that repeats has one chat", async () => {
  const s = setup(); for (let call = 1; call <= 5; call++) s.portal.results(81, call);
  await s.pass(20); assert.equal(s.got.length, 3); assert.deepEqual(s.log, Array(2).fill("results of a meeting not given: too_many"));
  await s.pass(24 * 60); s.portal.results(81, 9); await s.pass(20); assert.equal(s.got.length, 4, "на следующий день — снова");
});

test("switched off, or with an older bridge, nothing is looked at; what waited is not given when it is on again", async () => {
  const s = setup(); s.portal.results(81, 5001); await s.pass(5);
  delete s.open.results; await s.pass(2); s.open.results = true; await s.pass(60); assert.deepEqual(s.got, []);
  const off = setup(); delete off.open.results; off.portal.results(81, 5001); await off.pass(60); assert.deepEqual([off.got, off.usual], [[], []]);
});

test("results are of the chat of a meeting only; in an open one people's words go on as before", async () => {
  const s = setup(); s.open.chats = ["chat81", "chat42"]; s.portal.results(42, 5001); s.portal.say(81, 9, "когда смета?"); s.portal.results(81, 5002); await s.pass(20);
  assert.deepEqual(s.got.map(e => e.place.chat), ["chat81"]); assert.deepEqual(s.usual.map((e: any) => [e.place.chat, e.from.id]), [["chat42", "866"], ["chat81", "9"]]);
});
