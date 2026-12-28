// С168 on the whole bridge: who may take a question to the owner back after its conversation got another thread.
import test from "node:test";
import assert from "node:assert/strict";
import {conversationMoved} from "../conversation-address";
import {BOT, Bridge, GROUP, GUEST, OWNER} from "./whole-bridge";

const bench = async (run: (b: Bridge) => Promise<void>, settings = {}) => { const b = await Bridge.open(settings); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };
const HOUR = 3600_000, QUESTION = "Уволить подрядчика?", ANSWER = "после праздников";
type Place = {chat: number; topic: number};
/** A question the owner's conversation asked an hour ago from thr_before. */
function asked(b: Bridge, answered = false, at = Date.now() - HOUR) {
  if (!answered) b.put(`send:ask:${BOT}:q1`, {id: "q1", target: OWNER, origin: {chat: OWNER, topic: 0}, question: QUESTION, at, originThread: "thr_before"});
  b.put(`ask:owner-card:${BOT}:${OWNER}:0:42`, {owner: OWNER, ask: "q1", message: 42, at, thread: "thr_before", ...(answered && {acceptedUpdate: 1, said: ANSWER})});
}
const rowsOf = (b: Bridge) => ({get: (k: string) => b.rows(k).find(r => r.key === k)?.value, put: (k: string, v: unknown) => b.put(k, v), list: (p: string) => b.rows(p),
  del: (k: string) => { b.host.bb.storage.database().prepare("DELETE FROM state WHERE key=?").run(k); }});
/** What the bridge does when a place gets another thread. */
const moved = (b: Bridge, place: Place, from: string, to: string) => conversationMoved(rowsOf(b) as never, {channel: "telegram", ...place}, from, to);
/** The command as the agent of this thread runs it in a turn. */
async function take(b: Bridge, thread: string, chat: number, from: number, ...more: string[]) {
  let said: any;
  b.agent = () => [{after: 1700, run: async () => { said = await b.cli(thread, "ask-outcome", "--withdraw", ...more); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
  b.say(from, chat < 0 ? "@bot сделай" : "сделай", {}, chat); await b.pass(25_000);
  assert.ok(said, "the agent ran the command");
  return {code: said.exitCode as number, text: String(said.stdout ?? "") + String(said.stderr ?? "")};
}

for (const answered of [false, true]) test(`a group led by a new thread learns nothing of the owner's question its former thread asked: ${answered ? "answered" : "open"}`, () => bench(async b => {
  asked(b, answered);   // the owner's chat was led by thr_before; it leads the group next, and thr_group after it
  moved(b, {chat: GROUP, topic: 0}, "thr_before", "thr_group");
  for (const more of [[], ["--ask", "q1"]]) {
    const r = await take(b, "thr_group", GROUP, GUEST, ...more);
    assert.equal(r.code, 1); assert.match(r.text, /not_your_question|no_open_question/);
    assert.ok(!r.text.includes(QUESTION) && !r.text.includes(ANSWER), r.text);
  }
}, {installKind: "employee", leadsChatsByDefault: "no"}));

for (const topic of [0, 7]) test(`the owner's ${topic ? "topic" : "chat"} takes back the question of its former thread, and only one asked before the change`, () => bench(async b => {
  if (topic) { b.thread("thr_topic"); b.put(`chat:binding:${topic}`, {topicId: topic, projectId: "proj", threadId: "thr_topic", ready: true, revision: "r-topic", cursor: 0}); }
  const thread = topic ? "thr_topic" : "thr_owner";
  const run = async (from: string) => { const r = await b.cli(from, "ask-outcome", "--withdraw", "--ask", "q1") as any; return String(r.stdout ?? "") + String(r.stderr ?? ""); };
  asked(b, false, Date.now() + HOUR); moved(b, {chat: OWNER, topic}, "thr_before", thread);
  assert.match(await run(thread), /not_your_question/, "asked after the thread had left");
  asked(b); moved(b, {chat: OWNER, topic}, "thr_before", thread);
  if (topic) assert.match(await run("thr_owner"), /not_your_question/, "another conversation of the owner");
  assert.match(await run("thr_group"), /not_your_question/);
  assert.match(await run(thread), /"withdrawn":"q1"/);
  asked(b, true); b.host.bb.storage.database().prepare("DELETE FROM state WHERE key=?").run(`send:ask:${BOT}:q1`);
  moved(b, {chat: OWNER, topic}, "thr_before", thread);
  assert.ok((await run(thread)).includes(ANSWER), "its answer is named to the same conversation");
}));

test("/new in the owner's chat: the new thread takes the question back, its buttons go", () => bench(async b => {
  let sent: any;
  b.agent = () => [{after: 1700, run: async () => { sent = await b.cli("thr_owner", "send", "--person", "owner", "--ask", "--text", QUESTION); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
  b.say(OWNER, "спроси"); await b.pass(25_000);
  const id = JSON.parse(sent.stdout).ask as string;
  b.agent = () => [{after: 1000, say: "Здравствуйте."}];
  b.say(OWNER, "/new"); await b.pass(8000); b.say(OWNER, "привет"); await b.pass(20_000);
  const now = [...b.threads.keys()].filter(t => !["thr_owner", "thr_group", "thr_other"].includes(t));
  assert.equal(now.length, 1, "a new thread leads the chat");
  const r = await take(b, now[0], OWNER, OWNER, "--ask", id);
  assert.equal(r.code, 0, r.text); assert.match(r.text, /Кнопок под вопросом больше нет/);
  const edit = (b.seen["чат " + OWNER] as any[]).filter(m => m.method === "editMessageReplyMarkup").at(-1);
  assert.equal(edit.reply_markup.inline_keyboard[0][0].text, "Ответ больше не нужен");
}));
