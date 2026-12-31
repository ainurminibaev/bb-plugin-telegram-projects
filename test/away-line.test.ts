// The machine of the agent is away: who hears that a message waits, how often; a conversation that has not begun; the button for messages that go together.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER} from "./whole-bridge";

const texts = (b: Bridge) => (b.seen["чат " + OWNER] ?? []).filter((m: any) => m.method === "sendMessage").map((m: any) => m.text as string);
const waits = (b: Bridge) => texts(b).filter(t => /^Сообщение принято и ждёт/.test(t));
const asked = (b: Bridge) => [...b.threads.values()].flatMap((t: any) => t.events.filter((e: any) => e.type === "client/turn/requested")).map((e: any) => JSON.stringify(e.data.input));
async function bench(f: (b: Bridge) => Promise<void>) {
  const b = await Bridge.open(); try { b.start(); await b.pass(2000); b.say(OWNER, "привет"); await b.pass(15_000); await f(b); } finally { await b.close(); }
}

test("one line per outage, not before five minutes; the next outage has its own", () => bench(async b => {
  b.machine = "disconnected"; b.say(OWNER, "первое"); await b.pass(20_000, 500); b.say(OWNER, "второе"); await b.pass(240_000, 1000);
  assert.deepEqual(waits(b), []); await b.pass(400_000, 1000); assert.equal(waits(b).length, 1);
  await b.restart(); await b.pass(120_000, 1000); assert.equal(waits(b).length, 1, "after a restart too");
  b.back(); await b.pass(120_000, 1000); assert.equal(asked(b).filter(t => /первое/.test(t)).length, 1); assert.equal(waits(b).length, 1); assert.deepEqual(b.rows("chat:given:"), []);
  b.machine = "disconnected"; b.say(OWNER, "третье"); await b.pass(400_000, 1000); assert.equal(waits(b).length, 2);
}));

test("back within five minutes, or the agent is only busy: no line", () => bench(async b => {
  b.machine = "disconnected"; b.say(OWNER, "первое"); await b.pass(200_000, 1000); b.back(); await b.pass(400_000, 1000); assert.deepEqual(waits(b), []);
  b.agent = () => [{after: 700_000, say: "Готово."}]; b.say(OWNER, "долгое"); await b.pass(10_000); b.say(OWNER, "/new"); await b.pass(500_000, 1000); assert.deepEqual(waits(b), []);
}));

test("BB does not say whether the machine is there: no line", () => bench(async b => {
  b.machine = "disconnected"; b.say(OWNER, "первое"); await b.pass(10_000);
  b.asking = (what: string) => { if (what === "host") throw Error("BB is not answering"); }; await b.pass(400_000, 1000); assert.deepEqual(waits(b), []);
}));

test("a conversation that has not begun: said once, an old one is left", () => bench(async b => {
  const t = [...b.threads.values()][0] as any, fail = (message: string) => { t.status = "error"; t.turn = undefined; (b as any).event(t, "system/error", {code: "thread_provisioning_failed", message}); };
  const told = () => texts(b).filter(x => /^Агент не начал работу/.test(x));
  fail("Host is not connected"); await b.pass(60_000, 500); assert.equal(told().length, 1); assert.match(told()[0], /машина была не на связи/);
  await b.restart(); await b.pass(60_000, 500); assert.equal(told().length, 1);
  fail("git worktree failed"); t.events.at(-1).createdAt -= 2 * 3600_000; await b.pass(60_000, 500); assert.equal(told().length, 1);
  fail("git worktree failed"); await b.pass(60_000, 500); assert.equal(told().length, 2); assert.doesNotMatch(told()[1], /на связи/);
}));

test("messages that go together: the button names how many and calls off exactly them", () => bench(async b => {
  b.asking = (what: string) => { if (what === "questions") throw Object.assign(Error("HTTP 502: host is not connected"), {status: 502}); };
  for (const w of ["раз", "два", "три"]) { b.say(OWNER, w); await b.pass(200); } await b.pass(20_000, 500); b.say(OWNER, "отдельное"); await b.pass(8000);
  b.say(OWNER, "/stop"); await b.pass(3000); await b.pressAs(OWNER, "Не отправлять: 3 сообщения, последнее: три", OWNER); await b.pass(3000);
  assert.equal(texts(b).at(-1), "Хорошо, эти сообщения не отправлю."); b.asking = undefined; await b.pass(300_000, 1000);
  assert.ok(!asked(b).some(t => /"(раз|два|три)|раз\\n/.test(t)), JSON.stringify(asked(b))); assert.equal(asked(b).filter(t => /отдельное/.test(t)).length, 1);
}));
