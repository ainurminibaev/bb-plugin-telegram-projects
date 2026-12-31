// С183: a person asked in a group answers there with an ordinary message. The platform learns that something was written, not what.
import test from "node:test";
import assert from "node:assert/strict";
import {BOT, Bridge, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";
import {whomAsked} from "../ask-news";
import {pendingGroupKey} from "../rights";

const inBench = (name: string, run: (b: Bridge) => Promise<void>, settings: any = {}) => test(name, async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...settings});
  try {
    b.put(`visibility:${BOT}:privacy`, false);   // the bot gets every message of its groups
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
});
const news = async (b: Bridge, threadId: string, asks: {id: string; after?: number}[], pluginId = "personal-assistant") =>
  await b.host.harness.behavior.callRpc("askNews", {threadId, asks}, {experimental_caller: {kind: "plugin", pluginId}} as any) as any;
const one = async (b: Bridge, id: string, after?: number, threadId = "thr_group") => (await news(b, threadId, [{id, ...(after && {after})}]))[id];
/** The agent of a thread runs `send` in a turn of the owner's message. */
async function send(b: Bridge, thread: string, chat: number, ...argv: string[]) {
  let said: any;
  b.agent = (_w, at) => at !== thread || said ? [{after: 500, say: "NO_REPLY"}] : [{after: 1500, run: async () => { said = await b.cli(thread, "send", ...argv); }, tool: {type: "commandExecution", command: "bb telegram-projects send"}}, {after: 500, say: "NO_REPLY"}];
  b.say(OWNER, chat < 0 ? "@bot спроси" : "спроси", {}, chat); await b.pass(15_000);
  assert.ok(said, "the agent ran the command");
  return {code: said.exitCode, error: String(said.stderr ?? ""), ...(said.stdout && JSON.parse(said.stdout))} as any;
}
const inGroup = (b: Bridge, ...more: string[]) => send(b, "thr_group", GROUP, "--chat", String(GROUP), "--ask", "--text", "Когда отгрузка?", ...more);
const write = async (b: Bridge, from: number, text: string, extra: any = {}, chat = GROUP) => { const id = b.say(from, text, extra, chat); await b.pass(1500); return id; };

inBench("the person asked writes there without the bot's name: new, by number; others' words do not count", async b => {
  const before = await write(b, MIRA, "доброе утро"); await write(b, GUEST, "и вам");
  const q = await inGroup(b, "--whom", "Мира"); assert.equal(q.code, 0, q.error);
  assert.deepEqual(await one(b, q.ask), {state: "none"});
  await write(b, GUEST, "отгрузка в среду"); assert.deepEqual(await one(b, q.ask), {state: "none"}, "somebody else");
  const said = await write(b, MIRA, "В среду"); assert.ok(said > q.messageId && before < q.messageId);
  assert.deepEqual(await one(b, q.ask), {state: "new", count: 1, messages: [said], last: said});
  assert.deepEqual(await one(b, q.ask, said), {state: "none"}, "after the boundary");
  const later = await write(b, MIRA, "то есть в четверг");
  assert.deepEqual(await one(b, q.ask, said), {state: "new", count: 1, messages: [later], last: later});
  assert.doesNotMatch(JSON.stringify(await one(b, q.ask)), /сред|четверг/);
  let told: any;   // in a turn of somebody with the tools: a guest's turn is not told of messages
  b.agent = (_w, at) => at === "thr_group" ? [{after: 500, run: async () => { told = JSON.parse((await b.cli("thr_group", "ask-outcome", "--status", "--ask", q.ask)).stdout!); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}] : [];
  b.say(MIRA, "@bot что там", {}, GROUP); await b.pass(10_000);
  assert.equal(told.questions[0].news, "new"); assert.deepEqual(told.questions[0].messages, (await one(b, q.ask)).messages);   // both say the same
  assert.doesNotMatch(JSON.stringify(told), /ответа пока нет, вопрос|сред|четверг/);
  const state = JSON.parse((await b.cli("thr_group", "ask-outcome", "--status", "--ask", q.ask)).stdout!).questions[0];
  assert.equal(state.to, "Мира"); assert.equal(state.state, "waiting", "an ordinary message closes nothing");
  const other = await b.cli("thr_other", "ask-outcome", "--status"); assert.doesNotMatch(JSON.stringify(other), /Мира/);
});

inBench("nobody named: only replies to the question itself, from anybody", async b => {
  await write(b, MIRA, "утро");
  const q = await inGroup(b); assert.equal(q.code, 0, q.error);
  await write(b, MIRA, "В среду"); assert.deepEqual(await one(b, q.ask), {state: "unknown"}, "not «none»: whose word would be the answer is not known");
  const said = await write(b, GUEST, "В среду", {reply_to_message: {message_id: q.messageId, date: 1, chat: {id: GROUP, type: "supergroup"}, from: {id: MIRA, first_name: "x"}, text: "Когда"}});
  assert.deepEqual(await one(b, q.ask), {state: "new", count: 1, messages: [said], last: said});
  assert.deepEqual(await one(b, q.ask, said), {state: "unknown"});
});

inBench("25 messages in two goes: the earliest 20, then the rest; no message is skipped", async b => {
  await write(b, MIRA, "утро");
  const q = await inGroup(b, "--whom", String(MIRA)), ids: number[] = []; assert.equal(q.code, 0, q.error);
  for (let i = 0; i < 25; i++) ids.push(b.say(MIRA, "строка " + i, {}, GROUP)); await b.pass(5000);
  const first = await one(b, q.ask); assert.deepEqual(first, {state: "new", count: 25, messages: ids.slice(0, 20), last: ids[19], more: true});
  assert.deepEqual(await one(b, q.ask, first.last), {state: "new", count: 5, messages: ids.slice(20), last: ids[24]});
});

inBench("into a person's private chat: never visible, for the owner's conversation too", async b => {
  const q = await send(b, "thr_group", GROUP, "--person", "Мира", "--ask", "--text", "Когда отгрузка?"); assert.equal(q.code, 0, q.error);
  assert.deepEqual(await one(b, q.ask), {state: "not_visible"});
  const own = await send(b, "thr_owner", OWNER, "--person", "Мира", "--ask", "--text", "А приёмка?"); assert.equal(own.code, 0, own.error);
  assert.deepEqual(await one(b, own.ask, undefined, "thr_owner"), {state: "not_visible"});
});

inBench("into a group the asking one does not read: not visible; from the owner's chat it is, until that group is closed", async b => {
  await write(b, MIRA, "утро", {}, OTHER);
  const q = await send(b, "thr_group", GROUP, "--chat", String(OTHER), "--ask", "--text", "Когда отгрузка?"); assert.equal(q.code, 0, q.error);
  const own = await send(b, "thr_owner", OWNER, "--chat", String(OTHER), "--ask", "--whom", "Мира", "--text", "А приёмка?"); assert.equal(own.code, 0, own.error);
  const said = await write(b, MIRA, "В среду", {}, OTHER);
  assert.deepEqual(await one(b, q.ask), {state: "not_visible"}, "no count, no numbers");
  const of = () => one(b, own.ask, undefined, "thr_owner");
  assert.deepEqual(await of(), {state: "new", count: 1, messages: [said], last: said});
  assert.deepEqual(await news(b, "thr_group", [{id: own.ask}, {id: "deadbeef"}]), {[own.ask]: {state: "not_yours"}, deadbeef: {state: "not_yours"}});
  b.put(`visibility:${BOT}:privacy`, true); assert.deepEqual(await of(), {state: "not_visible"}, "the bot no longer gets ordinary messages");
});

inBench("access is asked at the call: a chat closed after the question is not visible any more", async b => {
  const share = (memory: string) => b.access(GROUP, {data: "insiders", memory});
  await write(b, MIRA, "утро", {}, OTHER); share("shared");
  const q = await send(b, "thr_group", GROUP, "--chat", String(OTHER), "--ask", "--whom", "Мира", "--text", "Когда отгрузка?"); assert.equal(q.code, 0, q.error);
  const own = await send(b, "thr_owner", OWNER, "--chat", String(OTHER), "--ask", "--whom", "Мира", "--text", "А приёмка?"); assert.equal(own.code, 0, own.error);
  const said = await write(b, MIRA, "В среду", {}, OTHER), seen = {state: "new", count: 1, messages: [said], last: said};
  share("shared"); assert.deepEqual(await one(b, q.ask), seen, "this group reads the other ones now");
  share("separate"); assert.deepEqual(await one(b, q.ask), {state: "not_visible"}, "its own memory only");
  const of = () => one(b, own.ask, undefined, "thr_owner"); assert.deepEqual(await of(), seen);
  b.put(pendingGroupKey(BOT, OTHER), {}); assert.deepEqual(await of(), {state: "not_visible"}, "the group waits for the owner's word");
  b.del(pendingGroupKey(BOT, OTHER)); assert.deepEqual(await of(), seen, "open again");
});

inBench("a question of another shape is unknown, never none; an answered one is closed", async b => {
  await write(b, MIRA, "утро");
  const q = await inGroup(b, "--whom", "Мира"), key = `send:ask:${BOT}:${q.ask}`, kept = b.rows(key)[0].value as any;
  assert.deepEqual(kept.posted, {chat: GROUP, topic: 0, messages: [q.messageId]}); assert.deepEqual(kept.whom, {id: MIRA, name: "Мира"});
  b.put("group:moved:-77", GROUP);
  for (const posted of [undefined, {chat: GROUP, messages: [q.messageId]}, {chat: GROUP, topic: 0, messages: []}, {chat: -77, topic: 0, messages: [5]}]) {
    b.put(key, {...kept, posted}); assert.deepEqual(await one(b, q.ask), {state: "unknown"}, JSON.stringify(posted));
  }
  b.put(key, {...kept, posted: {...kept.posted, topic: 40}}); b.put(`group:topic-missing:${BOT}:${GROUP}:40`, 1); assert.deepEqual(await one(b, q.ask), {state: "unknown"}, "a deleted topic");
  b.put(key, {...kept, posted: {...kept.posted, blind: true}}); assert.deepEqual(await one(b, q.ask), {state: "not_visible"});
  b.put(key, {...kept, nothing: true}); assert.deepEqual(await one(b, q.ask), {state: "closed"});
  b.del(key); b.put(`send:ask-closed:${BOT}:${q.ask}`, {ask: kept, at: Date.now()});
  await assert.rejects(news(b, "thr_group", [{id: q.ask}], "another-plugin"), /personal_assistant_plugin_required/);
});

inBench("whom: nobody or two found, or no group — nothing is sent, and no other name is told", async b => {
  await write(b, MIRA, "утро"); await write(b, GUEST, "утро", {}, OTHER);
  const sent = () => ((b.seen["чат " + GROUP] ?? []) as any[]).filter(m => m.method === "sendMessage" && /отгрузка/.test(m.text)).length;
  for (const who of ["Неизвестный", "Гость", String(GUEST), "987654"]) {
    const r = await inGroup(b, "--whom", who); assert.equal(r.code, 1, who); assert.match(r.error, /^whom_not_found/); assert.doesNotMatch(r.error, /Мира|Гость/);
  }
  for (const more of [["--person", "Мира", "--ask", "--whom", "Мира"], ["--chat", String(GROUP), "--whom", "Мира"]]) {
    const r = await send(b, "thr_group", GROUP, ...more, "--text", "Когда отгрузка?"); assert.equal(r.code, 2); assert.match(r.error, /^whom_only_with_a_group_question/);
  }
  assert.equal(sent(), 0); assert.equal(b.rows(`send:ask:${BOT}:`).length, 0);
});

test("whom: a name that fits two is refused without their names; a number is looked up as a name is", () => {
  const known = [{id: 1, name: "Мира Белова"}, {id: 2, name: "Мира Серова"}, {id: 1, name: "мира б."}];
  const two = whomAsked(known, "Мира") as any; assert.match(two.refusal, /^whom_ambiguous/); assert.doesNotMatch(two.refusal, /Белова|Серова/);
  for (const who of ["Мира Серова", "Мире Серовой", "серова"]) assert.deepEqual(whomAsked(known, who), {id: 2, name: "Мира Серова"}, who);
  assert.match((whomAsked(known, "Мира Котова") as any).refusal, /^whom_not_found/, "another person of the same first name"); assert.deepEqual(whomAsked(known, "1"), {id: 1, name: "Мира Белова"});
  assert.match((whomAsked(known, "3") as any).refusal, /^whom_not_found/); assert.match((whomAsked(known, " ") as any).refusal, /^whom_not_found/);
});

const HINT = /реакция человека ответом замечены не будут/;
const asks = (b: Bridge) => ((b.seen["чат " + GROUP] ?? []) as any[]).filter(m => m.method === "sendMessage" && /Когда отгрузка/.test(m.text)).length;
inBench("--for names one certain person: the question is to them; the mention and the text are as they were", async b => {
  const q = await inGroup(b, "--for", "Мира"); assert.equal(q.code, 0, q.error); assert.equal(q.hint, undefined); assert.equal(asks(b), 1);
  assert.deepEqual(await one(b, q.ask), {state: "none"});
  await write(b, GUEST, "в среду"); assert.deepEqual(await one(b, q.ask), {state: "none"}, "somebody else");
  const said = await write(b, MIRA, "В среду"); assert.deepEqual(await one(b, q.ask), {state: "new", count: 1, messages: [said], last: said});
});

inBench("two under one name, or nobody certain: the question goes once with nobody asked by name, and the agent is told what that means", async b => {
  await b.say(108, "привет", {from: {id: 108, is_bot: false, first_name: "Мира", last_name: "Вторая"}}, GROUP); await b.pass(1500);
  for (const more of [["--for", "Мира"], ["--for", "999"], []]) {
    const before = asks(b), q = await inGroup(b, ...more); assert.equal(q.code, 0, q.error); assert.equal(asks(b), before + 1);
    assert.match(q.hint, HINT); assert.match(q.hint, /повторять его не нужно/); assert.doesNotMatch(q.hint, /Мира|Вторая/);
    await write(b, MIRA, "В среду"); assert.deepEqual(await one(b, q.ask), {state: "unknown"});
  }
});

inBench("both keys: --whom decides", async b => {
  await write(b, GUEST, "привет");
  const q = await inGroup(b, "--for", "Мира", "--whom", String(GUEST)); assert.equal(q.code, 0, q.error); assert.equal(q.hint, undefined);
  await write(b, MIRA, "В среду"); assert.deepEqual(await one(b, q.ask), {state: "none"});
  const said = await write(b, GUEST, "В пятницу"); assert.deepEqual(await one(b, q.ask), {state: "new", count: 1, messages: [said], last: said});
});

inBench("a private chat and the owner: no such line", async b => {
  for (const who of ["Мира", "owner"]) { const q = await send(b, "thr_group", GROUP, "--person", who, "--ask", "--text", "Когда отгрузка?"); assert.equal(q.code, 0, q.error); assert.ok(q.ask); assert.equal(q.hint, undefined, who); }
});

inBench("the question calls another agent: no such line", async b => {
  b.say(301, "готов", {from: {id: 301, is_bot: true, first_name: "Агент", username: "kid_bot"}}, GROUP); await b.pass(1500);
  const q = await send(b, "thr_group", GROUP, "--chat", String(GROUP), "--ask", "--text", "@kid_bot, когда отгрузка?"); assert.equal(q.code, 0, q.error); assert.equal(q.hint, undefined);
}, {agentBots: "301"});
