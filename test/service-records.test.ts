// A record of the bridge's own must not turn up in a list of something else: the lists are taken by the beginning of the key.
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {agencyIntegration} from "../agency-integration";
import {forumNameKey} from "../forum-defaults";
import {scheduleRequesterKey} from "../send-command";
import {forgetAsked} from "../topic-gone";
import {setTopicMode} from "../topic-mode";
import {messageWaits} from "../turn-askers";
import {Bridge, BOT, GROUP, MIRA, OWNER} from "./whole-bridge";

const TOPIC = 7, topic = "thr_topic", PROJECT = {key: "proj", name: "Стройка", threadId: 40, creating: false};
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  forgetAsked();
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try {
    const policy = b.rows(`group:policy:${GROUP}:0`)[0].value;
    b.thread(topic); b.put(`group:policy:${GROUP}:${TOPIC}`, {...policy, topicId: TOPIC, threadId: topic, revision: "r7"});
    b.put("group:thread:" + topic, `group:policy:${GROUP}:${TOPIC}`); b.put(forumNameKey(BOT, GROUP, TOPIC), {name: "Снабжение", update: 1});
    b.schedules = [{id: "auto_stock", name: "Остатки на складе", thread: topic, enabled: true}];
    b.put(scheduleRequesterKey(BOT, topic, "auto_stock"), MIRA); b.put("topic:proj", PROJECT);
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
const store = (b: Bridge) => ({list: (p: string) => b.rows(p), get: (k: string) => b.rows(k).find(r => r.key === k)?.value, put: (k: string, v: unknown) => b.put(k, v)}) as any;
/** What the installer, the acceptance and the owner's code command ask for. */
async function works(b: Bridge) {
  const status = await (b as any).host.harness.behavior.callRpc("status", null);
  assert.deepEqual(status.topics, [PROJECT]);
  assert.equal(status.chatBindings.find((x: any) => x.topicId === 0)?.threadId, "thr_owner", "the owner's chat is known");
  assert.deepEqual(agencyIntegration(store(b)).capabilities(true).destinations, []);
  const listed = await b.cli("thr_owner", "status"); assert.equal(listed.exitCode, 0, String(listed.stderr));
}
const waiting = {id: "q1", threadId: "thr_one", senderThreadId: "thr_two", createdAt: Date.now(), content: [{text: "передай"}]};
const stopped = (b: Bridge) => assert.deepEqual(b.schedules.filter(s => s.enabled), []);
const told = (b: Bridge) => ((b.seen["чат " + MIRA] ?? []) as any[]).filter(m => /«Снабжение»/.test(m.text)).length;

test("a schedule of a deleted topic was stopped: the status and the lists of topics work", bench(async b => {
  await works(b);
  b.fail = (method, body) => method === "sendMessage" && body.message_thread_id === TOPIC ? {code: 400, description: "Bad Request: message thread not found"} : undefined;
  assert.equal(await b.due(topic, "auto_stock"), "reject"); await works(b);
  await b.pass(10_000); stopped(b); assert.equal(told(b), 1); await works(b);
}));

test("records of an earlier version: moved at the start, the unfinished work goes on, nobody is told twice", bench(async b => {
  b.put(`topic:retire:${BOT}:${GROUP}:${TOPIC}`, {chat: GROUP, topic: TOPIC, name: "Снабжение", at: Date.now()});
  b.put(`topic:retire-told:${BOT}:auto_stock`, `${GROUP}:${TOPIC}`); b.put(`group:topic-missing:${BOT}:${GROUP}:${TOPIC}`, Date.now());
  b.put('queue:sent:["thr_one":old', {sender: "thr_two", at: Date.now(), text: "раньше"});
  await b.restart(); await b.pass(2000); await works(b);
  assert.deepEqual([...b.rows("topic:retire"), ...b.rows("queue:")], []); assert.deepEqual(b.rows("waited:").map(r => r.key), ['waited:["thr_one":old']);
  await b.pass(10_000); stopped(b); assert.equal(told(b), 0, "told already"); await works(b);
}));

test("a topic has a leader of its own: the status and the lists of topics work", bench(async b => {
  setTopicMode(store(b), BOT, GROUP, TOPIC, "lead", OWNER, []); await works(b);
}));

test("a message one thread left waiting for another is not a notification to send", bench(async b => {
  messageWaits(store(b), waiting, "waits"); assert.deepEqual(b.rows("queue:"), []); await works(b);
}));

test("no record begins with the beginning of another list", () => {
  // Read with these in mind: lists that sort their rows by the key, or whose every record has the same shape.
  const known = /^chat:$|^chat:out:$|^chat:pair:$|^employee:$|^topic:$/;
  const source = readdirSync(".").filter(f => f.endsWith(".ts")).map(f => readFileSync(f, "utf8")).join("\n").replace(/export function moveRecords[^]*?\n}\n/, "");
  const all = (re: RegExp, n: number) => [...new Set([...source.matchAll(re)].map(m => m[n]))].filter(Boolean);
  const lists = all(/\.list(?:<(?:[^()<>]|<[^<>]*>)*>)?\(\s*(["`'])([^"`'$]*)/g, 2), keys = all(/(["`'])((?:[a-z][a-z0-9-]*:)+)/g, 2);
  assert.ok(lists.length > 40 && keys.length > 100, `${lists.length} lists, ${keys.length} keys`);
  assert.deepEqual(lists.filter(l => !known.test(l)).flatMap(l => keys.filter(k => k !== l && k.startsWith(l)).map(k => `${k} in ${l}`)), []);
  assert.doesNotMatch(source.replace(/export const projectTopics.*/, ""), /\.list(<Topic>)?\(["'`]topic:["'`]\)/, "project topics are read by projectTopics");
});
