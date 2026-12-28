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

test("BB refuses the second press while the first is being answered: the answer to the first does not close it", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.access(GROUP, {who: "access", data: "internal"});
    b.agent = () => [{after: 1700, run: async () => { await b.cli("thr_group", "send", "--chat", "Стройка", "--text", "Какой цвет?", "--button", "Красный", "--button", "Зелёный"); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
    b.say(MIRA, "@bot спроси про цвет", {}, GROUP); await b.pass(25_000);
    const asked: string[] = [];
    b.agent = words => { asked.push(words); return [{after: 20_000, say: "Записал."}]; };
    b.press(MIRA, "Красный", GROUP); await b.pass(8000); assert.equal(asked.length, 1);
    b.refuse = words => asked.length === 1 && /Зелёный/.test(words) && b.threads.get("thr_group")!.status === "active";
    b.press(MIRA, "Зелёный", GROUP); await b.pass(40_000); b.refuse = undefined; await b.pass(20 * 60_000);
    assert.ok(asked.some((w, i) => i > 0 && /Зелёный/.test(w)), "the second press is lost: " + asked.length);
  } finally { await b.close(); }
});

test("BB refuses an ordinary message while another is being answered: the bridge's own «⏳» line does not close it", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000); const asked: string[] = [];
    b.agent = words => { asked.push(words); return [{after: 20_000, say: "Записал."}]; };
    b.say(MIRA, "@bot первое", {}, GROUP); await b.pass(8000);
    b.refuse = words => asked.length === 1 && /второе/.test(words);
    b.say(MIRA, "@bot второе", {}, GROUP); await b.pass(40_000); b.refuse = undefined; await b.pass(20 * 60_000);
    assert.equal(asked.length, 2); assert.match(asked[1], /второе/);
  } finally { await b.close(); }
});

test("two messages answered with one text without a mark: the second is put to the agent once, and its silence closes it", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000); const asked: string[] = [];
    b.agent = words => { asked.push(words); return [{after: 20_000, say: asked.length === 1 ? "Ответ 1" : "NO_REPLY"}]; };
    b.say(MIRA, "@bot первое", {}, GROUP); await b.pass(8000); b.say(MIRA, "@bot второе", {}, GROUP); await b.pass(30 * 60_000);
    assert.equal(asked.length, 2); assert.match(asked[1], /второе[\s\S]*ушёл только её последний ответ[\s\S]*ровно NO_REPLY/); assert.doesNotMatch(asked[1], /передаётся повторно/);
    assert.deepEqual((b.seen["чат " + GROUP] as any[]).map(m => m.text).filter(t => /^Ответ/.test(t ?? "")), ["Ответ 1"]);
  } finally { await b.close(); }
});

test("the second press waits while BB is silent: the answer to the first does not close it", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.access(GROUP, {who: "access", data: "internal"});
    b.agent = () => [{after: 1700, run: async () => { await b.cli("thr_group", "send", "--chat", "Стройка", "--text", "Какой цвет?", "--button", "Красный", "--button", "Зелёный"); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
    b.say(MIRA, "@bot спроси про цвет", {}, GROUP); await b.pass(25_000);
    const asked: string[] = [];
    b.agent = words => { asked.push(words); return [{after: 9000, say: "Записал."}]; };
    b.press(MIRA, "Красный", GROUP); await b.pass(8000); assert.equal(asked.length, 1);
    b.silent = true; b.press(MIRA, "Зелёный", GROUP); await b.pass(3000); b.silent = false; await b.pass(60_000);
    assert.equal(asked.filter(w => /Зелёный/.test(w)).length, 1, "the second press is lost");
  } finally { await b.close(); }
});
