import assert from "node:assert/strict";
import {test} from "node:test";
import {colleagueEdited, colleagueWrote, personWrote, waitsApart} from "../agent-chain";
import {agentBotsKey, agentChainLimitKey} from "../rights";

/** С74: when a colleague agent's message is taken and when it waits. Two agents alone never talk in circles. */
const OWNER = 7, BOT = 5, COLLEAGUE = 900, SECOND = 901, GUEST = 21, CHAT = -1001234567890, START = 2_000_000_000;
const place = {bot: BOT, owner: OWNER, chat: CHAT, topic: 3};
function store(limit = 3) {
  const rows = new Map<string, any>([[agentBotsKey, [COLLEAGUE, SECOND]], [agentChainLimitKey, limit]]);
  return {rows, get: (k: string) => structuredClone(rows.get(k)), put: (k: string, v: unknown) => { rows.set(k, structuredClone(v)); }, del: (k: string) => { rows.delete(k); },
    list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => ({key, value: structuredClone(value)})), atomic: (f: () => void) => f()} as any;
}
let id = 0;
const from = (who: number) => ({id: who, is_bot: who >= 900, first_name: who === OWNER ? "Хозяин" : who === GUEST ? "Гость" : "Агент " + who});
const wrote = (s: any, at: number, text = "проверь", who = COLLEAGUE) => {
  id++; return {id, ...colleagueWrote(s, place, {update_id: id, message: {message_id: id, date: START + at, chat: {id: CHAT}, from: from(who), text}})};
};
const person = (s: any, who: number, text = "дальше") => personWrote(s, place, {message_id: ++id, from: from(who), text});
const held = (s: any) => s.list("group:chain-held:")[0]?.value;
const lines = (s: any) => s.list("group:chain-line:").map((r: any) => r.value);

test("beyond the limit the messages wait and one line says so", () => {
  const s = store();
  person(s, OWNER);
  const taken = [0, 1, 2, 3, 4].map(at => wrote(s, at).take);
  assert.deepEqual(taken, [true, true, true, false, false]);
  assert.equal(held(s).kept.length, 2);
  assert.equal(lines(s).length, 1);
  assert.match(lines(s)[0].text, /3 сообщения подряд без человека[\s\S]*tg:\/\/user\?id=7">Хозяин<\/a>, продолжать\?/);
});

test("half an hour of silence lets the next message in, together with what waited", () => {
  const s = store();
  for (const at of [0, 1, 2]) wrote(s, at);
  wrote(s, 3, "первая просьба");
  assert.equal(wrote(s, 3 + 29 * 60).take, false, "less than half an hour");
  const next = wrote(s, 3 + 29 * 60 + 30 * 60, "ну что?");
  assert.equal(next.take, true);
  assert.match(next.note, /первая просьба/);
  assert.equal(held(s), undefined);
});

test("two agents that never stop: a day takes no more than three limits and says so a few times", () => {
  const s = store(12); let taken = 0, said = 0;
  for (let at = 0; at < 86_400; at += 20) if (wrote(s, at).take) taken++;
  assert.equal(taken, 12, "without a pause the first stop holds");
  const t = store(12); let daily = 0;
  for (let at = 0; at < 86_400; at += 31 * 60) for (let i = 0; i < 14; i++) if (wrote(t, at + i).take) daily++;
  said = lines(t).filter((l: any) => !l.edit).length;
  assert.equal(daily, 36, "with pauses the day's ceiling holds");
  assert.ok(said <= 5, `lines: ${said}`);
  assert.equal(wrote(t, 86_400 + 31 * 60).take, true, "the next day it goes on");
});

test("a person without the right changes nothing while it stands; before the stop anybody's word counts", () => {
  const s = store();
  for (const at of [0, 1]) wrote(s, at);
  person(s, GUEST);
  assert.deepEqual([2, 3, 4, 5].map(at => wrote(s, at).take), [true, true, true, false]);
  person(s, GUEST, "продолжайте");
  assert.equal(held(s).going, undefined);
  assert.equal(wrote(s, 6).take, false);
  assert.match(lines(s)[0].text, /user\?id=7"/, "who may not decide is not asked: the owner is");
});

test("the word of a person who may decide lets it go on; their own turn has none of the colleague's words", () => {
  const s = store();
  for (const at of [0, 1, 2, 3, 4]) wrote(s, at, "просьба " + at);
  assert.equal(waitsApart(s, place), "");
  person(s, OWNER, "хватит");
  assert.match(held(s).going.cause, /"хватит"[\s\S]*просит остановиться/);
  assert.match(waitsApart(s, place), /отдельным ходом/);
  assert.doesNotMatch(waitsApart(s, place), /просьба/);
});

test("two colleagues waited: the one that writes again gets its own words only, the other's wait for a turn of its own", () => {
  const s = store(1);
  wrote(s, 0); wrote(s, 1, "просьба первого"); wrote(s, 2, "просьба второго", SECOND);
  const next = wrote(s, 2 + 30 * 60, "ну что?");
  assert.match(next.note, /просьба первого/); assert.doesNotMatch(next.note, /просьба второго/);
  assert.deepEqual(held(s).kept.map((k: any) => k.from), [SECOND]);
  assert.ok(held(s).going);
});

test("twenty wait; the next ones are named, not dropped in silence", () => {
  const s = store(1);
  wrote(s, 0); const ids = Array.from({length: 23}, (_, i) => wrote(s, 1 + i).id);
  assert.equal(held(s).kept.length, 20);
  assert.equal(held(s).over, ids[20]);
  assert.match(lines(s)[1].text, /Отложил уже 20 сообщений/);
  assert.equal(lines(s).length, 2, "said once");
  assert.match(wrote(s, 3600).note, new RegExp(`начиная с № ${ids[20]} `));
});

test("another colleague hears that its message waits too; an edited message waits as it reads now", () => {
  const s = store(1);
  wrote(s, 0); wrote(s, 1); const other = wrote(s, 2, "старое", SECOND);
  assert.equal(lines(s).length, 2);
  assert.deepEqual([lines(s)[1].to, lines(s)[1].reply, lines(s)[1].stop], [SECOND, other.id, undefined]);
  colleagueEdited(s, place, {message_id: other.id, from: from(SECOND), text: "новое"});
  assert.equal(held(s).kept[1].update.message.text, "новое");
});

test("a colleague's «stopped»: the agent is told not to answer, the exchange is not counted, the day is", () => {
  const s = store(1);
  wrote(s, 0);
  const stop = wrote(s, 1, "⏸ Остановил обмен с агентом Бот");
  assert.equal(stop.take, true);
  assert.match(stop.note, /просьбу не взял[\s\S]*Коллеге не отвечай[\s\S]*NO_REPLY/);
  assert.equal(wrote(s, 2, "⏸ ещё").take, true);
  assert.equal(wrote(s, 3, "⏸ ещё").take, false, "an agent that always begins so does not get round the limit");
});

test("an old count without the time of its last message says nothing", () => {
  const s = store(); s.put(`group:agent-chain:${CHAT}:3`, 40);
  assert.equal(wrote(s, 0).take, true);
});
