// С185: an answer to a question asked in another group is the word of those who gave it there; the asking chat's settings judge them.
import test from "node:test";
import assert from "node:assert/strict";
import {BOT, Bridge, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";
import {turnParticipantsKey} from "../delete-command";
import {scheduleRequesterKey} from "../send-command";

const HELPER = 301;   // a colleague agent
const from = (id: number) => id === HELPER ? {from: {id, first_name: "Помощник", is_bot: true, username: "helper_bot"}} : {};
const inBench = (name: string, run: (b: Bridge) => Promise<void>, settings: any = {}) => test(name, async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", agentBots: String(HELPER), ...settings});
  try {
    b.put(`visibility:${BOT}:privacy`, false);
    for (const chat of [GROUP, OTHER]) b.access(chat, {data: "internal", workingTools: true});
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
});
const tool = {type: "commandExecution"}, quiet = [{after: 500, say: "NO_REPLY"}];
/** The owner has the agent of «Отчёты» ask in «Стройка». */
async function ask(b: Bridge, ...more: string[]) {
  let said: any;
  b.agent = (_w, at) => at !== "thr_other" || said ? quiet : [{after: 1500, run: async () => { said = await b.cli("thr_other", "send", "--chat", String(GROUP), "--ask", "--text", "Какой номер пункта?", ...more); }, tool}, ...quiet];
  b.say(OWNER, "@bot спроси номер в «Стройке» и внеси", {}, OTHER); await b.pass(15_000);
  assert.equal(said?.exitCode, 0, said?.stderr);
  return JSON.parse(said.stdout).ask as string;
}
type Heard = {check?: any; people?: number[]; words?: string; other?: any};
/** These people answer in «Стройка», the agent there passes it on; what the tools check says in the turn «Отчёты» gets. */
async function answered(b: Bridge, id: string, who: number[], more: {before?: () => void; also?: string[]; run?: () => Promise<unknown>; passing?: () => void} = {}) {
  const heard: Heard = {}; let passed: any;
  b.agent = (words, at) => at === "thr_group"
    ? passed ? quiet : [{after: 5000, run: async () => { more.passing?.(); passed = await b.cli("thr_group", "send", "--answer", id, "--text", "Номер 2.7"); }, tool}, ...quiet]
    : at === "thr_other" ? [{after: 1500, run: async () => {
        heard.words = JSON.stringify(words); more.before?.();
        const r = heard.check = await b.cli("thr_other", "check-data-access"); heard.people = JSON.parse(r.stdout || "{}").people;
        await more.run?.();
        if (more.also) heard.other = await b.cli("thr_other", ...more.also);
      }, tool}, ...quiet] : quiet;
  for (const one of who) { b.say(one, "@bot номер 2.7", from(one), GROUP); await b.pass(700); }
  await b.pass(25_000);
  assert.equal(passed?.exitCode, 0, passed?.stderr); assert.ok(heard.check, "the answer began a turn where it was asked");
  return heard;
}
const open = (h: Heard) => h.check.exitCode === 0;

inBench("a colleague agent answered: the work goes on with the tools, and nobody is named for the shared rules", async b => {
  const h = await answered(b, await ask(b), [HELPER]);
  assert.ok(open(h), h.check.stderr); assert.deepEqual(h.people, []);
  assert.match(h.words!, /коллега-агент/);
});
inBench("a person with access answered: the tools serve the turn", async b => {
  const h = await answered(b, await ask(b), [MIRA]); assert.ok(open(h), h.check.stderr); assert.deepEqual(h.people, []);
});
inBench("somebody without access answered: no tools", async b => { assert.ok(!open(await answered(b, await ask(b), [GUEST]))); });
inBench("a colleague and somebody without access in one turn: no tools", async b => { 
  // A message of theirs has joined the turn that passes the answer on.
  const join = () => { const turn = (b.threads.get("thr_group") as any).events.findLast((e: any) => e.scope?.turnId).scope.turnId; b.put(turnParticipantsKey("thr_group", turn), [HELPER, GUEST]); };
  const h = await answered(b, await ask(b), [HELPER], {passing: join}); assert.ok(!open(h));
  assert.deepEqual((b.rows("ask:answer:")[0].value as any).authors.sort(), [GUEST, HELPER].sort());
 });
inBench("one of us only where the answer was given: no tools where it was asked", async b => {
  b.access(GROUP, {data: "internal", workingTools: true, toolsFor: [{id: GUEST, name: "Гость"}]});
  assert.ok(!open(await answered(b, await ask(b), [GUEST])));
});
inBench("one of us where it was asked: the tools serve the turn, whatever the other group says", async b => {
  b.access(OTHER, {data: "internal", workingTools: true, toolsFor: [{id: GUEST, name: "Гость"}]});
  const h = await answered(b, await ask(b), [GUEST]); assert.ok(open(h), h.check.stderr);
});
inBench("access taken away between the answer and the use of a tool: closed at once", async b => {
  assert.ok(!open(await answered(b, await ask(b), [MIRA], {before: () => { b.put(`rights:${BOT}:access`, []); b.del(`employee:private:access:${BOT}:${OWNER}:${MIRA}`); }})));
});
inBench("the authors are not recorded, as in a question answered before the update: no tools", async b => {
  const h = await answered(b, await ask(b), [HELPER], {before: () => { for (const {key, value} of b.rows("ask:answer:")) { const {authors, ...old} = value as any; assert.deepEqual(authors, [HELPER]); b.put(key, old); } }});
  assert.ok(!open(h));
});
inBench("the owner answered in the other group: the tools serve the turn, but it is no word of his here", async b => {
  const h = await answered(b, await ask(b), [OWNER], {also: ["delete", "--message", "1001", "--chat", String(OTHER)]});
  assert.ok(open(h), h.check.stderr); assert.deepEqual(h.people, [], "he is not named to the guard");
  assert.notEqual(h.other.exitCode, 0, "nothing irreversible on such an answer");
  assert.doesNotMatch(h.words!, /Пишет [^"]{0,40}владелец/);
});
inBench("whoever answered, nobody is said to have asked: an assignment, a wait and the shared rules get no name from it", async b => {
  for (const who of [OWNER, MIRA, HELPER]) {
    let of: any; const h = await answered(b, await ask(b), [who], {run: async () => { of = await b.host.harness.behavior.callRpc("resolveThreadCaller", {threadId: "thr_other", askedBy: true}); }});
    assert.ok(open(h), h.check.stderr); assert.equal(of.chatKind, "group"); assert.equal(of.askedBy, undefined, String(who)); assert.deepEqual(h.people, []);
  }
});
inBench("a colleague may be asked in such a turn, and the later check of it names nobody", async b => {
  const other = 302; b.put(`chat:agent-name:${other}`, "other_bot"); let sent: any;
  await answered(b, await ask(b), [MIRA], {run: async () => { sent = await b.cli("thr_other", "send", "--chat", String(OTHER), "--text", "@other_bot проверь номер"); }});
  assert.equal(sent.exitCode, 0, sent.stderr);
  const [call] = b.rows("colleague:call:").map(row => row.value as any); assert.deepEqual([call.to, call.by], [[other], []]);
}, {agentBots: `${HELPER},302`});
inBench("only people with access may call the agent there: a colleague's answer is not lost", async b => {
  b.access(OTHER, {data: "internal", workingTools: true, who: "access"});
  const h = await answered(b, await ask(b), [HELPER]); assert.ok(open(h), h.check.stderr);
});
inBench("a schedule in the turn of such an answer: a new one is set by its author, an earlier one stays as it was, and it is never the owner's", async b => {
  const thread = "thr_other", schedule = (id: string, createdAt: number) => ({id, name: "Имя " + id, thread, enabled: true, createdByThreadId: thread, createdAt,
    execution: {mode: "agent", targetThreadId: thread}, trigger: {triggerType: "once", runAt: Date.now() + 3_600_000}}) as any;
  const bind = (id: string) => ({before: () => { b.schedules = [schedule("auto_old", 1), schedule("auto_new", Date.now())]; b.put(scheduleRequesterKey(BOT, thread, "auto_old"), MIRA); },
    also: ["bind-schedule", "--automation", id, "--here"]});
  const setBy = () => b.rows(scheduleRequesterKey(BOT, thread, "auto_new"))[0]?.value;
  assert.notEqual((await answered(b, await ask(b), [OWNER], bind("auto_new"))).other.exitCode, 0); assert.equal(setBy(), undefined);
  assert.notEqual((await answered(b, await ask(b), [MIRA], bind("auto_old"))).other.exitCode, 0);
  const r = (await answered(b, await ask(b), [MIRA], bind("auto_new"))).other;
  assert.equal(r.exitCode, 0, r.stderr); assert.equal(setBy(), MIRA);
});
inBench("asked where only people with access may write: an outsider's answer is refused aloud and the question stays open; one with access is heard", async b => {
  const id = await ask(b); b.access(OTHER, {who: "access", data: "internal", workingTools: true}); let refused: any, passed: any, heard = 0;
  b.agent = (_w, at) => at === "thr_other" ? (heard++, quiet) : at === "thr_group" ? [{after: 5000, run: async () => { const r = await b.cli("thr_group", "send", "--answer", id, "--text", "Номер 2.7"); if (refused) passed = r; else refused = r; }, tool}, ...quiet] : quiet;
  b.say(GUEST, "@bot номер 2.7", {}, GROUP); await b.pass(25_000);
  assert.equal(refused.exitCode, 1); assert.match(refused.stderr, /^not_admitted_there: /); assert.equal(heard, 0); assert.equal(b.rows(`send:ask:${BOT}:${id}`).length, 1);
  b.say(MIRA, "@bot номер 2.7", {}, GROUP); await b.pass(25_000); assert.equal(passed.exitCode, 0, passed.stderr); assert.equal(heard, 1);
});

const asPlatform = (b: Bridge, name: string) => b.host.harness.behavior.callRpc(name, {threadId: "thr_other"}, {experimental_caller: {kind: "plugin", pluginId: "personal-assistant"}} as any) as Promise<any>;
inBench("turnAnswer in a turn begun by an answer from another group: the question, who had it asked, and whether only the person asked speaks", async b => {
  const look = async (whom: string[], who: number, more: {passing?: () => void; joins?: number} = {}) => {
    let got: any, people: any; const id = await ask(b, ...whom);
    await answered(b, id, [who], {passing: more.passing, run: async () => {
      const turn = (b.threads.get("thr_other") as any).turn; if (more.joins) b.put(turnParticipantsKey("thr_other", turn), [more.joins]);
      got = await asPlatform(b, "turnAnswer"); people = await asPlatform(b, "turnPeople").catch(() => "отказ");
    }});
    assert.equal(got.ask, id); assert.equal(got.askedBy, OWNER); assert.equal(got.askedByAccess, true);
    // Installed platforms take named people for a turn of people, and an empty list for a turn of nobody: neither may be said here.
    assert.ok(people === null || people === "отказ", JSON.stringify(people));
    return got.onlyAnswer as boolean;
  };
  const both = () => { const turn = (b.threads.get("thr_group") as any).events.findLast((e: any) => e.scope?.turnId).scope.turnId; b.put(turnParticipantsKey("thr_group", turn), [MIRA, HELPER]); };
  const mira = ["--whom", "Мира"];
  assert.equal(await look(mira, MIRA), true);
  assert.equal(await look(mira, HELPER), false, "somebody else answered"); assert.equal(await look(mira, MIRA, {passing: both}), false, "not only the person asked");
  assert.equal(await look(mira, MIRA, {joins: GUEST}), false, "somebody joined"); assert.equal(await look([], MIRA), false, "nobody was named");
});
