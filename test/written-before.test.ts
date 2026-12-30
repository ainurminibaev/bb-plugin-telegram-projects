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
