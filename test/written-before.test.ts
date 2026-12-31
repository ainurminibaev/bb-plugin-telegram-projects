// A message written before a question of the agent neither answers nor closes it and permits nothing, however late it goes.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";

beforeEach(forgetUsage);
const bench = (f: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.agent = () => [{after: 2000, say: "Ответ."}];
  b.start(); await b.pass(2000);
  try { await f(b); } finally { await b.close(); }
};
const ask = (b: Bridge, kind: string, at = Date.now()) => b.interactions.push({id: "asked", threadId: "thr_owner", status: "pending", createdAt: at, turnId: "t1", payload: kind === "approval"
  ? {kind, reason: "удалить файл", subject: {kind: "command", command: "rm a"}, availableDecisions: ["allow_once", "deny"]} : {kind, questions: [{id: "q", question: "Сколько?", allowFreeText: true, options: []}]}});
const reached = (b: Bridge) => { const t = b.threads.get("thr_owner")!; return [...t.events.filter((e: any) => e.type === "client/turn/requested").map((e: any) => e.data), ...t.queue].map(x => JSON.stringify(x)); };
const away = () => Object.assign(Error("Host is not connected"), {status: 502});

for (const [words, kind] of [["Разрешить один раз", "approval"], ["Отказать", "approval"], ["двадцать", "user_question"], ["привези доски", "user_question"]] as const) {
  test(`the sending failed, then the agent asked, then the message goes again: «${words}», ${kind}`, bench(async b => {
    let away502 = true; b.sending = async (a, give) => { if (away502) throw away(); return give(a); };
    b.say(OWNER, words); await b.pass(8000); assert.equal(reached(b).length, 0);
    ask(b, kind); away502 = false; await b.pass(200_000, 500);
    assert.equal(b.interactions[0].status, "pending");
    const got = reached(b); assert.equal(got.length, 1); assert.ok(got[0].includes(words)); assert.match(got[0], /написано раньше твоего вопроса или запроса/); assert.ok(!/словами, а не кнопкой/.test(got[0]));
  }));
  test(`a message that waited behind the one that failed: «${words}», ${kind}`, bench(async b => {
    let away502 = true; b.sending = async (a, give) => { if (away502) throw away(); return give(a); };
    b.say(OWNER, "первое"); await b.pass(8000); b.say(OWNER, words); await b.pass(25_000, 500);
    ask(b, kind); away502 = false; await b.pass(300_000, 500);
    assert.equal(b.interactions[0].status, "pending"); assert.ok(reached(b).some(t => t.includes(words)), "it reaches the agent as a message");
  }));
  test(`written right after the question it is the answer, as before: «${words}», ${kind}`, bench(async b => {
    ask(b, kind, Date.now() - 300); b.say(OWNER, words); await b.pass(9000);
    assert.equal(b.interactions[0].status, "resolved"); assert.equal(reached(b).length, 0);
  }));
}

// Codex asks through its own form; a word reaches it only by a button or a reply to the question.
const codexAsks = (b: Bridge, at = Date.now(), title = "Сколько досок заказать?") => b.interactions.push({id: "codex", threadId: "thr_owner", status: "pending", createdAt: at, expiresAt: at + 3600_000,
  origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, payload: {kind: "plugin", title, data: {questions: [{title, options: ["10", "20"]}]}}});
const state = (b: Bridge, id: string) => b.interactions.find(i => i.id === id)!.status;
const lateFor = async (b: Bridge, words: string | undefined, asks: () => void, extra: any = {}) => {
  let away502 = true; b.sending = async (a, give) => { if (away502) throw away(); return give(a); };
  b.say(OWNER, words, extra); await b.pass(8000); assert.equal(reached(b).length, 0);
  asks(); away502 = false; await b.pass(200_000, 500);
  const got = reached(b); assert.equal(got.length, 1); return got[0];
};
const NOTE = /написано раньше твоего вопроса или запроса/;

test("Codex asked after the words were written: the note names its question, which stays open", bench(async b => {
  const got = await lateFor(b, "двадцать", () => codexAsks(b));
  assert.ok(got.includes("двадцать")); assert.match(got, NOTE); assert.ok(got.includes("«Сколько досок заказать?»")); assert.equal(state(b, "codex"), "pending");
}));
test("Codex asked before the words: they go as they are, without the note", bench(async b => {
  codexAsks(b, Date.now() - 300); b.say(OWNER, "двадцать"); await b.pass(9000);
  const got = reached(b); assert.equal(got.length, 1); assert.ok(got[0].includes("двадцать")); assert.doesNotMatch(got[0], NOTE); assert.equal(state(b, "codex"), "pending");
}));
test("when Codex asked is not known: as before, without the note", bench(async b => {
  const got = await lateFor(b, "двадцать", () => { codexAsks(b); delete b.interactions[0].createdAt; });
  assert.doesNotMatch(got, NOTE); assert.equal(state(b, "codex"), "pending");
}));
test("a permission, the word for it, then a question of Codex: the word decides the permission", bench(async b => {
  ask(b, "approval", Date.now() - 300); b.say(OWNER, "Разрешить один раз"); codexAsks(b, Date.now() + 1500); await b.pass(9000);
  assert.equal(state(b, "asked"), "resolved"); assert.equal(state(b, "codex"), "pending"); assert.equal(reached(b).length, 0);
}));
test("a permission and a question of Codex, both after the words: both stay open and both are named", bench(async b => {
  const got = await lateFor(b, "Разрешить один раз", () => { ask(b, "approval"); codexAsks(b); });
  assert.equal(state(b, "asked"), "pending"); assert.equal(state(b, "codex"), "pending");
  assert.match(got, NOTE); assert.ok(got.includes("«удалить файл»")); assert.ok(got.includes("«Сколько досок заказать?»")); assert.doesNotMatch(got, /словами, а не кнопкой/);
}));
