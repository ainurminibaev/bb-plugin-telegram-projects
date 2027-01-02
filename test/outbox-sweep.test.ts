// 0.9.136: old records are looked for once an hour, and only what waits is read before sending. Nobody notices but the processor.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, OWNER} from "./whole-bridge";

const DAY = 86400_000, HOUR = 3600_000;
const bench = (run: (b: Bridge) => Promise<void>) => async () => { const b = await Bridge.open(); try { await run(b); } finally { await b.close(); } };
const said = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text)).map(m => String(m.text));
const old = (b: Bridge, n: string) => {
  const at = Date.now() - 8 * DAY;
  b.put("chat:in:old" + n, {state: "done", at}); b.put("chat:out:event:old" + n, {topicId: 0, text: "", at, retryAt: 0, sentId: 5});
  b.put("chat:button:old" + n, {kind: "menu", topicId: 0, expires: Date.now() - 1});
};
const left = (b: Bridge, n: string) => ["chat:in:old", "chat:out:event:old", "chat:button:old"].filter(k => b.rows(k + n).length);

test("old records go at the start and then once an hour; fresh ones and those not known to be sent stay", bench(async b => {
  old(b, "1"); b.put("chat:out:event:fresh", {topicId: 0, text: "", at: Date.now(), retryAt: 0, sentId: 5});
  b.start(); await b.pass(3000); assert.deepEqual(left(b, "1"), []); assert.equal(b.rows("chat:out:event:fresh").length, 1);
  old(b, "2"); await b.pass(50 * 60_000, 1000); assert.equal(left(b, "2").length, 3, "not at every pass");
  await b.pass(11 * 60_000, 1000); assert.deepEqual(left(b, "2"), []);
}));

test("a record that cannot be read: the messages go on, the log tells of it without its words, and the next hour sweeps again", bench(async b => {
  const db = (b as any).host.bb.storage.database(); db.prepare("INSERT INTO state VALUES ('chat:aaa', 'секретно')").run();
  b.agent = () => [{after: 1000, say: "Досок сорок."}]; old(b, "1"); b.start(); await b.pass(3000); assert.equal(left(b, "1").length, 3);
  b.say(OWNER, "сколько досок?"); await b.pass(20_000); assert.deepEqual(said(b), ["Досок сорок."]);
  const log = JSON.stringify((b as any).host.harness.inspection.logEntries); assert.equal(log.match(/old records not removed: SyntaxError/g)?.length, 1); assert.doesNotMatch(log, /секретно|chat:aaa/);
  b.del("chat:aaa"); await b.pass(61 * 60_000, 1000); assert.deepEqual(left(b, "1"), []);
}));

test("a button past its time does nothing though its record is still there", bench(async b => {
  b.start(); await b.pass(3000); b.say(OWNER, "/menu"); await b.pass(3000);
  const rows = b.rows("chat:button:"), menu = (b.seen["чат " + OWNER] as any[]).filter(m => m.reply_markup?.inline_keyboard).at(-1), label = menu.reply_markup.inline_keyboard.flat().find((k: any) => k.callback_data).text;
  assert.ok(rows.length); for (const r of rows) b.put(r.key, {...r.value as any, expires: Date.now() - 1});
  const before = said(b).length; b.pressAs(OWNER, label, OWNER); await b.pass(5000);
  assert.deepEqual(said(b).slice(before), ["Кнопка устарела. Открой /menu."]);
  assert.ok(b.rows("chat:button:").every(r => !(r.value as any).used), "not taken as pressed");
}));

test("the bridge stops between two parts of an answer: each part comes once, in order", bench(async b => {
  const one = "а".repeat(3000) + "\n\n", two = "б".repeat(3000); let held = true;
  b.fail = (method, body) => held && method === "sendMessage" && /ббб/.test(String(body.text)) ? {code: 429, retry: 30} : undefined;
  b.agent = () => [{after: 1000, say: one + two}]; b.start(); await b.pass(3000); b.say(OWNER, "расскажи"); await b.pass(8000);
  const count = (letter: string) => said(b).filter(t => t.includes(letter.repeat(100))).length;
  assert.equal(count("а"), 1); await b.restart(); held = false; await b.pass(120_000, 500);
  const parts = ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && /ааа|ббб/.test(m.text)).map(m => m.text.includes("ббб") ? "б" : "а");
  assert.equal(parts.filter(p => p === "а").length, 1, JSON.stringify(parts)); assert.equal(parts.at(-1), "б");
  assert.equal(b.rows("chat:out:event:").filter(r => (r.value as any).text && !(r.value as any).sentId).length, 0);
}));
