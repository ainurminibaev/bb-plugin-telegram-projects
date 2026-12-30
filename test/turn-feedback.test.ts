import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acknowledge, decideChooser, decideRequest, parseReactionOptions, progressText, stepLabel,
  DEFAULT_REACTION_OPTIONS, BOT_REACTIONS } from "../turn-feedback";

test("the default reaction set uses only reactions Telegram allows bots, funny ones included", () => {
  assert.ok(DEFAULT_REACTION_OPTIONS.length >= 10 && DEFAULT_REACTION_OPTIONS.length <= 15);
  for (const o of DEFAULT_REACTION_OPTIONS) assert.ok(BOT_REACTIONS.has(o.emoji), o.emoji);
  assert.ok(DEFAULT_REACTION_OPTIONS.some(o => o.emoji === "🤣"));
  assert.deepEqual(parseReactionOptions("👍=ок; 🦖=нет такого; 😁=смешно").map(o => o.emoji), ["👍", "😁"]);
  assert.equal(parseReactionOptions("мусор"), DEFAULT_REACTION_OPTIONS);
});

test("step labels: only plain actions a person understands; service mechanics give no label", () => {
  assert.equal(stepLabel({ type: "commandExecution", command: "bb telegram-projects search-history поставки" }), "Ищу в переписке…");
  assert.equal(stepLabel({ type: "commandExecution", command: "python3 read.py tasks.xlsx" }), "Читаю таблицу…");
  assert.equal(stepLabel({ type: "commandExecution", command: "pdftotext договор.pdf -" }), "Читаю файл…");
  assert.equal(stepLabel({ type: "webSearch", queries: ["x"] }), "Ищу в интернете…");
  // Owner's case 23.11: «может быстрее можно?» → the assistant asked another conversation; no «Смотрю рабочие разговоры».
  for (const command of ["bb thread tell thr_x 'можно раньше?'", "bb thread list --json", "bb automation list",
    "bb telegram-projects rights show", "bb plugin config telegram-projects", "make build", "git log -3"])
    assert.equal(stepLabel({ type: "commandExecution", command }), undefined, command);
  assert.equal(stepLabel({ type: "fileChange", changes: [{ path: "a.ts" }] }), undefined);
  assert.equal(stepLabel({ type: "mcpToolCall", server: "bb", tool: "thread_watch_set" }), undefined);
});

test("the live status: the agent's own words first, a plain step second; silence → «Думаю над ответом…», never a tool", () => {
  const now = 100_000;
  assert.equal(progressText({ agentLine: "Спрошу Валлиса, можно ли выпустить раньше", step: "Ищу в переписке…", startedAt: now, now }),
    "⏳ Спрошу Валлиса, можно ли выпустить раньше\nИщу в переписке…");
  assert.equal(progressText({ agentLine: "Спрошу Валлиса, можно ли выпустить раньше", startedAt: now, now }),
    "⏳ Спрошу Валлиса, можно ли выпустить раньше");
  // No own line yet: nothing for the first seconds, then the neutral line; a service step adds nothing.
  assert.equal(progressText({ step: stepLabel({ type: "commandExecution", command: "bb thread tell thr_x hi" }), startedAt: now, now: now + 2000 }), undefined);
  assert.equal(progressText({ step: stepLabel({ type: "commandExecution", command: "bb thread tell thr_x hi" }), startedAt: now, now: now + 5000 }),
    "⏳ Думаю над ответом…");
  assert.equal(progressText({ step: "Читаю файл…", startedAt: now, now: now + 5000 }), "⏳ Думаю над ответом…\nЧитаю файл…");
  // A guest sees no text of the agent.
  assert.equal(progressText({ agentLine: "секрет из лички", step: "Ищу в переписке…", guest: true, startedAt: now, now: now + 5000 }),
    "⏳ Думаю над ответом…\nИщу в переписке…");
});

test("the quick decision chooses through vallis-decide; no service or an off-list answer keeps 👀", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decide-"));
  const fake = (name: string, out: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\ncat >/dev/null\necho '${out}'\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const options = DEFAULT_REACTION_OPTIONS;
  assert.equal(await decideChooser(fake("ok", '{"answers":[{"name":"reaction","choice":"🤣"}]}'))("x", options), "🤣");
  assert.equal(await decideChooser(fake("off", '{"answers":[{"name":"reaction","choice":"🦖"}]}'))("x", options), undefined);
  assert.equal(await decideChooser(join(dir, "absent"))("x", options), undefined);
  // A program that ends without reading what it was given is just no answer, not a failure of the whole bridge.
  const deaf = join(dir, "deaf"); writeFileSync(deaf, "#!/bin/sh\nexit 1\n", {mode: 0o755});
  for (let i = 0; i < 5; i++) assert.equal(await decideChooser(deaf)("x".repeat(300_000) + i, options), undefined);
  assert.equal(decideRequest("x", options).questions[0].choices.length, options.length);

  const calls: string[] = [];
  const tg = async (_m: string, b: Record<string, unknown>) => { calls.push((b.reaction as {emoji: string}[])[0]?.emoji); return {}; };
  await acknowledge(tg, 1, 2, "смешной текст", async () => "🤣", options, () => false);
  assert.deepEqual(calls, ["👀", "🤣"]);
  calls.length = 0;
  await acknowledge(tg, 1, 2, "текст", async () => "🤣", options, () => true);   // a service reaction came first
  assert.deepEqual(calls, ["👀"]);
});

import { reactionPrompt, gist, REACTION_TEXT_CHARS, DEFAULT_REACTION_OPTIONS, decideRequest } from "../turn-feedback";
import { waitingInput } from "../waiting-mark";

test("decide input stays short: the gist of a long message, no list of meanings twice", () => {
  const long = "начало сообщения " + "слово ".repeat(2000) + "конец сообщения";
  const prompt = reactionPrompt(long, DEFAULT_REACTION_OPTIONS);
  assert.ok(prompt.length < REACTION_TEXT_CHARS + 120, String(prompt.length));
  assert.match(prompt, /начало сообщения/);
  assert.match(prompt, /конец сообщения/);
  assert.ok(!prompt.includes("договорились"));   // the meanings go only with the choices
  assert.equal(decideRequest(prompt, DEFAULT_REACTION_OPTIONS).questions[0].choices.length, DEFAULT_REACTION_OPTIONS.length);
  assert.equal(gist("коротко", 400), "коротко");
});

test("decide input of «waits for the owner» keeps the end of the reply", () => {
  const input = waitingInput(["a".repeat(1000), "b".repeat(1000), "c".repeat(1000)], "отчёт ".repeat(500) + "Согласуете?");
  assert.ok(input.length <= 2 * 151 + 701 + 2, String(input.length));
  assert.match(input, /Согласуете\?$/);
  assert.ok(!input.includes("a"));
});
