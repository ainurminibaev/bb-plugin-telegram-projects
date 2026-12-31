// Which turn an open Codex question belongs to: the nearest emission of its words before it opened, or not known.
import test from "node:test";
import assert from "node:assert/strict";
import {codexAsyncQuestionTurn, codexAsyncQuestions} from "../codex-async-question";

const ASK = [{title: "Какой цвет?", options: ["красный", "синий"]}];
function bench() {
  const events: any[] = [], open: any[] = []; let seq = 0;
  const event = (type: string, turnId: string | undefined, data: any = {}) => events.push({seq: ++seq, createdAt: seq * 1000, type, data, scope: turnId ? {kind: "turn", turnId} : {kind: "thread"}});
  const threads: any = {
    events: {list: async (q: any) => events.filter(e => q.types.includes(e.type) && e.seq < Number(q.beforeSeq ?? Infinity)).reverse().slice(0, Number(q.limit))},
    interactions: {list: async () => open}};
  return {
    event, threads, open,
    begin(turn: string, taken = true) { event("turn/started", turn); if (taken) event("turn/input/accepted", turn); },
    end(turn: string) { event("turn/completed", turn); },
    ask(id: string, questions = ASK) {
      event("thread/extensionState/updated", undefined, {kind: "provider-codex/async-question", payload: {questions}});
      const i = {id, status: "pending", createdAt: seq * 1000 + 10, origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, payload: {kind: "plugin", data: {questions}}};
      open.push(i); return i;
    },
    turn: (i: any) => codexAsyncQuestionTurn(threads, "thr", i, codexAsyncQuestions(i)!, new AbortController().signal),
  };
}

test("asked twice in one turn: both are that turn's, the first still open or not", async () => {
  const b = bench(); b.begin("one"); const first = b.ask("q1"), second = b.ask("q2");
  assert.equal(await b.turn(first), "one"); assert.equal(await b.turn(second), "one");
  first.status = "resolved"; assert.equal(await b.turn(second), "one");
});
test("asked again in a later turn, the former closed: it is the later turn's", async () => {
  const b = bench(); b.begin("one"); b.ask("q1").status = "resolved"; b.end("one"); b.begin("two");
  assert.equal(await b.turn(b.ask("q2")), "two");
});
test("the same words open in two turns: neither is shown as anybody's", async () => {
  const b = bench(); b.begin("one"); const first = b.ask("q1"); b.end("one"); b.begin("two"); const second = b.ask("q2");
  assert.equal(await b.turn(first), undefined); assert.equal(await b.turn(second), undefined);
  first.status = "resolved"; assert.equal(await b.turn(second), "two");
});
test("the same words open, and the turn of that one is not known: not known", async () => {
  const b = bench(); b.begin("one", false); b.ask("q1"); b.end("one"); b.begin("two"); assert.equal(await b.turn(b.ask("q2")), undefined);
});
test("the nearest emission does not add up: an earlier one is not taken instead", async () => {
  const b = bench(); b.begin("one"); b.ask("q1").status = "resolved"; b.begin("two", false); assert.equal(await b.turn(b.ask("q2")), undefined);
  const c = bench(); c.begin("one"); c.end("one"); assert.equal(await c.turn(c.ask("q1")), undefined, "asked outside a turn");
});
test("other words open at the same time do not matter", async () => {
  const b = bench(); b.begin("one"); b.ask("q0", [{title: "Какой размер?", options: ["1", "2"]}]); b.end("one"); b.begin("two"); assert.equal(await b.turn(b.ask("q2")), "two");
});
test("the emission and the turn's start are on different pages; a history that does not end is not known", async () => {
  const b = bench(); b.begin("one"); b.ask("old").status = "resolved"; b.end("one"); b.begin("two"); const i = b.ask("q");
  for (let n = 0; n < 250; n++) b.event("turn/input/accepted", "two"); i.createdAt = 1e9;
  assert.equal(await b.turn(i), "two");
  const c = bench(); c.begin("one"); for (let n = 0; n < 1100; n++) c.event("turn/input/accepted", "one"); assert.equal(await c.turn(c.ask("q")), undefined);
});
