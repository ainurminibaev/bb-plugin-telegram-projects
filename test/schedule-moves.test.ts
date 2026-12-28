// С143 on the whole bridge: a run that is not done yet moves its own one-off schedule within what a person allowed.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";
import {scheduleRequesterKey} from "../send-command";
import {exactTime} from "../schedule-moves";
import {forgetUsage} from "../limit-wait";
import {bindUsage} from "../schedule-bind";
import {readFileSync} from "node:fs";

const thread = "thr_group", MIN = 60_000, A = "auto_a";
const iso = (at: number) => new Date(at).toISOString();
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try {
    b.schedules = [A, "auto_other"].map(id => ({id, name: "Имя " + id, thread, enabled: true, createdByThreadId: thread, createdAt: 1,
      execution: {mode: "agent", targetThreadId: thread}, trigger: {triggerType: "once", runAt: Date.now() + 30 * MIN}})) as any;
    for (const id of [A, "auto_other"]) b.put(scheduleRequesterKey(BOT, thread, id), MIRA);
    b.agent = () => [{after: 10 * 86_400_000, say: "NO_REPLY"}];
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
};
const end = (b: Bridge) => { const t = b.threads.get(thread)!; if (t.turn) (b as any).end(t, t.turn, "completed"); };
const cli = async (b: Bridge, ...argv: string[]) => { let done = false; const r = b.cli(thread, ...argv).finally(() => { done = true; }); while (!done) await b.pass(100); return r; };
/** The person's own message begins a turn. */
const asks = async (b: Bridge, by = MIRA) => { end(b); await b.pass(1000); b.say(by, "@bot присылай сводку, когда будет готова", {}, GROUP); await b.pass(5000); assert.ok(b.threads.get(thread)!.turn); };
const allow = async (b: Bridge, until: string, ...more: string[]) => { const r = await cli(b, "bind-schedule", "--automation", A, "--moves-until", until, ...more); return r.exitCode ? String(r.stderr).split(":")[0] : "yes"; };
/** Its time has come: BB switches a one-off schedule off as the run begins. */
const runs = async (b: Bridge, id = A) => { end(b); await b.pass(1000); assert.equal(await b.due(thread, id), "proceed"); b.schedules.find(s => s.id === id)!.enabled = false; await b.pass(1000); };
const edit = async (b: Bridge, ...argv: string[]) => { const r = await cli(b, "check-schedule-edit", ...argv); return r.exitCode ? String(r.stderr) : "yes"; };
const move = (b: Bridge, at: number | string) => edit(b, A, "--move", typeof at === "string" ? at : iso(at));
const setTime = (b: Bridge, at: number) => { (b.schedules[0] as any).trigger.runAt = at; };
const denied = "schedule_edit_requester_required";

test("«up to 17:20»: the run moves itself, more than once, up to the very limit and no further", bench(async b => {
  const until = Date.now() + 3 * 60 * MIN;
  await asks(b); assert.equal(await allow(b, iso(until)), "yes");
  await runs(b);
  assert.equal(await move(b, Date.now() + 60 * MIN), "yes"); setTime(b, Date.now() + 60 * MIN); assert.equal(await edit(b, A, "--moved"), "yes");
  b.schedules[0].enabled = true; assert.match(await edit(b, A, "--moved"), /^schedule_move: .*уже включено/);
  await runs(b); assert.equal(await move(b, until), "yes");
  assert.match(await move(b, until + MIN), /^schedule_move: переносить можно до .* а это позже\. Спроси того, кто поставил .*--moves-until .*update --at, resume/);
  setTime(b, until + MIN); assert.match(await edit(b, A, "--moved"), /а это позже/);
  setTime(b, Date.now() - MIN); assert.match(await edit(b, A, "--moved"), /уже прошло: сначала отдельной командой update --at/);
  assert.match(await move(b, Date.now() - MIN), /уже прошло/);
}));
test("a time that does not exist, or without its offset, is refused and not read as another day", bench(async b => {
  await asks(b);
  for (const wrong of ["2027-02-31T09:00:00Z", "2027-02-29T09:00:00+03:00", "2027-01-10T09:00:00", "завтра", "2027-01-10T24:00:00Z", iso(Date.now() - MIN)]) assert.equal(await allow(b, wrong), "moves_until_wrong", wrong);
  assert.equal(await allow(b, iso(Date.now() + 60 * MIN)), "yes"); await runs(b);
  for (const wrong of ["2027-02-31T09:00:00Z", "2027-01-10T09:00:00"]) assert.match(await move(b, wrong), /^schedule_move: время пиши полностью/, wrong);
  assert.equal(exactTime("2028-02-29T09:00:00+03:00"), Date.UTC(2028, 1, 29, 6)); assert.equal(exactTime("2027-02-29T09:00:00Z"), undefined);
}));
test("no limit named, a repeating schedule, another schedule's run, no run at all: nothing is moved", bench(async b => {
  const soon = Date.now() + 60 * MIN;
  await runs(b); assert.match(await move(b, soon), /не записано, до какого времени/);
  await asks(b); assert.equal(await allow(b, iso(soon)), "yes"); assert.equal(await move(b, soon), denied);
  await runs(b, "auto_other"); assert.equal(await move(b, soon), denied);
  (b.schedules[0] as any).trigger = {triggerType: "schedule", cron: "0 9 * * *"}; await runs(b); assert.match(await move(b, soon), /только разовое/);
  await asks(b); assert.equal(await allow(b, iso(soon)), "moves_only_one_off"); assert.equal(await allow(b, "none"), "yes");
}));
test("who may name the limit: the one who asked for the schedule or the owner, never its own run or a stranger", bench(async b => {
  const soon = iso(Date.now() + 60 * MIN);
  await asks(b, GUEST); assert.notEqual(await allow(b, soon), "yes");
  await runs(b); assert.equal(await allow(b, soon), "schedule_requires_current_telegram_request");
  await asks(b, OWNER); assert.equal(await allow(b, soon), "yes");
  assert.deepEqual(b.rows(`schedule:req:${BOT}:${thread}:${A}`).map(r => r.value), [MIRA], "the schedule stays with its person");
  await runs(b); assert.equal(await move(b, soon), "yes");
}));
test("somebody else in the run: a stranger closes it, the one who set it and the owner do not", bench(async b => {
  const soon = Date.now() + 60 * MIN; await asks(b); assert.equal(await allow(b, iso(soon)), "yes");
  for (const [by, may] of [[MIRA, true], [OWNER, true], [GUEST, false]] as const) {
    await runs(b); const t = b.threads.get(thread)!; b.put(`group:turn-participants:${thread}:${t.turn}`, [by]);
    if (may) assert.equal(await move(b, soon), "yes", String(by)); else assert.match(await move(b, soon), /просьба другого человека/);
  }
  await runs(b); const t = b.threads.get(thread)!;
  (b as any).event(t, "client/turn/requested", {requestId: "joined", target: {kind: "active-turn"}, input: [{type: "text", text: "[подписка w-1] пришло"}], originPluginId: "personal-assistant", initiator: "agent"});
  (b as any).event(t, "turn/input/accepted", {clientRequestId: "joined"}, t.turn);
  assert.match(await move(b, soon), /другая работа/);
}));
test("binding a new one-off schedule tells how to record the deadline, while it can be done", bench(async b => {
  const place = async (...more: string[]) => { const r = await cli(b, "bind-schedule", "--automation", A, "--here", ...more); assert.equal(r.exitCode, 0, String(r.stderr)); return JSON.parse(String(r.stdout)); };
  const fresh = (trigger: unknown) => { Object.assign(b.schedules[0], {createdAt: Date.now(), trigger}); }, once = {triggerType: "once", runAt: Date.now() + 30 * MIN};
  await asks(b); fresh(once); const soon = Date.now() + 60 * MIN;
  assert.match((await place()).hint, new RegExp(`bind-schedule --automation ${A} --moves-until`));
  const kept = await place("--moves-until", iso(soon)); assert.equal(kept.hint, undefined); assert.equal(kept.movesUntil, iso(soon));
  await runs(b); assert.equal(await move(b, soon), "yes");
  await asks(b); assert.equal((await place()).hint, undefined, "an older one: nothing new to say");
  await asks(b); fresh({triggerType: "schedule", cron: "0 9 * * *"}); assert.equal((await place()).hint, undefined, "a repeating one cannot be moved");
}));
test("the help of the command names every option the command takes", () => {
  const help = readFileSync(new URL("../server.ts", import.meta.url), "utf8").split("\n").find(l => l.includes("usage:bindUsage.replace")); assert.ok(help);
  for (const option of ["here", "topic", "chat", "person", "reply-to", "add", "show", "run", "moves-until"]) assert.match(bindUsage, new RegExp("--" + option + "\\b"));
});
test("the owner named the place: only the limit the owner names counts", bench(async b => {
  const soon = Date.now() + 60 * MIN; await asks(b); assert.equal(await allow(b, iso(soon)), "yes");
  await asks(b, OWNER); const r = await cli(b, "bind-schedule", "--automation", A, "--here"); assert.equal(r.exitCode, 0, String(r.stderr));
  await runs(b); assert.match(await move(b, soon), /не записано, до какого времени.*Спроси владельца/);
  await asks(b); assert.equal(await allow(b, iso(soon)), "schedule_place_by_owner");
  await asks(b, OWNER); assert.equal(await allow(b, iso(soon)), "yes"); await runs(b); assert.equal(await move(b, soon), "yes");
}));
test("a person stops it: the limit is gone; a pause after a failure keeps it; access taken away closes it", bench(async b => {
  const soon = Date.now() + 60 * MIN; await asks(b); assert.equal(await allow(b, iso(soon)), "yes");
  assert.equal(await edit(b, A), "yes"); await runs(b); assert.equal(await move(b, soon), "yes", "an ordinary change keeps it");
  end(b); await b.begin(thread, [{type: "text", text: `[сбой расписания ${A}] Не сработало.`}], {originPluginId: "personal-assistant", initiator: "agent"}); await b.pass(500);
  assert.equal(await edit(b, A, "--event", "pause"), "yes"); assert.equal(await move(b, soon), denied);
  await runs(b); assert.equal(await move(b, soon), "yes");
  await asks(b); assert.equal(await edit(b, A, "--stop"), "yes"); await runs(b); assert.match(await move(b, soon), /не записано, до какого времени/);
  await asks(b); assert.equal(await allow(b, iso(soon)), "yes"); await runs(b);
  b.put(`rights:${BOT}:access`, []); b.put(`employee:private:access:${BOT}:${OWNER}:${MIRA}`, {state: "revoked"}); assert.match(await move(b, soon), /больше нет доступа/);
}));
test("twenty moves a day; the same time asked twice in one turn is one move", bench(async b => {
  const until = Date.now() + 5 * 60 * MIN; await asks(b); assert.equal(await allow(b, iso(until)), "yes"); await runs(b);
  for (let i = 0; i < 20; i++) for (const _ of [0, 1]) assert.equal(await move(b, until - i * MIN), "yes", String(i));
  assert.match(await move(b, until - 30 * MIN), /уже 20 раз/); assert.equal(await move(b, until), "yes");
  await asks(b); assert.equal(await allow(b, iso(until)), "yes"); await runs(b); assert.match(await move(b, until - 40 * MIN), /уже 20 раз/, "a new limit is not a new day");
}));
test("later than the limit: the person agrees, one move, and the next needs a new word", bench(async b => {
  const until = Date.now() + 60 * MIN, later = until + 60 * MIN; await asks(b); assert.equal(await allow(b, iso(until)), "yes");
  await runs(b); assert.match(await move(b, later), /а это позже/);
  await asks(b); assert.equal(await allow(b, iso(later)), "yes"); assert.equal(await edit(b, A), "yes");
  setTime(b, later); b.schedules[0].enabled = true; await runs(b); assert.match(await move(b, later + MIN), /а это позже/);
}));
test("the limit cuts the run off: the repeat may move it too, unless a stranger was in the broken run", bench(async b => {
  const until = Date.now() + 5 * 60 * MIN; await asks(b); assert.equal(await allow(b, iso(until)), "yes");
  for (const stranger of [false, true]) {
    forgetUsage(); b.limited = undefined; await runs(b); const broken = b.threads.get(thread)!.turn!;
    if (stranger) b.put(`group:turn-participants:${thread}:${broken}`, [GUEST]); else assert.equal(await move(b, until - 60 * MIN), "yes");
    b.limited = Date.now() + 30 * MIN; b.cut(thread); await b.pass(8000); assert.equal(b.waiting(thread), 1);
    await b.pass(b.limited + 1000 - Date.now(), MIN); await b.release(thread); await b.pass(3000);
    const now = b.threads.get(thread)!.turn; assert.ok(now && now !== broken);
    if (stranger) assert.match(await move(b, until), /просьба другого человека/); else assert.equal(await move(b, until), "yes");
  }
  b.limited = undefined; await asks(b); assert.equal(await move(b, until), denied, "a turn without the run");
}));
test("BB does not answer about the schedule: nothing is moved and the agent is told to try again", bench(async b => {
  const soon = Date.now() + 60 * MIN; await asks(b); assert.equal(await allow(b, iso(soon)), "yes"); await runs(b);
  b.deafSchedules = true; assert.match(await move(b, soon), /BB не ответил/); b.deafSchedules = false; assert.equal(await move(b, soon), "yes");
}));
