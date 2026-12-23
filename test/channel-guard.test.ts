// С138: a channel is served only behind a guard that both agents really run.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {guardWatch, UNSURE} from "../channels/guard";
import {fakeGuard} from "./fake-guard";

const account = () => { const dir = mkdtempSync(join(tmpdir(), "guard-")), g = fakeGuard(dir), places = g.folders(); return {...g, ...places, dir, check: guardWatch({...g, installation: async () => places.installation}), end: () => rmSync(dir, {recursive: true})}; };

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
  "Codex runs it at another moment": [a => a.codexSays({enabled: true, trustStatus: "trusted", eventName: "sessionStart"}), /Codex не запускает/],
  "it looks at one tool only": [a => a.claudeFile(a.hooks("Read")), /не установлена/],
  "only one of the two agents has it": [a => a.codexFile({}), /не установлена/],
  "a file cannot be read": [a => writeFileSync(join(a.codexHome, "hooks.json"), "{"), /не установлена/],
  "it is older than the channels": [a => a.knows(false), /обнови платформу/],
  "the owner's folder is not closed to a channel": [a => writeFileSync(join(a.dir, "guest-thread-guard.json"), '{"privateRoot": "/w"}'), /channel-folders/],
  "the guard has no settings": [a => rmSync(join(a.dir, "guest-thread-guard.json")), /channel-folders/],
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

const spoilt: Record<string, [(a: ReturnType<typeof account>) => void, RegExp]> = {
  "hooks switched off for Claude Code": [a => writeFileSync(join(a.folder, ".claude/settings.json"), '{"disableAllHooks": true}'), /изменены настройки агента.*settings\.json/],
  "hooks of its own": [a => writeFileSync(join(a.folder, ".claude/settings.local.json"), '{"hooks": {"PreToolUse": []}}'), /settings\.local\.json/],
  "settings that cannot be read": [a => writeFileSync(join(a.folder, ".claude/settings.json"), "{"), /settings\.json/],
  "a file of Codex hooks": [a => writeFileSync(join(a.folder, ".codex/hooks.json"), "{}"), /hooks\.json/],
  "its own settings of Codex instead of the owner's": [a => { rmSync(join(a.folder, ".codex/config.toml")); writeFileSync(join(a.folder, ".codex/config.toml"), "[features]\nhooks=false"); }, /config\.toml/],
  "a link to other connections": [a => { writeFileSync(join(a.folder, "mine.json"), "{}"); rmSync(join(a.folder, ".mcp.json")); symlinkSync(join(a.folder, "mine.json"), join(a.folder, ".mcp.json")); }, /\.mcp\.json/],
  "the whole folder of settings replaced by a link": [a => { renameSync(join(a.folder, ".claude"), join(a.folder, "c")); symlinkSync("c", join(a.folder, ".claude")); }, /\.claude/],
  "hooks switched off in the owner's file it leads to": [a => writeFileSync(join(a.installation, ".codex/config.toml"), "[features]\nhooks=false"), /Codex не запускает/],
};
for (const [name, [spoil, words]] of Object.entries(spoilt)) test("a conversation's folder with " + name + " is not good, seen at once; the account still is", async () => {
  const a = account();
  try { assert.equal(await a.check(a.folder), undefined); spoil(a); assert.match(String(await a.check(a.folder)), words); assert.equal(await a.check(), undefined); } finally { a.end(); }
});

test("the owner's folder may hold hooks and settings of its own; a permission given in a conversation is no harm", async () => {
  const a = account();
  try {
    writeFileSync(join(a.installation, ".codex/hooks.json"), "{}"); writeFileSync(join(a.installation, ".claude/settings.json"), '{"hooks": {}}');
    writeFileSync(join(a.folder, ".claude/settings.local.json"), '{"$schema": "x", "permissions": {"allow": ["Read"]}}');
    assert.equal(await a.check(a.folder), undefined);
  } finally { a.end(); }
});

test("a guard replaced while Codex was answering is not taken for the good one", async () => {
  const a = account();
  try { a.codexSlow(0.6); const asked = a.check(); await new Promise(r => setTimeout(r, 500)); a.knows(false); assert.match(String(await asked), /обнови платформу/); assert.match(String(await a.check()), /обнови платформу/); } finally { a.end(); }
});

test("one failure of Codex is not known to be good, and is asked again", async () => {
  const a = account();
  try { a.codexSays(null); assert.equal(await a.check(a.folder), UNSURE); a.codexSays(); assert.equal(await a.check(a.folder), undefined); } finally { a.end(); }
});

test("a guard that has not managed to answer is not an old one: it is asked again and no turn is stopped for it", async () => {
  const a = account(), check = guardWatch({...a, answerMs: 300, installation: async () => a.installation});
  try { a.slow(1.5); assert.equal(await check(), UNSURE); a.knows(true); assert.equal(await check(), undefined); a.knows(false); assert.match(String(await check()), /обнови платформу/); } finally { a.end(); }
});

test("when the owner's folder has moved the links of a conversation's folder follow it, and only those the bridge made", async () => {
  const a = account(), now = join(a.dir, "moved"), check = guardWatch({...a, installation: async () => now});
  try {
    a.closes(a.installation); renameSync(a.installation, now);
    for (const folder of ["", a.folder]) assert.match(String(await check(folder)), /папка владельца не закрыта/, "the setting still names the old place");
    a.closes(now); assert.equal(await check(a.folder), undefined);
    for (const rel of [".mcp.json", ".codex/config.toml"]) assert.equal(readlinkSync(join(a.folder, rel)), join(now, rel));
    assert.deepEqual(JSON.parse(readFileSync(join(a.folder, ".vallis-conversation.json"), "utf8")), {installation: now});
    // A mark somebody changed does not make his links the installation's.
    writeFileSync(join(a.dir, "mine.json"), "{}"); rmSync(join(a.folder, ".mcp.json")); symlinkSync(join(a.dir, "mine.json"), join(a.folder, ".mcp.json"));
    writeFileSync(join(a.folder, ".vallis-conversation.json"), JSON.stringify({installation: a.dir}));
    assert.match(String(await check(a.folder)), /\.mcp\.json/);
  } finally { a.end(); }
});

test("without the owner's folder a conversation waits and the reason says so", async () => {
  const a = account(), check = guardWatch({...a, installation: async () => undefined});
  try { for (const folder of [a.folder, ""]) assert.match(String(await check(folder)), /личка в Telegram ещё не привязана/); } finally { a.end(); }
});

test("the closed folder is the owner's present one or one it lies in, a link to it too; another one does not count", async () => {
  const a = account(), link = join(a.dir, "link"); symlinkSync(a.installation, link); mkdirSync(join(a.installation, "inner")); mkdirSync(a.installation + "-2");
  try {
    for (const root of [a.installation, a.dir, link, a.installation + "/"]) { a.closes(root); assert.equal(await a.check(), undefined, root); }
    for (const root of ["/usr", join(a.dir, "none"), join(a.installation, "inner"), a.installation + "-2", "installation", ""]) { a.closes(root); assert.match(String(await a.check()), /папка владельца не закрыта/, root); }
  } finally { a.end(); }
});

test("a conversation inside the closed folder waits, and such a folder for conversations is named at once", async () => {
  const a = account(), inner = join(a.installation, "talks"); mkdirSync(inner);
  try {
    assert.equal(await a.check(a.folder), undefined); assert.equal(await a.check.folders(a.folder), undefined); for (const none of ["new", "wt/id/repo"]) assert.equal(await a.check.folders(join(a.dir, none)), undefined);
    for (const folder of [inner, a.installation]) assert.match(String(await a.check(folder)), /внутри закрытой папки владельца/);
    for (const folder of [inner, join(a.installation, "new"), join(a.installation, "wt/id/repo")]) assert.match(String(await a.check.folders(folder)), /внутри закрытой папки/);
    const lost = join(a.dir, "lost"); symlinkSync(join(a.installation, "later"), lost);
    for (const folder of [lost, join(lost, "wt/repo")]) for (const say of [await a.check(folder), await a.check.folders(folder)]) assert.match(String(say), /внутри закрытой папки/, folder);
    for (const wide of [a.dir, "/"]) { a.closes(wide); assert.equal(await a.check(), undefined); assert.match(String(await a.check(a.folder)), /внутри закрытой папки/, wide); }
  } finally { a.end(); }
});

test("another owner's project is seen at once; BB that does not answer or fails is not known to be good", async () => {
  const a = account(); let owner = "one", at: () => Promise<string | undefined> = async () => a.installation;
  const check = guardWatch({...a, answerMs: 2000, owner: () => owner, installation: () => at()});
  try {
    assert.equal(await check(), undefined);
    at = async () => join(a.dir, "talk"); assert.equal(await check(), undefined, "nothing has changed as far as the bridge knows");
    owner = "two"; assert.match(String(await check()), /папка владельца не закрыта/);
    for (const [name, silent] of [["three", () => new Promise<undefined>(() => {})], ["four", async () => { throw Error("BB is off"); }]] as const) {
      owner = name; at = silent; const began = Date.now(); assert.equal(await check(), UNSURE, name); assert.ok(Date.now() - began < 9000);
    }
  } finally { a.end(); }
});
