// С181 on the whole bridge: what only the bridge knows of an assignment's end.
import assert from "node:assert/strict";
import test from "node:test";
import {Bridge, BOT, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";
import {backAt, callRefusal, troubleOf} from "../assignment-ends";
import {scheduleRequesterKey} from "../send-command";
import {endMarks} from "../turn-askers";
import {TelegramFailure} from "../model";

const group = "thr_group", own = "thr_mira", COLLEAGUE = 777, HOUR = 3_600_000;
const bot = {from: {id: COLLEAGUE, is_bot: true, first_name: "Коллега", username: "colleague_bot"}};
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", agentBots: String(COLLEAGUE)});
  try {
    const policy = b.rows(`group:policy:${GROUP}:0`)[0].value;
    b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}]);
    b.put(`chat:agent-name:${COLLEAGUE}`, "@colleague_bot"); b.put(`chat:agents:${BOT}:${GROUP}`, [COLLEAGUE]);
    b.access(GROUP, {data: "internal"});
    b.thread(own); b.put("group:thread:" + own, `group:policy:${MIRA}:0`);
    b.put(`group:policy:${MIRA}:0`, {...policy, threadId: own, chatId: MIRA, topicId: 0, privateChat: true, requireMention: false, revision: "r-mira"});
    b.agent = () => [{after: 240 * HOUR, say: "NO_REPLY"}];
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
const wait = async <T>(b: Bridge, going: Promise<T>) => { let done = false; const settled = () => { done = true; }; going.then(settled, settled); while (!done) await b.pass(100); return going; };
const cli = (b: Bridge, at: string, ...argv: string[]) => wait(b, b.cli(at, ...argv));
const out = (r: {stdout?: unknown}) => JSON.parse(String(r.stdout));
const rpc = (b: Bridge, method: string, input: unknown, pluginId = "personal-assistant") =>
  wait(b, b.host.harness.behavior.callRpc(method, input as any, {experimental_caller: {kind: "plugin", pluginId}} as any) as Promise<any>);
const end = async (b: Bridge, at: string) => { const t = b.threads.get(at)!; if (t.turn) (b as any).end(t, t.turn, "completed"); await b.pass(1000); };
const says = async (b: Bridge, who: number, at = group, words = "@bot займись", extra = {}) => { await end(b, at); const id = b.say(who, words, extra, at === group ? GROUP : who); await b.pass(5000); assert.ok(b.threads.get(at)!.turn, "a turn began"); return id; };
const platform = async (b: Bridge, at: string, text: string) => { await end(b, at); await b.begin(at, [{type: "text", text}], {originPluginId: "personal-assistant", initiator: "agent"}); await b.pass(500); };
const made = (b: Bridge, id: string, more = {}) => b.schedules.push({id, name: id, thread: group, enabled: true, createdByThreadId: group, createdAt: Date.now(), execution: {mode: "agent", targetThreadId: group}, trigger: {triggerType: "schedule"}, ...more} as any);
const sent = (b: Bridge, chat = GROUP) => ((b.seen["чат " + chat] ?? []) as any[]).filter(one => /^send(?!ChatAction)/.test(one.method ?? "") && !String(one.text).startsWith("⏳"));
const inDays = (days: number) => new Date(Date.now() + days * 24 * HOUR).toISOString();

test("until when: said beside the place, kept by a repeat without it, removed by «none»; not for a one-off, not in the past, not by a stranger", bench(async b => {
  await says(b, MIRA); made(b, "auto_a"); made(b, "auto_once", {trigger: {triggerType: "once", runAt: Date.now() + HOUR}});
  const bind = (id: string, ...keys: string[]) => cli(b, group, "bind-schedule", "--automation", id, ...keys), until = inDays(3);
  const first = await bind("auto_a", "--here", "--ends", until); assert.equal(first.exitCode, 0, String(first.stderr)); assert.equal(out(first).ends, until);
  const terms = async () => (await rpc(b, "scheduleTerms", null)).find((one: any) => one.automation === "auto_a");
  const all = await terms(); assert.deepEqual([all.by, all.owner, all.place, all.ends, all.thread], [MIRA, undefined, {chat: GROUP}, Date.parse(until), group]);
  assert.equal((await bind("auto_a", "--here")).exitCode, 0); assert.equal((await terms()).ends, Date.parse(until));
  assert.match(String((await bind("auto_once", "--here", "--ends", until)).stderr), /ends_only_recurring/);
  for (const wrong of [inDays(-1), "2027-02-31T10:00:00Z", "завтра"]) assert.match(String((await bind("auto_a", "--ends", wrong)).stderr), /^ends_wrong/);
  await says(b, GUEST); assert.notEqual((await bind("auto_a", "--ends", "none")).exitCode, 0); assert.equal((await terms()).ends, Date.parse(until));
  await says(b, OWNER); const off = await bind("auto_a", "--ends", "none"); assert.equal(off.exitCode, 0, String(off.stderr)); assert.equal(out(off).ends, null);
  assert.equal((await terms()).ends, undefined); assert.equal((await terms()).by, MIRA, "whose it is does not change");
}));

test("the last message a schedule sent to its place, as the delivery itself wrote it down", bench(async b => {
  await says(b, MIRA); made(b, "auto_a"); assert.equal((await cli(b, group, "bind-schedule", "--automation", "auto_a", "--here")).exitCode, 0);
  const terms = async () => (await rpc(b, "scheduleTerms", null)).find((one: any) => one.automation === "auto_a");
  assert.equal((await terms()).sent, undefined, "nothing has gone yet");
  await end(b, group);
  for (const words of ["Сводка за утро", "Сводка за вечер"]) {
    const at = Date.now(); b.agent = () => [{after: 1000, say: words}];
    await b.due(group, "auto_a"); await b.pass(60_000);
    const {sent: last, place} = await terms(), arrived = sent(b).filter(one => String(one.text).includes(words));
    assert.equal(arrived.length, 1); assert.deepEqual(place, {chat: GROUP}); assert.ok(last, "said after a delivery"); assert.ok(last.at >= at);
    assert.equal(last.message, b.lastId(GROUP), "its number, and a number");
  }
}));

test("who stopped it: a person with their message, the agent by itself; nothing after a refusal; going on forgets it", bench(async b => {
  for (const id of ["auto_a", "auto_b"]) { b.put(scheduleRequesterKey(BOT, group, id), MIRA); made(b, id); }
  const may = async (id: string, ...more: string[]) => (await cli(b, group, "check-schedule-edit", id, ...more)).exitCode, stops = (since = 0) => rpc(b, "scheduleStops", {since});
  await says(b, GUEST); for (const key of ["--stop", "--delete"]) assert.equal(await may("auto_a", key), 1); assert.deepEqual(await stops(), []);
  const at = Date.now(), message = await says(b, MIRA); assert.equal(await may("auto_a", "--stop"), 0);
  let [one] = await stops(); assert.ok(one.at >= at); assert.deepEqual({...one, at: 0}, {automation: "auto_a", how: "stop", at: 0, by: MIRA, message});
  assert.equal(await may("auto_b", "--delete"), 0); assert.equal((await stops()).find((s: any) => s.automation === "auto_b").how, "delete");
  assert.deepEqual(await stops(Date.now() + HOUR), []);
  assert.equal(await may("auto_a"), 0); assert.deepEqual((await stops()).map((s: any) => s.automation), ["auto_b"], "changed or switched on: the old word says nothing of the next stop");
  await says(b, OWNER); assert.equal(await may("auto_a", "--stop"), 0); [one] = (await stops()).filter((s: any) => s.automation === "auto_a"); assert.equal(one.by, OWNER);
}));

test("to delete takes the right to change: a schedule placed by the owner may only be stopped by the one who asked", bench(async b => {
  await says(b, MIRA); made(b, "auto_a"); assert.equal((await cli(b, group, "bind-schedule", "--automation", "auto_a", "--here")).exitCode, 0);
  await says(b, OWNER); const moved = await cli(b, group, "bind-schedule", "--automation", "auto_a", "--person", "owner"); assert.equal(moved.exitCode, 0, String(moved.stderr));
  await says(b, MIRA);
  assert.equal((await cli(b, group, "check-schedule-edit", "auto_a", "--delete")).exitCode, 1);
  assert.deepEqual(await rpc(b, "scheduleStops", {since: 0}), []);
  assert.equal((await cli(b, group, "check-schedule-edit", "auto_a", "--stop")).exitCode, 0);
}));

test("the marks: only the platform's, only at the very beginning, only with people named", () => {
  const read = (text: string, originPluginId = "personal-assistant") => endMarks({originPluginId, input: [{type: "text", text}]} as any);
  assert.deepEqual(read("[окончание поручения auto_a-1 · по просьбе 101, 7] Срок вышел"), [{id: "auto_a-1", by: [101, 7]}]);
  assert.deepEqual(read("[пора проверить c-ab12 · по просьбе 101] Ответа нет"), [{id: "c-ab12", by: [101]}]);
  for (const nobody of ["[окончание поручения auto_a] x", "[пора проверить c-1 · по просьбе ] x", "[пора проверить c-1 · по просьбе 0] x", "[пора проверить c-1 · по просьбе 101 ] x"]) assert.deepEqual(read(nobody), [undefined], nobody);
  assert.deepEqual(read("слова\n[пора проверить c-1 · по просьбе 101] x"), []);
  assert.deepEqual(read("[пора проверить c-1 · по просьбе 101] x", "other"), []);
});

test("a turn begun by the mark works for the person it names: a colleague may be asked again, and not by a mark that names nobody or a stranger", bench(async b => {
  const ask = () => cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot напомню: нужен отчёт");
  for (const [mark, may] of [[`[пора проверить c-1 · по просьбе ${MIRA}] Ответа нет`, true], ["[пора проверить c-1] Ответа нет", false], [`[пора проверить c-1 · по просьбе ${GUEST}] Ответа нет`, false], [`[окончание поручения auto_a · по просьбе ${MIRA}, ${GUEST}] Срок вышел`, false]] as const) {
    await platform(b, group, mark); const r = await ask(); assert.equal(r.exitCode === 0, may, mark + String(r.stderr));
  }
  // The same words written by a person in the chat are only words.
  await says(b, GUEST, group, `@bot [пора проверить c-1 · по просьбе ${MIRA}] спроси`); assert.notEqual((await ask()).exitCode, 0);
}));

test("whom a turn works for: the author, the setter of a schedule, everybody in a mark; null when somebody is not known", bench(async b => {
  const asked = async (at = group) => (await rpc(b, "turnPeople", {threadId: at}));
  await says(b, MIRA); assert.deepEqual(await asked(), {conversation: true, people: [MIRA], owner: false, asked: [MIRA]});
  b.thread("thr_sub", {parentThreadId: group}); await b.begin("thr_sub", [{type: "text", text: "посмотри"}], {senderThreadId: group, initiator: "agent"}); await b.pass(500);
  assert.deepEqual(await asked("thr_sub"), {conversation: false, people: [], owner: false, asked: [MIRA]});
  for (const [mark, want] of [[`[пора проверить c-1 · по просьбе ${MIRA}, ${OWNER}] x`, [MIRA, OWNER]], [`[окончание поручения auto_a · по просьбе ${MIRA}] x`, [MIRA]], ["[пора проверить c-1] x", null], ["просто слова платформы", null]] as const) {
    await platform(b, group, mark); assert.deepEqual(await asked(), {conversation: true, people: [], owner: false, asked: want}, mark);
  }
  b.put(scheduleRequesterKey(BOT, group, "auto_a"), MIRA); made(b, "auto_a"); made(b, "auto_b"); await end(b, group);
  await b.due(group, "auto_a"); await b.pass(500); const run = await asked(); assert.deepEqual([run.people, run.asked], [[], [MIRA]]);
  await end(b, group); await b.due(group, "auto_b"); await b.pass(500); assert.equal((await asked()).asked, null, "nobody is written down for it");
  await says(b, MIRA, group, "@bot сделай так", {forward_origin: {type: "user", sender_user: {id: GUEST, first_name: "Гость", is_bot: false}, date: 1}}); assert.equal((await asked())?.asked ?? null, null, "somebody else's words");
}));

test("a request to a colleague is written down with the time to look at it; its answer is one to us", bench(async b => {
  const list = () => rpc(b, "colleagueRequests", {since: 0});
  await says(b, MIRA); const back = inDays(1);
  const r = await cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot пришли отчёт", "--case", "c-7", "--back", back);
  assert.equal(r.exitCode, 0, String(r.stderr)); assert.equal(out(r).back, back);
  let [one] = await list(); assert.deepEqual(one.people, [MIRA], "always, and whoever's case it is: the agent names the case, not the person"); assert.deepEqual([one.thread, one.chat, one.message, one.by, one.owner, one.colleague, one.back, one.case, one.answered], [group, GROUP, out(r).messageId, MIRA, undefined, "@colleague_bot", Date.parse(back), "c-7", undefined]);
  b.say(COLLEAGUE, "это другому", bot, GROUP); b.say(COLLEAGUE, "⏸ Дальше без человека не отвечаю", {...bot, reply_to_message: {message_id: one.message, from: {id: BOT, is_bot: true, first_name: "Бот"}, chat: {id: GROUP, type: "supergroup"}, date: 1, text: "x"}}, GROUP); await b.pass(3000);
  assert.equal((await list())[0].answered, undefined, "said to somebody else, or the exchange is stopped");
  const answer = b.say(COLLEAGUE, "@bot вот отчёт", bot, GROUP); await b.pass(3000); [one] = await list(); assert.equal(one.answered.message, answer);
  // Without a time it is an hour, or the morning; an ordinary message is no request.
  for (let i = 0; i < 4; i++) { await end(b, group); await b.pass(5000); }   // what the colleague began
  await says(b, OWNER); const plain = await cli(b, group, "send", "--chat", String(GROUP), "--text", "Всем привет"); assert.equal(out(plain).back, undefined);
  const next = await cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot и сводку"); assert.ok(Date.parse(out(next).back) > Date.now() + HOUR - 60_000);
  assert.deepEqual((await list()).map((o: any) => o.owner), [undefined, true]);
  // Begun by the colleague alone it would be an answer; the agent says that it waits.
  await end(b, group); b.say(COLLEAGUE, "@bot что ещё?", bot, GROUP); await b.pass(5000);
  const answered = await cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot спасибо"); assert.equal(answered.exitCode, 0, String(answered.stderr)); assert.equal(out(answered).back, undefined);
  assert.equal(out(await cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot ещё график", "--case", "c-8")).back !== undefined, true); assert.equal((await list()).at(-1).case, "c-8");
}));

test("a request made by a mention in the agent's answer is written down once; an answer to the colleague that asked is none", bench(async b => {
  b.agent = () => [{after: 500, say: "@colleague_bot, посмотри, пожалуйста, договор."}];
  await end(b, group); b.say(OWNER, "@bot попроси коллегу", {}, GROUP); await b.pass(8000);
  const rows = await rpc(b, "colleagueRequests", {since: 0}); assert.equal(rows.length, 1); assert.deepEqual([rows[0].owner, rows[0].message], [true, sent(b).at(-1).id]); assert.ok(rows[0].back > Date.now());
  b.agent = () => [{after: 500, say: "@colleague_bot, готово."}];
  b.say(COLLEAGUE, "@bot сделай сводку", bot, GROUP); await b.pass(8000);
  assert.match(sent(b).at(-1).text, /готово/); assert.equal((await rpc(b, "colleagueRequests", {since: 0})).length, 1);
}));

test("a wrong case or time is told before anything is sent", bench(async b => {
  await says(b, MIRA); const before = sent(b).length;
  for (const keys of [["--case", "7"], ["--back", "завтра"], ["--back", inDays(-1)], ["--back", inDays(40)]]) assert.equal((await cli(b, group, "send", "--chat", String(GROUP), "--text", "@colleague_bot привет", ...keys)).exitCode, 2, keys.join(" "));
  assert.equal(sent(b).length, before);
}));

test("not at night: an hour later by day, nine in the morning otherwise, by the organisation's clock", () => {
  const at = (now: string, zone = "Europe/Moscow") => new Date(backAt(undefined, zone, Date.parse(now))).toISOString();
  assert.equal(at("2026-12-28T09:10:00Z"), "2026-12-28T10:10:00.000Z");
  assert.equal(at("2026-12-28T17:30:00Z"), "2026-12-29T06:00:00.000Z");   // 20:30 there: an hour later is night
  assert.equal(at("2026-12-28T23:00:00Z"), "2026-12-29T06:00:00.000Z");
  assert.equal(at("2026-12-28T17:30:00Z", "Asia/Kolkata"), "2026-12-29T03:30:00.000Z");
  assert.equal(callRefusal({case: "c-1", back: new Date(Date.now() + HOUR).toISOString()}), undefined);
});

test("a message by its number: ours, a person's, another agent's; only its author or the owner may stop", bench(async b => {
  const mira = await says(b, MIRA); const r = await cli(b, group, "send", "--chat", String(GROUP), "--text", "Ответ"); const other = b.say(COLLEAGUE, "слова", bot, GROUP), owner = b.say(OWNER, "стоп", {}, GROUP); await b.pass(3000);
  const at = (message: number, more = {}) => rpc(b, "placeMessage", {place: {chat: GROUP}, message, ...more}).then(({at: _, ...rest}: any) => rest);
  assert.deepEqual(await at(mira, {givenBy: MIRA}), {from: "person", by: MIRA, mayStop: true}); assert.deepEqual(await at(mira, {givenBy: OWNER}), {from: "person", by: MIRA, mayStop: false}); assert.equal((await at(mira)).mayStop, false);
  assert.deepEqual(await at(owner, {givenBy: MIRA}), {from: "person", by: OWNER, mayStop: true}); assert.deepEqual(await at(out(r).messageId), {from: "bot"});
  assert.deepEqual(await at(other, {givenBy: COLLEAGUE}), {from: "unknown"}); assert.deepEqual(await at(999_999), {from: "unknown"}); assert.deepEqual(await at(mira, {place: {chat: GROUP, topic: 55}}), {from: "unknown"});
  const mine = b.say(OWNER, "хватит"); await b.pass(3000); assert.deepEqual(await at(mine, {place: {person: "owner"}}), {from: "person", by: OWNER, mayStop: true}); assert.deepEqual(await at(mine, {place: {person: MIRA}}), {from: "unknown"});
}));

test("which thread leads a place; the calls are the platform's alone", bench(async b => {
  assert.deepEqual(await rpc(b, "threadOfPlace", {chat: GROUP}), {threadId: group}); assert.deepEqual(await rpc(b, "threadOfPlace", {chat: GROUP, topic: 1}), {threadId: group}); assert.deepEqual(await rpc(b, "threadOfPlace", {chat: MIRA}), {threadId: own});
  assert.deepEqual(await rpc(b, "threadOfPlace", {person: "owner"}), {threadId: "thr_owner"}); assert.deepEqual(await rpc(b, "threadOfPlace", {person: MIRA}), {threadId: own}); assert.equal(await rpc(b, "threadOfPlace", {chat: -100999, topic: 5}), null);
  for (const [method, input] of [["scheduleTerms", null], ["scheduleStops", {since: 0}], ["placeMessage", {place: {chat: GROUP}, message: 1}], ["colleagueRequests", {since: 0}], ["threadOfPlace", {chat: GROUP}]] as const)
    await assert.rejects(rpc(b, method, input, "other"), /personal_assistant_plugin_required/, method);
}));

test("a place that takes nothing is named: gone, closed, not now; a part that arrived or an unknown outcome names no other place", bench(async b => {
  const send = (...keys: string[]) => cli(b, group, "send", "--chat", String(GROUP), "--text", "Итог", ...keys), place = (r: any) => r.stdout ? out(r) : undefined;
  await says(b, OWNER);
  for (const [code, description, want] of [[403, "Forbidden: bot was kicked from the supergroup chat", "gone"], [400, "Bad Request: chat not found", "gone"], [400, "Bad Request: TOPIC_CLOSED", "blocked"], [400, "Bad Request: not enough rights to send text messages to the chat", "blocked"], [429, "Too Many Requests", "temporary"]] as const) {
    b.fail = method => /^send(?!Chat)/.test(method) ? {code, description, ...(code === 429 && {retry: 1})} as any : undefined;
    const r = await send(); assert.notEqual(r.exitCode, 0, description); assert.deepEqual(place(r), {sent: false, place: want}, description);
  }
  b.fail = () => undefined; assert.equal(out(await send()).sent, true);
  assert.deepEqual(place(await cli(b, group, "send", "--chat", "-100777000", "--text", "Итог")), {sent: false, place: "gone"}, "the bot is not there: not even tried");
  // Two messages: the second is refused, the first is in the chat.
  let n = 0; b.fail = method => /^send(?!Chat)/.test(method) && ++n === 2 ? {code: 403, description: "Forbidden: bot was kicked from the supergroup chat"} as any : undefined;
  const half = await cli(b, group, "send", "--chat", String(GROUP), "--text", "слово ".repeat(1200)); assert.notEqual(half.exitCode, 0); assert.equal(n >= 2, true); assert.equal(place(half)?.place, undefined);
  b.fail = () => undefined;
  await says(b, GUEST); assert.equal(place(await send("--text-file", "/нет/такого")), undefined, "the command is wrong, not the place");
}));
test("the kinds of failures", () => {
  const of = (code: string, detail = "", ambiguous = false, notSent = false) => troubleOf(new TelegramFailure(code, 1, ambiguous, undefined, notSent, detail));
  assert.deepEqual([of("telegram_403", "Forbidden: bot was blocked by the user"), of("telegram_403", "Forbidden: user is deactivated"), of("topic_missing"), of("telegram_network", "", true, true), of("telegram_network", "", true), of("telegram_502", "", true), of("telegram_400", "Bad Request: message is too long"), of("colleague_check_failed", "", true, true)],
    ["blocked", "gone", "blocked", "temporary", "unknown", "unknown", undefined, "temporary"]);
  assert.equal(troubleOf(Error("x")), undefined);
});

test("the last word of an ended assignment goes where its results went, by the same right, and nowhere else", bench(async b => {
  await says(b, OWNER); made(b, "auto_a"); const bound = await cli(b, group, "bind-schedule", "--automation", "auto_a", "--chat", String(OTHER)); assert.equal(bound.exitCode, 0, String(bound.stderr));
  const send = (chat: number) => cli(b, group, "send", "--chat", String(chat), "--text", "Поручение закончено"), mark = (id: string, by: string) => `[окончание поручения ${id} · по просьбе ${by}] Срок вышел`;
  await platform(b, group, mark("auto_a", String(OWNER))); const done = await send(OTHER); assert.equal(done.exitCode, 0, String(done.stderr)); assert.equal(sent(b, OTHER).at(-1).text, "Поручение закончено");
  for (const [id, by] of [["auto_b", String(OWNER)], ["auto_a", `${OWNER}, ${GUEST}`]]) { await platform(b, group, mark(id, by)); assert.notEqual((await send(OTHER)).exitCode, 0, id + by); }
  await platform(b, own, mark("auto_a", String(OWNER))); assert.notEqual((await cli(b, own, "send", "--chat", String(OTHER), "--text", "x")).exitCode, 0, "told in another conversation");
}));
