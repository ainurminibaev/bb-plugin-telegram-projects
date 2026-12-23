// С138: a channel is served only behind a guard that both agents really run.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {guardWatch} from "../channels/guard";
import {fakeGuard} from "./fake-guard";

const account = () => { const dir = mkdtempSync(join(tmpdir(), "guard-")), g = fakeGuard(dir); return {...g, check: guardWatch(g), end: () => rmSync(dir, {recursive: true})}; };

test("a guard registered for every tool, allowed in Codex and knowing other channels is good", async () => {
  const a = account();
  try { assert.equal(await a.check(), undefined); a.codexSays({enabled: true, trustStatus: "managed"}); assert.equal(await a.check(), undefined); } finally { a.end(); }
});

const wrong: Record<string, [(a: ReturnType<typeof account>) => void, RegExp]> = {
  "Codex has not been told to allow it": [a => a.codexSays({enabled: true, trustStatus: "untrusted"}), /Codex не запускает/],
  "it changed since it was allowed": [a => a.codexSays({enabled: true, trustStatus: "modified"}), /Codex не запускает/],
  "it is switched off in Codex": [a => a.codexSays({enabled: false, trustStatus: "trusted"}), /Codex не запускает/],
  "Codex has hooks switched off and names none": [a => a.codexSays({command: "other", enabled: true, trustStatus: "trusted"}), /Codex не запускает/],
  "Codex does not answer": [a => a.codexSays(null), /не удалось проверить/],
  "Claude Code has hooks switched off": [a => a.claudeFile({...a.hooks(), disableAllHooks: true}), /disableAllHooks/],
  "Claude Code has them switched off in the local file": [a => writeFileSync(join(a.claudeHome, "settings.local.json"), '{"disableAllHooks": true}'), /disableAllHooks/],
  "it looks at one tool only": [a => a.claudeFile(a.hooks("Read")), /не установлена/],
  "only one of the two agents has it": [a => a.codexFile({}), /не установлена/],
  "a file cannot be read": [a => writeFileSync(join(a.codexHome, "hooks.json"), "{"), /не установлена/],
  "it is older than the channels": [a => a.knows(false), /обнови платформу/],
  "it is not there": [a => rmSync(a.script), /обнови платформу/],
};
for (const [name, [spoil, words]] of Object.entries(wrong)) test("not good: " + name + "; seen at once after a good answer", async () => {
  const a = account();
  try { assert.equal(await a.check(), undefined); spoil(a); assert.match(String(await a.check()), words); } finally { a.end(); }
});

test("while nothing has changed neither the guard nor Codex is asked again", async () => {
  const a = account();
  try { await a.check(); writeFileSync(a.codex, "#!/bin/sh\nexit 1\n"); const from = Date.now(); for (let n = 0; n < 50; n++) assert.equal(await a.check(), undefined); assert.ok(Date.now() - from < 1000); } finally { a.end(); }
});
