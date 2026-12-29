// BB refuses a schedule's run before any turn, in a chat where nobody writes: nobody but the bridge can bring the
// thread back. On the whole bridge.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, MIRA, OWNER} from "./whole-bridge";
import {bindGroupTopic} from "../group-worker";
import {cleanWhy, whyWords} from "../lost-session";

const GONE = "Claude Code returned an error result: No conversation found with session ID: 11111111-2222-3333-4444-555555555555";
const FULL = "ENOSPC: no space left on device, write", SPAWN = "spawn failed: token sk-ab12 at /root/.claude/x", MIN = 60_000, HOUR = 60 * MIN;
type Bench = Bridge & {lost: Set<string>};
const helps = (b: Bench) => { b.clear = thread => { b.lost.delete(thread); }; };
const cleared = (b: Bridge) => (b.seen["BB"] ?? []).filter((x: any) => x.очищен).length;
const bench = (run: (b: Bench) => Promise<void>, settings = {}) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...settings}) as Bench;
  b.lost = new Set(); b.reject = thread => b.lost.has(thread) ? GONE : undefined;
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 2000, say: "Готово."}];
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const texts = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage" && !String(m.text).startsWith("⏳")).map((m: any) => m.text as string);
const asked = (b: Bridge, id: string, words: string) => b.threads.get(id)!.events.filter(e => e.type === "client/turn/requested" && JSON.stringify(e.data.input).includes(words));
const taken = (b: Bridge, id: string, words: string) => asked(b, id, words).filter(e => b.threads.get(id)!.events.some(x => x.type === "turn/input/accepted" && x.data.clientRequestId === e.data.requestId)).length;
const policy = (b: Bridge) => b.rows(`group:policy:${GROUP}:0`)[0].value;
const plan = (b: Bridge, once = false, thread = "thr_group") => { b.schedules.push({id: "auto_1", name: "Сводка", thread, enabled: !once, createdAt: Date.now(), trigger: {triggerType: once ? "once" : "schedule"}}); };
const left = (b: Bridge) => [...b.rows("thread:failed:"), ...b.rows("schedule:refused:")];

test("a quiet group, a recurring schedule, a lost session: the thread is cleared at once and BB's own repeat goes, once", bench(async b => {
  helps(b); plan(b); b.lost.add("thr_group");
  assert.equal(await b.due("thr_group", "auto_1"), "proceed"); await b.pass(10_000);
  assert.equal(cleared(b), 1); await b.pass(15 * MIN, 500);
  assert.equal(asked(b, "thr_group", "auto_1").length, 2); assert.equal(taken(b, "thr_group", "auto_1"), 1);
  assert.deepEqual(b.ranByHand, []); assert.deepEqual(texts(b, OWNER), []); assert.equal(b.spawned.length, 0); assert.equal(b.schedules[0].thread, "thr_group"); assert.deepEqual(left(b), []);
}));

test("a one-off schedule is not repeated by BB: the bridge runs it once more", bench(async b => {
  helps(b); plan(b, true); b.lost.add("thr_group"); await b.due("thr_group", "auto_1"); await b.pass(15 * MIN, 500);
  assert.equal(cleared(b), 1); assert.equal(b.ranByHand.length, 1); assert.equal(asked(b, "thr_group", "auto_1").length, 2); assert.equal(taken(b, "thr_group", "auto_1"), 1);
  assert.deepEqual(texts(b, OWNER), []); assert.deepEqual(left(b), []);
}));

test("the same in the owner's own chat", bench(async b => {
  helps(b); plan(b, true, "thr_owner"); b.lost.add("thr_owner"); await b.due("thr_owner", "auto_1"); await b.pass(15 * MIN, 500);
  assert.equal(cleared(b), 1); assert.equal(b.ranByHand.length, 1); assert.equal(taken(b, "thr_owner", "auto_1"), 1); assert.deepEqual(left(b), []);
}));

test("clearing does not help: the conversation and the schedule go to a new thread, and the run goes there once", bench(async b => {
  plan(b); b.lost.add("thr_group"); await b.due("thr_group", "auto_1"); await b.pass(20 * MIN, 500);
  const thread = policy(b).threadId; assert.equal(b.spawned.length, 1); assert.equal(thread, b.spawned[0].id); assert.equal(b.schedules[0].thread, thread);
  assert.equal(taken(b, thread, "due:auto_1"), 1); assert.equal(taken(b, "thr_group", "due:auto_1"), 0); assert.deepEqual(texts(b, OWNER), []); assert.deepEqual(left(b), []);
}));

test("the bridge was off when the run was refused: it finds out from BB's list and brings the thread back", bench(async b => {
  helps(b); plan(b, true); b.lost.add("thr_group"); await b.stop();
  await (b as any).turn(b.threads.get("thr_group"), [{type: "text", text: "[bb automation due:auto_1]\nпора"}], {originPluginId: "automations", initiator: "user"}); await b.pass(5000);
  for (const row of b.rows("thread:failed:")) (b as any).host.bb.storage.database().prepare("DELETE FROM state WHERE key=?").run(row.key);
  await b.restart(); await b.pass(15 * MIN, 500);
  assert.equal(cleared(b), 1); assert.equal(taken(b, "thr_group", "auto_1"), 1); assert.deepEqual(left(b), []);
}));

test("another failure, a recurring schedule: BB tries three times, then the owner hears why, once a day", bench(async b => {
  let full = true; plan(b); b.reject = () => full ? FULL : undefined;
  await b.due("thr_group", "auto_1"); await b.pass(5 * MIN, 500);
  assert.deepEqual(texts(b, OWNER), ["В «Стройка»: Расписание «Сводка» не запустилось: на сервере кончилось место. Следующий запуск — в своё время."]);
  assert.deepEqual(b.ranByHand, []); assert.equal(cleared(b), 0); assert.deepEqual(texts(b, GROUP), []);
  b.schedules[0].failures = 0; await b.due("thr_group", "auto_1"); await b.pass(5 * MIN, 500);
  assert.equal(texts(b, OWNER).length, 1); full = false; await b.due("thr_group", "auto_1"); await b.pass(MIN); assert.equal(taken(b, "thr_group", "auto_1"), 1);
}));

test("another failure, a one-off schedule: once more, then the curator and the owner hear; only the owner reads BB's words, without keys and paths", bench(async b => {
  plan(b, true); b.reject = () => SPAWN;
  await b.due("thr_group", "auto_1"); await b.pass(5 * MIN, 500);
  assert.equal(b.ranByHand.length, 1); assert.equal(asked(b, "thr_group", "auto_1").length, 2);
  for (const [who, says] of [[MIRA, "сбой на моей стороне, подробности у владельца"], [OWNER, "BB отвечает «spawn failed: token … at …»"]] as const) {
    const told = texts(b, who).filter(t => /Сводка/.test(t)); assert.equal(told.length, 1, who + JSON.stringify(b.seen["чат " + who]));
    assert.ok(told[0].includes(`не запустилось: ${says}. Оно разовое`), told[0]);
  }
}, {curators: String(MIRA)}));

test("a schedule paused, or deleted, after its refusal is not run", bench(async b => {
  plan(b, true); b.reject = () => FULL; await b.due("thr_group", "auto_1"); await b.pass(5000); b.schedules.length = 0;
  await b.pass(15 * MIN, 500); assert.deepEqual(b.ranByHand, []); assert.deepEqual(texts(b, OWNER), []); assert.deepEqual(left(b), []);
}));

test("a one-off schedule set anew for a later time is not run at once", bench(async b => {
  plan(b, true); let full = true; b.reject = () => full ? "spawn failed" : undefined; await b.due("thr_group", "auto_1"); await b.pass(5000);
  Object.assign(b.schedules[0], {enabled: true, nextRunAt: Date.now() + 5 * HOUR}); full = false; await b.pass(15 * MIN, 500);
  assert.deepEqual(b.ranByHand, []); assert.equal(asked(b, "thr_group", "auto_1").length, 1); assert.deepEqual(texts(b, OWNER), []); assert.deepEqual(left(b), []);
}));

test("a schedule of a person's private chat: the person reads its name, the owner only its number", bench(async b => {
  b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
  b.put(`group:policy:${MIRA}:0`, {...policy(b), threadId: "thr_mira", chatId: MIRA, topicId: 0, privateChat: true, requireMention: false, revision: "r-m"});
  b.put(`schedule:req:${BOT}:thr_mira:auto_1`, MIRA); plan(b, true, "thr_mira"); b.schedules[0].name = "Напомнить про врача"; b.reject = () => SPAWN;
  assert.equal(await b.due("thr_mira", "auto_1"), "proceed"); await b.pass(5 * MIN, 500);
  assert.deepEqual(texts(b, MIRA), ["Расписание «Напомнить про врача» не запустилось: сбой на моей стороне, подробности у владельца. Оно разовое и само больше не запустится: если это ещё нужно, попросите меня сделать сейчас."]);
  assert.deepEqual(texts(b, OWNER), ["Личный чат, Мира: Расписание auto_1 не запустилось: BB отвечает «spawn failed: token … at …». Оно разовое и само больше не запустится."]);
  assert.doesNotMatch(JSON.stringify(b.seen["чат " + OWNER]), /врача/);
}));

test("a failed turn that had begun is not a refusal", bench(async b => {
  plan(b); await b.due("thr_group", "auto_1"); await b.pass(500); (b as any).failed(b.threads.get("thr_group"), {}, []); await b.pass(3 * MIN);
  assert.equal(cleared(b), 0); assert.equal(asked(b, "thr_group", "auto_1").length, 1); assert.deepEqual(left(b), []);
}));

const again = (b: Bridge, thread: string) => {
  const db = (b as any).host.bb.storage.database(), now = policy(b);
  bindGroupTopic({get: (k: string) => b.rows(k).find(r => r.key === k)?.value, put: (k: string, v: any) => b.put(k, v), list: (p: string) => b.rows(p),
    del: (k: string) => db.prepare("DELETE FROM state WHERE key=?").run(k), atomic: (f: any) => f()} as any, {...now, threadId: thread, revision: "again"}, now.projectId);
};
const ask = async (b: Bridge, thread: string, text: string) => { let done = false; const r = b.cli(thread, "send", "--person", "owner", "--ask", "--text", text).finally(() => { done = true; }); while (!done) await b.pass(100); assert.equal((await r).exitCode ?? 0, 0); };

test("a group is bound to its former thread again: messages and answers go there, and a new loss is recovered", bench(async b => {
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 15_000, say: "Готово."}];
  b.lost.add("thr_group"); b.say(MIRA, "@bot первое", {}, GROUP); await b.pass(40_000);
  const other = policy(b).threadId; assert.notEqual(other, "thr_group");
  b.lost.clear(); again(b, "thr_group"); await b.pass(3000);
  b.say(MIRA, "@bot второе", {}, GROUP); await b.pass(5000); await ask(b, "thr_group", "Закрыть?"); await b.pass(20_000);
  assert.equal(taken(b, "thr_group", "второе"), 1); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 2);
  b.press(OWNER, "Да"); await b.pass(30_000);
  assert.equal(taken(b, "thr_group", "Закрыть?"), 1); assert.equal(asked(b, other, "Закрыть?").length, 0);
  b.lost.add("thr_group"); b.say(MIRA, "@bot третье", {}, GROUP); await b.pass(60_000);
  const third = policy(b).threadId; assert.ok(third !== "thr_group" && third !== other); assert.equal(taken(b, third, "третье"), 1); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 4, "three messages and the answer");
}));

test("an answer to a question is refused for a while in a quiet group: it is given again by itself, once, as the same person's word", bench(async b => {
  b.agent = () => [{after: 10_000, say: "Готово."}]; b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(5000); await ask(b, "thr_group", "Закрыть?"); await b.pass(20_000);
  let full = true; b.reject = () => full ? FULL : undefined; b.press(OWNER, "Да"); await b.pass(4 * MIN, 500);
  assert.equal(taken(b, "thr_group", "Закрыть?"), 0); assert.ok(asked(b, "thr_group", "Закрыть?").length < 6);
  full = false; await b.pass(20 * MIN, 500); assert.equal(taken(b, "thr_group", "Закрыть?"), 1); assert.deepEqual(b.rows("ask:refused-answer:"), []);
  assert.equal(b.rows("ask:answer:thr_group:")[0].value.by, OWNER);
}));

test("BB has the request and never says what became of it: given twice at most, then an honest line, not silence", bench(async b => {
  const real = (b as any).event.bind(b); (b as any).event = (t: any, type: string, ...r: any[]) => type === "client/turn/rejected" ? undefined : real(t, type, ...r);
  b.reject = () => "молча"; b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(HOUR, 1000);
  assert.equal(asked(b, "thr_group", "дело").length, 2);
  assert.deepEqual(texts(b, GROUP).filter(t => /Не смог ответить/.test(t)).length, 1, JSON.stringify(b.seen["чат " + GROUP]));
  assert.equal(texts(b, OWNER).filter(t => /дважды обрывалась/.test(t)).length, 1); assert.deepEqual(b.rows(`group:in:${BOT}:`), []);
}));

test("the owner reads no keys and no paths, a curator reads only known reasons", () => {
  for (const [why, says] of [[SPAWN, "spawn failed: token … at …"], ["ANTHROPIC_API_KEY=abc missing", "ANTHROPIC_API_KEY … missing"], ['{"password": "a b", "x": 1}', '{"password …, "x": 1}'],
    ["Authorization: Bearer abc.def", "Authorization … …"], ["secret: 'q w' in ~/x and C:\\Users\\me\\k", "secret … in … and …"], ["bad sk-1 /a", "bad … …"], ["exit code 1", "exit code 1"]]) assert.equal(cleanWhy(why), says);
  const long = "a".repeat(200_000), at = performance.now(); cleanWhy(long); assert.ok(performance.now() - at < 500, "BB does not stand while a long refusal is read");
  assert.equal(whyWords(SPAWN, false), "сбой на моей стороне, подробности у владельца"); assert.equal(whyWords(FULL, false), "на сервере кончилось место");
});

test("a provider with sessions of its own: a one-off schedule goes once more and nothing is cleared; refused again, the owner hears why", bench(async b => {
  b.provider = "example-router"; plan(b, true); let gone = true; b.reject = () => gone ? GONE : undefined;
  await b.due("thr_group", "auto_1"); await b.pass(10_000); gone = false; await b.pass(15 * MIN, 500);
  assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0); assert.equal(b.ranByHand.length, 1); assert.equal(taken(b, "thr_group", "auto_1"), 1); assert.deepEqual(texts(b, OWNER), []); assert.deepEqual(left(b), []);
}));
test("the same, and the session is not found the second time either", bench(async b => {
  b.provider = "example-router"; plan(b, true); b.reject = () => GONE; await b.due("thr_group", "auto_1"); await b.pass(15 * MIN, 500);
  assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0); assert.equal(b.ranByHand.length, 1); assert.equal(texts(b, OWNER).length, 1); assert.match(texts(b, OWNER)[0], /заново я его не начинаю.*Оно разовое/);
}));
