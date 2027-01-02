// The last message of a turn ends with NO_REPLY on a line of its own. The turn has written to this place by command:
// nothing more goes there and nobody is asked. It has not: the words go without that line.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {BOT, Bridge, GROUP, MIRA, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {answerOf} from "../reply-routing";
import {finalOf} from "../turn-entry";

beforeEach(forgetUsage);
const TOPIC = 3, KID = "thr_kid";
type Place = {name: string; from: number; chat: number; thread: string; extra: any};
const OWN: Place = {name: "the owner's chat", from: OWNER, chat: OWNER, thread: "thr_owner", extra: {}};
const PERSON: Place = {name: "a person's chat", from: MIRA, chat: MIRA, thread: "thr_mira", extra: {}};
const GROUPS: Place = {name: "a topic", from: MIRA, chat: GROUP, thread: "thr_topic", extra: {is_topic_message: true, message_thread_id: TOPIC}};
const every = (name: string, run: (b: Bridge, p: Place) => Promise<void>, places = [OWN, PERSON, GROUPS]) => {
  for (const p of places) test(`${p.name}: ${name}`, async () => {
    const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
    b.thread("thr_topic"); b.thread("thr_mira");
    for (const [chat, topicId, threadId] of [[GROUP, TOPIC, "thr_topic"], [MIRA, 0, "thr_mira"]] as const) {
      b.put(`group:policy:${chat}:${topicId}`, {chatId: chat, topicId, threadId, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r" + threadId,
        ownerOnly: false, requireMention: chat < 0, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1, ...(chat === MIRA && {privateChat: true})});
      b.put("group:thread:" + threadId, `group:policy:${chat}:${topicId}`);
    }
    try { b.start(); await b.pass(2000); await run(b, p); } finally { await b.close(); }
  });
};
const chat = (b: Bridge, p: Place) => ((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.message_thread_id === p.extra.message_thread_id);
const answers = (b: Bridge, p: Place) => chat(b, p).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text)).map(m => String(m.text));
const turns = (b: Bridge, p: Place) => (b.seen["агент " + p.thread] ?? []).length;
const say = (b: Bridge, p: Place, text: string) => b.say(p.from, p.chat < 0 ? "@bot " + text : text, p.extra, p.chat);
const to = (p: Place) => p.chat < 0 ? ["--chat", String(p.chat), "--topic", String(TOPIC)] : ["--person", p === OWN ? "owner" : "Мира"];
const sends = (b: Bridge, p: Place, where: Place, text: string, code = 0): Step => ({after: 2000, tool: {type: "commandExecution"}, run: async () => {
  const r = await b.cli(p.thread, "send", ...to(where), "--text", text); assert.equal(r.exitCode === 0, code === 0, String(r.stderr)); }});
/** The agent's turn, and silence in every turn after it: a note to the agent would be seen as one more turn. */
const once = (b: Bridge, steps: Step[]) => { let begun = false; b.agent = (_words, at) => at === KID ? [{after: 3600_000}] : begun ? [{after: 500, say: "NO_REPLY"}] : (begun = true, steps); };
const END = "Отправил смету.\n\nNO_REPLY";
/** A turn begun by a person, and a turn begun by the end of the agent's own subthread. */
const person = async (b: Bridge, p: Place) => { say(b, p, "сколько досок?"); await b.pass(3 * 60_000, 20_000); };
const subthread = async (b: Bridge, p: Place) => {
  b.thread(KID, {parentThreadId: p.thread} as any); const t = b.threads.get(KID)!;
  await b.begin(KID, [{type: "text", text: "посчитай"}], {initiator: "agent", senderThreadId: p.thread}); const turnId = t.turn!;
  (b as any).end(t, turnId, "completed");
  await b.begin(p.thread, [{type: "text", text: "готово"}], {initiator: "system", systemMessageKind: "child-completed", senderThreadId: null,
    systemMessageSubject: {kind: "thread", threadId: KID, threadName: "Счёт", outcomes: [{threadId: KID, turnId, status: "completed"}]}});
  await b.pass(3 * 60_000, 20_000);
};
for (const [begins, start, places] of [["a person's turn", person, [OWN, PERSON, GROUPS]], ["a subthread's end", subthread, [PERSON, GROUPS]]] as const) {
  every(`${begins}, sent here by command: the rest stays in the thread, and the agent hears nothing of it`, async (b, p) => {
    once(b, [sends(b, p, p, "Досок 40."), {after: 1000, say: END}]); await start(b, p);
    assert.deepEqual(answers(b, p), ["Досок 40."]); assert.equal(turns(b, p), start === person ? 1 : 0, "the bridge began no turn with a note");
  }, [...places]);
  every(`${begins}, nothing sent: the words go without the line`, async (b, p) => {
    once(b, [{after: 3000, say: "Досок 40.\n\nNO_REPLY"}]); await start(b, p);
    assert.deepEqual(answers(b, p), ["Досок 40."]);
  }, [...places]);
  every(`${begins}, sent to another place: that is not «sent here»`, async (b, p) => {
    once(b, [sends(b, p, p === GROUPS ? OWN : GROUPS, "Взял."), {after: 1000, say: "Досок 40.\nNO_REPLY"}]); await start(b, p);
    assert.deepEqual(answers(b, p), ["Досок 40."]);
  }, p3(places));
  every(`${begins}, Telegram refused the command: that is not «sent here»`, async (b, p) => {
    b.fail = (method, body) => method === "sendMessage" && /^Взял/.test(String(body.text)) ? {code: 400, description: "Bad Request: refused"} : undefined;
    once(b, [sends(b, p, p, "Взял.", 1), {after: 1000, say: "Досок 40.\nNO_REPLY"}]); await start(b, p);
    assert.deepEqual(answers(b, p).filter(text => !/^Взял/.test(text)), ["Досок 40."]);
  }, [...places]);
  every(`${begins}, a file named above the line goes`, async (b, p) => {
    mkdirSync(join(b.dir, "outputs"), {recursive: true}); const file = join(b.dir, "outputs", "смета.pdf"); writeFileSync(file, "%PDF-1.4 смета");
    once(b, [{after: 3000, say: `Смета: [смета](${file})\n\nNO_REPLY`}]); await start(b, p);
    assert.equal(chat(b, p).filter(m => m.method === "sendDocument").length, 1);
    assert.doesNotMatch(JSON.stringify(chat(b, p).map(m => m.text ?? m.caption ?? "")), /NO_REPLY/);
  }, [...places]);
}
function p3(places: readonly Place[]) { return places.filter(p => p !== PERSON); }
every("four pictures in a row after a subthread: each goes once, its name without «!»", async (b, p) => {
  mkdirSync(join(b.dir, "outputs"), {recursive: true});
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const files = [1, 2, 3, 4].map(n => { const path = join(b.dir, "outputs", `вид-${n}.png`); writeFileSync(path, png); return path; });
  once(b, [{after: 3000, say: files.map((f, i) => `![Вид ${i + 1}](${f})`).join("\n")}]); await subthread(b, p);
  const seen = chat(b, p), photos = seen.reduce((n, m) => n + (m.method === "sendPhoto" ? 1 : m.method === "sendMediaGroup" ? (typeof m.media === "string" ? JSON.parse(m.media) : m.media).length : 0), 0);
  assert.equal(photos, 4, JSON.stringify(seen.map(m => m.method))); assert.doesNotMatch(JSON.stringify(seen.map(m => m.text ?? "")), /!/);
}, [PERSON, GROUPS]);

test("the word ends a message only on the last line, outside code and quotes", () => {
  for (const text of ["Пиши NO_REPLY", "Напиши\nNO_REPLY\nи всё", "> NO_REPLY", "Так:\n> NO_REPLY", "Так:\n```\nNO_REPLY", "Так:\n```\nNO_REPLY\n```", "Так:\n\n    NO_REPLY", "Так:\n`NO_REPLY`", "Готово"])
    for (const sent of [true, false]) assert.equal(answerOf(text, sent), text);
  for (const text of ["Готово\nNO_REPLY", "Готово\n\nNO_REPLY\n", "Готово\r\nNO_REPLY\r\n", "Готово\nNO_REPLY&ZeroWidthSpace;", "Готово\nNO_REPLY\nNO_REPLY"]) {
    assert.equal(answerOf(text, true), "NO_REPLY"); assert.equal(answerOf(text, false).trim(), "Готово");
  }
  assert.equal(answerOf("```\nкод\n```\nNO_REPLY", false), "```\nкод\n```");
});
test("an answer finished before something joined is not taken away by the word after the next one", () => {
  const said = {kept: {text: "Досок 40.", seq: 3}, text: "Отправил.\nNO_REPLY", seq: 9};
  assert.equal(finalOf(said, true)?.text, "Досок 40."); assert.equal(finalOf(said)?.text, "Досок 40.\n\nОтправил.");
  assert.equal(finalOf({text: "Отправил.\nNO_REPLY", seq: 9}, true), undefined);
});
