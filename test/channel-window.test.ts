import assert from "node:assert/strict";
import test from "node:test";
import {bridge, mention, until} from "./channel-bridge";
import {PLAIN, said, TrainingChannel} from "./training-channel";

// 0.9.128: the lines of a portal's chat, through the whole bridge. All names are made up.
const colleague = (id: string) => ({id, name: "Коллега " + id});
for (const numericIds of [true, false]) test(`a group or a task of a portal (${numericIds ? "its own" : "given"} numbers): answers by their number, what is missed is counted from the first mention, the rest is unknown`, async () => {
  const c = new TrainingChannel("training", "Учебный", {...PLAIN, numericIds});
  const b = await bridge([c], [{plugin: "plugin-training", owner: "7", chats: [], people: [{account: "9", person: 1009}], open: "mention"}]);
  try {
    b.put("rights:5:access", [{id: 1009, name: "Анна"}]); b.put("context:window-since-last", true); b.put("context:window-chars", 2000);
    c.crowd.set("42", [colleague("9")]); await b.connect(c);
    const line = (text: string, more: object = {}) => said("9", "42", text, more), before = line("до отметки");
    c.past.set("42", [{id: before.id, at: Date.now() - 90_000, from: colleague("9"), text: "до отметки"}]);
    await b.give(c, line("первый вопрос", {...mention(c), replyTo: {id: before.id}})); await until(() => c.sent.length === 1, "первый ответ");
    // Written before the first mention: neither counted as missed nor passed over in silence.
    assert.doesNotMatch(b.turns[0].words, /[Нн]е показано/);
    assert.match(b.turns[0].hidden + b.turns[0].words, /до того, как тебя сюда позвали[^\n]*среди непоказанных не посчитаны: сколько их, неизвестно[^\n]*bb telegram-projects earlier/);
    const first = line("сколько на фасад?"), decided = line("сто тысяч", {replyTo: {id: first.id}}), agreed = line("согласен", {replyTo: {id: decided.id}});
    await b.give(c, first, decided, agreed, ...Array.from({length: 16}, (_, i) => line("о другом " + i)), line("нет, давайте 120"));
    await b.give(c, ...Array.from({length: 20}, (_, i) => line("о третьем " + i))); await b.give(c, ...Array.from({length: 20}, (_, i) => line("о четвёртом " + i)));
    await b.give(c, line("что решили?", {...mention(c), replyTo: {id: agreed.id}})); await until(() => c.sent.length === 2, "второй ответ");
    const {words, thread} = b.turns[1], shown = words.match(/о (другом|третьем|четвёртом) \d+/g)?.length ?? 0;
    assert.match(words, /Ветка ответов[^\n]*\n\[[^\n]*сколько на фасад\?[^\n]*сто тысяч/); assert.doesNotMatch(words, /120|до отметки/);
    assert.ok(shown >= 10); assert.match(words, new RegExp(`После №\\d+ не показано: ${57 - shown}\\. `));   // the change is among them
    // The advice, followed as it is written, brings the change.
    const args = /прочитай подряд: bb telegram-projects (search-history .+? --last 200)\n/.exec(words)![1].split(" ");
    const got: any = await b.cli(thread, ...args); assert.equal(got.exitCode, 0, got.stderr);
    const read = JSON.parse(got.stdout); assert.ok(read.messages.some((m: any) => m.text === "нет, давайте 120"));
    // What did not fit is said, with the time to go on from.
    if (read.notShown) assert.match(read.cut, /Прочитай их следующим вызовом: то же и --to \d{4}-\d\d-\d\dT[\d:.]+Z/);
    assert.doesNotMatch(got.stdout, /до отметки/);
    // With room for them the messages stand in the turn themselves, and there is nothing to read.
    b.put("context:window-chars", 9000);
    await b.give(c, line("так что решили?", {...mention(c), replyTo: {id: agreed.id}})); await until(() => c.sent.length === 3, "третий ответ");
    assert.match(b.turns[2].words, /нет, давайте 120/); assert.doesNotMatch(b.turns[2].words, /[Нн]е показано|search-history/);
  } finally { await b.close(); }
});
