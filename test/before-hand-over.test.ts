// The owner's message fails before BB is given it: it is kept and goes again by itself, once; a reason that does not pass is named.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {bbFailed, markCalls, notHanded, writtenNote} from "../before-hand-over";

beforeEach(forgetUsage);
const away = () => Object.assign(Error("HTTP 502: Host is not connected"), {status: 502});
const status = (code: number, words = "HTTP " + code) => Object.assign(Error(words), {status: code});
const own = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text)).map(m => String(m.text));
const asked = (b: Bridge, thread = "thr_owner") => b.threads.get(thread)!.events.filter((e: any) => e.type === "client/turn/requested").map((e: any) => JSON.stringify(e.data));
const inbox = (b: Bridge) => b.rows("chat:in:").filter((r: any) => r.value.state !== "done").map((r: any) => r.value);
const HELD = /^Пока не могу взяться за это: .*Сообщение сохранил, пробую снова сам/;
async function open() {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.agent = () => [{after: 2000, say: "Ответ."}];
  b.start(); await b.pass(2000);
  return b;
}
const bench = (f: (b: Bridge) => Promise<void>) => async () => { const b = await open(); try { await f(b); } finally { await b.close(); } };
const failing = (b: Bridge, what: string, error: () => Error) => { let n = 0; b.asking = w => { if (w === what) { n++; throw error(); } }; return () => n; };

for (const what of ["thread", "questions"]) for (const [name, error] of [["502", away], ["409", () => status(409)], ["no code", () => TypeError("fetch failed")]] as const)
  test(`BB fails on «${what}» (${name}) for ten minutes: two messages wait and go in their order, the reason once`, bench(async b => {
    failing(b, what, error);
    b.say(OWNER, "первый вопрос"); await b.pass(7000, 500); b.say(OWNER, "второй вопрос"); await b.pass(600_000, 1000);
    assert.equal(asked(b).length, 0); assert.equal(own(b).length, 1, JSON.stringify(own(b))); assert.match(own(b)[0], HELD);
    b.asking = undefined; await b.pass(900_000, 1000);
    const got = asked(b); assert.equal(got.length, 2, "" + got.length); assert.match(got[0], /первый вопрос/); assert.match(got[1], /второй вопрос/);
    assert.match(got[0], /Сообщение написано .* передано тебе только сейчас/);
    assert.ok(!own(b).some(t => /овторите/.test(t)), JSON.stringify(own(b))); assert.deepEqual(inbox(b), []);
  }));

test("a moment's failure is told to nobody, and a message given at once carries no time of writing", bench(async b => {
  const tries = failing(b, "questions", away); b.say(OWNER, "вопрос"); await b.pass(7000); assert.ok(tries() >= 1); b.asking = undefined;
  await b.pass(60_000, 500);
  assert.equal(asked(b).length, 1); assert.deepEqual(own(b), ["Ответ."]); assert.ok(!/Сообщение написано/.test(asked(b)[0]));
}));

test("the project is gone: the reason and what to do, no more tries", bench(async b => {
  b.asking = () => { throw status(404); };
  b.say(OWNER, "вопрос"); await b.pass(7000); b.asking = undefined; await b.pass(1200_000, 1000);
  assert.equal(asked(b).length, 0); assert.deepEqual(own(b).map(t => /проекта этого чата больше нет.*\/menu/.test(t)), [true]); assert.deepEqual(inbox(b), []);
}));

test("«not found» of something else is not the end: the message waits", bench(async b => {
  failing(b, "questions", () => status(404)); b.say(OWNER, "вопрос"); await b.pass(7000); b.asking = undefined; await b.pass(120_000, 500);
  assert.equal(asked(b).length, 1); assert.deepEqual(own(b), ["Ответ."]);
}));

test("an error of the bridge itself: three tries, then said plainly, the next message goes on", bench(async b => {
  const real = b.interactions; let n = 0;
  // BB answers, but with something the bridge falls on.
  Object.defineProperty(b, "interactions", {configurable: true, get: () => { n++; return {filter: () => undefined}; }});
  b.say(OWNER, "вопрос"); await b.pass(300_000, 1000);
  Object.defineProperty(b, "interactions", {configurable: true, writable: true, value: real});
  assert.ok(n >= 3); assert.equal(asked(b).length, 0); assert.ok(own(b).length === 1 && /Не смог передать это сообщение: ошибка в самом мосте/.test(own(b)[0]), JSON.stringify(own(b)));
  b.say(OWNER, "следующий"); await b.pass(30_000, 500); assert.match(asked(b)[0], /следующий/);
}));

test("a restart while it waits, and one before the hand-over: once", bench(async b => {
  failing(b, "questions", away); b.say(OWNER, "вопрос"); await b.pass(7000);
  await b.restart(); await b.pass(30_000, 500); b.asking = undefined; await b.pass(300_000, 1000);
  assert.equal(asked(b).length, 1); assert.ok(!own(b).some(t => /овторите/.test(t)), JSON.stringify(own(b)));
}));

test("corrected while it waits: the last version goes, once; a correction does not become a command", bench(async b => {
  failing(b, "questions", away); const id = b.say(OWNER, "привези сто"); await b.pass(7000);
  b.edit(OWNER, id, "привези двести"); await b.pass(1000); b.edit(OWNER, id, "/new триста"); await b.pass(1000);
  b.asking = undefined; await b.pass(120_000, 500);
  const got = asked(b); assert.equal(got.length, 1); assert.match(got[0], /\/new триста/); assert.ok(!/сто"|двести/.test(got[0])); assert.equal(b.spawned.length, 0);
  assert.deepEqual(own(b), ["Ответ."]);
}));

for (const taken of [true, false]) test(`corrected while it is not known whether BB has it (${taken ? "it has" : "it has not"}): one turn`, bench(async b => {
  let first = true;
  b.sending = async (a, give) => { if (!first) return give(a); first = false; if (taken) await give(a); throw Object.assign(Error("HTTP 504"), {status: 504}); };
  const id = b.say(OWNER, "привези сто"); await b.pass(7000); b.edit(OWNER, id, "привези двести"); await b.pass(400_000, 1000);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], taken ? /привези сто/ : /привези двести/); assert.deepEqual(inbox(b), []);
}));

test("somebody else's correction, or one of a message that has gone, changes nothing", bench(async b => {
  const id = b.say(OWNER, "вопрос"); await b.pass(20_000); b.edit(OWNER, id, "другое"); await b.pass(20_000);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /вопрос/);
}));

const question = (id: string, at: number, kind = "user_question") => ({id, threadId: "thr_owner", status: "pending", createdAt: at, turnId: "t1",
  payload: kind === "approval" ? {kind, reason: "удалить файл", subject: {kind: "command"}} : {kind, questions: [{id: "q", prompt: "Сколько?", allowFreeText: true, options: []}]}});
const settled = (b: Bridge) => b.interactions.filter(i => i.status !== "pending").length;

test("a question asked after the message was written: old words neither answer nor close it", bench(async b => {
  failing(b, "questions", away); b.say(OWNER, "привези доски"); await b.pass(7000);
  b.interactions.push(question("newer", Date.now())); b.asking = undefined; await b.pass(120_000, 500);
  assert.equal(settled(b), 0); assert.equal(asked(b).length + b.threads.get("thr_owner")!.queue.length, 1); assert.ok(!own(b).some(t => /овторите/.test(t)));
}));

for (const [words, kind] of [["Разрешить один раз", "approval"], ["двадцать", "user_question"]] as const)
  test(`a message behind the one that failed has waited too: «${words}» neither answers nor closes what was asked later`, bench(async b => {
    failing(b, "questions", away); b.say(OWNER, "привези доски"); await b.pass(7000); b.say(OWNER, words); await b.pass(30_000, 500);
    b.interactions.push(question("newer", Date.now(), kind)); b.asking = undefined; await b.pass(200_000, 500);
    assert.equal(settled(b), 0); assert.ok(!own(b).some(t => /овторите/.test(t)), JSON.stringify(own(b)));
  }));

for (const [words, kind] of [["Разрешить один раз", "approval"], ["двадцать", "user_question"]] as const)
  test(`an answer in words right after the question works as before: ${kind}`, bench(async b => {
    b.interactions.push(question("now", Date.now() - 1000, kind)); b.say(OWNER, words); await b.pass(9000);
    assert.equal(settled(b), 1); assert.equal(asked(b).length, 0);
  }));

test("a correction while the bridge asks BB whether it has the message: the last version goes", bench(async b => {
  let first = true, id = 0;
  b.sending = async (a, give) => { if (!first) return give(a); first = false; throw Object.assign(Error("HTTP 504"), {status: 504}); };
  b.reading = async () => { if (!id) return; const at = id; id = 0; b.edit(OWNER, at, "привези двести"); await new Promise(r => setTimeout(r, 5000)); };
  const said = b.say(OWNER, "привези сто"); await b.pass(8000); id = said; await b.pass(400_000, 500);
  assert.equal(id, 0, "asked meanwhile"); assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /привези двести/);
}));

test("a request for permission is never granted by words that waited", bench(async b => {
  b.interactions.push(question("asks", Date.now() - 60_000, "approval"));
  failing(b, "questions", away); b.say(OWNER, "Разрешить один раз"); await b.pass(7000); b.asking = undefined; await b.pass(120_000, 500);
  assert.equal(settled(b), 0);
}));

test("a question the words were meant for, still open after the wait: they are its answer, no turn of their own", bench(async b => {
  b.interactions.push(question("older", Date.now() - 60_000));
  failing(b, "questions", away); b.say(OWNER, "двадцать"); await b.pass(7000); b.asking = undefined; await b.pass(120_000, 500);
  assert.equal(b.interactions[0].status, "resolved"); assert.equal(b.interactions[0].resolution.answers.q.freeText, "двадцать");
  assert.equal(asked(b).length, 0); assert.deepEqual(inbox(b), []); assert.ok(!own(b).some(t => /овторите/.test(t)), JSON.stringify(own(b)));
}));

// BB's word on the question when the bridge comes back to it: [status, its answer, how many turns, what the agent reads, what the person reads].
const mine = (how: any) => how, other = () => ({kind: "user_answer", answers: {q: {selected: [], freeText: "сорок"}}}), part = () => ({kind: "user_answer", answers: {q: {selected: [], freeText: "двадцать штук"}}});
for (const [name, state, how, turns, note, told] of [
  ["BB took the answer though the call broke off", "resolved", mine, 0, undefined, false],
  ["it was closed by another answer", "resolved", other, 1, /уже закрыт другим ответом. Ответом или разрешением они не считаются/, true],
  ["another answer with the same first words is another answer", "resolved", part, 1, /закрыт другим ответом/, true],
  ["it was closed with none", "interrupted", () => null, 1, /уже закрыт\. Ответом или разрешением/, true],
] as const) test(`the answer was given and the connection broke: ${name}`, bench(async b => {
  b.interactions.push(question("one", Date.now() - 60_000));
  b.deaf = given => { const row = b.interactions[0]; if (row.status === "pending") { row.status = state; row.resolution = (how as any)(given); } return true; };
  b.say(OWNER, "двадцать"); await b.pass(9000); b.deaf = () => false; await b.pass(200_000, 500);
  assert.equal(asked(b).length, turns, JSON.stringify(own(b))); if (note) assert.match(asked(b)[0], note);
  assert.equal(own(b).some(t => /эти слова ответом на него не стали/.test(t)), told); assert.deepEqual(inbox(b), []);
}));

for (const ends of [true, false]) test(`BB is still taking the answer: waited for${ends ? "" : ", at most ten minutes, then the agent is told it may have it"}`, bench(async b => {
  b.interactions.push(question("one", Date.now() - 60_000)); const row = b.interactions[0];
  b.deaf = given => { if (row.status === "pending") { row.status = "resolving"; row.given = given; } return true; };
  b.say(OWNER, "двадцать"); await b.pass(300_000, 1000); assert.equal(asked(b).length, 0); assert.equal(own(b).length, 0, JSON.stringify(own(b)));
  if (ends) { row.status = "resolved"; row.resolution = row.given; }
  await b.pass(600_000, 1000);
  assert.equal(asked(b).length, ends ? 0 : 1); if (!ends) assert.match(asked(b)[0], /возможно, ты уже получил эти слова как ответ.*второй раз не выполняй/);
}));

test("«Разрешить один раз» in words and the connection broke: given once, never again by itself", bench(async b => {
  b.interactions.push(question("asks", Date.now() - 60_000, "approval")); let gave = 0; b.deaf = () => { gave++; return true; };
  b.say(OWNER, "Разрешить один раз"); await b.pass(9000); assert.equal(gave, 1); b.deaf = () => { gave++; return false; }; await b.pass(200_000, 500);
  assert.equal(gave, 1); assert.equal(b.interactions[0].status, "pending"); assert.deepEqual(inbox(b), []);
  assert.equal(asked(b).length + b.threads.get("thr_owner")!.queue.length, 1);
}));

const undecided = (b: Bridge) => own(b).filter(t => /^Решение по запросу не принято: связь оборвалась/.test(t)).length;
for (const broke of ["the answer", "the step before"]) for (const [words, lines] of [["Разрешить один раз", 1], ["Отказать", 1], ["да, можно", 0]] as const)
  test(`«${words}» in reply to a request for permission, ${broke} broke off: ${lines ? "its author hears that nothing was decided" : "no line, it promised nothing"}`, bench(async b => {
    b.interactions.push(question("asks", Date.now() - 60_000, "approval"));
    if (broke === "the answer" && lines) b.deaf = () => true; else failing(b, "questions", away);
    b.say(OWNER, words); await b.pass(9000); b.deaf = () => false; b.asking = undefined; await b.pass(200_000, 500);
    assert.equal(undecided(b), lines, JSON.stringify(own(b))); assert.equal(b.interactions[0].status, "pending"); assert.deepEqual(inbox(b), []);
    b.say(OWNER, "Отказать"); await b.pass(9000); assert.equal(b.interactions[0].status, "resolved", "written again it decides"); assert.equal(undecided(b), lines);
  }));
for (const forwarded of [true, false]) test(`«Разрешить один раз» ${forwarded ? "forwarded" : "written before the request"}: it promised nothing, no line`, bench(async b => {
  const ask = () => b.interactions.push(question("asks", forwarded ? Date.now() - 60_000 : Date.now(), "approval"));
  if (forwarded) ask();
  failing(b, "questions", away); b.say(OWNER, "Разрешить один раз", forwarded ? {forward_origin: {type: "hidden_user", sender_user_name: "Кто-то", date: 1}} : {});
  await b.pass(9000); if (!forwarded) ask(); b.asking = undefined; await b.pass(200_000, 500);
  assert.equal(undecided(b), 0, JSON.stringify(own(b))); assert.equal(b.interactions[0].status, "pending"); assert.deepEqual(inbox(b), []);
}));

test("its question is closed and another is open: the words go to neither, the new one stays open", bench(async b => {
  b.interactions.push(question("one", Date.now() - 60_000));
  b.deaf = () => { const row = b.interactions[0]; row.status = "resolved"; row.resolution = other(); return true; };
  b.say(OWNER, "двадцать"); await b.pass(9000); b.deaf = () => false; b.interactions.push(question("two", Date.now())); await b.pass(200_000, 500);
  assert.equal(b.interactions[1].status, "pending"); const got = JSON.stringify([asked(b), b.threads.get("thr_owner")!.queue]);
  assert.match(got, /закрыт другим ответом/); assert.match(got, /написано раньше твоего вопроса или запроса «Сколько\?»/);
}));

for (const taken of [true, false]) test(`an answer by a reply to the question, and the connection broke: ${taken ? "BB took it" : "closed by another answer"}`, bench(async b => {
  b.agent = () => [{after: 500, ask: question("x", 0).payload as any}, {after: 500, say: "Готово."}];
  b.say(OWNER, "сделай смету"); await b.pass(9000); const row = b.interactions[0], turns = asked(b).length;
  const at = Number(b.rows("chat:question:")[0].key.split(":").at(-1));
  b.deaf = given => { if (row.status === "pending") { row.status = "resolved"; row.resolution = taken ? given : other(); } return true; };
  b.say(OWNER, "двадцать", {reply_to_message: {message_id: at, chat: {id: OWNER}, from: {id: 1, is_bot: true}, text: "❓ Вопрос"}});
  await b.pass(9000); b.deaf = () => false; await b.pass(200_000, 500);
  assert.equal(asked(b).length - turns, taken ? 0 : 1); assert.equal(own(b).some(t => /ответом на него не стали/.test(t)), !taken); assert.deepEqual(inbox(b), []);
}));

test("a permission closed while BB broke off, and BB does not tell how: the words are no permission", bench(async b => {
  b.agent = () => [{after: 500, ask: question("x", 0, "approval").payload as any}, {after: 500, say: "Готово."}];
  b.say(OWNER, "удали файл"); await b.pass(9000); const row = b.interactions[0];
  b.deaf = () => { if (row.status === "pending") { row.status = "resolved"; row.resolution = {kind: "plugin_submitted", description: {title: "Answered"}}; } return true; };
  b.say(OWNER, "Разрешить один раз"); await b.pass(9000); b.deaf = () => false; await b.pass(200_000, 500);
  const got = JSON.stringify(asked(b)); assert.match(got, /Ответом или разрешением они не считаются/); assert.doesNotMatch(got, /возможно, ты уже получил/);
}));

test("a press on «Не отправлять» does not promise what is not known: the words may have become the answer", bench(async b => {
  b.interactions.push(question("one", Date.now() - 60_000)); b.deaf = () => true;
  b.say(OWNER, "двадцать"); await b.pass(100_000, 500); await press(b); assert.match(own(b).at(-1)!, /^Не знаю, взял ли агент/);
  b.deaf = () => false; await b.pass(1200_000, 1000); assert.equal(asked(b).length, 0); assert.equal(b.interactions[0].status, "pending");
}));

test("a day passes: said again under the message, with what can be done, once a day and one line for the topic", bench(async b => {
  failing(b, "questions", away); b.say(OWNER, "первый"); await b.pass(7000); b.say(OWNER, "второй"); await b.pass(26 * 3600_000, 60_000);
  const again = own(b).filter(t => /так и не ушло агенту/.test(t));
  assert.equal(again.length, 1, JSON.stringify(own(b))); assert.match(again[0], /\/menu/); assert.match(again[0], /ждут ещё: 1\./); assert.equal(own(b).length, 2);
}));

test("the lines of the chat go with the message BB took, once, and with no other meanwhile", bench(async b => {
  const key = "chat:owner-lines:" + OWNER, lines = () => b.rows(key)[0]?.value;
  b.put(key, [{line: "прораб прислал смету", at: Date.now()}]);
  failing(b, "questions", away); b.say(OWNER, "что нового"); await b.pass(7000); assert.equal(lines().length, 1); assert.equal(lines()[0].with, undefined);
  b.asking = undefined; let first = true;
  b.sending = async (a, give) => { if (!first) return give(a); first = false; throw Object.assign(Error("HTTP 504"), {status: 504}); };
  await b.pass(20_000, 500); assert.equal(typeof lines()[0].with, "number", "kept while BB may have it");
  await b.pass(400_000, 1000);
  assert.equal(asked(b).length, 1); assert.equal(asked(b)[0].split("прораб прислал смету").length, 2); assert.equal(lines(), undefined);
  b.say(OWNER, "ещё"); await b.pass(20_000); assert.ok(!/прораб/.test(asked(b)[1]));
}));

test("whose failure it is, is told by where it happened", async () => {
  const sdk = markCalls({threads: {get: async () => { throw Error("same words"); }, plain: () => 7}, x: Object.freeze({y: Object.freeze({z: async () => 1})})});
  const e = await sdk.threads.get().catch((x: unknown) => x), never = async () => undefined;
  assert.equal(bbFailed(e), true); assert.equal(bbFailed(Error("same words")), false); assert.equal(sdk.threads.plain(), 7); assert.equal(await sdk.x.y.z(), 1);
  assert.equal(sdk.threads, sdk.threads); assert.equal(sdk.threads.get, sdk.threads.get);
  assert.equal((await notHanded(e, never)).kind, "later"); assert.equal((await notHanded(Error("same words"), never)).kind, "own");
  assert.equal((await notHanded(Error("host_offline"), never)).kind, "later"); assert.equal((await notHanded(Error("section_missing"), never)).kind, "never");
  const at = 1_800_000_000; assert.equal(writtenNote(at, at * 1000 + 300_000, "UTC"), ""); assert.match(writtenNote(at, at * 1000 + 300_001, "Europe/Moscow"), /15\.01 в 11:00/);
});

// «Не отправлять»: calls one waiting message off, and says so only when BB certainly has not got it.
const lines = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" || m.method === "editMessageText");
const buttons = (m: any) => (m?.reply_markup?.inline_keyboard ?? []).flat() as {text: string; callback_data: string}[];
const dropKey = (b: Bridge, words = /^Не отправлять/) => lines(b).flatMap(buttons).filter(k => words.test(k.text)).at(-1)!;
const press = async (b: Bridge, words = "Не отправлять") => { b.press(OWNER, words); await b.pass(3000); };

test("the button under «Пока не могу» calls off that message alone; the next one goes", bench(async b => {
  failing(b, "questions", away); b.say(OWNER, "первый вопрос"); await b.pass(7000); b.say(OWNER, "второй вопрос"); await b.pass(60_000, 500);
  await press(b); assert.equal(own(b).at(-1), "Хорошо, это сообщение не отправлю.");
  const gone = b.rows("chat:in:").map((r: any) => r.value).find((r: any) => r.end === "dropped"); assert.equal(gone.input.text, undefined);
  assert.deepEqual(buttons(lines(b).filter(m => HELD.test(m.text)).at(-1)), [], "the button is taken away");
  b.asking = undefined; await b.pass(200_000, 500);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /второй вопрос/); assert.ok(!/первый вопрос/.test(asked(b)[0]));
  await press(b); assert.equal(asked(b).length, 1);
}));

test("it has gone meanwhile: the button is taken away, and an old press does nothing", bench(async b => {
  failing(b, "questions", away); b.say(OWNER, "вопрос"); await b.pass(60_000, 500); assert.ok(dropKey(b));
  b.asking = undefined; await b.pass(200_000, 500); assert.equal(asked(b).length, 1);
  assert.deepEqual(buttons(lines(b).filter(m => HELD.test(m.text)).at(-1)), []);
  await press(b); assert.match(own(b).at(-1)!, /уже передано агенту/); assert.equal(asked(b).length, 1);
}));

for (const taken of [true, false]) test(`/stop shows what waits; not known whether BB has it: said so, not sent again (${taken ? "it has" : "it has not"})`, bench(async b => {
  let first = true;
  b.sending = async (a, give) => { if (!first) return give(a); first = false; if (taken) await give(a); throw Object.assign(Error("HTTP 504"), {status: 504}); };
  b.say(OWNER, "привези доски"); await b.pass(8000); b.say(OWNER, "/stop"); await b.pass(3000);
  assert.match(lines(b).at(-1)!.text, /Ждут отправки агенту: 1\./); assert.match(dropKey(b).text, /привези доски/);
  await press(b); assert.match(own(b).at(-1)!, /^Не знаю, взял ли агент/);
  await b.pass(600_000, 1000);
  assert.equal(asked(b).length, taken ? 1 : 0); assert.equal(own(b).some(t => /^Проверил: агент это сообщение не получил/.test(t)), !taken); assert.deepEqual(inbox(b), []);
}));

test("/stop calls nothing off by itself and names how many wait beyond the buttons", bench(async b => {
  failing(b, "questions", away); for (let i = 1; i <= 7; i++) { b.say(OWNER, "просьба " + i); await b.pass(7000); }
  b.say(OWNER, "/stop"); await b.pass(3000);
  const m = lines(b).at(-1)!; assert.match(m.text, /Ждут отправки агенту: 7\..*без кнопки ещё: 2\./s);
  assert.equal(buttons(m).filter(k => /^Не отправлять: просьба/.test(k.text)).length, 5); assert.equal(inbox(b).length, 7);
}));
