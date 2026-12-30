// С183: the conversation that asked a person learns from the bridge whether there is an answer; no other one does.
import test from "node:test";
import assert from "node:assert/strict";
import {BOT, Bridge, GROUP, MIRA, OWNER} from "./whole-bridge";

const inBench = (name: string, run: (b: Bridge) => Promise<void>) => test(name, async () => {
  const b = await Bridge.open();
  try {
    const group = b.rows(`group:policy:${GROUP}:0`)[0].value as any;
    b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
    b.put(`group:policy:${MIRA}:0`, {...group, threadId: "thr_mira", chatId: MIRA, topicId: 0, privateChat: true, requireMention: false, revision: "r-mira"});
    b.thread("thr_sub", {parentThreadId: "thr_group"}); b.thread("thr_osub", {parentThreadId: "thr_owner"}); b.thread("thr_plain");
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
});
/** The agent of the thread asks Mira in the turn of the owner's message. */
async function ask(b: Bridge, thread: string, ...more: string[]) {
  let said: any;
  b.agent = (_w, at) => at !== thread ? [{after: 500, say: "NO_REPLY"}] : [{after: 1500, run: async () => { said = await b.cli(thread, "send", "--person", "Мира", "--ask", "--text", "Когда отчёт?", ...more); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(OWNER, thread === "thr_group" ? "@bot узнай у Миры" : "узнай у Миры", {}, thread === "thr_group" ? GROUP : OWNER); await b.pass(15_000);
  assert.ok(said, "the agent ran the command");
  return said as {exitCode: number; stdout?: string; stderr?: string};
}
const status = async (b: Bridge, thread: string, ...more: string[]) => {
  const r = await b.cli(thread, "ask-outcome", "--status", ...more);
  return {code: r.exitCode, error: r.stderr, ...(r.stdout && JSON.parse(r.stdout))} as any;
};
/** Mira writes; the agent of her chat passes the words on (or tries to). */
async function answer(b: Bridge, id: string, words: string) {
  let said: any;
  b.agent = (_w, at) => at !== "thr_mira" ? [{after: 500, say: "Понял."}] : [{after: 1000, run: async () => { said = await b.cli("thr_mira", "send", "--answer", id, "--text", words); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, words); await b.pass(15_000);
  return said;
}

inBench("no answer yet, then the term passes, then the answer: each is told as it is", async b => {
  const sent = await ask(b, "thr_group", "--until", "1h"); assert.equal(sent.exitCode, 0, sent.stderr);
  const {ask: id, status: hint} = JSON.parse(sent.stdout!);
  assert.match(hint, new RegExp(`ask-outcome --status --ask ${id}`));
  const first = await status(b, "thr_group");
  assert.deepEqual(first.questions.map((q: any) => [q.ask, q.to, q.question, q.delivered, q.state, q.termPassed]), [[id, "Мира", "Когда отчёт?", "yes", "waiting", undefined]]);
  assert.match(first.questions[0].says, /Мира, спрошено сегодня в .*ответа пока нет, вопрос доставлен, ждём до/);
  b.agent = () => [{after: 500, say: "NO_REPLY"}];
  await b.pass(3700_000, 5000);
  const late = await status(b, "thr_group", "--ask", id);
  assert.equal(late.questions[0].state, "waiting"); assert.equal(late.questions[0].termPassed, true);
  assert.match(late.questions[0].says, /ответа пока нет.*срок прошёл/); assert.match(late.note, /новый срок/);
  assert.equal((await answer(b, id, "В среду")).exitCode, 0);
  const done = await status(b, "thr_group");
  assert.equal(done.questions[0].state, "answered"); assert.equal(done.questions[0].answer, "В среду"); assert.ok(done.questions[0].answered);
  assert.match(done.note, /не переспрашивай/);
});

inBench("what the person wrote before the question is no answer; their other words are not told", async b => {
  b.agent = () => [{after: 500, say: "Привет."}]; b.say(MIRA, "у меня секрет"); await b.pass(10_000);
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  const early = await b.cli("thr_mira", "send", "--answer", id, "--text", "у меня секрет");
  assert.equal(early.exitCode, 1); assert.match(early.stderr!, /ещё ничего не написал/);
  b.agent = () => [{after: 500, say: "Хорошо."}]; b.say(MIRA, "ещё один секрет"); await b.pass(10_000);   // written after, but about something else
  const seen = await status(b, "thr_group");
  assert.equal(seen.questions[0].state, "waiting"); assert.doesNotMatch(JSON.stringify(seen), /секрет/);
});

inBench("only the conversation that asked sees the question, its subthread too", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  assert.equal((await status(b, "thr_sub")).questions[0].ask, id);
  for (const other of ["thr_other", "thr_owner", "thr_osub", "thr_mira", "thr_plain"]) {
    assert.deepEqual((await status(b, other)).questions, [], other);
    const named = await status(b, other, "--ask", id), none = await status(b, other, "--ask", "00000000");
    assert.equal(named.code, 1, other); assert.equal(named.error, none.error);   // a foreign one and none at all look alike
  }
});

inBench("a question from the owner's chat is seen there and from its subthread, not from a group that thread leads", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_owner")).stdout!);
  assert.equal((await status(b, "thr_owner")).questions[0].ask, id);
  assert.equal((await status(b, "thr_osub")).questions[0].ask, id);
  assert.deepEqual((await status(b, "thr_group")).questions, []);
  // The thread leads a group now: people there read its place.
  b.del("chat:binding:0"); b.put("group:thread:thr_owner", `group:policy:${GROUP}:0`);
  b.put(`group:policy:${GROUP}:0`, {...b.rows(`group:policy:${GROUP}:0`)[0].value as any, threadId: "thr_owner"});
  assert.deepEqual((await status(b, "thr_owner")).questions, []);
});

inBench("a question Telegram refused, one with an unknown outcome, and one taken back", async b => {
  b.fail = (m, body) => m === "sendMessage" && body.chat_id === MIRA ? {code: 403, description: "Forbidden: bot was blocked by the user"} : undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 1);
  assert.deepEqual((await status(b, "thr_group")).questions.map((q: any) => [q.delivered, q.state]), [["no", "not_delivered"]]);
  b.fail = (m, body) => m === "sendMessage" && body.chat_id === MIRA ? "network" : undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 1);
  assert.deepEqual((await status(b, "thr_group")).questions.map((q: any) => [q.delivered, q.state]), [["unknown", "waiting"]]);
  b.fail = () => undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 0);
  const [q] = (await status(b, "thr_group")).questions; assert.deepEqual([q.delivered, q.state], ["yes", "waiting"]);
  const own = await b.cli("thr_group", "send", "--person", "owner", "--ask", "--text", "Можно?");
  assert.equal(own.exitCode, 0, own.stderr);
  const {ask: id} = JSON.parse(own.stdout!);
  assert.equal((await status(b, "thr_group", "--ask", id)).questions[0].to, "владелец");
  assert.equal((await b.cli("thr_group", "ask-outcome", "--withdraw", "--ask", id)).exitCode, 0);
  assert.equal((await status(b, "thr_group", "--ask", id)).questions[0].state, "withdrawn");
  assert.equal(b.rows(`ask:closed:${BOT}:`).length, 1);
});
