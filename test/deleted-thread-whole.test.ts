// Somebody deleted a chat's thread in BB, on the whole bridge: the conversation goes on in a new thread by itself, the same
// message is answered, the schedules go along. An archived thread and an unbound topic are not lost.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

const MIN = 60_000, DAY = 86400_000;
const bench = (run: (b: Bridge) => Promise<void>, settings = {}) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...settings});
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 2000, say: "Готово."}];
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const texts = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage" && !String(m.text).startsWith("⏳")).map((m: any) => m.text as string);
const asked = (b: Bridge, id: string) => b.threads.get(id)!.events.filter(e => e.type === "client/turn/requested").map(e => e.data.input.map((x: any) => x.text ?? `<${x.type}>`).join("\n")).filter(t => !/takes over a messenger/.test(t));
const policy = (b: Bridge, id = GROUP) => b.rows(`group:policy:${id}:0`)[0]?.value as any;
const schedule = (b: Bridge, id: string, more = {}) => { b.schedules.push({id, name: id, thread: "thr_group", enabled: true, createdAt: Date.now(), createdByThreadId: "thr_group", ...more}); };

test("the thread of a group is deleted: the same message is answered in a new one, nobody is told or asked to repeat, the schedules work there", bench(async b => {
  b.say(MIRA, "@bot первое дело", {}, GROUP); await b.pass(15_000); const before = policy(b);
  schedule(b, "auto_1"); schedule(b, "auto_2", {enabled: false}); schedule(b, "auto_3", {trigger: {triggerType: "once", runAt: Date.now() + 1000}});
  b.remove("thr_group"); await b.pass(2000);
  const id = b.say(MIRA, "@bot второе дело", {}, GROUP); b.say(GUEST, "@bot и моё", {}, GROUP); await b.pass(90_000);
  const now = policy(b); assert.equal(b.spawned.length, 1); assert.equal(now.threadId, b.spawned[0].id); assert.deepEqual({...now, threadId: ""}, {...before, threadId: ""});
  const given = asked(b, now.threadId); assert.ok(given.some(t => /второе дело/.test(t))); assert.ok(given.some(t => /и моё/.test(t)));
  const first = given.find(t => /второе дело/.test(t))!;
  assert.match(first, /Это новый разговор/); assert.match(first, /первое дело/); assert.doesNotMatch(first, /bb thread show/); assert.ok(id);
  assert.deepEqual(texts(b, GROUP), ["Готово.", "Готово.", "Готово."]); assert.deepEqual(texts(b, OWNER), []);
  assert.deepEqual(b.schedules.map(s => [s.id, s.thread, s.enabled]), [["auto_1", now.threadId, true], ["auto_2", now.threadId, false], ["auto_3", now.threadId, false]]);
  assert.ok(given.some(t => /Разовые расписания auto_3 .*не сработали/.test(t))); assert.ok(given.some(t => /теперь запускаются здесь: auto_1/.test(t) && !/запускаются здесь:[^.]*auto_3/.test(t)));
  assert.deepEqual([...b.rows("thread:away:"), ...b.rows("thread:refuses:"), ...b.rows("thread:successor-start:")], []);
}));

test("nobody writes in the group: its schedules are switched on again in a new thread within minutes", bench(async b => {
  schedule(b, "auto_1", {createdByThreadId: null}); b.remove("thr_group"); await b.pass(2 * MIN);   // made by a person in BB
  assert.equal(b.spawned.length, 1); assert.deepEqual([b.schedules[0].thread, b.schedules[0].enabled], [b.spawned[0].id, true]); assert.equal(policy(b).threadId, b.spawned[0].id);
  await b.pass(10 * MIN); assert.equal(b.spawned.length, 1);
}));

test("an archived thread and a topic taken from the agent are left as they are, with their schedules", bench(async b => {
  schedule(b, "auto_1", {enabled: false, lastError: "Target thread thr_group was archived"}); await b.pass(3 * MIN); assert.equal(b.spawned.length, 0); assert.equal(b.schedules[0].enabled, false);
  b.schedules[0].enabled = true; b.del(`group:policy:${GROUP}:0`); b.remove("thr_group"); b.say(OWNER, "коллеги, привет", {}, GROUP); await b.pass(5 * MIN);
  assert.equal(b.spawned.filter(t => /takes over/.test(JSON.stringify(t.input))).length, 0); assert.equal(b.schedules[0].enabled, false); assert.equal(b.schedules[0].thread, "thr_group");
}));

test("whoever has lost the access meanwhile gets nothing in the new thread", bench(async b => {
  b.access(GROUP, {who: "access", data: "internal"}); b.put(`rights:${BOT}:access`, [{id: GUEST, name: "Гость"}]); b.spawning = () => { b.put(`rights:${BOT}:access`, []); };
  b.remove("thr_group"); b.say(GUEST, "@bot дело", {}, GROUP); await b.pass(60_000);
  assert.equal(b.spawned.length, 1); assert.ok(!asked(b, b.spawned[0].id).some(t => /дело/.test(t))); assert.ok(!texts(b, GROUP).includes("Готово."));
}));

test("the thread is deleted in the middle of the work: it is not done twice, the person is told; the message after it is answered", bench(async b => {
  b.agent = words => /takes over a messenger/.test(words) ? [{after: 500, say: "NO_REPLY"}] : [{after: 30_000, say: "Готово."}];
  b.say(MIRA, "@bot долгое дело", {}, GROUP); await b.pass(10_000); b.remove("thr_group"); await b.pass(20_000);
  b.say(MIRA, "@bot другое", {}, GROUP); await b.pass(90_000);
  assert.equal(b.spawned.length, 1); assert.ok(!asked(b, b.spawned[0].id).some(t => /долгое дело/.test(t.split("Текущее обращение").at(-1)!)));
  const said = texts(b, GROUP); assert.equal(said.filter(t => /началась и оборвалась/.test(t)).length, 1); assert.equal(said.filter(t => t === "Готово.").length, 1); assert.deepEqual(texts(b, OWNER), []);
}));

test("BB does not begin a new thread: the message is kept, the person and the owner hear it once, and it is answered later", bench(async b => {
  b.spawning = () => { throw Error("host is offline /srv/secret"); }; b.remove("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(10 * MIN);
  assert.equal(b.spawned.length, 0); assert.equal(texts(b, GROUP).length, 1); assert.match(texts(b, GROUP)[0], /отвечу на него позже сам/);
  assert.equal(texts(b, OWNER).length, 1); assert.match(texts(b, OWNER)[0], /разговор этого чата удалён, а начать новый пока не вышло/); assert.doesNotMatch(texts(b, OWNER)[0], /srv/);
  b.spawning = () => {}; await b.pass(20 * MIN); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); assert.equal(b.spawned.length, 1);
}));

test("new threads are not begun without end when they are deleted again and again", bench(async b => {
  for (let i = 0; i < 6; i++) { b.remove(policy(b).threadId); b.say(MIRA, "@bot дело " + i, {}, GROUP); await b.pass(5 * MIN); }
  assert.equal(b.spawned.length, 3); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 3);
  // A day later.
  for (const {key, value} of b.rows("thread:instead-of-deleted:")) b.put(key, {...value as any, since: Date.now() - DAY - MIN});
  for (const {key, value} of b.rows("thread:refuses:")) b.put(key, {...value as any, next: 0});
  await b.pass(3 * MIN); assert.equal(b.spawned.length, 4); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 6);
}));

test("a restart while the new thread is being begun does not begin a second one", bench(async b => {
  b.remove("thr_group"); b.say(MIRA, "@bot дело", {}, GROUP); await b.pass(300); await b.restart(); await b.pass(5 * MIN);
  assert.equal(b.spawned.length, 1); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1);
}));

test("/model in a chat whose thread was deleted says what to do", bench(async b => {
  b.remove("thr_group"); b.say(OWNER, "/model@bot", {entities: [{type: "bot_command", offset: 0, length: 10}]}, GROUP); await b.pass(5000);
  assert.match(texts(b, GROUP)[0], /Прежний разговор этого чата удалён/);
}));

test("a colleague's private chat goes on in the same folder, next to the owner's conversation; one with a folder of its own does not", bench(async b => {
  const group = policy(b);
  for (const [person, own] of [[MIRA, false], [GUEST, true]] as const) {
    const thread = "thr_dm" + person; b.thread(thread); b.put("group:thread:" + thread, `group:policy:${person}:0`);
    b.put(`group:policy:${person}:0`, {...group, inOwnerProject: undefined, threadId: thread, chatId: person, privateChat: true, requireMention: false, revision: "r" + person, ...(own && {ownFolder: true})});
  }
  b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}, {id: GUEST, name: "Гость"}]);
  for (const person of [MIRA, GUEST]) { b.remove("thr_dm" + person); b.say(person, "личное дело"); await b.pass(30_000); assert.deepEqual(texts(b, person), ["Готово."]); }
  assert.deepEqual(b.spawned.map(t => t.environment), [{type: "reuse", environmentId: "env"}, {type: "project-default"}]);
}));

test("a private chat's schedule nobody has recorded yet is recorded for the new thread, not for the deleted one", bench(async b => {
  const thread = "thr_dm"; b.thread(thread); b.put("group:thread:" + thread, `group:policy:${GUEST}:0`);
  b.put(`group:policy:${GUEST}:0`, {...policy(b), inOwnerProject: undefined, threadId: thread, chatId: GUEST, privateChat: true, requireMention: false, revision: "r-dm", ownFolder: true});
  b.put(`rights:${BOT}:access`, [{id: GUEST, name: "Гость"}]);
  schedule(b, "auto_dm", {thread, createdByThreadId: thread}); b.remove(thread); await b.pass(3 * MIN);
  assert.equal(b.spawned.length, 1); assert.equal(b.schedules[0].thread, b.spawned[0].id);
  const keys = (b.host.bb.storage.database().prepare("SELECT key FROM state WHERE key LIKE 'schedule:req:%auto_dm'").all() as {key: string}[]).map(r => r.key);
  assert.equal(keys.length, 1, keys.join()); assert.ok(keys[0].includes(b.spawned[0].id), keys[0]);
}));
