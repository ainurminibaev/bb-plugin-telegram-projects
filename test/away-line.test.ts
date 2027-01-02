// The machine of the agent is away: who hears that a message waits, how often; a conversation that has not begun; the button for messages that go together.
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {NOT_BEGUN, NOT_BEGUN_AWAY} from "../away-line";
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
const waiting = (b: Bridge) => (b.seen["чат " + OWNER] ?? []).filter((m: any) => m.method === "sendMessage" && /^Пока не могу/.test(m.text)).map((m: any) => [m.text, m.reply_parameters?.message_id]);
/** What the agent got in turns that began, in their order. */
const given = (b: Bridge) => [...b.threads.values()].flatMap((t: any) => t.events.filter((e: any) => /^(client\/turn\/requested|turn\/started|system\/error)$/.test(e.type))
  .flatMap((e: any, i: number, all: any[]) => e.type === "client/turn/requested" && all[i + 1]?.type === "turn/started" ? [[e.createdAt, JSON.stringify(e.data.input)] as const] : []))
  .sort((x, y) => x[0] - y[0]).flatMap(([, words]) => words.match(/первое|второе|третье/g) ?? []);
/** BB took this request, could not make the machine ready and began no turn. */
const unbegun = (b: Bridge, data: any, message: string) => {
  const t = b.threads.get("thr_owner") as any; t.status = "error"; t.turn = undefined;
  if (data) (b as any).event(t, "client/turn/requested", data); (b as any).event(t, "system/error", {code: "thread_provisioning_failed", message: "Provisioning thread failed", detail: message});
  return t;
};
const request = (b: Bridge, words: RegExp) => structuredClone([...b.threads.values()].flatMap((t: any) => t.events).filter((e: any) => e.type === "client/turn/requested" && words.test(JSON.stringify(e.data.input))).at(-1).data);

test("the first message of a conversation BB could not begin goes again by itself, once", () => bench(async b => {
  b.say(OWNER, "первое"); await b.pass(15_000); const lost = request(b, /первое/); unbegun(b, lost, "Host is not connected"); await b.restart(); await b.pass(120_000, 500);
  const sent = asked(b).filter(t => /первое/.test(t)); assert.equal(sent.length, 3, "the one that began, its failed copy, and one more");
  assert.deepEqual(notices(b), []); assert.deepEqual(b.rows("chat:refused:"), []); assert.deepEqual(waiting(b), []);
  unbegun(b, request(b, /первое/), "git worktree failed").events.at(-1).createdAt -= 2 * 3600_000; await b.pass(120_000, 500); assert.equal(asked(b).filter(t => /первое/.test(t)).length, 4, "an old failure is left");
}));

test("a long outage: the first message waits, the later ones go after it, in their order, each once; one line says why", () => bench(async b => {
  b.say(OWNER, "/new"); await b.pass(5000); let away = true;
  b.unready = () => away ? "Host is not connected" : undefined;
  const one = b.say(OWNER, "первое"); await b.pass(25_000, 500); b.say(OWNER, "второе"); await b.pass(2000); b.say(OWNER, "третье"); await b.pass(200_000, 500);
  assert.deepEqual(waiting(b), [["Пока не могу взяться за это: машина агента не на связи. Сообщение сохранил, пробую снова сам и отвечу, когда получится.", one]]);
  away = false; await b.pass(900_000, 1000);
  assert.deepEqual(given(b), ["первое", "второе", "третье"]); assert.deepEqual(notices(b), []); assert.equal(waiting(b).length, 1);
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
  for (const text of [NOT_BEGUN_AWAY, NOT_BEGUN]) { const en = translate("en", text); assert.match(en, /^The agent did not /); assert.doesNotMatch(text + en, /сохранилось|увидит|kept|at once/); }
});

test("messages that go together: the button names how many and calls off exactly them", () => bench(async b => {
  b.asking = (what: string) => { if (what === "questions") throw Object.assign(Error("HTTP 502: host is not connected"), {status: 502}); };
  for (const w of ["раз", "два", "три"]) { b.say(OWNER, w); await b.pass(200); } await b.pass(20_000, 500); b.say(OWNER, "отдельное"); await b.pass(8000);
  b.say(OWNER, "/stop"); await b.pass(3000); await b.pressAs(OWNER, "Не отправлять: 3 сообщения, последнее: три", OWNER); await b.pass(3000);
  assert.equal(texts(b).at(-1), "Хорошо, эти сообщения не отправлю."); b.asking = undefined; await b.pass(300_000, 1000);
  assert.ok(!asked(b).some(t => /"(раз|два|три)|раз\\n/.test(t)), JSON.stringify(asked(b))); assert.equal(asked(b).filter(t => /отдельное/.test(t)).length, 1);
}));
