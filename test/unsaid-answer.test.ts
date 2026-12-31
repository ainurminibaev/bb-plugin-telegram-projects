// С142: a person waits, the agent writes the answer, then works on and ends with NO_REPLY: the words before that work went
// nowhere. The agent is asked once whether the person has the answer; what it says then goes under the same message.
import test, {afterEach, beforeEach, mock} from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, MIRA, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {unsaid} from "../turn-entry";

beforeEach(forgetUsage); afterEach(() => mock.timers.reset());
const TOPIC = 3, OTHER = "thr_other", ASKED = /текст, написанный перед последними шагами, в чат не ушёл/;
type Place = {name: string; from: number; chat: number; thread: string; extra: any; to: string[]};
const OWN: Place = {name: "the owner's own chat", from: OWNER, chat: OWNER, thread: "thr_owner", extra: {}, to: ["--person", "owner"]};
const PERSON: Place = {name: "a person's chat", from: MIRA, chat: MIRA, thread: "thr_mira", extra: {}, to: ["--person", "Мира"]};
const TOPICS: Place = {name: "a topic", from: MIRA, chat: GROUP, thread: "thr_topic", extra: {is_topic_message: true, message_thread_id: TOPIC},
  to: ["--chat", String(GROUP), "--topic", String(TOPIC)]};
const every = (name: string, run: (b: Bridge, p: Place) => Promise<void>, places = [OWN, PERSON, TOPICS]) => {
  for (const p of places) test(`${p.name}: ${name}`, async () => {
    const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", agentBots: "301"});
    b.thread("thr_topic"); b.thread("thr_mira"); b.thread(OTHER);
    const bind = (chat: number, topicId: number, threadId: string, more = {}) => {
      b.put(`group:policy:${chat}:${topicId}`, {chatId: chat, topicId, threadId, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r" + threadId,
        ownerOnly: false, requireMention: chat < 0, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1, ...more});
      b.put("group:thread:" + threadId, `group:policy:${chat}:${topicId}`);
    };
    bind(GROUP, TOPIC, "thr_topic"); bind(MIRA, 0, "thr_mira", {privateChat: true});
    try { b.start(); await b.pass(2000); await run(b, p); } finally { await b.close(); }
  });
};
const sent = (b: Bridge, p: Place) => ((b.seen["чат " + p.chat] ?? []) as any[])
  .filter(m => m.method === "sendMessage" && m.message_thread_id === p.extra.message_thread_id && !/^⏳/.test(m.text));
const answers = (b: Bridge, p: Place) => sent(b, p).map(m => String(m.text));
const inputs = (b: Bridge, p: Place) => ((b.seen["агент " + p.thread] ?? []) as any[]).map(m => m.input.join("\n") as string);
const asked = (b: Bridge, p: Place) => inputs(b, p).filter(text => ASKED.test(text));
const say = (b: Bridge, p: Place, text: string) => b.say(p.from, p.chat < 0 ? "@bot " + text : text, p.extra, p.chat);
/** Another thread of BB writes into the running turn. */
const joins = (b: Bridge, p: Place, text: string) => async () => {
  const t = b.threads.get(p.thread)!, input = [{type: "text", text: `[bb message from thread:${OTHER}]\n\n${text}`}], who = {initiator: "agent", senderThreadId: OTHER};
  const said = await (b.host.harness.inspection as any).registrations.hooks["message.dispatch"]({thread: {id: p.thread, projectId: t.projectId, title: t.title}, attempt: "join-turn",
    input: {blocks: input}, origin: null, originPluginId: null, queuedMessages: [], ...who});
  assert.equal(said.action, "proceed", String(said.reason)); b.join(p.thread, input, who);
};
const command = (b: Bridge, p: Place, text: string): Step => ({after: 2000, tool: {type: "commandExecution", command: "bb telegram-projects send"},
  run: async () => { const r = await b.cli(p.thread, "send", ...p.to, "--text", text); assert.equal(r.exitCode, 0, String(r.stderr)); }});
const step: Step = {after: 1000, tool: {type: "commandExecution", command: "ls"}};
/** The first turn does `first`; asked again, the agent says `then`. */
const agent = (b: Bridge, p: Place, first: Step[], then: string | Step[]) => {
  b.agent = (words, thread) => thread !== p.thread ? [{after: 500, say: "NO_REPLY"}] : ASKED.test(words) ? typeof then === "string" ? [{after: 2000, say: then}] : then : first;
};
const FULL = "По доскам так: сорок штук лежат на складе, ещё двадцать приедут в среду, их уже оплатили. " + "Гвозди и краска есть, хватит на обе комнаты. ".repeat(9).trim();
const SECOND = "Отдельно: в пятницу склад закрыт.";

every("another thread's message joins, the answer is written, a second word goes by command, NO_REPLY: both arrive, once each", async (b, p) => {
  agent(b, p, [{after: 12_000, run: joins(b, p, "в пятницу склад закрыт")}, {after: 2000, say: FULL}, command(b, p, SECOND), {after: 1000, say: "NO_REPLY"}], FULL);
  const id = say(b, p, "что с досками?"); await b.pass(90_000);
  assert.deepEqual(answers(b, p), [SECOND, FULL]);
  assert.equal(sent(b, p)[1].reply_parameters?.message_id ?? sent(b, p)[1].reply_to_message_id, id);
  assert.equal(asked(b, p).length, 1); assert.match(asked(b, p)[0], /в пятницу склад закрыт»/, "what has gone there is named");
  await b.pass(20 * 60_000, 20_000); assert.equal(answers(b, p).length, 2); assert.equal(asked(b, p).length, 1);
});

every("nothing joined and nothing was sent: the answer before the last step is not lost", async (b, p) => {
  agent(b, p, [{after: 1000, say: "Досок сорок."}, step, {after: 1000, say: "NO_REPLY"}], "Досок сорок.");
  say(b, p, "сколько досок?"); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Досок сорок."]);
});

every("a word between steps goes nowhere, and the agent is asked no more than once", async (b, p) => {
  agent(b, p, [{after: 1000, say: "Читаю описания."}, step, {after: 1000, say: "NO_REPLY"}], [{after: 1000, say: "Проверяю."}, step, {after: 1000, say: "NO_REPLY"}]);
  say(b, p, "спасибо"); await b.pass(10 * 60_000, 1000);
  assert.deepEqual(answers(b, p), []); assert.equal(asked(b, p).length, 1);
});

every("the answer went by command: neither asked nor doubled", async (b, p) => {
  agent(b, p, [{after: 1000, say: "Читаю описания."}, command(b, p, "Досок сорок."), {after: 1000, say: "NO_REPLY"}], "Досок сорок.");
  say(b, p, "сколько досок?"); await b.pass(5 * 60_000, 1000);
  assert.deepEqual(answers(b, p), ["Досок сорок."]); assert.equal(asked(b, p).length, 0);
});

every("the very words written before the step went by command: neither asked nor doubled", async (b, p) => {
  agent(b, p, [{after: 12_000, run: joins(b, p, "в пятницу склад закрыт")}, {after: 1000, say: FULL}, command(b, p, FULL), {after: 1000, say: "NO_REPLY"}], FULL);
  say(b, p, "что с досками?"); await b.pass(5 * 60_000, 1000);
  assert.deepEqual(answers(b, p), [FULL]); assert.equal(asked(b, p).length, 0);
});

every("silence without a word before it stays silence", async (b, p) => {
  agent(b, p, [step, {after: 1000, say: "NO_REPLY"}], "Лишнее.");
  say(b, p, "спасибо"); await b.pass(5 * 60_000, 1000);
  assert.deepEqual(answers(b, p), []); assert.equal(asked(b, p).length, 0);
});

every("a colleague agent is not a person who waits: silence", async (b, p) => {
  agent(b, p, [{after: 1000, say: FULL}, step, {after: 1000, say: "NO_REPLY"}], FULL);
  b.say(301, "@bot сколько досок?", {...p.extra, from: {id: 301, is_bot: true, first_name: "Агент", username: "agent_bot"}}, p.chat); await b.pass(60_000);
  assert.equal(inputs(b, p).length, 1); assert.deepEqual(answers(b, p), []); assert.equal(asked(b, p).length, 0);
}, [TOPICS]);

every("a turn that another thread began is not a person's question", async (b, p) => {
  agent(b, p, [{after: 3000, say: FULL}, step, {after: 1000, say: "NO_REPLY"}], FULL);
  await b.begin(p.thread, [{type: "text", text: `[bb message from thread:${OTHER}]\n\nпривет`}], {initiator: "agent", senderThreadId: OTHER}); await b.pass(60_000);
  assert.deepEqual(answers(b, p), []); assert.equal(asked(b, p).length, 0);
});

every("the person writes again meanwhile: the question about the first answer still comes, once, and both are answered", async (b, p) => {
  const both = "Досок сорок, гвоздей двести.";
  b.agent = (words, thread) => thread !== p.thread ? [{after: 500, say: "NO_REPLY"}] : ASKED.test(words) || /гвозд/.test(words) ? [{after: 2000, say: both}]
    : [{after: 1000, say: "Досок сорок."}, {after: 1000, tool: {type: "commandExecution", command: "ls"}, run: () => { setTimeout(() => say(b, p, "а гвоздей?"), 900); }}, {after: 1000, say: "NO_REPLY"}];
  say(b, p, "сколько досок?"); await b.pass(3 * 60_000);
  assert.equal(asked(b, p).length, 1); assert.ok(inputs(b, p).some(text => text.includes("гвоздей")));
  assert.ok(answers(b, p).length >= 1 && answers(b, p).every(text => text === both), String(answers(b, p)));
});

test("a short word is asked about only when the message was to the agent, and not when what was sent may be the answer", () => {
  const said = {text: "NO_REPLY", seq: 5, passed: "Читаю описания."};
  assert.ok(unsaid(said, [])); assert.equal(unsaid(said, [], true), undefined);
  assert.equal(unsaid(said, ["досок сорок"]), undefined); assert.ok(unsaid({...said, others: true}, ["досок сорок"]));
  assert.ok(unsaid({...said, passed: FULL}, ["досок сорок"], true)); assert.equal(unsaid({...said, text: "Готово."}, []), undefined);
  assert.equal(unsaid({...said, others: true}, ["читаю описания и пишу"]), undefined); assert.equal(unsaid({text: "NO_REPLY"}, []), undefined);
});
