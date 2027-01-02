// Telegram takes three files of four: the three arrive once, and people read which one did not, once, where they waited.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {BOT, Bridge, GROUP, MIRA, OWNER, PIXEL, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";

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
const say = (b: Bridge, p: Place, text: string) => b.say(p.from, p.chat < 0 ? "@bot " + text : text, p.extra, p.chat);
/** The agent's turn, then silence; what it is told later is kept. */
const once = (b: Bridge, steps: Step[]) => { const told: string[] = []; let begun = false;
  b.agent = (words, at) => at === KID ? [{after: 3600_000}] : begun ? (told.push(String(words)), [{after: 500, say: "NO_REPLY"}]) : (begun = true, steps); return told; };
const person = async (b: Bridge, p: Place) => { say(b, p, "сколько досок?"); await b.pass(3 * 60_000, 20_000); };
const subthread = async (b: Bridge, p: Place) => {
  b.thread(KID, {parentThreadId: p.thread} as any); const t = b.threads.get(KID)!;
  await b.begin(KID, [{type: "text", text: "посчитай"}], {initiator: "agent", senderThreadId: p.thread}); const turnId = t.turn!;
  (b as any).end(t, turnId, "completed");
  await b.begin(p.thread, [{type: "text", text: "готово"}], {initiator: "system", systemMessageKind: "child-completed", senderThreadId: null,
    systemMessageSubject: {kind: "thread", threadId: KID, threadName: "Счёт", outcomes: [{threadId: KID, turnId, status: "completed"}]}});
  await b.pass(3 * 60_000, 20_000);
};
const LINE = "Не отправилось: вид-3.png. Telegram не принял этот файл.";
const BAD = {code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS"};
const four = (b: Bridge) => { mkdirSync(join(b.dir, "outputs"), {recursive: true});
  return [1, 2, 3, 4].map(n => { const path = join(b.dir, "outputs", `вид-${n}.png`); writeFileSync(path, PIXEL); return path; }); };
const answer = (files: string[]) => "Четыре вида.\n\n" + files.map((f, i) => `![Вид ${i + 1}](${f})`).join("\n");
/** Every picture that is in the chat, by its file. */
const pictures = (b: Bridge, p: Place) => chat(b, p).filter(m => !m["отказ"] && !m.обрыв).flatMap(m => m.method === "sendPhoto" ? [String(m.photo)] :
  m.method === "sendMediaGroup" ? m.media.map((_: any, i: number) => String(m["media" + i])) : []).map(s => /вид-\d/.exec(s)?.[0] ?? s).sort();
const words = (b: Bridge, p: Place) => chat(b, p).map(m => String(m.text ?? "")).join("\n");
const lines = (b: Bridge, p: Place) => words(b, p).split("Не отправилось").length - 1;
for (const [begins, start, places] of [["a person's turn", person, [OWN]], ["a subthread's end", subthread, [PERSON, GROUPS]]] as const) {
  every(`${begins}: one picture of four is refused, three go, one line about the fourth`, async (b, p) => {
    let bad = 0; const told = once(b, [{after: 1000, say: answer(four(b))}]);
    b.fail = (m, body) => m === "sendMediaGroup" ? BAD : m === "sendPhoto" && /вид-3/.test(String(body.photo)) ? (bad++, BAD) : undefined;
    await start(b, p); await b.pass(10 * 60_000, 60_000);
    assert.deepEqual(pictures(b, p), ["вид-1", "вид-2", "вид-4"]); assert.equal(bad, 1);
    assert.equal(lines(b, p), 1, words(b, p)); assert.ok(words(b, p).includes(LINE), words(b, p));
    assert.equal(told.length, 1, JSON.stringify(told)); assert.match(told[0], /вид-3\.png: Telegram (не принял|отказал)/); assert.match(told[0], /сказано, что Telegram не принял: вид-3\.png/);
  }, [...places]);
  every(`${begins}: Telegram asks to wait and then takes the four, no line`, async (b, p) => {
    let asked = 0; const told = once(b, [{after: 1000, say: answer(four(b))}]);
    b.fail = m => m === "sendMediaGroup" && !asked++ ? {code: 429, description: "Too Many Requests", retry: 5} : undefined;
    await start(b, p); await b.pass(10 * 60_000, 20_000);
    assert.equal(asked, 2); assert.deepEqual(pictures(b, p), ["вид-1", "вид-2", "вид-3", "вид-4"]); assert.equal(lines(b, p), 0); assert.deepEqual(told, []);
  }, [...places]);
  every(`${begins}: no answer from Telegram, so the set is not sent again in any form`, async (b, p) => {
    let asked = 0; once(b, [{after: 1000, say: answer(four(b))}]);
    b.fail = m => /^send(MediaGroup|Photo)$/.test(m) ? (asked++, "network") : undefined;
    await start(b, p); await b.pass(10 * 60_000, 60_000);
    assert.equal(asked, 1); assert.equal(lines(b, p), 0, words(b, p));
  }, [...places]);
  every(`${begins}: the only picture is refused, the words still go with one line`, async (b, p) => {
    const files = four(b); once(b, [{after: 1000, say: `Вид готов.\n\n![Вид 3](${files[2]})`}]);
    b.fail = m => m === "sendPhoto" ? BAD : undefined;
    await start(b, p); await b.pass(10 * 60_000, 60_000);
    assert.deepEqual(pictures(b, p), []); assert.match(words(b, p), /Вид готов/); assert.equal(lines(b, p), 1, words(b, p)); assert.ok(words(b, p).includes(LINE));
  }, [...places]);
}
