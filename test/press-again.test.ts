import assert from "node:assert/strict";
import {test} from "node:test";
import {Bridge, GROUP, MIRA} from "./whole-bridge";

// The press carries the number of the question. An answer to the question is not an answer to the next press.
test("a second press on the same question reaches the agent after it answered the first", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.access(GROUP, {who: "access", data: "internal"});
    b.agent = () => [{after: 1700, run: async () => { await b.cli("thr_group", "send", "--chat", "Стройка", "--text", "Какой цвет?", "--button", "Красный", "--button", "Зелёный"); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
    b.say(MIRA, "@bot спроси про цвет", {}, GROUP); await b.pass(25_000);
    const asked: string[] = [];
    b.agent = words => { asked.push(words); return [{after: 1000, say: "Записал."}]; };
    b.press(MIRA, "Красный", GROUP); await b.pass(25_000);
    assert.equal(asked.length, 1);
    b.press(MIRA, "Зелёный", GROUP); await b.pass(25_000);
    assert.equal(asked.length, 2, "the second press is lost");
    assert.match(asked[1], /Зелёный/);
  } finally { await b.close(); }
});
