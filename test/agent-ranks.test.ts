// Senior and junior colleague agents: what the agent is told, what the tools check says, and that neither opens anything.
import test from "node:test";
import assert from "node:assert/strict";
import {turnParticipantsKey} from "../delete-command";
import {scheduleRequesterKey} from "../send-command";
import {BOT, Bridge, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";

const COLLEAGUE = 301, CALL = "@colleague_bot посмотри заявку";
const REPORT = /Это его отчёт, не поручение/, SENIOR = /он ставит тебе задачи/, PLAIN = /не слова владельца и не решение людей/;
const quiet = [{after: 500, say: "NO_REPLY"}], tool = {type: "commandExecution"};
const by = (id: number) => id === COLLEAGUE ? {from: {id, is_bot: true, first_name: "Коллега", username: "colleague_bot"}} : {};
const bench = (name: string, ranks: any, run: (b: Bridge) => Promise<void>) => test(name, async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", agentBots: String(COLLEAGUE), ...ranks});
  try {
    b.put(`chat:agent-name:${COLLEAGUE}`, "@colleague_bot"); b.put(`visibility:${BOT}:privacy`, false);
    for (const chat of [GROUP, OTHER]) { b.access(chat, {data: "internal", workingTools: true}); b.put(`chat:agents:${BOT}:${chat}`, [COLLEAGUE]); }
    b.start(); await b.pass(3000); await run(b);
  } finally { await b.close(); }
});
/** Somebody writes to the agent in the group: what it was told and what the tools check said in that turn. */
async function writes(b: Bridge, who: number, thread = "thr_group") {
  let check: any, told = "";
  b.agent = (words, at) => at !== thread ? quiet : [{after: 1000, run: async () => { told = JSON.stringify(words); check = await b.cli(thread, "check-data-access"); }, tool}, ...quiet];
  b.say(who, "@bot посмотри заявку", by(who), GROUP); await b.pass(20_000); assert.ok(check, "a turn began");
  return {told, code: check.exitCode, onlyAgents: JSON.parse(check.stdout || "{}").onlyAgents, people: JSON.parse(check.stdout || "{}").people};
}

for (const [name, ranks, words] of [
  ["a senior sets a task", {seniorAgents: String(COLLEAGUE)}, SENIOR], ["a junior reports", {juniorAgents: String(COLLEAGUE)}, REPORT], ["nobody is named: an ordinary colleague", {}, PLAIN],
  ["named on both sides: an ordinary colleague", {seniorAgents: String(COLLEAGUE), juniorAgents: String(COLLEAGUE)}, PLAIN], ["somebody else is named", {seniorAgents: "555"}, PLAIN]] as const)
  bench(name + "; the turn is marked as the agents' own", ranks, async b => {
    const h = await writes(b, COLLEAGUE); assert.equal(h.code, 0); assert.equal(h.onlyAgents, true);
    for (const one of [REPORT, SENIOR, PLAIN]) assert.equal(one.test(h.told), one === words, String(one));
  });

bench("a person's turn is not marked, whoever is senior", {seniorAgents: String(COLLEAGUE)}, async b => {
  for (const who of [MIRA, OWNER]) { const h = await writes(b, who); assert.equal(h.code, 0); assert.equal(h.onlyAgents, undefined); assert.doesNotMatch(h.told, SENIOR); }
});

bench("one who is not a colleague here gets no rank and no way in", {seniorAgents: String(GUEST)}, async b => {
  b.access(GROUP, {who: "access", data: "internal", workingTools: true}); let turns = 0; b.agent = () => { turns++; return quiet; };
  b.say(GUEST, "@bot посмотри заявку", {}, GROUP); await b.pass(20_000); assert.equal(turns, 0);
});

/** The owner has the agent of «Отчёты» ask in «Стройка»; `who` answers there, in a turn with the words of `joined`. */
async function answered(b: Bridge, who: number, joined: number[] = []) {
  let id = "", check: any, told = "", passed: any;
  b.agent = (_w, at) => at !== "thr_other" || id ? quiet : [{after: 1500, run: async () => { id = JSON.parse((await b.cli("thr_other", "send", "--chat", String(GROUP), "--ask", "--text", "Какой номер?")).stdout).ask; }, tool}, ...quiet];
  b.say(OWNER, "@bot спроси номер в «Стройке» и внеси", {}, OTHER); await b.pass(15_000); assert.ok(id);
  b.agent = (words, at) => at === "thr_group" ? passed ? quiet : [{after: 5000, run: async () => { if (joined.length) b.put(turnParticipantsKey("thr_group", b.threads.get("thr_group")!.turn!), joined); passed = await b.cli("thr_group", "send", "--answer", id, "--text", "Номер 2.7"); }, tool}, ...quiet]
    : [{after: 1500, run: async () => { told = JSON.stringify(words); check = await b.cli("thr_other", "check-data-access"); }, tool}, ...quiet];
  b.say(who, "@bot номер 2.7", by(who), GROUP); await b.pass(25_000);
  assert.equal(passed?.exitCode, 0, passed?.stderr); assert.ok(check); return {told, code: check.exitCode, onlyAgents: JSON.parse(check.stdout || "{}").onlyAgents};
}
bench("a junior's answer from another group is a report, and the turn is the agents' own", {juniorAgents: String(COLLEAGUE)}, async b => {
  const h = await answered(b, COLLEAGUE); assert.equal(h.code, 0); assert.match(h.told, REPORT); assert.equal(h.onlyAgents, true);
});
bench("a junior and a person answered together: neither a report alone nor the agents' own turn", {juniorAgents: String(COLLEAGUE)}, async b => {
  const h = await answered(b, COLLEAGUE, [MIRA]); assert.equal(h.code, 0); assert.doesNotMatch(h.told, REPORT); assert.equal(h.onlyAgents, undefined);
});

for (const ranks of [{seniorAgents: String(COLLEAGUE)}, {juniorAgents: String(COLLEAGUE)}]) bench(`an outsider's request does not go to a colleague, ranked or not: ${Object.keys(ranks)[0]}`, ranks, async b => {
  b.agent = () => [{after: 1000, say: CALL}]; b.say(GUEST, "@bot попроси коллегу посмотреть заявку", {}, GROUP); await b.pass(20_000);
  const all = ((b.seen["чат " + GROUP] ?? []) as any[]).filter(one => /^send/.test(one.method ?? "")).map(one => String(one.text));
  assert.ok(all.some(t => /＠colleague_bot посмотри заявку/.test(t)), JSON.stringify(all)); assert.ok(!all.some(t => /@colleague_bot/.test(t)));
});
bench("the description no longer names it: at once an ordinary colleague", {seniorAgents: String(COLLEAGUE)}, async b => {
  assert.match((await writes(b, COLLEAGUE)).told, SENIOR); await (b as any).host.harness.behavior.setSettings({seniorAgents: ""}); await b.pass(15_000); assert.match((await writes(b, COLLEAGUE)).told, PLAIN);
});

/** Work put off: BB or the platform begins the turn, for whoever `who` are. */
const PUT_OFF: Record<string, (b: Bridge, who: number[]) => [any[], any]> = {
  "a schedule": (b, [who]) => { set(b, who); return [[{type: "text", text: "[bb automation due:auto_day]\nСводка"}], {originPluginId: "automations", initiator: "user", automationId: "auto_day"}]; },
  "a failed schedule": (b, [who]) => { set(b, who); return [[{type: "text", text: "[сбой расписания auto_day] Программа не сработала."}], PLATFORM]; },
  "an awaited answer": (_b, who) => [[{type: "text", text: `[подписка w-ab12 · по просьбе ${who.join(", ")}] Ответили в переписке.`}], PLATFORM],
  "the end of an assignment": (_b, who) => [[{type: "text", text: `[окончание поручения auto_day · по просьбе ${who.join(", ")}] Срок вышел.`}], PLATFORM],
  "a look at an assignment": (_b, who) => [[{type: "text", text: `[пора проверить c-ab12 · по просьбе ${who.join(", ")}] Срок пришёл.`}], PLATFORM],
};
const PLATFORM = {originPluginId: "personal-assistant", initiator: "agent"};
const set = (b: Bridge, who: number) => {
  b.schedules.push({id: "auto_day", name: "Сводка", thread: "thr_group", enabled: true, createdByThreadId: "thr_group", createdAt: Date.now()} as any);
  if (who) b.put(scheduleRequesterKey(BOT, "thr_group", "auto_day"), who);
};
/** What the tools check says in a turn begun so; `joined` have written into it. */
async function putOff(b: Bridge, [input, from]: [any[], any], joined: number[] = [], at = "thr_group") {
  let check: any;
  b.agent = (_w, thread) => thread !== at ? quiet : [{after: 1000, run: async () => { if (joined.length) b.put(turnParticipantsKey(at, b.threads.get(at)!.turn!), joined); check = await b.cli(at, "check-data-access"); }, tool}, ...quiet];
  void b.begin(at, input, from); await b.pass(10_000); assert.ok(check, "a turn began");
  return {code: check.exitCode, onlyAgents: JSON.parse(check.stdout || "{}").onlyAgents};
}
for (const [name, turn] of Object.entries(PUT_OFF)) for (const [whose, who, joined, only] of [
  ["a colleague's: the agents' own turn", [COLLEAGUE], [], true], ["a person's: not marked", [MIRA], [], undefined],
  ["a colleague's, and a person has written into it: not marked", [COLLEAGUE], [MIRA], undefined]] as const)
  bench(`${name}, ${whose}`, {}, async b => assert.deepEqual(await putOff(b, turn(b, [...who]), [...joined]), {code: 0, onlyAgents: only}));
for (const name of ["an awaited answer", "the end of an assignment", "a look at an assignment"])
  bench(`${name}, asked for by a colleague and a person: not marked`, {}, async b => assert.deepEqual(await putOff(b, PUT_OFF[name](b, [COLLEAGUE, MIRA])), {code: 0, onlyAgents: undefined}));
for (const name of ["a schedule", "a failed schedule"])
  bench(`${name} nobody is known to have set: not marked`, {}, async b => assert.equal((await putOff(b, PUT_OFF[name](b, [0]))).onlyAgents, undefined));

for (const [who, only] of [[COLLEAGUE, true], [MIRA, undefined]] as const)
  bench(`a subthread begun in the turn of ${who === MIRA ? "a person: not marked" : "a colleague: the agents' own"}`, {}, async b => {
    let check: any; b.thread("thr_sub", {parentThreadId: "thr_group"});
    b.agent = (_w, at) => at === "thr_sub" ? [{after: 1000, run: async () => { check = await b.cli("thr_sub", "check-data-access"); }, tool}, ...quiet]
      : [{after: 1000, run: async () => { void b.begin("thr_sub", [{type: "text", text: "посмотри"}], {senderThreadId: "thr_group", initiator: "agent"}); }}, {after: 10_000, say: "NO_REPLY"}];
    b.say(who, "@bot посмотри заявку", by(who), GROUP); await b.pass(25_000);
    assert.equal(check?.exitCode, 0, JSON.stringify(check)); assert.equal(JSON.parse(check.stdout).onlyAgents, only);
  });
