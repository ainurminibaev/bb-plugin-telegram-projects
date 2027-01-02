// The machine of the agent is away: who hears that a message waits, how often; a conversation that has not begun; the button for messages that go together.
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {AWAY, NOT_BEGUN, NOT_BEGUN_AWAY, NOT_GOT, NOT_GOT_DAY, NOT_GOT_LEFT} from "../away-line";
import {translate} from "../locale";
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

const notices = (b: Bridge) => (b.seen["чат " + OWNER] ?? []).filter((m: any) => m.method === "sendMessage" && /^Агент не (получил|начал)/.test(m.text))
  .map((m: any) => [m.text, m.reply_parameters?.message_id]);
/** What the agent got, in a turn of its own or within a running one, in their order. */
const given = (b: Bridge) => [...b.threads.values()].flatMap((t: any) => t.events.filter((e: any) => e.type === "turn/input/accepted")
  .map((e: any) => [e.createdAt, JSON.stringify(t.events.find((x: any) => x.type === "client/turn/requested" && x.data.requestId === e.data.clientRequestId)?.data.input)] as const))
  .sort((x, y) => x[0] - y[0]).flatMap(([, words]) => words?.match(/первое|второе|третье/g) ?? []);
/** BB took this request, could not make the machine ready and began no turn. */
const unbegun = (b: Bridge, data: any, message: string) => {
  const t = b.threads.get("thr_owner") as any; t.status = "error"; t.turn = undefined;
  if (data) (b as any).event(t, "client/turn/requested", data); (b as any).event(t, "system/error", {code: "thread_provisioning_failed", message: "Provisioning thread failed", detail: message});
  return t;
};
const request = (b: Bridge, words: RegExp) => structuredClone([...b.threads.values()].flatMap((t: any) => t.events).filter((e: any) => e.type === "client/turn/requested" && words.test(JSON.stringify(e.data.input))).at(-1).data);

/** A new conversation whose first message meets a machine that has just gone: BB takes it and cannot begin. */
const lost = async (b: Bridge, why = "Host is not connected") => {
  b.say(OWNER, "/new"); await b.pass(5000); b.unready = () => why;
  const id = b.say(OWNER, "первое"); await b.pass(5000, 500); b.machine = "disconnected"; await b.pass(25_000, 500); return id;
};
const back = (b: Bridge) => { b.unready = undefined; b.back(); };
const told = (b: Bridge) => (b.seen["чат " + OWNER] ?? []).filter((m: any) => m.method === "sendMessage" && /^(Агент (не|так и не) |Сообщение принято и ждёт|Пока не могу)/.test(m.text)).map((m: any) => [m.text, m.reply_parameters?.message_id]);
const tries = (b: Bridge) => [...b.threads.values()].flatMap((t: any) => t.events.filter((e: any) => e.type === "client/turn/requested" && /первое/.test(JSON.stringify(e.data.input)))).map((e: any) => e.createdAt as number).sort();

test("the machine was away: the first message goes by itself when it is back, once, the later ones after it; one line at once", () => bench(async b => {
  const one = await lost(b); assert.deepEqual(told(b), [[AWAY, one]]);
  b.say(OWNER, "второе"); await b.pass(2000); b.say(OWNER, "третье"); await b.pass(1800_000, 5000);
  assert.equal(tries(b).length, 1, "nothing is given while the machine is away"); await b.restart();
  back(b); await b.pass(30_000, 500); assert.deepEqual(given(b).slice(0, 1), ["первое"]);
  await b.pass(300_000, 1000); assert.deepEqual(given(b), ["первое", "второе", "третье"]); assert.deepEqual(told(b), [[AWAY, one]]); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("its workspace could not be made ready: nothing goes again, the person is asked to send it", () => bench(async b => {
  const one = await lost(b, "git worktree failed"); back(b); await b.pass(600_000, 1000);
  assert.deepEqual(told(b), [[NOT_GOT, one]]); assert.equal(tries(b).length, 1);
}));

test("the machine comes and goes: not more often than once a minute, and after a day one line", () => bench(async b => {
  const one = await lost(b); b.machine = "connected"; await b.pass(600_000, 1000);
  const at = tries(b); assert.ok(at.length > 3, String(at.length)); for (let i = 2; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 60_000, String(at[i] - at[i - 1]));
  b.machine = "disconnected"; await b.pass(25 * 3600_000, 60_000); const n = tries(b).length; assert.deepEqual(told(b), [[AWAY, one], [NOT_GOT_DAY, one]]);
  back(b); await b.pass(600_000, 5000); assert.equal(tries(b).length, n); assert.deepEqual(given(b), []);
}));

test("BB began it after all: it does not go again", () => bench(async b => {
  await lost(b); const t = [...b.threads.values()].find((t: any) => t.events.some((e: any) => e.data?.code === "thread_provisioning_failed")) as any;
  const requestId = t.events.filter((e: any) => e.type === "client/turn/requested").at(-1).data.requestId;
  (b as any).event(t, "turn/input/accepted", {clientRequestId: requestId}, "turn-late"); back(b); await b.pass(300_000, 1000);
  assert.equal(tries(b).length, 1); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("called off by the button of /stop: it does not go", () => bench(async b => {
  await lost(b); b.say(OWNER, "/stop"); await b.pass(3000); await b.pressAs(OWNER, "Не отправлять: первое", OWNER); await b.pass(3000);
  assert.equal(texts(b).at(-1), "Хорошо, это сообщение не отправлю."); back(b); await b.pass(600_000, 1000); assert.equal(tries(b).length, 1);
}));

for (const how of ["/new", "/disconnect"]) for (const restart of [false, true]) test(`${how} while it waits${restart ? ", and a restart" : ""}: it is let go with one line, the next message goes at once`, () => bench(async b => {
  const one = await lost(b); b.say(OWNER, how); await b.pass(1000, 200); if (restart) await b.restart();
  await b.pass(5000); back(b); if (how === "/disconnect") { await b.pass(300_000, 1000); assert.equal(tries(b).length, 1); }
  else { b.say(OWNER, "второе"); await b.pass(300_000, 1000); assert.deepEqual(given(b), ["второе"]); }
  assert.deepEqual(told(b), [[AWAY, one], [NOT_GOT_LEFT, one]]); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("the failure is met before the bridge has read the request itself: the message is not lost", () => bench(async b => {
  b.say(OWNER, "первое"); await b.pass(15_000); await b.stop(); const data = request(b, /первое/), token = /bb-telegram-reply-route:([a-f0-9-]{36})/.exec(JSON.stringify(data.input))![1];
  const id = randomUUID(), again = {...data, requestId: "creq_" + id, input: JSON.parse(JSON.stringify(data.input).replaceAll(token, id))};
  const row = b.rows("reply:ingress:").find(r => r.key.endsWith(token))!.value as object, db = (b as any).host.bb.storage.database();
  db.prepare("INSERT INTO state (key,value) VALUES (?,?)").run("reply:ingress:" + id, JSON.stringify({...row, requestId: undefined}));
  const t = b.threads.get("thr_owner") as any; for (let n = 0; n < 250; n++) (b as any).event(t, "item/completed", {item: {type: "reasoning", id: "old-" + n}}, "turn-old");
  unbegun(b, again, "Host is not connected"); await b.restart(); await b.pass(300_000, 1000);
  assert.equal(tries(b).length, 3, "the one that began, the lost one, and the one given again"); assert.equal(told(b).length, 1);
}));

test("called off while the words are read from BB, the last thing before it goes: it does not go", () => bench(async b => {
  await lost(b); b.say(OWNER, "/stop"); await b.pass(3000); let pressed = false;
  b.reading = async (what: string) => { if (pressed || what !== "requests" || b.machine !== "connected") return;
    pressed = true; b.pressAs(OWNER, "Не отправлять: первое", OWNER); await new Promise(r => setTimeout(r, 4000)); };
  back(b); await b.pass(300_000, 500); assert.ok(pressed); assert.ok(texts(b).includes("Хорошо, это сообщение не отправлю."));
  assert.equal(tries(b).length, 1); assert.deepEqual(given(b), []); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("another conversation is chosen while it waits: it is not carried there, one line", () => bench(async b => {
  const one = await lost(b); b.say(OWNER, "/chats"); await b.pass(3000, 200);
  b.press(OWNER, "thr_owner"); await b.pass(3000, 200); b.press(OWNER, "Подключиться"); await b.pass(5000); back(b); await b.pass(300_000, 1000);
  assert.equal((b.rows("chat:binding:")[0].value as any).threadId, "thr_owner"); assert.equal(tries(b).length, 1); assert.deepEqual(given(b), []);
  assert.deepEqual(told(b), [[AWAY, one], [NOT_GOT_LEFT, one]]); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("a failure older than an hour, met after an update, is left", () => bench(async b => {
  b.say(OWNER, "первое"); await b.pass(15_000); await b.stop(); unbegun(b, request(b, /первое/), "Host is not connected").events.at(-1).createdAt -= 2 * 3600_000;
  await b.restart(); await b.pass(300_000, 1000); assert.equal(tries(b).length, 2, "the one that began and its failed copy"); assert.deepEqual(told(b), []);
}));

test("which message it was is not known, or no person wrote it: no message is pointed at, nothing is asked for", () => bench(async b => {
  unbegun(b, {requestId: "creq_foreign", input: [{type: "text", text: "пора"}]}, "Host is not connected"); await b.pass(60_000, 500);
  b.say(OWNER, "ещё"); await b.pass(15_000); unbegun(b, undefined, "git worktree failed"); await b.pass(60_000, 500);
  assert.deepEqual(notices(b), [["Агент не начал работу: его машина была не на связи.", undefined], ["Агент не начал работу: не удалось подготовить для него рабочее место.", undefined]]);
}));

test("the bridge's own request with the address of an earlier message: that message got to the agent, and it is not asked for again", () => bench(async b => {
  b.say(OWNER, "первое"); await b.pass(15_000); const own = request(b, /первое/), token = /bb-telegram-reply-route:([a-f0-9-]{36})/.exec(JSON.stringify(own.input))![1];
  const row = b.rows("reply:ingress:").find(r => r.key.endsWith(token))!.value as object, db = (b as any).host.bb.storage.database();
  const borrowed = (more: object) => { const id = randomUUID(); db.prepare("INSERT INTO state (key,value) VALUES (?,?)").run("reply:ingress:" + id, JSON.stringify({...row, requestId: undefined, ...more}));
    return {...own, requestId: "creq_" + id, input: JSON.parse(JSON.stringify(own.input).replaceAll(token, id))}; };
  const away = "Агент не начал работу: его машина была не на связи.";
  for (const [more, told] of [[{again: own.requestId}, [away, undefined]], [{about: true}, [away, undefined]], [{reportKey: "report"}, [away, undefined]]] as const) {
    const before = notices(b).length; unbegun(b, borrowed(more), "Host is not connected"); await b.pass(60_000, 500); assert.deepEqual(notices(b).slice(before), [told], JSON.stringify(more));
  }
}));

test("the notices have both languages and promise nothing that does not happen", () => {
  for (const text of [NOT_GOT, NOT_GOT_DAY, NOT_GOT_LEFT, NOT_BEGUN_AWAY, NOT_BEGUN]) { const en = translate("en", text); assert.match(en, /^The agent did not /); assert.doesNotMatch(text + en, /сохранилось|увидит|kept|at once/); }
});

test("messages that go together: the button names how many and calls off exactly them", () => bench(async b => {
  b.asking = (what: string) => { if (what === "questions") throw Object.assign(Error("HTTP 502: host is not connected"), {status: 502}); };
  for (const w of ["раз", "два", "три"]) { b.say(OWNER, w); await b.pass(200); } await b.pass(20_000, 500); b.say(OWNER, "отдельное"); await b.pass(8000);
  b.say(OWNER, "/stop"); await b.pass(3000); await b.pressAs(OWNER, "Не отправлять: 3 сообщения, последнее: три", OWNER); await b.pass(3000);
  assert.equal(texts(b).at(-1), "Хорошо, эти сообщения не отправлю."); b.asking = undefined; await b.pass(300_000, 1000);
  assert.ok(!asked(b).some(t => /"(раз|два|три)|раз\\n/.test(t)), JSON.stringify(asked(b))); assert.equal(asked(b).filter(t => /отдельное/.test(t)).length, 1);
}));
