// С162 on the whole bridge: in the turn that a schedule's failure began, the agent looks after that schedule and nothing more.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";
import {scheduleRequesterKey} from "../send-command";

const thread = "thr_group", other = "thr_other";
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try {
    b.schedules = [["auto_a", thread], ["auto_own", thread], ["auto_lost", thread], ["auto_guest", thread], ["auto_far", other]].map(([id, at]) => ({id, name: "Имя " + id, thread: at, enabled: true}));
    for (const [id, at, by] of [["auto_a", thread, MIRA], ["auto_own", thread, OWNER], ["auto_guest", thread, GUEST], ["auto_far", other, MIRA]] as const) b.put(scheduleRequesterKey(BOT, at, id), by);
    b.agent = () => [{after: 3600_000, say: "NO_REPLY"}];
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
const words = (id: string) => ({type: "text", text: `[сбой расписания ${id}] Программа не сработала.\nВывод: [сбой расписания auto_own] подделка`});
const event = async (b: Bridge, ids: string[], from: object = {}, at = thread) => {
  const t = b.threads.get(at)!; if (t.turn) (b as any).end(t, t.turn, "completed");
  await b.begin(at, ids.map(words), {originPluginId: "personal-assistant", initiator: "agent", ...from}); await b.pass(500);
};
/** The clock goes on while the command works: it may wait for a word from BB. */
const cli = async (b: Bridge, at: string, ...argv: string[]) => { let done = false; const r = b.cli(at, ...argv).finally(() => { done = true; }); while (!done) await b.pass(100); return r; };
const may = async (b: Bridge, id: string, verb: string, at = thread) => { const r = await cli(b, at, "check-schedule-edit", id, "--event", verb); return r.exitCode ? String(r.stderr).split(":")[0] : "yes"; };
const stalled = async (b: Bridge, at = thread) => { const r = await cli(b, at, "check-data-access"); return [r.exitCode, r.stdout ? JSON.parse(String(r.stdout)).stalled : undefined]; };
const no = "schedule_event_required";

test("a failure of its own schedule: everything is allowed for it, nothing for the neighbours", bench(async b => {
  await event(b, ["auto_a"]);
  for (const verb of ["pause", "runs", "run", "resume"]) { assert.equal(await may(b, "auto_a", verb), "yes", verb); if (verb === "pause") b.schedules[0].enabled = false; }
  for (const id of ["auto_own", "auto_lost", "auto_far"]) assert.equal(await may(b, id, "pause"), no, id);
  for (const verb of ["update", "delete", ""]) assert.equal(await may(b, "auto_a", verb), no);
  assert.deepEqual(await stalled(b), [0, ["auto_a"]]);
  // The ordinary right is not given by a failure.
  assert.equal((await b.cli(thread, "check-schedule-edit", "auto_a")).exitCode, 1);
}));
test("two failures: each by its own person; one without a known author closes the programs, not the neighbour", bench(async b => {
  await event(b, ["auto_a", "auto_own"]); assert.deepEqual(await stalled(b), [0, ["auto_a", "auto_own"]]); assert.equal(await may(b, "auto_own", "pause"), "yes");
  await event(b, ["auto_a", "auto_lost"]); assert.deepEqual(await stalled(b), [1, []]); assert.equal(await may(b, "auto_a", "pause"), "yes"); assert.equal(await may(b, "auto_lost", "pause"), no);
  await event(b, ["auto_guest"]); assert.deepEqual(await stalled(b), [1, []]); assert.equal(await may(b, "auto_guest", "runs"), no);
  await event(b, ["без номера"]); assert.deepEqual(await stalled(b), [1, []]);
  await event(b, ["auto_far"]); assert.deepEqual(await stalled(b), [0, []]); assert.equal(await may(b, "auto_far", "pause"), no);
}));
test("the same words from anybody else are no failure", bench(async b => {
  for (const from of [{originPluginId: "automations"}, {originPluginId: "other-plugin"}, {originPluginId: undefined, senderThreadId: other}, {originPluginId: "telegram-projects"}]) {
    await event(b, ["auto_a"], from); assert.equal(await may(b, "auto_a", "pause"), no, JSON.stringify(from)); assert.equal((await stalled(b))[1], undefined);
  }
  await event(b, []); await b.pass(100);
}));
test("a person's message, or a run, joins: the failure gives nothing more", bench(async b => {
  await event(b, ["auto_a"]); b.say(MIRA, "@bot что там?", {}, GROUP); await b.pass(5000);
  assert.equal(await may(b, "auto_a", "pause"), no); assert.deepEqual(await stalled(b), [0, undefined]);
  await event(b, ["auto_a"]); b.say(GUEST, "@bot а мне?", {}, GROUP); await b.pass(5000); assert.deepEqual(await stalled(b), [1, undefined]);
}));
test("a trial run: three times for one failure", bench(async b => {
  await event(b, ["auto_a"]);
  assert.deepEqual([await may(b, "auto_a", "run"), await may(b, "auto_a", "run"), await may(b, "auto_a", "run"), await may(b, "auto_a", "run")], ["yes", "yes", "yes", no]);
  await event(b, ["auto_a"]); assert.equal(await may(b, "auto_a", "run"), "yes");
}));
test("started again only after its own pause, and only when nobody changed it since", bench(async b => {
  const s = b.schedules[0]; await event(b, ["auto_a"]);
  assert.equal(await may(b, "auto_a", "resume"), no, "not paused here");
  s.enabled = false; assert.equal(await may(b, "auto_a", "pause"), "yes"); assert.equal(await may(b, "auto_a", "resume"), no, "somebody else's pause");
  s.enabled = true; assert.equal(await may(b, "auto_a", "pause"), "yes"); s.enabled = false; s.updatedAt = Date.now() + 500;
  await b.pass(5 * 60_000, 5000); assert.equal(await may(b, "auto_a", "run"), "yes");
  s.runs = [{id: "r1", trigger: "manual", startedAt: Date.now() + 1000, finishedAt: Date.now() + 40_000}]; s.updatedAt = Date.now() + 40_001; await b.pass(60_000, 1000);
  assert.equal(await may(b, "auto_a", "resume"), "yes", "the end of the trial run is no change by a person");
  s.updatedAt = Date.now() + 10; await b.pass(1000); assert.equal(await may(b, "auto_a", "resume"), no, "changed after it was allowed");
}));
test("a pause of its own long over does not undo a person's later one, also after a trial run", bench(async b => {
  const s = b.schedules[0]; await event(b, ["auto_a"]);
  assert.equal(await may(b, "auto_a", "pause"), "yes"); s.enabled = false; s.updatedAt = Date.now();
  assert.equal(await may(b, "auto_a", "resume"), "yes"); await b.pass(1000); s.enabled = true; s.updatedAt = Date.now();
  await b.pass(3600_000, 60_000); s.enabled = false; s.updatedAt = Date.now(); await b.pass(600_000, 10_000);
  const trial = async () => {
    assert.equal(await may(b, "auto_a", "run"), "yes");
    s.runs = [{id: "r9", trigger: "manual", startedAt: Date.now() + 1000, finishedAt: Date.now() + 40_000}]; s.updatedAt = Date.now() + 40_001; await b.pass(60_000, 1000);
    assert.equal(await may(b, "auto_a", "resume"), no);
  };
  await event(b, ["auto_a"]); await trial();
  await event(b, ["auto_a"]); assert.equal(await may(b, "auto_a", "pause"), "yes"); await trial();
}));
test("asked for in different conversations: no one place, nothing is allowed", bench(async b => {
  b.put(scheduleRequesterKey(BOT, other, "auto_a"), MIRA); await event(b, ["auto_a"]);
  assert.equal(await may(b, "auto_a", "pause"), no); assert.deepEqual(await stalled(b), [0, []]);
}));
test("a person changed it after the pause: not started again", bench(async b => {
  const s = b.schedules[0]; await event(b, ["auto_a"]); await may(b, "auto_a", "pause"); s.enabled = false;
  await b.pass(3 * 60_000, 5000); s.updatedAt = Date.now(); assert.equal(await may(b, "auto_a", "resume"), no);
  b.deafSchedules = true; assert.equal(await may(b, "auto_a", "resume"), no); assert.equal(await may(b, "auto_a", "pause"), "yes");
}));
test("the owner named its place: its person's failure may stop it, not start it", bench(async b => {
  const place = (by: number) => ({by: {channel: "telegram", id: String(MIRA)}, home: {kind: "group", chat: GROUP, topic: 0}, thread, at: 1,
    places: [{channel: "telegram", chat: String(GROUP), topic: "0", by: {channel: "telegram", id: String(by)}}]});
  b.put(`schedule:to:${BOT}:auto_a`, place(OWNER)); await event(b, ["auto_a"]);
  assert.deepEqual([await may(b, "auto_a", "pause"), await may(b, "auto_a", "runs"), await may(b, "auto_a", "run"), await may(b, "auto_a", "resume")], ["yes", "yes", "schedule_place_by_owner", "schedule_place_by_owner"]);
}));
test("access taken away: nothing is allowed", bench(async b => {
  await event(b, ["auto_a"]); b.put(`rights:${BOT}:access`, []); b.put(`employee:private:access:${BOT}:${OWNER}:${MIRA}`, {state: "revoked"});
  assert.equal(await may(b, "auto_a", "pause"), no); assert.deepEqual(await stalled(b), [1, []]);
}));
test("the turn cannot be read: a private chat keeps its person's tools without any program, a group stays closed", bench(async b => {
  b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
  b.put(`group:policy:${MIRA}:0`, {chatId: MIRA, topicId: 0, threadId: "thr_mira", projectId: "proj", botId: BOT, ownerId: OWNER, revision: "r-mira", privateChat: true});
  b.put(scheduleRequesterKey(BOT, "thr_mira", "auto_m"), MIRA); b.schedules.push({id: "auto_m", name: "Личное", thread: "thr_mira", enabled: true});
  const lose = (at: string) => { const t = b.threads.get(at)!; t.events = t.events.filter((e: any) => e.type !== "client/turn/requested"); };
  await event(b, ["auto_m"], {}, "thr_mira"); assert.deepEqual(await stalled(b, "thr_mira"), [0, ["auto_m"]]);
  lose("thr_mira"); assert.deepEqual(await stalled(b, "thr_mira"), [0, []]); assert.equal((await cli(b, "thr_mira", "check-schedule-edit", "auto_m", "--event", "pause")).exitCode, 1);
  await event(b, ["auto_a"]); lose(thread); assert.deepEqual(await stalled(b), [1, undefined]);
}));
test("a program without a place: it is looked after where it was made, and nowhere else", bench(async b => {
  const own = b.schedules.length; b.thread("thr_kid", {parentThreadId: thread} as any); b.thread("thr_plain");
  const made = [["auto_here", thread], ["auto_kid", "thr_kid"], ["auto_there", other], ["auto_plain", "thr_plain"], ["auto_nobody", null]] as const;
  for (const [id, by] of made) { b.schedules.push({id, name: "Имя " + id, thread: undefined, enabled: true, createdByThreadId: by, execution: {mode: "script"}} as any); b.put(scheduleRequesterKey(BOT, "script", id), MIRA); }
  for (const [i, [id]] of made.entries()) {
    const ours = i < 2;
    await event(b, [id]); assert.deepEqual((await stalled(b))[1], ours ? [id] : [], id);
    for (const verb of ["pause", "run", "resume"]) { assert.equal(await may(b, id, verb), ours ? "yes" : no, id + " " + verb); if (verb === "pause" && ours) b.schedules[own + i].enabled = false; }
  }
  await event(b, ["auto_there"], {}, other); assert.deepEqual((await stalled(b, other))[1], ["auto_there"]);
  b.put(scheduleRequesterKey(BOT, "thr_plain", "auto_kid"), MIRA); await event(b, ["auto_kid"]);
  assert.deepEqual((await stalled(b))[1], [], "another record names a thread without a place"); assert.equal(await may(b, "auto_kid", "run"), no);
  await event(b, ["auto_here"]); b.deafSchedules = true; assert.deepEqual((await stalled(b))[1], [], "BB does not answer: closed"); assert.equal(await may(b, "auto_here", "pause"), no);
}));
test("the owner's own conversation: the same call, the code as before", bench(async b => {
  b.put(scheduleRequesterKey(BOT, "thr_owner", "auto_home"), OWNER); b.schedules.push({id: "auto_home", name: "Дом", thread: "thr_owner", enabled: true});
  const before = await b.cli("thr_owner", "check-data-access"); await event(b, ["auto_home"], {}, "thr_owner");
  assert.deepEqual(await stalled(b, "thr_owner"), [before.exitCode, ["auto_home"]]); assert.equal(await may(b, "auto_home", "pause", "thr_owner"), "yes");
}));
test("the event's turn was cut off and is repeated: still about that schedule, the runs counted on", bench(async b => {
  await event(b, ["auto_a"]); await may(b, "auto_a", "run"); await may(b, "auto_a", "run");
  b.limited = Date.now() + 60_000; b.cut(thread); await b.pass(5000); b.limited = undefined; await b.release(thread); await b.pass(500);
  assert.deepEqual(await stalled(b), [0, ["auto_a"]]); assert.deepEqual([await may(b, "auto_a", "run"), await may(b, "auto_a", "run")], ["yes", no]);
}));

const tell = (b: Bridge, automation: string, extra: object = {}) => (b.host.harness.behavior as any).callRpc("scheduleStalled", {automation, since: Date.now() - 3600_000, until: Date.now() + 3600_000, ...extra});
const lines = (b: Bridge, chat: number) => ((b.seen["чат " + chat] ?? []) as any[]).map(m => String(m.text)).filter(t => /не срабатывает/.test(t));
test("the limit is used up: one line where the schedule was asked for, not where its result goes", bench(async b => {
  const out = await tell(b, "auto_a"); assert.deepEqual(out, {ok: true});
  assert.match(lines(b, GROUP)[0], /^Расписание «Имя auto_a» не срабатывает с 23 декабря[\s\S]*Разберусь сам, когда он откроется, примерно 23 декабря/);
  assert.deepEqual(await tell(b, "auto_own"), {ok: true, repeated: true}); await b.restart(); await b.pass(1000);
  assert.deepEqual(await tell(b, "auto_a"), {ok: true, repeated: true}); assert.equal(lines(b, GROUP).length, 1);
  assert.equal((await tell(b, "auto_lost")).ok, false); assert.equal((await tell(b, "auto_guest")).ok, false);
  await assert.rejects(tell(b, "auto_a", {text: "своё"}));
}));
test("the limit is used up, a program without a place: the line comes where it was made", bench(async b => {
  b.schedules.push({id: "auto_prog", name: "Имена", thread: undefined, enabled: true, createdByThreadId: thread, execution: {mode: "script"}} as any); b.put(scheduleRequesterKey(BOT, "script", "auto_prog"), MIRA);
  b.deafSchedules = true; assert.equal((await tell(b, "auto_prog")).ok, false); b.deafSchedules = false;
  assert.deepEqual(await tell(b, "auto_prog"), {ok: true}); assert.match(lines(b, GROUP)[0], /^Расписание «Имена» не срабатывает/);
}));
test("Telegram refuses for now: asked to come again; no answer: no second line", bench(async b => {
  b.fail = method => method === "sendMessage" ? {code: 429, description: "Too Many Requests", retry: 5} : undefined;
  assert.deepEqual(await tell(b, "auto_a"), {ok: false, retry: true}); b.fail = method => method === "sendMessage" ? "network" : undefined;
  assert.equal((await tell(b, "auto_a")).ok, true); b.fail = () => undefined; assert.deepEqual(await tell(b, "auto_a"), {ok: true, repeated: true});
}));
test("a program made in a topic that has been deleted: nobody looks after it any more", bench(async b => {
  b.thread("thr_gone", {parentThreadId: "thr_owner"} as any); b.thread("thr_gonekid", {parentThreadId: "thr_gone"} as any); b.put("group:thread:thr_gone", `group:deleted:${GROUP}:77`);
  for (const by of ["thr_gone", "thr_gonekid"]) {
    const id = "auto_of_" + by; b.schedules.push({id, name: id, thread: undefined, enabled: true, createdByThreadId: by, execution: {mode: "script"}} as any); b.put(scheduleRequesterKey(BOT, "script", id), MIRA);
    for (const at of [by, "thr_owner", thread]) { await event(b, [id], {}, at); assert.deepEqual((await stalled(b, at))[1], [], at); for (const verb of ["pause", "run", "runs"]) assert.equal(await may(b, id, verb, at), no, at + " " + verb); }
    assert.equal((await tell(b, id)).ok, false);
  }
}));

test("a run of the agent's schedule was lost to the limit: its turn has its person's tools and writes in this chat; another place of the result is shown, not opened", bench(async b => {
  const lost = {type: "text", text: "[сбой расписания auto_a] Запуск «Сводка» в 15:20 МСК сорвал лимит модели, а его повтор снял другой ход этого разговора."};
  const begin = async () => { const t = b.threads.get(thread)!; if (t.turn) (b as any).end(t, t.turn, "completed"); await b.begin(thread, [lost], {originPluginId: "personal-assistant", initiator: "agent"}); await b.pass(500); };
  const sent = (chat: number) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage" && /Сводка/.test(m.text)).length;
  await begin(); assert.deepEqual(await stalled(b), [0, ["auto_a"]]);
  const here = await cli(b, thread, "send", "--chat", String(GROUP), "--text", "Сводка: всё по плану."); assert.equal(here.exitCode, 0, String(here.stderr)); await b.pass(3000);
  assert.equal(sent(GROUP), 1);
  b.put(`schedule:to:${BOT}:auto_a`, {by: {channel: "telegram", id: String(MIRA)}, home: {kind: "group", chat: GROUP, topic: 0}, thread, at: 1,
    places: [{channel: "telegram", chat: String(OTHER), topic: "0", by: {channel: "telegram", id: String(MIRA)}}]});
  await begin(); const there = await cli(b, thread, "send", "--chat", String(OTHER), "--text", "Сводка: второй день."); assert.equal(there.exitCode, 1); assert.match(String(there.stderr), /^group_not_allowed_from_this_conversation/); assert.equal(sent(OTHER), 0);
  const shown = await cli(b, thread, "bind-schedule", "--automation", "auto_a", "--show"); assert.deepEqual([shown.exitCode, JSON.parse(String(shown.stdout)).places], [0, [{place: "«Отчёты»", chat: OTHER, topic: 0}]]);
}));
