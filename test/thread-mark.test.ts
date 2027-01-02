// The first message of the owner's conversation makes a thread; the call breaks off. The thread is found by its mark and never made twice.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";

beforeEach(forgetUsage);
const away = () => Object.assign(Error("HTTP 502: Host is not connected"), {status: 502});
const own = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text)).map(m => String(m.text));
const asked = (b: Bridge, id: string) => b.threads.get(id)!.events.filter((e: any) => e.type === "client/turn/requested").map((e: any) => JSON.stringify(e.data));
const inbox = (b: Bridge) => b.rows("chat:in:").filter((r: any) => r.value.state !== "done").map((r: any) => r.value);
const bound = (b: Bridge) => (b.rows("chat:binding:0")[0].value as any).threadId;
const fresh = (b: Bridge, more: any = {}) => b.put("chat:binding:0", {topicId: 0, projectId: "proj", ready: true, revision: "r-new", cursor: 0, ...more});
async function open() {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.agent = () => [{after: 2000, say: "Смета готова."}]; fresh(b); b.start(); await b.pass(2000); return b;
}
const bench = (f: (b: Bridge) => Promise<void>) => async () => { const b = await open(); try { await f(b); } finally { await b.close(); } };
const once = (f: () => Error) => { let n = 0; return () => { if (!n++) throw f(); }; };

for (const [name, error] of [["502", away], ["no answer", () => TypeError("fetch failed")]] as const)
  test(`BB made the thread and its answer was lost (${name}): the chat goes on there, one thread, the answer comes`, bench(async b => {
    b.made = once(error); b.say(OWNER, "сделай смету"); await b.pass(60_000, 500);
    assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id); assert.deepEqual(inbox(b), []);
    assert.equal(asked(b, bound(b)).length, 1); assert.deepEqual(own(b), ["Смета готова."]);
    b.say(OWNER, "добавь доски"); await b.pass(20_000, 500); assert.equal(b.spawned.length, 1); assert.match(asked(b, bound(b)).at(-1)!, /добавь доски/);
  }));

test("BB made none: said so by a full list, and after two minutes it is made, once", bench(async b => {
  b.spawning = once(away); b.say(OWNER, "сделай смету"); await b.pass(100_000, 500); assert.equal(b.spawned.length, 0, "not yet known");
  b.say(OWNER, "и ещё забор"); await b.pass(400_000, 1000);
  assert.equal(b.spawned.length, 1); assert.deepEqual(inbox(b), []); const got = asked(b, bound(b));
  assert.match(got[0], /сделай смету/); assert.match(got[1], /и ещё забор/); assert.equal(got.length, 2);
  assert.ok(!own(b).some(t => /овторите/.test(t)), JSON.stringify(own(b)));
}));

test("a slow BB makes it after the bridge has believed there is none: it is found before another is made", bench(async b => {
  const real = b.spawning; b.spawning = () => { throw away(); };
  b.say(OWNER, "сделай смету"); await b.pass(150_000, 500); const row = inbox(b)[0]; assert.ok(row.held, JSON.stringify(row)); b.spawning = real;
  const late = b.thread("thr_late", {title: "сделай смету"}); b.born.set("thr_late", Date.now()); b.metadata.set("thr_late", {making: row.making.mark});
  await b.pass(900_000, 1000); assert.equal(b.spawned.length, 0); assert.equal(bound(b), late.id); assert.deepEqual(inbox(b), []);
}));

for (const what of ["threads", "mark"] as const) test(`the list is not read to the end (${what}): neither another thread nor silence; found when BB answers`, bench(async b => {
  b.made = once(away); b.asking = w => { if (w === what) throw away(); };
  b.say(OWNER, "сделай смету"); await b.pass(1200_000, 1000); assert.equal(b.spawned.length, 1); assert.notEqual(bound(b), b.spawned[0].id);
  assert.deepEqual(own(b), ["Пока не знаю, создан ли новый чат для этого сообщения. Проверяю сам, второй раз не отправляю."]);
  b.asking = undefined; await b.pass(100_000, 500); assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id); assert.equal(own(b).at(-1), "Смета готова.");
}));

test("a restart in the middle of the call: found by the mark written before it", bench(async b => {
  b.made = () => { throw away(); }; b.say(OWNER, "сделай смету"); await b.pass(9000); assert.equal(b.spawned.length, 1);
  // What a killed bridge leaves behind: the message in work, the mark written, no answer of BB's.
  const row = inbox(b)[0]; b.put("chat:in:" + row.input.updateId, {...row, state: "claimed", attempts: undefined, checkAt: undefined, making: {...row.making, open: {at: row.making.open.at}}});
  await b.restart(); await b.pass(300_000, 1000);
  assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id); assert.equal(asked(b, bound(b)).length, 1);
}));

test("two threads with the mark: the chat joins neither, no third, the person is told", bench(async b => {
  b.made = id => { b.thread("thr_twin", {}); b.born.set("thr_twin", Date.now()); b.metadata.set("thr_twin", b.metadata.get(id)); throw away(); };
  b.say(OWNER, "сделай смету"); await b.pass(300_000, 1000);
  assert.equal(b.spawned.length, 1); assert.equal(bound(b), undefined); assert.deepEqual(inbox(b), []); assert.equal(own(b).filter(t => /несколько чатов/.test(t)).length, 1);
}));

for (const [name, more] of [["another conversation was chosen meanwhile", {threadId: "thr_owner"}], ["another project was chosen meanwhile", {projectId: "other"}]] as const)
  test(`${name}: the chat stays there, nothing is sent again, the person is told`, bench(async b => {
    b.made = () => { fresh(b, more); throw away(); }; b.say(OWNER, "сделай смету"); await b.pass(300_000, 1000);
    assert.equal(b.spawned.length, 1); assert.equal(bound(b), (more as any).threadId); assert.equal(asked(b, "thr_owner").length, 0); assert.deepEqual(inbox(b), []);
    assert.equal(own(b).filter(t => /в новом чате, но в теме уже идёт другой разговор/.test(t)).length, 1, JSON.stringify(own(b)));
  }));

test("a thread of the plugin without the mark, or with another one, is not taken for it", bench(async b => {
  for (const [id, kept] of [["thr_a", {}], ["thr_b", {making: "other"}], ["thr_c", undefined]] as const) { b.thread(id, {title: "сделай смету"}); b.born.set(id, Date.now() + 5000); if (kept) b.metadata.set(id, kept); }
  b.spawning = once(away); b.say(OWNER, "сделай смету"); await b.pass(500_000, 1000);
  assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id);
}));

test("BB says no to making it: the reason at once, no waiting for two minutes", bench(async b => {
  b.spawning = () => { throw Object.assign(Error("HTTP 400: model is not available"), {status: 400}); }; b.say(OWNER, "сделай смету"); await b.pass(15_000, 500);
  assert.equal(b.spawned.length, 0); assert.deepEqual(inbox(b), []); assert.equal(own(b).filter(t => /^Не смог передать это сообщение/.test(t)).length, 1, JSON.stringify(own(b)));
}));

test("only a random number is kept with the thread", bench(async b => {
  b.say(OWNER, "сделай смету"); await b.pass(9000);
  assert.deepEqual(Object.keys(b.spawned[0].pluginMetadata), ["making"]); assert.match(b.spawned[0].pluginMetadata.making, /^[0-9a-f-]{36}$/);
  assert.ok(!JSON.stringify([b.spawned[0].input, b.spawned[0].title, own(b)]).includes(b.spawned[0].pluginMetadata.making));
}));

/** BB made the thread and was killed, or is slow: the thread stays pending and has no request. */
const unbegun = (b: Bridge) => { const works = b.agent; b.agent = () => []; b.made = id => { b.made = () => {}; b.agent = works;
  const t = b.threads.get(id)!; t.status = "pending"; t.events.length = 0; throw away(); }; };
const begins = (b: Bridge, id = b.spawned[0].id) => { const t = b.threads.get(id)!; return (b as any).turn(t, b.spawned.find(s => s.id === id)!.input, {originPluginId: "telegram-projects", initiator: "agent"}); };
const LEFT = "Для этого сообщения открыт новый чат, но работа в нём за 10 минут не началась. Больше её не жду. Повтори это сообщение — оно пойдёт в другой чат. " +
  "Если первый чат всё же начнёт позже, поручение может выполниться дважды.";

test("made and not begun: the chat waits, joins when the work begins, the answer comes once", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(300_000, 1000);
  assert.equal(bound(b), undefined); assert.equal(inbox(b).length, 1); assert.deepEqual(own(b), []);
  await begins(b); await b.pass(60_000, 500);
  assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id); assert.deepEqual(own(b), ["Смета готова."]); assert.deepEqual(inbox(b), []);
  b.say(OWNER, "добавь доски"); await b.pass(20_000, 500); assert.equal(b.spawned.length, 1); assert.match(asked(b, bound(b)).at(-1)!, /добавь доски/);
}));

test("not begun for ten minutes: one line, no third thread; the message sent again opens another chat", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(570_000, 1000); assert.deepEqual(own(b), []);
  await b.pass(90_000, 1000); assert.deepEqual(own(b), [LEFT]); assert.equal(b.spawned.length, 1); assert.deepEqual(inbox(b), []); assert.equal(bound(b), undefined);
  await b.pass(900_000, 1000); assert.equal(own(b).length, 1); assert.equal(b.spawned.length, 1);
  b.say(OWNER, "сделай смету снова"); await b.pass(20_000, 500);
  assert.equal(b.spawned.length, 2); assert.equal(bound(b), b.spawned[1].id); assert.deepEqual(own(b), [LEFT, "Смета готова."]);
}));

test("a later message waits behind it, goes to the new chat by itself and after the line", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(200_000, 1000); b.say(OWNER, "и ещё забор"); await b.pass(300_000, 1000); assert.equal(b.spawned.length, 1);
  await b.pass(200_000, 1000); assert.deepEqual(own(b), [LEFT + " Следующие твои сообщения уйдут туда сами.", "Смета готова."]);
  assert.equal(b.spawned.length, 2); assert.equal(bound(b), b.spawned[1].id); const got = asked(b, bound(b)); assert.equal(got.length, 1);
  assert.match(got[0], /и ещё забор/); assert.doesNotMatch(got[0], /сделай смету/);
}));

test("begun after the line and before the next message: the chat goes on there, not in another", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(700_000, 1000); assert.deepEqual(own(b), [LEFT]);
  await begins(b); await b.pass(10_000, 500); b.say(OWNER, "что со сметой?"); await b.pass(30_000, 500);
  assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id); assert.match(asked(b, bound(b)).at(-1)!, /что со сметой/);
}));

test("another chat was opened by hand after the line: the one left is not joined", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(700_000, 1000); await begins(b);
  b.say(OWNER, "/new"); await b.pass(3000); b.say(OWNER, "другое дело"); await b.pass(30_000, 500);
  assert.equal(b.spawned.length, 2); assert.equal(bound(b), b.spawned[1].id);
}));

test("a restart of the bridge half-way does not start the ten minutes anew", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(400_000, 1000); await b.restart(); await b.pass(130_000, 1000); assert.deepEqual(own(b), []);
  await b.pass(130_000, 1000); assert.deepEqual(own(b), [LEFT]); assert.equal(b.spawned.length, 1);
}));

test("the ten minutes run only while BB answers and the machine is there", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(100_000, 1000);
  b.machine = "disconnected"; await b.pass(1200_000, 2000); assert.deepEqual(own(b), []); b.machine = "connected";
  b.asking = w => { if (w === "threads") throw away(); }; await b.pass(1200_000, 2000); b.asking = undefined;
  assert.ok(!own(b).includes(LEFT)); assert.equal(inbox(b).length, 1); assert.equal(b.spawned.length, 1);
  await begins(b); await b.pass(90_000, 500); assert.equal(bound(b), b.spawned[0].id); assert.equal(own(b).at(-1), "Смета готова.");
}));

test("seen only before another one would be made: that one waits too, no second", bench(async b => {
  const real = b.spawning; b.spawning = () => { throw away(); };
  b.say(OWNER, "сделай смету"); await b.pass(150_000, 500); const row = inbox(b)[0]; assert.ok(row.held); b.spawning = real;
  const t = b.thread("thr_late", {title: "сделай смету"}); t.status = "pending"; b.born.set("thr_late", Date.now()); b.metadata.set("thr_late", {making: row.making.mark});
  await b.pass(400_000, 1000); assert.equal(b.spawned.length, 0); assert.equal(bound(b), undefined); assert.equal(inbox(b).length, 1);
  await b.pass(900_000, 1000); assert.equal(b.spawned.length, 0); assert.equal(own(b).filter(x => x === LEFT).length, 1); assert.deepEqual(inbox(b), []);
}));

test("«Не отправлять» while it is waited for: nothing is promised that is not known", bench(async b => {
  unbegun(b); b.say(OWNER, "сделай смету"); await b.pass(100_000, 1000); b.say(OWNER, "/stop"); await b.pass(3000);
  const key = ((b.seen["чат " + OWNER] ?? []) as any[]).flatMap(m => m.reply_markup?.inline_keyboard?.flat() ?? []).find(k => /^Не отправлять/.test(k.text)); assert.ok(key, JSON.stringify(own(b)));
  b.press(OWNER, key.text); await b.pass(700_000, 1000);
  assert.ok(own(b).some(t => /^Не знаю, взял ли агент/.test(t)), JSON.stringify(own(b))); assert.ok(!own(b).some(t => /не получил/.test(t)));
  assert.equal(own(b).at(-1), "Для этого сообщения открыт новый чат, но работа в нём не началась. Начнётся ли позже, неизвестно. Сам второй раз не отправлю.");
  assert.equal(b.spawned.length, 1); assert.deepEqual(inbox(b), []);
}));

for (const [name, odd] of [["a list", []], ["a word", "making"]] as const) test(`BB answers about the mark with ${name}: that is not «no such thread»`, bench(async b => {
  b.made = once(away); const kept = b.metadata.get.bind(b.metadata); b.metadata.get = () => odd;
  b.say(OWNER, "сделай смету"); await b.pass(400_000, 1000); assert.equal(b.spawned.length, 1); assert.equal(bound(b), undefined);
  b.metadata.get = kept; await b.pass(100_000, 500); assert.equal(b.spawned.length, 1); assert.equal(bound(b), b.spawned[0].id);
}));

for (const lost of [false, true]) test(`the folder of the new chat is made ready for longer than the bridge waits for a start${lost ? ", and BB's answer was lost" : ""}: one chat, each message once`, bench(async b => {
  b.preparing = 11 * 60_000; if (lost) b.made = () => { b.made = () => {}; throw away(); };
  b.say(OWNER, "сделай смету"); await b.pass(20_000, 500); const [{id}] = b.spawned.map((s: any) => ({id: s.id ?? [...b.threads.keys()].find(k => k.startsWith("thr_new"))}));
  b.say(OWNER, "и график"); await b.pass(15 * 60_000, 2000);
  assert.equal([...b.threads.keys()].filter(k => k.startsWith("thr_new")).length, 1); assert.equal(asked(b, id).filter(t => /сделай смету/.test(t)).length, 1); assert.equal(asked(b, id).filter(t => /и график/.test(t)).length, 1);
  assert.ok(!own(b).some(t => /не начал/.test(t)), JSON.stringify(own(b)));
}));
