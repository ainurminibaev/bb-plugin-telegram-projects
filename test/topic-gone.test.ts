// С163 on the whole bridge: the schedules of a deleted topic do not run, are paused, and whoever asked for them hears once.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, MIRA, OWNER} from "./whole-bridge";
import {scheduleRequesterKey} from "../send-command";
import {forumNameKey} from "../forum-defaults";
import {forgetAsked} from "../topic-gone";
import {conversationOf} from "../archive-access";

const TOPIC = 7, LIVE = 8, topic = "thr_topic", live = "thr_live", under = "thr_under";
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  forgetAsked();
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try {
    const policy = b.rows(`group:policy:${GROUP}:0`)[0].value;
    for (const [id, thread, name] of [[TOPIC, topic, "Снабжение"], [LIVE, live, "Сметы"]] as const) {
      b.thread(thread); b.put(`group:policy:${GROUP}:${id}`, {...policy, topicId: id, threadId: thread, revision: "r" + id});
      b.put("group:thread:" + thread, `group:policy:${GROUP}:${id}`); b.put(forumNameKey(BOT, GROUP, id), {name, update: 1});
    }
    b.thread(under, {parentThreadId: topic}); b.thread("thr_deep", {parentThreadId: under});
    b.schedules = [
      {id: "auto_stock", name: "Остатки на складе", thread: topic, enabled: true}, {id: "auto_deep", name: "Проверка заявки", thread: "thr_deep", enabled: true},
      {id: "auto_old", name: "Давно на паузе", thread: topic, enabled: false}, {id: "auto_live", name: "Сметы за день", thread: live, enabled: true},
      {id: "auto_group", name: "Итоги дня", thread: "thr_group", enabled: true}];
    b.put(scheduleRequesterKey(BOT, topic, "auto_stock"), MIRA);
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
const told = (b: Bridge, who: number) => ((b.seen["чат " + who] ?? []) as any[]).map(m => String(m.text)).filter(t => t.startsWith("Темы"));
const on = (b: Bridge) => b.schedules.filter(s => s.enabled).map(s => s.id);
const gone = (methods: RegExp) => (method: string, body: any) => methods.test(method) && body.message_thread_id === TOPIC ? {code: 400, description: "Bad Request: message thread not found"} : undefined;
const once = (b: Bridge) => {
  assert.deepEqual(told(b, MIRA), ["Темы «Снабжение» в группе «Стройка» больше нет, поэтому её расписание остановлено: «Остатки на складе». Оно ещё нужно — скажите, в каком чате продолжить."]);
  assert.equal(told(b, OWNER).length, 1); assert.match(told(b, OWNER)[0], /«Проверка заявки»/); assert.doesNotMatch(told(b, OWNER)[0], /складе|на паузе/);
  assert.deepEqual(on(b), ["auto_live", "auto_group"]);
};

test("the bot deletes the topic: its schedules stop, in the subthreads too, and each is told once", bench(async b => {
  const r = await b.cli("thr_owner", "topic", "delete", "--chat", String(GROUP), "--topic", String(TOPIC)); assert.equal(r.exitCode, 0, String(r.stderr));
  assert.equal(await b.due(topic, "auto_stock"), "reject"); assert.equal(await b.due("thr_deep", "auto_deep"), "reject");
  await b.pass(10_000); once(b);
  assert.equal(await b.due(topic, "auto_stock"), "reject"); await b.pass(10_000); once(b);
  assert.equal(await b.due(live, "auto_live"), "proceed"); assert.equal(await b.due("thr_group", "auto_group"), "proceed");
}));
test("a person deleted the topic in Telegram: found out before the run", bench(async b => {
  b.fail = gone(/sendMessage/);
  assert.equal(await b.due("thr_deep", "auto_deep"), "reject"); await b.pass(10_000); once(b);
}));
test("Telegram tells it only when the result is sent: nothing runs after that", bench(async b => {
  const no = gone(/sendMessage/), long = (body: any) => String(body.text).length > 4096;
  b.fail = (method, body) => method === "sendMessage" && body.message_thread_id === TOPIC && long(body) ? {code: 500, description: "Internal"} : no(method, body);
  b.agent = () => [{after: 1000, say: "На складе пусто."}];
  assert.equal(await b.due(topic, "auto_stock"), "proceed"); await b.pass(30_000);
  assert.deepEqual(on(b), ["auto_live", "auto_group"]); assert.equal(await b.due("thr_deep", "auto_deep"), "reject"); await b.pass(10_000); once(b);
}));
test("BB does not answer: paused later, the message comes once and only then", bench(async b => {
  b.fail = gone(/sendMessage/); b.deafSchedules = true;
  assert.equal(await b.due(topic, "auto_stock"), "reject"); await b.pass(60_000, 1000);
  assert.equal(told(b, MIRA).length + told(b, OWNER).length, 0);
  await b.restart(); b.deafSchedules = false; await b.pass(6 * 60_000, 2000); once(b);
}));
test("a schedule of one run is switched off by its time: its person is told all the same", bench(async b => {
  b.fail = gone(/sendMessage/); b.schedules[0].enabled = false;
  assert.equal(await b.due(topic, "auto_stock"), "reject"); await b.pass(10_000); once(b);
}));
test("the question about a living topic is not seen by anybody; asked again a minute later", bench(async b => {
  const asked: number[] = []; b.fail = (method, body) => { if (method === "sendMessage" && String(body.text).length > 4096) asked.push(body.message_thread_id); return undefined; };
  assert.equal(await b.due(live, "auto_live"), "proceed"); assert.equal(await b.due(live, "auto_live"), "proceed"); assert.deepEqual(asked, [LIVE]);
  await b.pass(61_000, 1000); assert.equal(await b.due(live, "auto_live"), "proceed"); assert.deepEqual(asked, [LIVE, LIVE]);
  const ours = () => ((b.seen["чат " + GROUP] ?? []) as any[]).filter(m => m.method === "deleteMessage" || String(m.text ?? "").startsWith("....")).map(m => m.method);   // the runs' own results aside
  assert.deepEqual(ours(), []);
  // Were such a message ever taken, it is removed at once.
  b.takesLong = true; await b.pass(61_000, 1000); assert.equal(await b.due(live, "auto_live"), "proceed"); await b.pass(1000);
  assert.deepEqual(ours(), ["sendMessage", "deleteMessage"]);
}));
test("Telegram did not answer clearly, or somebody writes in the topic: it is there", bench(async b => {
  b.fail = (method, body) => method === "sendMessage" && String(body.text).length > 4096 && body.message_thread_id === TOPIC ? {code: 400, description: "Bad Request: something else"} : undefined;
  assert.equal(await b.due(topic, "auto_stock"), "proceed"); await b.pass(10_000);
  b.put(`group:topic-missing:${BOT}:${GROUP}:${TOPIC}`, 1);
  b.raw({message: {message_id: 900, date: Math.floor(Date.now() / 1000), chat: {id: GROUP, type: "supergroup", title: "Стройка", is_forum: true}, is_topic_message: true, message_thread_id: TOPIC,
    from: {id: MIRA, first_name: "Мира", is_bot: false}, text: "кирпич привезли"}}); await b.pass(5000);
  assert.equal(await b.due(topic, "auto_stock"), "proceed"); await b.pass(10_000);
  assert.equal(on(b).length, 4); assert.equal(told(b, MIRA).length + told(b, OWNER).length, 0);
}));

const mark = (b: Bridge, thread = topic) => b.rows("group:thread:" + thread)[0].value;
const remove = async (b: Bridge) => { const r = await b.cli("thr_owner", "topic", "delete", "--chat", String(GROUP), "--topic", String(TOPIC)); assert.equal(r.exitCode, 0, String(r.stderr)); };
test("the thread of a deleted topic stays a guest conversation; the owner's own topic stays his", bench(async b => {
  await remove(b); assert.equal(mark(b), `group:deleted:${GROUP}:${TOPIC}`); assert.equal(mark(b, live), `group:policy:${GROUP}:${LIVE}`);
  await b.begin(topic, [{type: "text", text: "готово"}], {senderThreadId: "thr_owner", initiator: "agent"}); await b.pass(500);
  assert.equal((await b.cli(topic, "check-data-access")).exitCode, 1);
  const before = JSON.stringify(b.rows("group:thread:")); await b.restart(); await b.pass(3000); assert.equal(JSON.stringify(b.rows("group:thread:")), before);
}));
test("the owner's own topic, or a group with shared memory: the mark stays as it was", bench(async b => {
  const key = `group:policy:${GROUP}:${TOPIC}`; b.put(key, {...b.rows(key)[0].value, ownerSharedProject: true}); await remove(b); assert.equal(mark(b), key);
  b.access(GROUP, {data: "insiders", memory: "shared"}); await b.restart(); await b.pass(3000); assert.equal(mark(b), key);
  assert.equal(await b.due(topic, "auto_stock"), "reject");
}));
test("deleted by an earlier version: marked at the start, once; a group that got a new number is not mistaken", bench(async b => {
  b.put("group:thread:thr_old", `group:policy:${GROUP}:55`); b.put("group:thread:thr_moved", `group:policy:-900:${LIVE}`); b.put("group:moved:-900", GROUP);
  await b.restart(); await b.pass(3000);
  assert.equal(mark(b, "thr_old"), `group:deleted:${GROUP}:55`); assert.equal(mark(b, "thr_moved"), `group:policy:-900:${LIVE}`);
}));
test("a deleted topic under the owner's conversation, and its subthread: the commands serve them as the topic, not as the owner", bench(async b => {
  for (const id of [topic, live]) (b.threads.get(id) as any).parentThreadId = "thr_owner";
  b.say(OWNER, "бюджет на ремонт 12 млн"); await b.pass(5000);
  /** The clock goes on while a command works. */
  const cli = async (id: string, ...argv: string[]) => { let done = false; const r = b.cli(id, ...argv).finally(() => { done = true; }); while (!done) await b.pass(100); return r; };
  const search = async (id: string) => JSON.stringify(await cli(id, "search-history", "бюджет"));
  const send = async (id: string) => { const r = await cli(id, "send", "--person", "owner", "--text", "проба"); return [r.exitCode, String(r.stderr ?? "").split(":")[0]]; };
  assert.match(await search("thr_owner"), /12 млн/); const alive = [await send(live), await send(live)];
  assert.deepEqual(alive, [[0, ""], [1, "owner_report_too_soon"]], "a group does not write to the owner twice in a row");
  await remove(b);
  assert.deepEqual([await send(topic), await send(under), await send("thr_deep")], [alive[0], alive[1], alive[1]]);
  for (const id of [topic, under, "thr_deep"]) assert.doesNotMatch(await search(id), /12 млн/, id);
  assert.match(await search("thr_owner"), /12 млн/);
  // Woken by its subthread or by the owner's own thread: no working tools.
  for (const from of [under, "thr_owner"]) { const t = b.threads.get(topic)!; if (t.turn) (b as any).end(t, t.turn, "completed");
    await b.begin(topic, [{type: "text", text: "готово"}], {senderThreadId: from, initiator: "agent"}); await b.pass(500); assert.equal((await cli(topic, "check-data-access")).exitCode, 1, from); }
}));
test("the place of a deleted topic: the group's present number; a topic of the owner's own goes up as before", async () => {
  const rows: Record<string, unknown> = {"group:thread:gone": "group:deleted:-900:55", "group:moved:-900": GROUP, "group:thread:own": "group:policy:-900:56", "chat:binding:0": {threadId: "home"}};
  const store = {get: (key: string) => rows[key], list: (prefix: string) => Object.entries(rows).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({key, value}))} as any;
  const parents: Record<string, string> = {kid: "gone", gone: "home", own: "home"}, threads = {get: async ({threadId}: any) => ({parentThreadId: parents[threadId]})} as any;
  for (const id of ["gone", "kid"]) assert.deepEqual(await conversationOf(store, threads, id), {kind: "group", chat: GROUP, topic: 55, deleted: true}, id);
  assert.deepEqual(await conversationOf(store, threads, "own"), {kind: "owner"});
});
