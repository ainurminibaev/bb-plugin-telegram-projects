// С179: the machine of the agents does not answer when a message is given to BB. The message goes again soon, then ever more
// rarely; when BB has it after all, there is no second turn.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, MIRA, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {tookIt} from "../lost-session";

beforeEach(forgetUsage);
const away = () => Object.assign(Error("Host is not connected"), {status: 502});
const answers = (b: Bridge, chat = GROUP) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text)).map(m => ({text: String(m.text), to: m.reply_parameters?.message_id}));
const given = (b: Bridge, thread = "thr_group") => ((b.seen["агент " + thread] ?? []) as any[]).map(g => JSON.stringify(g.input));
async function open() {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.agent = () => [{after: 2000, say: "Ответ."}];
  b.start(); await b.pass(2000);
  return b;
}

test("the machine is away for 40 seconds: the answer comes soon after it is back, once, and no line of the chat is lost", async () => {
  const b = await open();
  try {
    const back = Date.now() + 40_000; let tries: number[] = [];
    b.refuse = () => { tries.push(Date.now()); if (Date.now() < back) throw away(); return false; };
    b.say(MIRA, "насос увезли в ремонт", {}, GROUP); await b.pass(500);
    const asked = b.say(MIRA, "@bot что с насосом?", {}, GROUP);
    await b.pass(115_000, 500);
    const got = answers(b);
    assert.equal(got.length, 2, JSON.stringify(got)); assert.match(got[0].text, /отвечу на него позже сам, повторять не нужно/);
    assert.deepEqual(got[1], {text: "Ответ.", to: asked});
    assert.ok(tries.at(-1)! - back < 75_000, "given again about a minute after the machine is back");
    assert.match(given(b).at(-1)!, /насос увезли в ремонт/);
    await b.pass(20 * 60_000, 1000);
    assert.equal(answers(b).length, 2, "nothing is said twice"); assert.equal(b.threads.get("thr_group")!.events.filter((e: any) => e.type === "turn/started").length, 1);
  } finally { await b.close(); }
});

test("the machine is away for 10 minutes: the pauses grow, the person is told once, the owner hears the reason, then one answer", async () => {
  const b = await open();
  try {
    const from = Date.now(), tries: number[] = [];
    b.refuse = () => { tries.push(Date.now() - from); if (Date.now() - from < 600_000) throw away(); return false; };
    const asked = b.say(MIRA, "@bot первый вопрос", {}, GROUP);
    await b.pass(30 * 60_000, 1000);
    const pauses = tries.slice(1).map((t, i) => t - tries[i]);
    assert.ok(tries.length >= 4 && tries.length <= 7, "tries: " + tries); assert.ok(pauses.every((p, i) => !i || p > pauses[i - 1]), "ever longer: " + pauses);
    assert.ok(pauses[0] < 60_000);
    const got = answers(b);
    assert.equal(got.filter(a => a.text === "Ответ." && a.to === asked).length, 1); assert.equal(got.length, 2, JSON.stringify(got));
    assert.equal(answers(b, OWNER).length, 1, JSON.stringify(answers(b, OWNER)));
  } finally { await b.close(); }
});

for (const said of [true, false]) test(`BB took the message and only its answer was lost${said ? "" : " on the way"}: one turn, one answer`, async () => {
  const b = await open();
  try {
    let lost = true;
    b.sending = async (a, give) => { await give(a); if (lost) { lost = false; throw said ? away() : Error("fetch failed"); } };
    b.agent = () => [{after: 200_000, say: "Ответ."}];
    const asked = b.say(MIRA, "@bot вопрос", {}, GROUP);
    await b.pass(30 * 60_000, 1000);
    assert.deepEqual(answers(b), [{text: "Ответ.", to: asked}]); assert.equal(given(b).length, 1); assert.ok(!lost);
  } finally { await b.close(); }
});

test("the call broke off without a word of BB: the message goes again only after two minutes", async () => {
  const b = await open();
  try {
    const from = Date.now(), tries: number[] = [];
    b.refuse = () => { tries.push(Date.now() - from); return tries.length === 1; };
    const asked = b.say(MIRA, "@bot вопрос", {}, GROUP);
    await b.pass(6 * 60_000, 1000);
    assert.deepEqual(answers(b), [{text: "Ответ.", to: asked}]); assert.equal(tries.length, 2);
    assert.ok(tries[1] > 120_000 && tries[1] < 200_000, String(tries));
  } finally { await b.close(); }
});

for (const status of [504, 408]) test(`${status}: BB was only waited for too long and took the message 30 seconds later: one turn`, async () => {
  const b = await open();
  try {
    let late: (() => Promise<any>) | undefined, at = 0;
    b.sending = async (a, give) => { if (late) return give(a); late = () => give(a); at = Date.now(); throw Object.assign(Error("Request timed out"), {status}); };
    const asked = b.say(MIRA, "@bot вопрос", {}, GROUP);
    for (let i = 0; i < 120 && !late; i++) await b.pass(500, 500);
    assert.ok(late); await b.pass(20_000, 500); assert.equal(given(b).length, 0);
    await b.pass(at + 30_000 - Date.now(), 500); await late!();
    await b.pass(30 * 60_000, 1000);
    assert.deepEqual(answers(b), [{text: "Ответ.", to: asked}]); assert.equal(given(b).length, 1);
  } finally { await b.close(); }
});

const own = (b: Bridge) => answers(b, OWNER).map(a => a.text);
test("the owner's private chat, the machine is away for 40 seconds: the message and the one after it are answered in their order, nobody is asked to repeat", async () => {
  const b = await open();
  try {
    const back = Date.now() + 40_000, tries: number[] = [];
    b.refuse = () => { tries.push(Date.now()); if (Date.now() < back) throw away(); return false; };
    b.say(OWNER, "первый вопрос"); await b.pass(8_000, 500);
    b.say(OWNER, "второй вопрос"); await b.pass(150_000, 500);
    const got = b.threads.get("thr_owner")!.events.filter((e: any) => e.type === "client/turn/requested").map((e: any) => JSON.stringify(e.data));
    assert.equal(got.length, 2, "requests: " + got.length); assert.match(got[0], /первый вопрос/); assert.match(got[1], /второй вопрос/);
    assert.ok(tries.find(t => t >= back)! - back < 75_000, "soon after the machine is back: " + tries.map(t => t - back));
    await b.pass(20 * 60_000, 1000);
    assert.equal(tries.filter(t => t >= back).length, 2); assert.equal(own(b).filter(t => t === "Ответ.").length, 1, "the second joined the turn of the first: " + JSON.stringify(own(b)));
    assert.ok(!own(b).some(t => /повторите/.test(t)), JSON.stringify(own(b)));
  } finally { await b.close(); }
});

test("the owner's private chat, 10 minutes: ever longer pauses, the reason once, one answer", async () => {
  const b = await open();
  try {
    const from = Date.now(), tries: number[] = [];
    b.refuse = () => { tries.push(Date.now() - from); if (Date.now() - from < 600_000) throw away(); return false; };
    b.say(OWNER, "вопрос"); await b.pass(30 * 60_000, 1000);
    const pauses = tries.slice(1).map((t, i) => t - tries[i]);
    assert.ok(tries.length >= 4 && tries.length <= 7, "tries: " + tries); assert.ok(pauses.every((p, i) => !i || p > pauses[i - 1]), "ever longer: " + pauses);
    assert.ok(pauses[0] < 60_000);
    assert.equal(own(b).filter(t => t === "Ответ.").length, 1, JSON.stringify(own(b)));
    assert.equal(own(b).filter(t => /Сообщение сохранил, пробую снова сам/.test(t)).length, 1); assert.equal(own(b).length, 2, JSON.stringify(own(b)));
  } finally { await b.close(); }
});

for (const status of [502, 504, undefined]) test(`the owner's private chat, BB took the message though the call failed (${status ?? "no code"}): one turn`, async () => {
  const b = await open();
  try {
    let lost = true;
    b.sending = async (a, give) => { await give(a); if (lost) { lost = false; throw Object.assign(Error("lost"), {status}); } };
    b.say(OWNER, "вопрос"); await b.pass(30 * 60_000, 1000);
    assert.equal(given(b, "thr_owner").length, 1); assert.deepEqual(own(b), ["Ответ."]); assert.ok(!lost);
  } finally { await b.close(); }
});

for (const [place, thread, say] of [
  ["the owner's private chat", "thr_owner", (b: Bridge) => b.say(OWNER, "вопрос")],
  ["a group", "thr_group", (b: Bridge) => b.say(MIRA, "@bot вопрос", {}, GROUP)]] as const)
test(`${place}: BB took the message, but what it was asked cannot be read and its queue is empty: not given again`, async () => {
  const b = await open();
  try {
    let lost = 0, asked = 0; const list = b.threads.get(thread)!.events;
    b.sending = async (a, give) => {
      if (lost) return give(a);
      lost = Date.now(); const before = list.length; await give(a);
      // The bridge has not heard of the turn yet either: its events come a minute later.
      const late = list.splice(before); setTimeout(() => list.push(...late), 60_000); throw away();
    };
    b.reading = what => { if (what === "requests" && lost && Date.now() < lost + 60_000) { asked++; throw Error("BB does not answer"); } };
    b.agent = () => [{after: 200_000, say: "Ответ."}];
    say(b); await b.pass(30 * 60_000, 1000);
    assert.ok(asked > 0, "asked while BB could not say"); assert.equal(given(b, thread).length, 1);
    assert.equal(answers(b, thread === "thr_owner" ? OWNER : GROUP).filter(a => a.text === "Ответ.").length, 1);
  } finally { await b.close(); }
});

test("did BB take it: the queue first, then the requests; what could not be read whole is not «no»", async () => {
  const at = 1_000_000, row = (seq: number, createdAt: number, data: unknown = {}) => ({seq, createdAt, type: "client/turn/requested", data});
  const bb = (requests: () => any[] | undefined, queue: () => any[] | undefined, seen: string[] = []) => ({seen,
    events: {list: async (q: any) => { seen.push("requests"); const all = requests(); if (!all) throw Error("busy");
      return [...all].reverse().filter(e => !q.beforeSeq || e.seq < Number(q.beforeSeq)).slice(0, Number(q.limit)); }},
    queuedMessages: {list: async () => { seen.push("queue"); const all = queue(); if (!all) throw Error("busy"); return all; }}});
  const ask = (t: any, pages?: number) => tookIt(t, "thr", "mark-1", at, {pages});
  assert.equal(await ask(bb(() => [], () => [])), false);
  assert.equal(await ask(bb(() => undefined, () => [])), undefined);
  assert.equal(await ask(bb(() => [], () => undefined)), undefined);
  // It leaves the queue for a turn between the two calls.
  let calls = 0; const mine = row(5, at + 1, {input: "mark-1"});
  assert.equal(await ask(bb(() => calls++ ? [mine] : [], () => calls++ ? [] : [{input: "mark-1"}])), true);
  // 250 newer requests: the first page says nothing, the third has it — or shows that there is none.
  const newer = Array.from({length: 250}, (_, i) => row(10 + i, at + 10 + i));
  assert.equal(await ask(bb(() => [mine, ...newer], () => [])), "perhaps");
  assert.equal(await ask(bb(() => [mine, ...newer], () => []), 20), true);
  assert.equal(await ask(bb(() => [row(1, at - 5), ...newer], () => []), 20), false);
});

for (const [place, thread, from, chat] of [["the owner's private chat", "thr_owner", OWNER, OWNER], ["a group", "thr_group", MIRA, GROUP]] as const)
test(`${place}: BB refused the message and the thread is deleted before the check: the chat is not stuck`, async () => {
  const b = await open();
  try {
    let refused = false;
    b.sending = async (a, give) => { if (refused || a.threadId !== thread) return give(a); refused = true; b.threads.delete(thread); throw away(); };
    b.say(from, chat < 0 ? "@bot первый" : "первый", {}, chat);
    for (let i = 0; i < 120 && !refused; i++) await b.pass(500, 500);
    assert.ok(refused); await b.pass(2000, 500);
    b.say(from, chat < 0 ? "@bot второй" : "второй", {}, chat); await b.pass(5 * 60_000, 1000);
    const got = answers(b, chat).map(a => a.text);
    assert.equal(got.length, 2, JSON.stringify(got)); assert.ok(b.rows("chat:in:").every(r => (r.value as any).state === "done"));
    // The private chat: both are told of. The group goes on in a new thread: the first is told of, the second answered.
    if (chat === OWNER) assert.ok(got.every(t => /удалён или не восстанавливается/.test(t)), JSON.stringify(got));
    else { assert.match(got[0], /разговор пришлось начать новый/); assert.equal(got[1], "Ответ."); }
  } finally { await b.close(); }
});
