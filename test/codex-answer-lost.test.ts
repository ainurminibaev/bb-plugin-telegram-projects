// An answer to a Codex question that the agent did not get, the machine being away: it goes once more, once, with the rights of the turn that asked.
import test from "node:test";
import assert from "node:assert/strict";
import {queueLostAnswer as handOver} from "../owner-ask";
import {turnParticipantsKey} from "../delete-command";
import {turnAskersAt} from "../turn-askers";
import {BOT, Bridge, GROUP, GUEST, MIRA, OWNER, type Step} from "./whole-bridge";

const codex = {kind: "plugin", title: "Какой цвет?", origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, data: {questions: [{title: "Какой цвет?", options: ["Красный", "Синий"]}]}};
const texts = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage").map((m: any) => m.text as string);
const lines = (b: Bridge, id: number) => texts(b, id).filter(t => /ответ на вопрос «Какой цвет\?»/.test(t));
const main = (b: Bridge) => [...b.threads.values()].find((t: any) => t.events.length)! as any;
/** The requests that carry the answer, whoever sent them. */
const given = (b: Bridge) => main(b).events.filter((e: any) => e.type === "client/turn/requested" && /> Какой цвет\?/.test(JSON.stringify(e.data.input)));
/** The agent asks on «спроси»; `on` — how long its turn goes on after the question. */
const agent = (on: number) => ((words: string): Step[] => /> Какой цвет/.test(words) ? [{after: 1000, say: "Беру синий."}] : /спроси/.test(words) ? [{after: 1000, ask: codex as any}, {after: on, say: "Спросил."}] : [{after: 20_000, say: "Посчитал."}]);
async function bench(f: (b: Bridge) => Promise<void>, on = 1000, more: any = {}) {
  const b = await Bridge.open(more); try { b.agent = agent(on) as any; b.start(); await b.pass(2000); await f(b); } finally { await b.close(); }
}
async function asked(b: Bridge, from: number, chat: number, wait = 8000) { b.say(from, chat < 0 ? "@bot спроси" : "спроси", {}, chat); await b.pass(wait); assert.ok(texts(b, chat).some(t => /Какой цвет\?/.test(t)), "asked: " + JSON.stringify([texts(b, chat), [...b.threads.values()].map((t: any) => t.events.length)])); }
const people = async (b: Bridge, turn: string) => {
  const {bb} = (b as any).host, get = (key: string) => { const row = bb.storage.database().prepare("SELECT value FROM state WHERE key=?").get(key) as any; return row && JSON.parse(row.value); };
  const list = (p: string) => bb.storage.database().prepare("SELECT key,value FROM state WHERE key GLOB ?").all(p + "*").map((r: any) => ({key: r.key, value: JSON.parse(r.value)}));
  const at = await turnAskersAt({store: {get, list, put() {}, del() {}}, bot: BOT, owner: OWNER, threads: bb.sdk.threads} as any, main(b).id, turn);
  return {people: [...at.people].sort(), unknown: at.unknown};
};
const turnOf = (b: Bridge, request: any) => { const e = main(b).events; return e.find((x: any) => x.type === "turn/input/accepted" && x.data.clientRequestId === request.data.requestId)?.scope?.turnId; };

for (const how of ["button", "words"] as const) test(`private, ${how}: the machine was away — given once when it has been back for a minute, and the reply comes`, () => bench(async b => {
  await asked(b, OWNER, OWNER); b.machine = "disconnected";
  if (how === "button") b.pressAs(OWNER, "Синий", OWNER);
  else b.say(OWNER, "Синий", {reply_to_message: {message_id: (b.seen["чат " + OWNER] as any[]).find(m => /❓/.test(m.text ?? "")).id, chat: {id: OWNER}, from: {id: 1, is_bot: true}}});
  await b.pass(180_000, 500); assert.equal(given(b).length, 0, "away: nothing is given");
  b.machine = "connected"; await b.pass(45_000, 500); assert.equal(given(b).length, 0, "only just back");
  await b.pass(300_000, 500); assert.equal(given(b).length, 1); assert.equal(given(b)[0].data.input[0].text, "> Какой цвет?\n\nСиний");
  assert.equal(texts(b, OWNER).filter(t => t === "Беру синий.").length, 1); assert.deepEqual(lines(b, OWNER), []); assert.deepEqual(b.rows("codex-answer:"), []);
}));

test("the answer has reached the agent by itself: nothing is given again, in private and in a group", async () => {
  for (const [who, at, on] of [[OWNER, OWNER, 1000], [MIRA, GROUP, 30_000]]) await bench(async b => {
    await asked(b, who, at); b.pressAs(who, "Синий", at); await b.pass(300_000, 500);
    assert.equal(given(b).length, 1); assert.equal(given(b)[0].data.originPluginId, "provider-codex"); assert.deepEqual(lines(b, at), []); assert.deepEqual(b.rows("codex-answer:"), []);
  }, on);
});

for (const [name, who, answers, at, on] of [["private", OWNER, OWNER, OWNER, 1000], ["a group, the same person", MIRA, MIRA, GROUP, 30_000], ["a group, one asked and the owner answered", MIRA, OWNER, GROUP, 30_000],
  ["a group, an outsider asked and the owner answered", GUEST, OWNER, GROUP, 30_000]] as const)
  test(`whose words the turn has is the same as when Codex passes the answer on: ${name}`, async () => {
    const seen: any[] = [];
    for (const lost of [false, true]) await bench(async b => {
      if (who === GUEST) b.access(GROUP, {data: "internal"});
      await asked(b, who, at); b.loseAnswer = lost; b.pressAs(answers, "Синий", at); await b.pass(300_000, 500);
      assert.equal(given(b).length, 1, String(lost)); seen.push(await people(b, turnOf(b, given(b)[0])));
      if (lost) assert.equal(texts(b, at).filter(t => t === "Беру синий.").length, 1, JSON.stringify(texts(b, at)));
      // The request is of the one who asked: another person who answered is named.
      if (lost) assert.match(JSON.stringify(given(b)[0].data.input), who === answers ? /цвет\?\\n\\nСиний/ : /цвет\?\\n\\nОтвет от владельца:\\nСиний/);
    }, on, who === GUEST ? {installKind: "employee"} : {});
    assert.deepEqual(seen[1], seen[0]); assert.deepEqual(seen[0].people, [who]);
  });

test("the agent works on another person's request: the answer waits its turn and does not join", () => bench(async b => {
  await asked(b, MIRA, GROUP); b.loseAnswer = true; b.pressAs(MIRA, "Синий", GROUP); await b.pass(35_000, 500);
  b.agent = ((w: string) => /> Какой цвет/.test(w) ? [{after: 1000, say: "Беру синий."}] : [{after: 120_000, say: "Посчитал."}]) as any;
  b.say(OWNER, "@bot посчитай", {}, GROUP); await b.pass(300_000, 500); assert.equal(given(b).length, 1);
  const turn = turnOf(b, given(b)[0]), requests = main(b).events.filter((e: any) => e.type === "turn/input/accepted" && e.scope.turnId === turn);
  assert.equal(requests.length, 1, "a turn of its own"); assert.deepEqual((await people(b, turn)).people, [MIRA]);
}, 30_000));

test("answered in BB, or a permission: not the bridge's business", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true;
  const q = b.interactions[0]; await (b as any).host.bb.sdk.threads.interactions.respond({threadId: q.threadId, interactionId: q.id, value: {answers: {"question-1": {selected: ["option-1"]}}}});
  await b.pass(300_000, 500); assert.equal(given(b).length, 0); assert.deepEqual(lines(b, OWNER), []); assert.deepEqual(b.rows("codex-answer:"), []);
}));

test("more than a day: not given, one line where the question was", async () => {
  for (const [who, at, on] of [[OWNER, OWNER, 1000], [MIRA, GROUP, 30_000]]) await bench(async b => {
    await asked(b, who, at); b.machine = "disconnected"; b.pressAs(who, "Синий", at); await b.pass(20_000, 500);
    for (const {key, value} of b.rows("codex-answer:")) b.put(key, {...(value as any), at: (value as any).at - 25 * 3600_000});
    b.machine = "connected"; await b.pass(200_000, 500); assert.equal(given(b).length, 0);
    assert.deepEqual(lines(b, at), ["До агента не дошёл ответ на вопрос «Какой цвет?». Если он ещё нужен, напишите его сообщением."]);
  }, on);
});

test("a group: the one who answered has lost access since — not given, one line", () => bench(async b => {
  await asked(b, MIRA, GROUP); b.loseAnswer = true; b.pressAs(MIRA, "Синий", GROUP); await b.pass(20_000, 500);
  const people = b.rows(`rights:${BOT}:access`)[0] as any; assert.ok(people, "the list"); b.put(people.key, (people.value as any[]).filter(p => p.id !== MIRA));
  await b.pass(200_000, 500); assert.equal(given(b).length, 0); assert.equal(lines(b, GROUP).length, 1);
}, 30_000));

test("the bridge is restarted while the answer waits and right after it was given: still once", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true; b.pressAs(OWNER, "Синий", OWNER); await b.pass(20_000, 500); await b.restart();
  for (let n = 0; n < 400 && !given(b).length; n++) await b.pass(500, 500);
  await b.restart(); await b.pass(300_000, 500); assert.equal(given(b).length, 1); assert.deepEqual(lines(b, OWNER), []);
}));

test("the connection broke while BB took an answer in words: BB does not tell whose answer it has, so the words go on as words, once, and are not called somebody else's", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true; const q = b.interactions[0], at = Number(b.rows("chat:question:")[0].key.split(":").at(-1));
  b.deaf = () => { if (q.status === "pending") { q.status = "resolved"; q.resolution = {kind: "plugin_submitted", description: {title: "Answered"}}; } return true; };
  b.say(OWNER, "зелёный", {reply_to_message: {message_id: at, chat: {id: OWNER}, from: {id: 1, is_bot: true}, text: "❓ Вопрос"}});
  await b.pass(9000); b.deaf = () => false; await b.pass(300_000, 500);
  const got = main(b).events.filter((e: any) => e.type === "client/turn/requested" && /зелёный/.test(JSON.stringify(e.data.input)));
  assert.equal(got.length, 1); assert.match(JSON.stringify(got[0].data.input), /возможно, ты уже получил эти слова как ответ на вопрос «Какой цвет\?»\. Вопрос уже закрыт, этими ли словами — BB не сообщает/); assert.doesNotMatch(JSON.stringify(got[0].data.input), /другим ответом/);
  assert.deepEqual(b.rows("codex-answer:"), []);
}));

test("BB breaks off while it takes the answer: not given again, one line that it is not known", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true; b.pressAs(OWNER, "Синий", OWNER); let tried = 0;
  b.sending = async (a: any, give: any) => { if (/> Какой цвет/.test(JSON.stringify(a.input))) { tried++; throw Error("socket hang up"); } return give(a); };
  await b.pass(600_000, 500); assert.equal(tried, 1); assert.deepEqual(lines(b, OWNER), ["Не знаю, дошёл ли до агента ответ на вопрос «Какой цвет?». Если он ещё нужен, напишите его сообщением."]);
}));

test("BB does not show the history: nothing is given until it does", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true; b.pressAs(OWNER, "Синий", OWNER); await b.pass(5000);
  b.reading = async (what: string) => { if (what === "requests") throw Error("BB is not answering"); };
  await b.pass(200_000, 500); assert.equal(given(b).length, 0); b.reading = undefined; await b.pass(200_000, 500); assert.equal(given(b).length, 1);
}));

test("two people's words were in the turn that asked: the answer goes on with both, as when Codex passes it on", async () => {
  const seen: any[] = [];
  for (const lost of [false, true]) await bench(async b => {
    await asked(b, MIRA, GROUP); const turn = main(b).events.find((e: any) => e.type === "turn/started").scope.turnId; b.put(turnParticipantsKey(main(b).id, turn), [GUEST]);
    b.loseAnswer = lost; b.pressAs(MIRA, "Синий", GROUP); await b.pass(300_000, 500);
    assert.equal(given(b).length, 1, String(lost)); seen.push(await people(b, turnOf(b, given(b)[0])));
  }, 30_000);
  assert.deepEqual(seen[0], {people: [MIRA, GUEST], unknown: []}, "Codex: " + JSON.stringify(seen)); assert.deepEqual(seen[1], seen[0], JSON.stringify(seen));
});

test("the owner stopped the task: the answer is not given and nothing is written", () => bench(async b => {
  await asked(b, OWNER, OWNER); b.loseAnswer = true; b.pressAs(OWNER, "Синий", OWNER); await b.pass(5000);
  b.say(OWNER, "/stop"); await b.pass(3000); b.pressAs(OWNER, "Да, остановить", OWNER); await b.pass(300_000, 500);
  assert.equal(given(b).length, 0, JSON.stringify(texts(b, OWNER))); assert.deepEqual(lines(b, OWNER), []);
}, 60_000));

test("a group: the answer goes into the queue and leaves the list in one write", () => {
  for (const breaks of [false, true]) {
    let rows = new Map<string, any>([["group:policy:-1001:0", {threadId: "t", botId: BOT, revision: "r"}]]);
    const store: any = {get: (k: string) => rows.get(k), put: (k: string, v: any) => { rows.set(k, v); }, del: (k: string) => { if (breaks) throw Error("the process ends here"); rows.delete(k); },
      atomic: (f: () => void) => { const was = new Map(rows); try { f(); } catch (e) { rows = was; throw e; } }};
    rows.set("codex-answer:q", {});
    const run = () => handOver(store, BOT, OWNER, {threadId: "t", chat: -1001, topic: 0}, "> Какой цвет?\n\nСиний", {of: "request-1", by: MIRA}, "codex-answer:q");
    if (breaks) assert.throws(run); else assert.equal(run(), true);
    assert.deepEqual([rows.has("codex-answer:q"), [...rows.keys()].some(k => k.startsWith("group:in:"))], breaks ? [true, false] : [false, true]);
  }
});
