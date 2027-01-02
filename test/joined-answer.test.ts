// The owner asks; while the agent writes the answer and works on, messages of other threads and ends of subthreads join the turn. The order of steps is that of a real turn.
import test, {afterEach, beforeEach, mock} from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
beforeEach(forgetUsage); afterEach(() => mock.timers.reset());
const T = "thr_owner", ASKED = /текст, написанный перед последними шагами, в чат не ушёл/;
const FULL = "По доскам так: сорок штук лежат на складе, ещё двадцать приедут в среду, их уже оплатили. " + "Гвозди и краска есть, хватит до конца месяца, докупать ничего не надо. ".repeat(10).trim();
const think: Step = {after: 1500, tool: {type: "reasoning", id: "r"}}, work: Step = {after: 1500, tool: {type: "commandExecution", id: "c", command: "ls"}};
const quiet: Step = {after: 1000, say: "NO_REPLY"}, full: Step = {after: 2000, say: FULL};
const other = (b: Bridge): Step => ({after: 1000, run: () => b.join(T, [{type: "text", text: "по краске готово"}], {initiator: "agent", senderThreadId: "thr_kid"})});
const ended = (b: Bridge, kid: string): Step => ({after: 800, run: () => b.join(T, [{type: "text", text: "готово"}], {initiator: "system", systemMessageKind: "child-completed", senderThreadId: null,
  systemMessageSubject: {kind: "thread", threadId: kid, threadName: "Счёт", outcomes: [{threadId: kid, turnId: "turn_" + kid, status: "completed"}]}})});
const send = (b: Bridge): Step => ({after: 3000, tool: {type: "commandExecution", id: "s", command: "bb telegram-projects send"},
  run: async () => { const r = await b.cli(T, "send", "--person", "owner", "--text", FULL); assert.equal(r.exitCode, 0, String(r.stderr)); }});
async function run(steps: (b: Bridge) => Step[], then: Step[], expect: {answers: string[]; asked?: number}) {
  const b = await Bridge.open({installKind: "assistant"}); b.thread("thr_kid", {parentThreadId: T} as any); b.thread("thr_kid2", {parentThreadId: T} as any);
  let n = 0; b.agent = (words, thread) => thread !== T ? [quiet] : n++ === 0 ? steps(b) : ASKED.test(words) ? then : [quiet];
  try {
    b.start(); await b.pass(2000); const id = b.say(OWNER, "что с досками?"); await b.pass(6 * 60_000, 1000);
    const sent = ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text));
    const asked = ((b.seen["агент " + T] ?? []) as any[]).filter(m => ASKED.test(m.input.join("\n"))).length;
    const seen = sent.map(m => m.text === FULL ? "FULL" : String(m.text).slice(0, 60)), under = sent.filter(m => m.text === FULL).map(m => (m.reply_parameters?.message_id ?? m.reply_to_message_id) === id);
    assert.deepEqual(seen, expect.answers, `got ${JSON.stringify(seen)} asked ${asked} under ${under}`);
    if (expect.asked !== undefined) assert.equal(asked, expect.asked);
  } finally { await b.close(); }
}
const before = (b: Bridge): Step[] => [other(b), full, think, work, ended(b, "thr_kid"), think, full, quiet, think, work, ended(b, "thr_kid2"), think, full, work, think];
test("as it was: the agent sends the answer itself before the end: once", () => run(b => [...before(b), send(b), quiet], [quiet], {answers: ["FULL"]}));
test("the same turn without the command: the answer arrives once by itself", () => run(b => [...before(b), work, quiet], [full], {answers: ["FULL"]}));
test("the answer is written once, then others join and the agent is silent: it arrives once", () => run(b => [other(b), full, think, work, ended(b, "thr_kid"), think, quiet], [full], {answers: ["FULL"]}));
// The agent was shown that the answer did not go and said there is nothing to send: that is its decision, and nothing is sent in its place.
test("the same, and the agent asked about it is silent as well: nothing comes, and it is not asked again", () => run(b => [other(b), full, think, work, ended(b, "thr_kid"), think, quiet], [quiet], {answers: [], asked: 1}));
