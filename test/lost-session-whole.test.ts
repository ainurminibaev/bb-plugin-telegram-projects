// A message BB refuses before any turn, on the whole bridge: the agent's program has lost the thread's session, or
// something else fails for a while. Nobody is asked to write again, and nothing is done twice.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER, PIXEL} from "./whole-bridge";
import {beginAnew, sessionLost, whyWords} from "../lost-session";
import {withoutDeleted} from "../deleted";
import {withoutAdded} from "../ingress";

const GONE = "Claude Code returned an error result: No conversation found with session ID: 11111111-2222-3333-4444-555555555555";
const FULL = "ENOSPC: no space left on device, write", MIN = 60_000;
type Bench = Bridge & {lost: Set<string>};
/** Clearing the context gives the thread a new session, as in BB. */
const helps = (b: Bench) => { b.clear = thread => { b.lost.delete(thread); }; };
const cleared = (b: Bridge) => (b.seen["BB"] ?? []).filter((x: any) => x.очищен).length;
const bench = (run: (b: Bench) => Promise<void>, settings = {}) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...settings}) as Bench;
  b.lost = new Set(); b.reject = thread => b.lost.has(thread) ? GONE : undefined;
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 2000, say: "Готово."}];
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const chat = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage" && !String(m.text).startsWith("⏳")) as any[];
const texts = (b: Bridge, id: number) => chat(b, id).map(m => m.text as string);
/** What a thread was asked, without the words that open it. */
const asked = (b: Bridge, id: string) => b.threads.get(id)!.events.filter(e => e.type === "client/turn/requested").map(e => e.data.input.map((x: any) => x.text ?? `<${x.type}>`).join("\n")).filter(t => !/takes over a messenger/.test(t));
const policy = (b: Bridge, id = GROUP) => b.rows(`group:policy:${id}:0`)[0].value;
const noAsking = (b: Bridge) => { for (const lines of Object.values(b.seen)) assert.doesNotMatch(JSON.stringify(lines), /повторите|ещё раз/i); };

test("the session of a group's thread is gone: BB clears the thread, and the same message is answered there at once, everything stays in place", bench(async b => {
  helps(b); b.schedules.push({id: "auto_1", name: "Сводка", thread: "thr_group", enabled: true, createdAt: Date.now()});
  b.say(MIRA, "@bot первое дело", {}, GROUP); await b.pass(15_000);
  const before = policy(b); b.lost.add("thr_group");
  b.say(MIRA, "@bot второе дело", {}, GROUP); const id = b.say(GUEST, "@bot и моё", {}, GROUP); await b.pass(60_000);
  assert.deepEqual(policy(b), before); assert.equal(b.spawned.length, 0); assert.equal(b.schedules[0].thread, "thr_group"); assert.equal(cleared(b), 1);
  const given = asked(b, "thr_group"), notes = given.filter(t => /Это новый разговор/.test(t));
  assert.ok(notes.length >= 1); assert.match(notes[0], /"name":"ты","date":\d+,"text":"Готово\."/); assert.match(notes[0], /первое дело/); assert.doesNotMatch(notes[0], /bb thread show/);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 3); assert.equal(texts(b, GROUP).length, 3); assert.ok(id);
  assert.deepEqual(texts(b, OWNER), []); noAsking(b);
  assert.deepEqual([...b.rows("thread:handover:"), ...b.rows("thread:successor"), ...b.rows("thread:refuses:")], []);
}));

test("the thread is in the archive and its session is gone too: it is returned, cleared, and the message is answered in it", bench(async b => {
  helps(b); b.say(MIRA, "@bot первое дело", {}, GROUP); await b.pass(15_000); const before = policy(b);
  b.archived.add("thr_group"); b.lost.add("thr_group"); b.say(MIRA, "@bot второе дело", {}, GROUP); await b.pass(60_000);
  assert.equal(b.archived.size, 0); assert.equal(cleared(b), 1); assert.equal(b.spawned.length, 0); assert.deepEqual(policy(b), before);
  assert.deepEqual(texts(b, GROUP), ["Готово.", "Готово."]); assert.deepEqual(texts(b, OWNER), []); noAsking(b);
}));

test("the same in the owner's own chat, an answer to a question among it", bench(async b => {
  helps(b); b.agent = () => [{after: 15_000, say: "Готово."}];
  b.say(OWNER, "дело"); await b.pass(8000);
  let done = false; const r = b.cli("thr_owner", "send", "--person", "owner", "--ask", "--text", "Удалить старое?").finally(() => { done = true; }); while (!done) await b.pass(100); assert.equal((await r).exitCode ?? 0, 0);
  await b.pass(30_000); b.lost.add("thr_owner"); b.press(OWNER, "Да"); await b.pass(40_000);
  assert.equal(b.rows("chat:binding:0")[0].value.threadId, "thr_owner"); assert.equal(b.spawned.length, 0); assert.equal(cleared(b), 1);
  assert.equal(asked(b, "thr_owner").filter(t => /Удалить старое\?/.test(t)).length, 2, "refused once, given once");
  b.say(OWNER, "ещё"); await b.pass(30_000);
  assert.equal(texts(b, OWNER).filter(t => t === "Готово.").length, 2); assert.deepEqual(b.rows("chat:refused:"), []); noAsking(b);
}));

test("BB does not clear the thread at first: the message waits a little and is answered", bench(async b => {
  let busy = 1; b.clear = thread => { if (busy-- > 0) throw Error("Resolve the pending interaction before clearing context"); b.lost.delete(thread); };
  b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(40_000);
  assert.deepEqual(texts(b, GROUP), ["Готово."]); assert.deepEqual(texts(b, OWNER), []); assert.equal(b.spawned.length, 0);
}));

test("BB never clears it: after a few tries the conversation goes on in a new thread", bench(async b => {
  b.clear = () => { throw Error("Resolve the pending interaction before clearing context"); };
  b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(5 * MIN);
  assert.equal(b.spawned.length, 1); assert.equal(texts(b, GROUP).at(-1), "Готово."); assert.equal(policy(b).threadId, b.spawned[0].id);
}));

// Below, clearing does not help: BB still refuses, and a new thread takes the conversation over.
test("the session of a group's thread is gone: the same message is answered at once in a new thread, with its place in the past", bench(async b => {
  b.say(MIRA, "@bot первое дело", {}, GROUP); await b.pass(15_000);
  assert.deepEqual(texts(b, GROUP), ["Готово."]);
  const before = policy(b); b.lost.add("thr_group");
  const id = b.say(MIRA, "@bot второе дело", {}, GROUP); await b.pass(25_000);
  assert.equal(b.rows(`group:context:${GROUP}:0`)[0].value.length, 2, "what was said here stays known");
  const after = policy(b), {threadId, ...rest} = after;
  assert.equal(b.spawned.length, 1); assert.equal(threadId, b.spawned[0].id);
  assert.deepEqual({...rest, threadId: before.threadId}, before, "the place, its people and its settings are what they were");
  const made = b.spawned[0];
  assert.deepEqual([made.projectId, made.providerId, made.model, made.permissionMode, made.environment, made.title], ["proj", "claude-code", "model-a", "accept-edits", {type: "reuse", environmentId: "env"}, "thr_group"]);
  assert.doesNotMatch(JSON.stringify(made.input), /дело|Готово/, "nothing of the conversation before the thread is bound to its place");
  assert.equal(asked(b, "thr_group").filter(t => t.includes("второе дело")).length, 2); assert.equal(cleared(b), 1);
  const [given, ...more] = asked(b, threadId).filter(t => t.includes("второе дело"));
  assert.equal(more.length, 0, "once"); assert.match(given, /Это новый разговор/); assert.match(given, /case list --here/); assert.match(given, /search-history/);
  assert.match(given, /"name":"ты","date":\d+,"text":"Готово\."/); assert.match(given, /первое дело/); assert.doesNotMatch(given, /thr_group/, "a guests' place does not learn the former thread");
  assert.deepEqual(texts(b, GROUP), ["Готово.", "Готово."]); assert.equal(chat(b, GROUP).at(-1).reply_parameters.message_id, id);
  assert.deepEqual(texts(b, OWNER), []); noAsking(b);
  assert.ok(b.threads.has("thr_group")); assert.doesNotMatch(JSON.stringify(b.seen["BB"]), /стоп/);
  b.say(MIRA, "@bot третье дело", {}, GROUP); await b.pass(20_000);
  assert.equal(asked(b, threadId).filter(t => /третье дело/.test(t) && /Это новый разговор/.test(t)).length, 0, "said once");
  assert.equal(texts(b, GROUP).length, 3); assert.equal(b.spawned.length, 1);
}));

test("two people wait, one with a photo and one with a reply: both are answered in one new thread, nothing of theirs is lost", bench(async b => {
  b.files.set("pic", PIXEL); b.lost.add("thr_group");
  b.say(MIRA, undefined, {caption: "@bot что на фото", caption_entities: [{type: "mention", offset: 0, length: 4}], photo: [{file_id: "pic", file_unique_id: "u", width: 1, height: 1, file_size: PIXEL.length}]}, GROUP);
  b.say(GUEST, "@bot а это верно?", {reply_to_message: {message_id: 77, date: 1, chat: {id: GROUP, type: "supergroup"}, from: {id: OWNER, first_name: "Хозяин"}, text: "смета на сто"}}, GROUP);
  await b.pass(60_000);
  const thread = policy(b).threadId, all = asked(b, thread);
  assert.equal(b.spawned.length, 1);
  const photo = all.filter(t => /<(image|localImage|localFile)>/.test(t)), reply = all.filter(t => t.includes("а это верно?"));
  assert.equal(photo.length, 1); assert.match(photo[0], /что на фото/);
  assert.equal(reply.length, 1); assert.match(reply[0], /Ответ на сообщение № 77/);
  assert.equal(texts(b, GROUP).length, 2); noAsking(b);
  // A guest's turn has no wider rights in the new thread than in the former one.
  const modes = (id: string) => [...new Set((b.seen["агент " + id] as any[]).map(m => m.permission))];
  assert.deepEqual(modes(thread), modes("thr_group"));
}));

test("the schedules go with the conversation, and the dead thread is not written to", bench(async b => {
  b.schedules.push({id: "auto_1", name: "Сводка", thread: "thr_group", enabled: true, createdAt: Date.now()});
  b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(40_000);
  const thread = policy(b).threadId;
  assert.notEqual(thread, "thr_group"); assert.equal(b.schedules[0].thread, thread);
  assert.equal((b.seen["агент thr_group"] as any[]).length, 2, "only the refused message itself, before and after clearing");
  assert.deepEqual(texts(b, GROUP), ["Готово."]);
}));

test("the new thread is lost at once as well: no chain of threads, the message waits and is answered later", bench(async b => {
  let all = true; b.reject = (_t, words) => all && !/takes over a messenger/.test(words) ? GONE : undefined;
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(5 * MIN);
  assert.equal(b.spawned.length, 1);
  assert.equal(texts(b, GROUP).filter(t => /отвечу на него позже сам/.test(t)).length, 1);
  assert.equal(texts(b, OWNER).filter(t => /Не могу ответить в «Стройка»/.test(t)).length, 1);
  all = false; await b.pass(10 * MIN, 500);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); noAsking(b);
}));

test("another failure: kept, given again by itself, each person told once, the owner told why; all are answered when it is over", bench(async b => {
  let full = true; b.reject = () => full ? FULL : undefined;
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(8000);
  assert.deepEqual(texts(b, GROUP), [], "the first refusal may pass in a moment");
  await b.pass(3 * MIN);
  b.say(GUEST, "@bot и моё", {}, GROUP); await b.pass(20 * MIN, 500);
  assert.equal(texts(b, GROUP).filter(t => /отвечу на него позже сам, повторять не нужно/.test(t)).length, 2);
  assert.deepEqual(texts(b, OWNER).filter(t => /кончилось место/.test(t)).length, 1);
  assert.ok(asked(b, "thr_group").length < 12, "ever more seldom: " + asked(b, "thr_group").length);
  assert.equal(b.spawned.length, 0); assert.equal(policy(b).threadId, "thr_group");
  full = false; await b.restart(); await b.pass(20 * MIN, 500);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 2); noAsking(b);
  assert.deepEqual(b.rows("thread:refuses:"), []); assert.deepEqual(b.rows(`group:in:${BOT}:`), []);
}));

test("the new thread cannot be begun at first: the message waits for it and goes there, once", bench(async b => {
  b.lost.add("thr_group"); let times = 0; b.whileSpawning = () => { if (!times++) throw Error("BB does not answer"); };
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(60_000);
  assert.equal(times, 2); assert.equal(policy(b).threadId, b.spawned[1].id); assert.deepEqual(texts(b, GROUP), ["Готово."]);
  assert.deepEqual(b.rows("thread:successor-start:"), []);
}));

test("a passing failure is told to nobody", bench(async b => {
  let first = true; b.reject = () => { const was = first; first = false; return was ? "socket hang up" : undefined; };
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(40_000);
  assert.deepEqual(texts(b, GROUP), ["Готово."]); assert.deepEqual(texts(b, OWNER), []);
}));

test("a turn that began is never given again, whatever is refused beside it", bench(async b => {
  b.agent = () => [{after: 60_000, say: "Готово."}];
  b.say(MIRA, "@bot долгое", {}, GROUP); await b.pass(10_000);
  const t = b.threads.get("thr_group")!;
  (b as any).event(t, "client/turn/requested", {requestId: "other", target: {kind: "new-turn"}, input: [], originPluginId: "x"});
  (b as any).event(t, "client/turn/rejected", {requestId: "other", reason: "command_failed", message: GONE});
  await b.pass(70_000);
  assert.equal(asked(b, "thr_group").filter(x => x.includes("долгое")).length, 1); assert.equal(b.spawned.length, 0);
  assert.deepEqual(texts(b, GROUP), ["Готово."]);
}));

test("the owner changes the group's thread while the new one is being begun: his choice stays", bench(async b => {
  b.lost.add("thr_group");
  b.whileSpawning = () => { b.thread("thr_chosen"); b.put(`group:policy:${GROUP}:0`, {...policy(b), threadId: "thr_chosen", revision: "chosen"}); };
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(30_000);
  assert.equal(policy(b).threadId, "thr_chosen"); assert.equal(policy(b).revision, "chosen");
}));

test("the owner's own chat: a new thread, the same words with what they answer to, one answer under the message", bench(async b => {
  b.say(OWNER, "первое"); await b.pass(15_000); b.lost.add("thr_owner");
  const id = b.say(OWNER, "что тут", {reply_to_message: {message_id: 77, date: 1, chat: {id: OWNER, type: "private"}, from: {id: OWNER, first_name: "Хозяин"}, text: "смета на сто"}});
  await b.pass(40_000);
  const thread = b.rows("chat:binding:0")[0].value.threadId;
  assert.equal(b.spawned.length, 1); assert.equal(thread, b.spawned[0].id);
  const given = asked(b, thread).filter(t => t.includes("что тут"));
  assert.equal(given.length, 1); assert.match(given[0], /bb thread show thr_owner/); assert.match(given[0], /Ответ на сообщение Telegram № 77/); assert.match(given[0], /"text":"первое"/); assert.equal(given[0].match(/reply-route:/g)!.length, 1);
  assert.deepEqual(texts(b, OWNER), ["Готово.", "Готово."]); assert.equal(chat(b, OWNER).at(-1).reply_parameters?.message_id ?? id, id);
  await b.restart(); await b.pass(30_000);
  assert.equal(texts(b, OWNER).length, 2); assert.deepEqual(b.rows("chat:refused:"), []); noAsking(b);
}));

test("the owner's own chat, another failure: one line with the reason, then the answer by itself", bench(async b => {
  let full = true; b.reject = () => full ? FULL : undefined;
  b.say(OWNER, "дело"); await b.pass(8 * MIN, 500);
  assert.deepEqual(texts(b, OWNER), ["Пока не могу взяться за это: на сервере кончилось место. Сообщение сохранил, пробую снова сам и отвечу, когда получится."]);
  full = false; await b.pass(12 * MIN, 500);
  assert.equal(texts(b, OWNER).at(-1), "Готово."); assert.equal(texts(b, OWNER).length, 2); assert.equal(b.spawned.length, 0); noAsking(b);
}));

test("what the former thread wrote and did not send never comes into the new one", bench(async b => {
  b.agent = () => [{after: 1000, say: "Черновик для себя", tool: undefined}, {after: 1000, say: "Готово."}];
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(15_000);
  await b.begin("thr_group", [{type: "text", text: "служебное"}], {originPluginId: "x", initiator: "system"}); await b.pass(5000);
  b.lost.add("thr_group"); b.say(GUEST, "@bot ещё дело", {}, GROUP); await b.pass(25_000);
  const given = asked(b, policy(b).threadId).join("\n");
  assert.match(given, /ещё дело/); assert.doesNotMatch(given, /Черновик для себя/);
}));

test("the owner answers a question whose conversation has lost its session: the answer comes to the new thread as his word", bench(async b => {
  const ask = async (thread: string, text: string) => { let done = false; const r = b.cli(thread, "send", "--person", "owner", "--ask", "--text", text).finally(() => { done = true; }); while (!done) await b.pass(100); assert.equal((await r).exitCode ?? 0, 0, JSON.stringify(await r)); };
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 20_000, say: "Готово."}];
  b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(8000); await ask("thr_group", "Можно закрыть?"); await b.pass(30_000);
  b.lost.add("thr_group"); b.press(OWNER, "Да"); await b.pass(60_000);
  const thread = policy(b).threadId; assert.notEqual(thread, "thr_group");
  assert.equal(asked(b, thread).filter(t => /Можно закрыть\?/.test(t) && /«да»/.test(t)).length, 1);
  const record = b.rows(`ask:answer:${thread}:`); assert.equal(record.length, 1); assert.equal(record[0].value.by, OWNER);
}));

test("the same in the owner's own chat", bench(async b => {
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 15_000, say: "Готово."}];
  b.say(OWNER, "дело"); await b.pass(8000);
  let done = false; const r = b.cli("thr_owner", "send", "--person", "owner", "--ask", "--text", "Удалить старое?").finally(() => { done = true; }); while (!done) await b.pass(100); assert.equal((await r).exitCode ?? 0, 0, JSON.stringify(await r));
  await b.pass(30_000); b.lost.add("thr_owner"); b.press(OWNER, "Да"); await b.pass(50_000);
  const thread = b.rows("chat:binding:0")[0].value.threadId; assert.notEqual(thread, "thr_owner");
  assert.equal(asked(b, thread).filter(t => /Удалить старое\?/.test(t)).length, 1, JSON.stringify(asked(b, thread)));
  assert.equal(b.rows(`ask:answer:${thread}:`)[0].value.by, OWNER); assert.deepEqual(b.rows("chat:refused:"), []);
}));

test("which refusals mean a lost session, and what the owner reads of the others", () => {
  assert.ok(sessionLost(GONE)); assert.ok(sessionLost("no rollout found for thread id 0199"));
  for (const other of [FULL, "rollout at /x is empty", "Thread not found", "socket hang up"]) assert.ok(!sessionLost(other), other);
  assert.equal(whyWords("bad key sk-abcdefghijklmnopqrstuvwxyz012345 in /home/someone/.config/things/auth.json"), "BB отвечает «bad key … in …»");
});

/**
 * A provider that leads one thread through several sessions of its own, one per account: the session of the account in turn is
 * lost, another account still has the conversation. BB's clearing would begin an empty one: it must not be asked for.
 */
const router = (b: Bench) => {
  const r = {step: "first" as "first" | "second", sessions: {first: "gone", second: "whole"}};
  b.provider = "example-router"; b.clear = () => { r.sessions = {first: "empty", second: "empty"}; };
  b.reject = () => r.sessions[r.step] === "gone" ? "Router: the former session was not restored — no rollout found for thread id 11111111-2222-3333-4444-555555555555" : undefined;
  return r;
};
test("a provider with sessions of its own: nothing is cleared, the message waits for the whole session, the owner hears why", bench(async b => {
  const r = router(b), before = policy(b); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0); assert.equal(r.sessions.second, "whole");
  assert.deepEqual(texts(b, GROUP).length, 1); assert.match(texts(b, GROUP)[0], /Сообщение сохранил/);
  assert.equal(texts(b, OWNER).length, 1); assert.match(texts(b, OWNER)[0], /не нашла запись этого разговора; заново я его не начинаю/);
  r.step = "second"; await b.pass(20 * MIN);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); assert.deepEqual(policy(b), before); assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0);
  assert.equal(asked(b, "thr_group").filter(t => /Это новый разговор/.test(t)).length, 0);
  assert.deepEqual([...b.rows("thread:refuses:"), ...b.rows("thread:left-as-is:"), ...b.rows("thread:cleared:")], []); noAsking(b);
}));
test("the same in the owner's own chat", bench(async b => {
  const r = router(b); b.say(OWNER, "дело"); await b.pass(3 * MIN);
  assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0); assert.equal(texts(b, OWNER).length, 1); assert.match(texts(b, OWNER)[0], /заново я его не начинаю.*Сообщение сохранил/);
  r.step = "second"; await b.pass(20 * MIN);
  assert.equal(texts(b, OWNER).filter(t => t === "Готово.").length, 1); assert.equal(cleared(b), 0); assert.equal(b.spawned.length, 0); assert.equal(r.sessions.second, "whole"); noAsking(b);
}));
/** The place is given another thread by hand, as a new binding of the same place is written. */
const byHand = (b: Bench, extra: Record<string, unknown> = {}) => { b.thread("thr_fresh"); b.put("group:thread:thr_fresh", `group:policy:${GROUP}:0`); b.put(`group:policy:${GROUP}:0`, {...policy(b), threadId: "thr_fresh", revision: "by-hand", ...extra}); };
test("the owner gives the group a new thread by hand while messages wait: each is answered there once", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN); b.say(GUEST, "@bot и моё", {}, GROUP); await b.pass(5000);
  assert.match(texts(b, OWNER)[0], /дайте этому чату новый тред: ждущие сообщения и расписания перейдут туда/);
  byHand(b); await b.pass(40 * MIN, 1000);
  const given = asked(b, "thr_fresh").join("\n"); assert.equal(given.match(/@bot дело/g)?.length, 1); assert.equal(given.match(/@bot и моё/g)?.length, 1);
  assert.doesNotMatch(given, /Реплики участников/, "what the former binding gave the agent stays with it");
  assert.ok(texts(b, GROUP).filter(t => t === "Готово.").length >= 1); assert.equal(texts(b, GROUP).at(-1), "Готово.");
  assert.deepEqual(b.rows(`group:in:${BOT}:`), []); assert.ok(b.rows(`group:receipt:${BOT}:`).every(r => r.value.state === "done")); assert.equal(cleared(b), 0); noAsking(b);
}));
test("the same thread is bound anew while it refuses (a setting was changed): the message goes on waiting and is answered", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  b.put(`group:policy:${GROUP}:0`, {...policy(b), revision: "by-hand"}); await b.pass(5 * MIN); b.lost.clear(); await b.pass(40 * MIN, 1000);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); assert.deepEqual(b.rows(`group:in:${BOT}:`), []); noAsking(b);
}));
test("whoever may not call any more is given to nobody, though the message waited", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(GUEST, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  b.access(GROUP, {who: "access"}); byHand(b); await b.pass(40 * MIN, 1000);
  assert.deepEqual(asked(b, "thr_fresh"), []); assert.deepEqual(b.rows(`group:in:${BOT}:`), []); assert.deepEqual(b.rows(`group:receipt:${BOT}:`).map(r => r.value.state), ["revoked"]); assert.equal(texts(b, GROUP).length, 1);
}));
test("work that had begun is not given to the new thread: the person is told, once; without access — silence", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  const [{key, value}] = b.rows(`group:in:${BOT}:`), {untaken, ...rest} = value; assert.ok(untaken); b.put(key, {...rest, waited: true, resume: true});
  byHand(b); await b.pass(40 * MIN, 1000);
  assert.deepEqual(asked(b, "thr_fresh"), []); assert.equal(texts(b, GROUP).length, 2); assert.match(texts(b, GROUP)[1], /началась и оборвалась.*напишите снова/); assert.deepEqual(b.rows(`group:in:${BOT}:`), []);
}));
test("work that had begun, and the same thread is bound anew: it waits on and goes on there", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  const [{key, value}] = b.rows(`group:in:${BOT}:`), {untaken, ...rest} = value; assert.ok(untaken); b.put(key, {...rest, waited: true, resume: true});
  b.put(`group:policy:${GROUP}:0`, {...policy(b), revision: "by-hand"}); await b.pass(5 * MIN);
  const [now] = b.rows(`group:in:${BOT}:`); assert.equal(now.value.revision, "by-hand"); assert.equal(now.value.taskId, value.taskId); assert.equal(b.rows("group:origin:" + value.taskId)[0].value.revision, "by-hand");
  b.lost.clear(); await b.pass(40 * MIN, 1000);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); assert.ok(!texts(b, GROUP).some(t => /оборвалась/.test(t))); assert.deepEqual(b.rows(`group:in:${BOT}:`), []);
}));
test("a line deleted by its author goes out of what the bridge has put into the text as well", () => {
  const line = (id: number, text: string) => ({id, sender: MIRA, name: "Мира", date: 1, text}), words = (...lines: any[]) => "Реплики:\n" + JSON.stringify(lines) + "\n";
  const route = {kind: "group", messageId: 9, text: words(line(1, "тайна"), line(2, "дело")) + "вопрос", added: [words(line(1, "тайна"), line(2, "дело"))]} as any, left = withoutDeleted(route, id => id === 1);
  assert.doesNotMatch(JSON.stringify(left), /тайна/); withoutAdded(left); assert.equal(left.text, "вопрос");
});
test("the same for whoever may not call any more: silence", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(GUEST, "@bot дело", {}, GROUP); await b.pass(3 * MIN);
  const [{key, value}] = b.rows(`group:in:${BOT}:`), {untaken, ...rest} = value; assert.ok(untaken); b.put(key, {...rest, waited: true, resume: true});
  b.access(GROUP, {who: "access"}); byHand(b); await b.pass(40 * MIN, 1000);
  assert.deepEqual(asked(b, "thr_fresh"), []); assert.equal(texts(b, GROUP).length, 1); assert.deepEqual(b.rows(`group:in:${BOT}:`), []);
}));
test("two messages of one person made one, then a new thread by hand: the lines of the former binding stay with it", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(GUEST, "просто реплика", {}, GROUP); b.say(MIRA, "@bot первое", {}, GROUP); await b.pass(3 * MIN); b.say(GUEST, "ещё реплика", {}, GROUP); b.say(MIRA, "@bot второе", {}, GROUP); await b.pass(5000);
  for (const {key, value} of b.rows(`group:in:${BOT}:`)) b.put(key, {...value, waited: true});
  await b.pass(20 * MIN, 1000); const [{value}] = b.rows(`group:in:${BOT}:`); assert.match(value.route.text, /первое[^]*второе/); assert.match(value.route.text, /реплика/);
  byHand(b); await b.pass(40 * MIN, 1000);
  const given = asked(b, "thr_fresh").join("\n"); assert.equal(given.match(/@bot первое/g)?.length, 1); assert.equal(given.match(/@bot второе/g)?.length, 1); assert.doesNotMatch(given, /реплика/);
}));
test("a new thread by hand in the owner's own chat: the waiting message is answered there", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_owner"); b.say(OWNER, "дело"); await b.pass(3 * MIN);
  b.thread("thr_fresh"); b.put("chat:binding:0", {...b.rows("chat:binding:0")[0].value, threadId: "thr_fresh", revision: "by-hand", cursor: 0}); await b.pass(40 * MIN, 1000);
  assert.equal(asked(b, "thr_fresh").filter(t => /дело/.test(t)).length, 1); assert.equal(texts(b, OWNER).filter(t => t === "Готово.").length, 1); assert.deepEqual(b.rows("chat:refused:"), []); noAsking(b);
}));
test("the thread passed to a provider BB does clear: the mark of the former one holds it for an hour at most", bench(async b => {
  b.provider = "example-router"; b.lost.add("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(3 * MIN); assert.equal(cleared(b), 0);
  b.provider = "claude-code"; helps(b); await b.pass(100 * MIN, 1000);
  assert.equal(cleared(b), 1); assert.equal(texts(b, GROUP).at(-1), "Готово."); assert.deepEqual(b.rows("thread:left-as-is:"), []);
}));

test("two passes find the session lost in one moment: one new thread", async () => {
  const kept = new Map<string, any>(), store: any = {get: (k: string) => kept.get(k), put: (k: string, v: any) => kept.set(k, v), del: (k: string) => kept.delete(k), list: () => [], atomic: (f: () => void) => f()};
  let spawned = 0;
  const threads: any = {defaultExecutionOptions: async () => null, spawn: async () => ({id: "thr_new" + ++spawned, projectId: "proj"})};
  const lost: any = {id: "thr_lost", projectId: "proj", environmentId: "env", providerId: "codex"};
  const got = await Promise.all([beginAnew(store, threads, lost), beginAnew(store, threads, lost)]);
  assert.equal(spawned, 1); assert.deepEqual(got.filter(Boolean), ["thr_new1"]);
  assert.equal(await beginAnew(store, threads, lost), "thr_new1"); assert.equal(spawned, 1);
});
