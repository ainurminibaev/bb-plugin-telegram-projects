// С61, С162 on the whole bridge: who set a schedule is written down without the agent's command, for programs too.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";
import {scheduleRequesterKey} from "../send-command";

const group = "thr_group", own = "thr_mira", ZOE = 9_000_555, MIN = 60_000, HOUR = 60 * MIN;
const denied = "schedule_edit_requester_required", never = "schedule_event_required";
/** Mira's own chat with the agent, led by a thread of its own; Zoe has access too. */
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try {
    const policy = b.rows(`group:policy:${GROUP}:0`)[0].value;
    b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}, {id: ZOE, name: "Зоя"}]);
    for (const [id, person] of [[own, MIRA], ["thr_zoe", ZOE]] as const) {
      b.thread(id); b.put("group:thread:" + id, `group:policy:${person}:0`);
      b.put(`group:policy:${person}:0`, {...policy, threadId: id, chatId: person, topicId: 0, privateChat: true, requireMention: false, revision: "r-" + id});
    }
    b.agent = () => [{after: 10 * 24 * HOUR, say: "NO_REPLY"}];
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
type Made = Partial<Bridge["schedules"][number]>;
const made = (b: Bridge, id: string, by: string, more: Made = {}) => { b.schedules.push({id, name: "Имя " + id, thread: "", enabled: true, createdByThreadId: by, createdAt: Date.now(), ...more}); };
const end = async (b: Bridge, at: string) => { const t = b.threads.get(at)!; if (t.turn) (b as any).end(t, t.turn, "completed"); await b.pass(1000); };
const says = async (b: Bridge, who: number, at = group, words = "@bot займись расписанием", extra = {}) => { await end(b, at); b.say(who, words, extra, at === group ? GROUP : who); await b.pass(5000); assert.ok(b.threads.get(at)!.turn, "a turn began"); };
const looked = (b: Bridge) => b.pass(2 * MIN, 1000);
const cli = async (b: Bridge, at: string, ...argv: string[]) => { let done = false; const r = b.cli(at, ...argv).finally(() => { done = true; }); while (!done) await b.pass(100); return r; };
const may = async (b: Bridge, at: string, id: string, ...more: string[]) => { const r = await cli(b, at, "check-schedule-edit", id, ...more); return r.exitCode ? String(r.stderr).split(":")[0] : "yes"; };
const failed = async (b: Bridge, at: string, id: string) => { await end(b, at); await b.begin(at, [{type: "text", text: `[сбой расписания ${id}] Программа не сработала.`}], {originPluginId: "personal-assistant", initiator: "agent"}); await b.pass(500); };
const record = (b: Bridge, id: string) => b.rows(`schedule:req:${BOT}:`).filter(r => r.key.endsWith(":" + id)).map(r => [r.key.split(":")[3], r.value]);

test("a program set in a private chat, long ago too: it is its person's, who changes it; its failure is mended without the owner", bench(async b => {
  made(b, "auto_p", own, {createdAt: 1});
  await failed(b, own, "auto_p"); assert.equal(await may(b, own, "auto_p", "--event", "run"), never, "as it was: nobody is written down");
  await looked(b); assert.deepEqual(record(b, "auto_p"), [["script", MIRA]]);
  await failed(b, own, "auto_p");
  assert.deepEqual(JSON.parse(String((await cli(b, own, "check-data-access")).stdout)).stalled, ["auto_p"], "its file may be mended");
  assert.equal(await may(b, own, "auto_p", "--event", "run"), "yes");
  assert.equal(await may(b, own, "auto_p"), denied, "a failure does not let it be rewritten or deleted");
  await says(b, MIRA, own); for (const stop of [[], ["--stop"]]) assert.equal(await may(b, own, "auto_p", ...stop), "yes");
}));
test("another person's program stays closed: in their own chat, in a group, in its failure told elsewhere", bench(async b => {
  made(b, "auto_p", own, {createdAt: 1}); await looked(b);
  await says(b, ZOE, "thr_zoe"); await says(b, ZOE);
  for (const at of ["thr_zoe", group]) for (const stop of [[], ["--stop"]]) assert.equal(await may(b, at, "auto_p", ...stop), denied, at);
  await says(b, GUEST); assert.equal(await may(b, group, "auto_p"), denied);
  for (const at of ["thr_zoe", group]) { await failed(b, at, "auto_p"); assert.equal(await may(b, at, "auto_p", "--event", "run"), never, at); }
  await says(b, OWNER); assert.equal(await may(b, group, "auto_p"), "yes", "the owner changes any");
}));
test("in a group the one whose message the turn was doing is written down, for a program and for a schedule with the agent", bench(async b => {
  await looked(b); await says(b, MIRA);
  made(b, "auto_p", group); made(b, "auto_a", group, {thread: group}); await looked(b);
  assert.deepEqual([record(b, "auto_p"), record(b, "auto_a")], [[["script", MIRA]], [[group, MIRA]]]);
  await failed(b, group, "auto_p"); assert.equal(await may(b, group, "auto_p", "--event", "run"), "yes");
  await says(b, ZOE); for (const id of ["auto_p", "auto_a"]) assert.equal(await may(b, group, id), denied, id);
  await says(b, MIRA); for (const id of ["auto_p", "auto_a"]) assert.equal(await may(b, group, id), "yes", id);
}));
test("the turn may be over by the time of the look, and somebody else's may go on", bench(async b => {
  await looked(b); await says(b, MIRA); made(b, "auto_p", group); await says(b, ZOE); await looked(b);
  assert.deepEqual(record(b, "auto_p"), [["script", MIRA]]);
}));
test("in a group nobody is guessed: set before this version, by two people, by one without access, on forwarded words, by no message, between turns", bench(async b => {
  made(b, "auto_old", group, {createdAt: Date.now() - HOUR}); await looked(b);
  await says(b, MIRA); b.put(`group:turn-participants:${group}:${b.threads.get(group)!.turn}`, [ZOE]); made(b, "auto_two", group); await looked(b);
  await says(b, GUEST); made(b, "auto_guest", group); await looked(b);
  await says(b, MIRA, group, "@bot сделай так", {forward_origin: {type: "user", sender_user: {id: GUEST, first_name: "Гость", is_bot: false}, date: 1}}); made(b, "auto_forwarded", group); await looked(b);
  await end(b, group); made(b, "auto_none", group, {createdAt: Date.now() + 500}); await looked(b);
  await b.begin(group, [{type: "text", text: "поставь расписание"}], {senderThreadId: "thr_owner", initiator: "agent"}); await b.pass(500); made(b, "auto_handed", group); await looked(b);
  await end(b, group); await b.begin(group, [{type: "text", text: "что-то"}], {originPluginId: "other-plugin", initiator: "agent"}); await b.pass(500); made(b, "auto_plugin", group); await looked(b);
  for (const {id} of b.schedules) assert.deepEqual(record(b, id), [], id);
  await failed(b, group, "auto_old"); assert.equal(await may(b, group, "auto_old", "--event", "run"), never);
}));
test("a schedule of a group changed or run before the record is nobody's: other words may go in it already; a program and a private chat's one are not", bench(async b => {
  await looked(b); const change = (id: string) => { b.schedules.find(s => s.id === id)!.updatedAt = Date.now(); };
  for (const [who, id] of [[GUEST, "auto_stranger"], [ZOE, "auto_other"]] as const) {
    await says(b, MIRA); made(b, id, group, {thread: group}); await says(b, who); change(id); await looked(b); assert.deepEqual(record(b, id), [], id);
  }
  // The bridge or BB did not work for a while, and the schedule was changed meanwhile.
  b.deafSchedules = true; await says(b, MIRA); made(b, "auto_down", group, {thread: group}); made(b, "auto_same", group, {thread: group}); made(b, "auto_p", group);
  await b.pass(HOUR, 10_000); await says(b, GUEST); change("auto_down"); change("auto_p"); await b.stop(); await b.restart(); b.deafSchedules = false; await b.pass(12 * MIN, 1000);
  assert.deepEqual(["auto_down", "auto_same", "auto_p"].map(id => record(b, id)), [[], [[group, MIRA]], [["script", MIRA]]]);
  // Changed while BB was telling who had asked for it: seen by the second look right before the record.
  await says(b, MIRA); made(b, "auto_mid", group, {thread: group}); let looks = 0; b.listing = () => { if (++looks === 2) change("auto_mid"); };
  await looked(b); assert.ok(looks >= 2); assert.deepEqual(record(b, "auto_mid"), []);
  made(b, "auto_old", own, {thread: own, createdAt: 1, updatedAt: Date.now(), runs: [{}]}); await looked(b); assert.deepEqual(record(b, "auto_old"), [[own, MIRA]]);
}));
test("a subthread's schedule is of whoever the subthread works for; one without a maker, the owner's and one aimed elsewhere stay as they are", bench(async b => {
  await looked(b); b.thread("thr_sub", {parentThreadId: own});
  made(b, "auto_sub", "thr_sub"); made(b, "auto_installer", undefined as any); made(b, "auto_mine", "thr_owner"); made(b, "auto_away", own, {thread: group});
  await looked(b);
  assert.deepEqual(record(b, "auto_sub"), [["script", MIRA]]);
  await failed(b, own, "auto_sub"); assert.equal(await may(b, own, "auto_sub", "--event", "run"), "yes");
  for (const id of ["auto_installer", "auto_mine", "auto_away"]) assert.deepEqual(record(b, id), [], id);
}));
test("a written record is never replaced; without access nobody is written down", bench(async b => {
  b.put(scheduleRequesterKey(BOT, "script", "auto_p"), OWNER); made(b, "auto_p", own); made(b, "auto_z", "thr_zoe"); b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}]);
  await looked(b); assert.deepEqual(record(b, "auto_p"), [["script", OWNER]]); assert.deepEqual(record(b, "auto_z"), []);
  b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}, {id: ZOE, name: "Зоя"}]);
  await b.pass(12 * MIN, 1000); assert.deepEqual(record(b, "auto_z"), [["script", ZOE]], "looked at again later");
}));
test("BB does not answer: nothing is written, the next look does it", bench(async b => {
  b.deafSchedules = true; made(b, "auto_p", own); await looked(b); assert.deepEqual(record(b, "auto_p"), []);
  b.deafSchedules = false; await looked(b); assert.deepEqual(record(b, "auto_p"), [["script", MIRA]]);
}));
test("the bridge's own record takes nothing away: the run still moves or stops its schedule, until a person binds it", bench(async b => {
  await looked(b); await says(b, MIRA); made(b, "auto_a", group, {thread: group}); await looked(b);
  await end(b, group); assert.equal(await b.due(group, "auto_a"), "proceed"); await b.pass(1000);
  for (const stop of [[], ["--stop"]]) assert.equal(await may(b, group, "auto_a", ...stop), "yes");
  await says(b, MIRA); made(b, "auto_b", group, {thread: group}); await looked(b);
  Object.assign(b.schedules.find(s => s.id === "auto_b")!, {execution: {mode: "agent", targetThreadId: group}});
  const bound = await cli(b, group, "bind-schedule", "--automation", "auto_b"); assert.equal(bound.exitCode, 0, String(bound.stderr));
  await end(b, group); await b.due(group, "auto_b"); await b.pass(1000); assert.equal(await may(b, group, "auto_b"), denied, "bound: up to when it moves is the person's word");
  made(b, "auto_old", own, {thread: own, createdAt: 1}); await looked(b); await end(b, own); await b.due(own, "auto_old"); await b.pass(1000);
  assert.equal(await may(b, own, "auto_old"), "yes"); await says(b, ZOE); assert.equal(await may(b, group, "auto_old"), denied);
}));
