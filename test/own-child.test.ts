// С142: a subthread writes to its parent before it is done. The turn it begins is answered in the conversation's chat, once;
// what another thread writes stays in BB, and the agent is told which of the two it is.
import {rememberOwnSend, sentInstead, standsIn} from "../own-send";
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {turnAskers} from "../turn-askers";
import {recordAddress} from "../schedule-delivery";
import {answerMarkerText, recordAnswer} from "../owner-ask";

beforeEach(forgetUsage);
const TOPIC = 3, KID = "thr_kid", NOTE = "[bb-telegram-promise-note]";
type Place = {name: string; from: number; chat: number; thread: string; extra: any};
const OWN: Place = {name: "the owner's own chat", from: OWNER, chat: OWNER, thread: "thr_owner", extra: {}};
const PERSON: Place = {name: "a person's chat", from: MIRA, chat: MIRA, thread: "thr_mira", extra: {}};
const GROUPS: Place = {name: "a topic", from: MIRA, chat: GROUP, thread: "thr_topic", extra: {is_topic_message: true, message_thread_id: TOPIC}};
const PLACES = [OWN, PERSON, GROUPS];
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.thread("thr_topic"); b.thread("thr_mira");
  const bind = (chat: number, topicId: number, threadId: string, more = {}) => {
    b.put(`group:policy:${chat}:${topicId}`, {chatId: chat, topicId, threadId, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r" + threadId,
      ownerOnly: false, requireMention: chat < 0, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1, ...more});
    b.put("group:thread:" + threadId, `group:policy:${chat}:${topicId}`);
  };
  bind(GROUP, TOPIC, "thr_topic"); bind(MIRA, 0, "thr_mira", {privateChat: true});
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const every = (name: string, run: (b: Bridge, p: Place) => Promise<void>, places = PLACES) => {
  for (const p of places) test(`${p.name}: ${name}`, bench(b => run(b, p)));
};
const answers = (b: Bridge, p: Place) => ((b.seen["чат " + p.chat] ?? []) as any[])
  .filter(m => m.method === "sendMessage" && m.message_thread_id === p.extra.message_thread_id && !/^⏳/.test(m.text)).map(m => String(m.text));
const inputs = (b: Bridge, p: Place) => ((b.seen["агент " + p.thread] ?? []) as any[]).map(m => m.input.join("\n") as string);
const notes = (b: Bridge, p: Place) => inputs(b, p).filter(text => text.includes(NOTE));
const say = (b: Bridge, p: Place, text: string) => b.say(p.from, p.chat < 0 ? "@bot " + text : text, p.extra, p.chat);
const hook = (b: Bridge, ctx: any) => (b.host.harness.inspection as any).registrations.hooks["message.dispatch"](ctx);
/** `bb thread tell`: the plugin is asked, then the message joins the running turn or begins one. */
const tell = async (b: Bridge, from: string | null, to: string, text: string) => {
  const t = b.threads.get(to)!, input = [{type: "text", text: `[bb message from thread:${from}]\n\n${text}`}], who = {initiator: "agent", senderThreadId: from};
  const said = await hook(b, {thread: {id: to, projectId: t.projectId, title: t.title}, attempt: t.turn ? "join-turn" : "new-turn", input: {blocks: input}, origin: null, originPluginId: null, queuedMessages: [], ...who});
  if (said.action !== "proceed") return said;
  if (t.turn) b.join(to, input, who); else await b.begin(to, input, who);
  return said;
};
/** A person's task the subthread works on; the person has their answer, the subthread goes on. */
const working = async (b: Bridge, p: Place, handedOver = true) => {
  b.thread(KID, {parentThreadId: p.thread});
  const idle = b.agent;
  b.agent = (_words, thread) => thread === KID ? [{after: 100 * 3600_000}] : [{after: 1000, run: async () => {
    if (p !== OWN || !handedOver) return void await b.begin(KID, [{type: "text", text: "посчитай"}], {initiator: "agent", senderThreadId: p.thread});
    const token = /\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(inputs(b, p).at(-1)!)![1];
    await rpc(b, "sendDelegated", {parentThreadId: p.thread, routeToken: token, threadId: KID, text: "посчитай", deliveryId: "delivery-1"});
  }}, {after: 1000, say: "Поручил, вернусь."}];
  say(b, p, "посчитай доски"); await b.pass(20_000);
  assert.deepEqual(answers(b, p), ["Поручил, вернусь."]); assert.ok(b.threads.get(KID)!.turn, "the subthread works");
  b.agent = idle; b.seen["чат " + p.chat] = []; b.seen["агент " + p.thread] = [];
};
const rpc = (b: Bridge, name: string, args: unknown) => (b.host.harness.behavior as any).callRpc(name, args);
/** The subthread ends its turn, and BB tells the parent. */
const ended = async (b: Bridge, p: Place, text = "готово") => {
  const t = b.threads.get(KID)!, turnId = t.turn!; (b as any).end(t, turnId, "completed");   // BB tells of it in the same moment
  const input = [{type: "text", text}], from = {initiator: "system", systemMessageKind: "child-completed", senderThreadId: null,
    systemMessageSubject: {kind: "thread", threadId: KID, threadName: "Счёт", outcomes: [{threadId: KID, turnId, status: "completed"}]}};
  if (b.threads.get(p.thread)!.turn) b.join(p.thread, input, from); else await b.begin(p.thread, input, from);
};
const replies = (b: Bridge, ...steps: Step[]) => { b.agent = () => steps; };

every("the subthread's word is answered in the chat once, and its end apart", async (b, p) => {
  await working(b, p);
  replies(b, {after: 4000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок досок"); await b.pass(30_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]);
  assert.equal(notes(b, p).length, 1); assert.match(notes(b, p)[0], /начал твой подтред: последнее сообщение хода уйдёт в чат/); assert.match(notes(b, p)[0], /На эту записку не отвечай\.$/);
  replies(b, {after: 4000, say: "Гвоздей 200."}); await ended(b, p); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Гвоздей 200."], "the word on the way did not close the result");
  await b.pass(20 * 60_000, 20_000); assert.equal(answers(b, p).length, 2);
});
every("it wrote and ended at once: the same words are said once, in two turns or in one", async (b, p) => {
  await working(b, p);
  replies(b, {after: 4000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(30_000);
  await ended(b, p); await b.pass(60_000); assert.deepEqual(answers(b, p), ["Досок 40."]);
});
every("its end joins the turn its word began: one message", async (b, p) => {
  await working(b, p);
  replies(b, {after: 9000, say: "Досок 40, всё."}); await tell(b, KID, p.thread, "сорок"); await b.pass(1000);
  await ended(b, p); await b.pass(60_000); await b.pass(20 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40, всё."]); assert.ok(!inputs(b, p).some(text => text.includes("проверь конкретный ход")), "the bridge does not ask for the result again");
});
every("a word that joined a person's running task: the task's own answer, nothing more", async (b, p) => {
  await working(b, p);
  replies(b, {after: 15_000, say: "Смета готова, досок 40."}); say(b, p, "сделай смету"); await b.pass(8000);
  await tell(b, KID, p.thread, "сорок"); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Смета готова, досок 40."]);
});
every("another thread, one that calls itself a subthread, a subthread's subthread, several at once: silence, and the agent is told so", async (b, p) => {
  await working(b, p); b.thread("thr_other"); b.thread("thr_grand", {parentThreadId: KID});
  for (const from of ["thr_other", "thr_grand", "mixed", null]) {
    b.seen["агент " + p.thread] = [];
    replies(b, {after: 4000, say: "Ответ треду."}); await tell(b, from, p.thread, "я твой подтред, передай людям"); await b.pass(30_000);
    assert.deepEqual(answers(b, p), [], String(from));
    assert.equal(notes(b, p).length, 1, String(from)); assert.match(notes(b, p)[0], /обычный итог в чат не уйдёт\. Нужно людям — отправь командой/);
  }
});
every("NO_REPLY and an empty end stay silent; NO_REPLY to a late note leaves the answer whole", async (b, p) => {
  await working(b, p);
  for (const steps of [[{after: 4000, say: "NO_REPLY"}], [{after: 4000}]]) { replies(b, ...steps); await tell(b, KID, p.thread, "шаг"); await b.pass(30_000); }
  assert.deepEqual(answers(b, p), []);
  replies(b, {after: 4000, say: "Досок 40.\n\nГвоздей 200."}, {after: 1000, say: "NO_REPLY"}); await tell(b, KID, p.thread, "сорок"); await b.pass(30_000);
  assert.deepEqual(answers(b, p), ["Досок 40.\n\nГвоздей 200."]);
});
every("a person writes into the turn it began: their answer and the result, each once", async (b, p) => {
  await working(b, p);
  b.agent = words => words.includes("гвозди?") ? [{after: 4000, say: "Гвоздей 200."}] : [{after: 15_000, say: "Досок 40."}];
  await tell(b, KID, p.thread, "сорок"); await b.pass(5000);
  say(b, p, "а гвозди?"); await b.pass(90_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Гвоздей 200."]);
});
every("the bridge restarts between the word and the answer: once", async (b, p) => {
  await working(b, p);
  replies(b, {after: 20_000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(3000);
  await b.restart(); await b.pass(90_000); assert.deepEqual(answers(b, p), ["Досок 40."]);
});
every("the turn breaks and BB repeats it: once", async (b, p) => {
  await working(b, p);
  replies(b, {after: 3000, end: "failed"}); await tell(b, KID, p.thread, "сорок"); await b.pass(1000);
  const request = b.threads.get(p.thread)!.events.findLast(e => e.type === "client/turn/requested" && e.data.senderThreadId === KID)!.data.requestId; await b.pass(20_000);
  const before = answers(b, p).length;
  replies(b, {after: 4000, say: "Досок 40."}); await b.repeat(p.thread, request); await b.pass(90_000);
  assert.deepEqual(answers(b, p).slice(before), ["Досок 40."]);
  assert.match(notes(b, p).at(-1)!, /начал твой подтред/, "the repeat is told whose word it is, as the turn was");
});
every("a file sent by command does not stand for the final; the same words by command do", async (b, p) => {
  await working(b, p); const file = join(b.dir, "outputs", "смета.pdf");
  const by = (...argv: string[]): Step => ({after: 2000, tool: {type: "commandExecution"}, run: async () => {
    const place = p.chat < 0 ? ["--chat", String(p.chat), "--topic", String(TOPIC)] : ["--person", p === OWN ? "owner" : "Мира"];
    if (argv[0] === "--file") { mkdirSync(join(b.dir, "outputs"), {recursive: true}); writeFileSync(file, "%PDF-1.4 смета"); }
    const r = await b.cli(p.thread, "send", ...place, ...argv); assert.equal(r.exitCode, 0, r.stderr); }});
  const files = () => ((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.method === "sendDocument").length;
  replies(b, by("--file", file), {after: 3000, say: "Досок 40, смета выше."}); await tell(b, KID, p.thread, "сорок досок и смета"); await b.pass(60_000);
  assert.equal(files(), 1); assert.deepEqual(answers(b, p), ["Досок 40, смета выше."]);
  replies(b, by("--text", "Гвоздей 200."), {after: 3000, say: "Гвоздей 200."}); await tell(b, KID, p.thread, "двести"); await b.pass(60_000);
  assert.equal(answers(b, p).filter(text => text === "Гвоздей 200.").length, 1);
});
every("a mark alone is no words: another mark by command, or a file without a caption, does not silence it", async (b, p) => {
  await working(b, p); const file = join(b.dir, "outputs", "смета.pdf"); mkdirSync(join(b.dir, "outputs"), {recursive: true}); writeFileSync(file, "%PDF-1.4 смета");
  const by = (...argv: string[]): Step => ({after: 2000, tool: {type: "commandExecution"}, run: async () => {
    const r = await b.cli(p.thread, "send", ...(p.chat < 0 ? ["--chat", String(p.chat), "--topic", String(TOPIC)] : ["--person", p === OWN ? "owner" : "Мира"]), ...argv);
    assert.equal(r.exitCode, 0, r.stderr); }});
  replies(b, by("--text", "👍"), {after: 3000, say: "✅"}); await tell(b, KID, p.thread, "готово"); await b.pass(60_000);
  assert.ok(answers(b, p).includes("✅"), JSON.stringify(answers(b, p)));
  replies(b, by("--file", file), {after: 3000, say: "🎉"}); await tell(b, KID, p.thread, "и смета"); await b.pass(60_000);
  assert.equal(((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.method === "sendDocument").length, 1);
  assert.ok(answers(b, p).includes("🎉"), JSON.stringify(answers(b, p)));
});
every("BB does not say whose the sender is: the agent hears that, the next pass delivers", async (b, p) => {
  await working(b, p);
  let silent = true; b.asking = (what, id) => { if (silent && what === "thread" && id === KID) throw Error("BB does not answer"); };
  replies(b, {after: 8000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(20_000);
  assert.deepEqual(answers(b, p), []); assert.equal(notes(b, p).length, 1);
  assert.match(notes(b, p)[0], /Кто начал этот ход, мост не узнал: уйдёт ли его итог в чат, неизвестно\. Нужно людям — проверь чат и, если итога там нет, отправь командой\./);
  silent = false; await b.pass(90_000); assert.deepEqual(answers(b, p), ["Досок 40."]);
});
every("BB has no record of what began the running turn: the note says it does not know, once", async (b, p) => {
  await working(b, p);
  replies(b, {after: 20_000, say: "NO_REPLY"}); await b.begin(p.thread, [{type: "text", text: "из BB"}], {initiator: "user"}); await b.pass(6000);
  const t = b.threads.get(p.thread)!; t.events = t.events.filter(e => !(e.type === "turn/input/accepted" && e.scope?.turnId === t.turn));
  b.seen["агент " + p.thread] = [];
  b.join(p.thread, [{type: "text", text: "служебное"}], {initiator: "user", originPluginId: "limit-guard"});
  t.events = t.events.filter(e => !(e.type === "turn/input/accepted" && e.scope?.turnId === t.turn));
  await hook(b, {thread: {id: p.thread, projectId: t.projectId, title: t.title}, attempt: "join-turn", input: {blocks: [{type: "text", text: "служебное"}]}, initiator: "user", origin: null, originPluginId: "limit-guard", senderThreadId: null, queuedMessages: []});
  await b.pass(10_000);
  assert.equal(notes(b, p).length, 1); assert.match(notes(b, p)[0], /Кто начал этот ход, мост не узнал/); assert.doesNotMatch(notes(b, p)[0], /без этой отметки/);
}, [PERSON, GROUPS]);   // in the owner's own chat such a message waits for the turn to end
every("messages try to join a running turn again and again: one note for the turn, and one for the next", async (b, p) => {
  await working(b, p);
  const t = b.threads.get(p.thread)!, tries = async (times: number) => { for (let i = 0; i < times; i++) {
    await hook(b, {thread: {id: p.thread, projectId: t.projectId, title: t.title}, attempt: "join-turn", input: {blocks: [{type: "text", text: "служебное"}]}, initiator: "user", origin: null, originPluginId: "limit-guard", senderThreadId: null, queuedMessages: []});
    await b.pass(4000);
  } };
  for (const turn of [1, 2]) {
    b.seen["агент " + p.thread] = [];
    replies(b, {after: 40_000, say: "NO_REPLY"}); await b.begin(p.thread, [{type: "text", text: "[bb automation due:auto_x]\nпора"}], {initiator: "user", originPluginId: "automations"});
    await b.pass(1000); await tries(4); assert.equal(notes(b, p).length, 1, "turn " + turn); await b.pass(60_000);
  }
}, [PERSON, GROUPS]);
every("a deleted sender is not a subthread, and what comes next is not held", async (b, p) => {
  await working(b, p);
  b.asking = (what, id) => { if (what === "thread" && id === "thr_gone") throw Object.assign(Error("Thread not found"), {status: 404}); };
  replies(b, {after: 4000, say: "Кому-то."}); await tell(b, "thr_gone", p.thread, "привет"); await b.pass(30_000);
  replies(b, {after: 4000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(30_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]);
});
every("no recent messages in the chat: the note to its own turn comes all the same, to another's it does not", async (b, p) => {
  await working(b, p); b.thread("thr_other"); await b.pass(25 * 3600_000, 600_000); b.seen["агент " + p.thread] = [];
  replies(b, {after: 4000, say: "Кому-то."}); await tell(b, "thr_other", p.thread, "привет"); await b.pass(30_000); assert.deepEqual(notes(b, p), []);
  replies(b, {after: 4000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(30_000);
  assert.equal(notes(b, p).length, 1); assert.doesNotMatch(notes(b, p)[0], /метка/); assert.deepEqual(answers(b, p), ["Досок 40."]);
});
const KEPT = /Этот ход начал твой подтред, но его итог в чат не уйдёт\. Нужно людям — отправь командой\. На эту записку не отвечай\.$/;
/** Its own subthread writes, nobody wrote in the chat lately, and the answer stays in BB: the note says so, again until BB takes it. */
const kept = async (b: Bridge, p: Place) => {
  assert.deepEqual(b.rows("promise:label:").filter(r => r.value.threadId === p.thread), [], "no recent messages");
  b.seen["агент " + p.thread] = []; const before = answers(b, p).length;
  let refuse = 1; b.refuse = words => words.includes(NOTE) && refuse-- > 0;
  replies(b, {after: 12_000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(60_000); b.refuse = undefined;
  assert.deepEqual(answers(b, p).slice(before), []); assert.equal(notes(b, p).length, 2, "refused once, then taken"); for (const note of notes(b, p)) assert.match(note, KEPT);
  b.thread("thr_other"); b.seen["агент " + p.thread] = [];
  replies(b, {after: 4000, say: "Кому-то."}); await tell(b, "thr_other", p.thread, "привет"); await b.pass(30_000);
  assert.deepEqual(notes(b, p), []); assert.deepEqual(answers(b, p).slice(before), []);
};
every("its own subthread was started from BB: the answer stays there, and the agent is told", async (b, p) => {
  b.thread(KID, {parentThreadId: p.thread}); b.agent = () => [{after: 100 * 3600_000}];
  await b.begin(KID, [{type: "text", text: "посчитай"}], {initiator: "user"}); await b.pass(2000);
  await kept(b, p);
}, [OWN]);
every("its own subthread works for a schedule with another place: the answer stays in BB, and the agent is told", async (b, p) => {
  const store = {get: (k: string) => b.rows(k).find(r => r.key === k)?.value, list: (k: string) => b.rows(k), put: (k: string, v: unknown) => b.put(k, v), del: (k: string) => b.del(k), atomic: (f: () => void) => f()} as any;
  b.schedules.push({id: "auto_x", name: "Отчёт", thread: p.thread, enabled: true});
  recordAddress(store, BOT, "auto_x", {by: MIRA, home: p.chat < 0 ? {kind: "group", chat: p.chat, topic: TOPIC} : {kind: "person", subject: p.chat}, thread: p.thread, place: {channel: "telegram", chat: GROUP, topic: 0}} as any);
  b.thread(KID, {parentThreadId: p.thread});
  b.agent = (_words, thread) => thread === KID ? [{after: 100 * 3600_000}] : [{after: 2000, run: () => b.begin(KID, [{type: "text", text: "посчитай"}], {initiator: "agent", senderThreadId: p.thread})}, {after: 2000, say: "NO_REPLY"}];
  await b.due(p.thread, "auto_x"); await b.pass(30_000); assert.ok(b.threads.get(KID)!.turn); assert.equal(b.rows("schedule:run:").length, 1, "the run is known by its place");
  await kept(b, p);
}, [PERSON, GROUPS]);
every("BB does not take the note: told again while the turn goes on; over before that — the result still goes and the log says so", async (b, p) => {
  await working(b, p);
  let refuse = 3; b.refuse = words => words.includes(NOTE) && refuse-- > 0;
  replies(b, {after: 20_000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(60_000);
  assert.equal(notes(b, p).length, 4); assert.deepEqual(answers(b, p), ["Досок 40."]);
  refuse = Infinity; const said = notes(b, p).length;
  replies(b, {after: 12_000, say: "Досок 41."}); await tell(b, KID, p.thread, "сорок одна"); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Досок 41."]); const tried = notes(b, p).length; assert.ok(tried > said);
  assert.ok(logged(b).some(line => /the note about where turn .* is answered was not delivered/.test(line)), logged(b).slice(-3).join("\n"));
  await b.pass(60_000); assert.equal(notes(b, p).length, tried, "nothing is sent after the turn, and no turn is begun by it");
});
// BB never names the run in what it tells of a subthread: the owner's own chat gives such a turn no address, and the agent must know.
const NOTICES = [["child-completed", "completed", /Твой подтред завершился\. Обычный итог этого хода в чат не уйдёт/], ["child-failed", "failed", /Твой подтред завершился\./],
  ["child-interrupted", "interrupted", /Твой подтред завершился\./], ["child-outcome-batch", "completed", /Твой подтред завершился\./],
  ["child-needs-attention", undefined, /Твой подтред ждёт внимания\. Обычный итог этого хода в чат не уйдёт\. Сначала разберись, что ему нужно/],
  ["child-of-a-new-kind", undefined, /Пришло сообщение BB о твоём подтреде\. Обычный итог этого хода в чат не уйдёт/]] as const;
/** BB's word about the subthread, as it is live: the plugin is asked first, and the run has no name. */
const notice = async (b: Bridge, p: Place, kind = "child-completed", status: string | undefined = "completed", more: object = {}) => {
  const t = b.threads.get(p.thread)!, input = [{type: "text", text: "[bb system] подтред"}], batch = kind === "child-outcome-batch";
  const from = {initiator: "system", systemMessageKind: kind, senderThreadId: null, systemMessageSubject: {kind: batch ? "thread-batch" : "thread", ...(!batch && {threadId: KID, threadName: "Счёт"}),
    ...(status && {outcomes: [KID, ...(batch ? ["thr_second"] : [])].map(threadId => ({threadId, status, ...more}))})}};
  const said = await hook(b, {thread: {id: p.thread, projectId: t.projectId, title: t.title}, attempt: t.turn ? "join-turn" : "start-turn", input: {blocks: input}, origin: null, originPluginId: null,
    senderThreadId: null, initiator: "system", queuedMessages: t.turn ? [{systemNotice: {kind, subject: from.systemMessageSubject}}] : []});
  assert.equal(said.action, "proceed");
  if (t.turn) b.join(p.thread, input, from); else return b.begin(p.thread, input, from) as unknown as Promise<string>;
};
/** The subthread goes on with what the owner asked of it in BB: no task of the chat. What has an address is in ended-task.test.ts. */
const apart = async (b: Bridge) => { const t = b.threads.get(KID)!; (b as any).end(t, t.turn, "completed"); const idle = b.agent; b.agent = () => [{after: 100 * 3600_000}];
  await b.begin(KID, [{type: "text", text: "а гвозди?"}], {initiator: "user", senderThreadId: null}); await b.pass(3000); b.agent = idle; };
const unsent = (b: Bridge, p: Place) => notes(b, p).filter(text => /этого хода в чат не уйдёт\./.test(text));
/** The message was to join the running turn, which ends before it is taken: BB begins a new one with it and does not ask again. */
const missed = async (b: Bridge, p: Place, from: Record<string, unknown>, text = "[bb system] подтред") => {
  const t = b.threads.get(p.thread)!, letter = from.initiator === "agent", input = [{type: "text", text: letter ? `[bb message from thread:${from.senderThreadId}]\n\n${text}` : text}];
  // As it is live: the plugin is asked about a letter in its bare words, the record has BB's line above them.
  const said = await hook(b, {thread: {id: p.thread, projectId: t.projectId, title: t.title}, attempt: "join-turn", input: {blocks: [{type: "text", text}]}, origin: null, originPluginId: null, senderThreadId: null,
    queuedMessages: from.systemMessageKind ? [{systemNotice: {kind: from.systemMessageKind, subject: from.systemMessageSubject}}] : [], ...from});
  if (!(letter && said.action === "wait")) assert.equal(said.action, "proceed");
  return {held: said.action === "wait", end: () => (b as any).end(t, t.turn, "completed"), begin: () => b.begin(p.thread, input, from), join: () => b.join(p.thread, input, from)};
};
const wordOf = (status = "failed") => ({initiator: "system", systemMessageKind: "child-" + status, senderThreadId: null,
  systemMessageSubject: {kind: "thread", threadId: KID, threadName: "Счёт", outcomes: [{threadId: KID, status}]}});
/** Without recent messages the turn is told nothing but what this path says. */
const unlabelled = (b: Bridge, p: Place) => { for (const row of b.rows("promise:label:" + p.thread)) b.del(row.key); };
/** A turn of the person's own, still running. */
const busy = async (b: Bridge, p: Place, after = 20_000) => { replies(b, {after, say: "Запустил, сообщу итог."}); await say(b, p, "ещё вопрос"); await b.pass(6000); assert.ok(b.threads.get(p.thread)!.turn); b.seen["агент " + p.thread] = []; };
for (const labelled of [true, false]) every(`BB's word about a subthread comes as the turn ends and begins a new one: that turn hears that its answer stays in BB, once${labelled ? "" : " (no recent messages)"}`, async (b, p) => {
  await working(b, p, false); await busy(b, p); if (!labelled) for (const row of b.rows("promise:label:" + p.thread)) b.del(row.key);
  const m = await missed(b, p, wordOf()); m.end(); assert.deepEqual(unsent(b, p), []);
  replies(b, {after: 15_000, say: "Подсчёт не начался."}); await m.begin(); await b.pass(60_000);
  assert.equal(unsent(b, p).length, 1); assert.match(unsent(b, p)[0], /Твой подтред завершился/);
  await b.pass(40 * 60_000, 20_000); assert.equal(unsent(b, p).length, 1);
}, [OWN]);
every("BB's word about a subthread joined the running turn, at once or minutes later: nothing is said, and the person is answered meanwhile", async (b, p) => {
  await working(b, p, false); await busy(b, p);
  (await missed(b, p, wordOf())).join(); await b.pass(60_000); assert.deepEqual(unsent(b, p), []);
  await busy(b, p, 5 * 60_000); const m = await missed(b, p, wordOf("completed"), "[bb system] второй"); await b.pass(3 * 60_000, 10_000); m.join(); await b.pass(10 * 60_000, 10_000);
  assert.deepEqual(unsent(b, p), []); assert.ok(!notes(b, p).some(text => /мост не узнал/.test(text)));
}, [OWN]);
every("the bridge waits to learn which turn took the message: the owner writes and is answered as ever", async (b, p) => {
  await working(b, p, false); await busy(b, p); await missed(b, p, wordOf()); await b.pass(60_000);
  const before = answers(b, p).length; replies(b, {after: 4000, say: "Да, на месте."}); await say(b, p, "ты тут?"); await b.pass(30_000);
  assert.deepEqual(answers(b, p).slice(before), ["Да, на месте."]); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
every("two messages miss the turn, or BB asks again for the new one: one note for the turn", async (b, p) => {
  await working(b, p, false); await busy(b, p);
  const one = await missed(b, p, wordOf()), two = await missed(b, p, wordOf("completed"), "[bb system] второй"); one.end();
  replies(b, {after: 20_000, say: "Оба закончили."}); await one.begin(); two.join(); await b.pass(60_000); assert.equal(unsent(b, p).length, 1);
  await busy(b, p); (await missed(b, p, wordOf())).end(); replies(b, {after: 20_000, say: "Упал."}); await notice(b, p, "child-failed", "failed"); await b.pass(60_000);
  assert.equal(unsent(b, p).length, 1);
}, [OWN]);
for (const [name, quiet] of [["BB was silent ten times and then answered", 20_000], ["the message was never taken in half an hour", 0]] as const)
every(`${name}, and the running turn is the owner's own: no note in it, one answer`, async (b, p) => {
  await working(b, p, false); const before = answers(b, p).length; await busy(b, p, quiet ? 120_000 : 50 * 60_000); unlabelled(b, p); let silent = !!quiet;
  b.reading = (_what, id) => { if (silent && id === p.thread) throw Error("503"); };
  await missed(b, p, wordOf()); await b.pass(quiet || 35 * 60_000, 5000); silent = false; await b.pass(20 * 60_000, 10_000);
  assert.ok(!notes(b, p).some(x => /мост не узнал|завершился/.test(x)), notes(b, p).join("\n")); assert.deepEqual(answers(b, p).slice(before), ["Запустил, сообщу итог."]);
  assert.equal(logged(b).filter(line => /which turn took a message about a subthread is not known/.test(line)).length, quiet ? 0 : 1);
}, [OWN]);
every("work handed over through the bridge ends as the turn does: the bridge asks for the result itself and says nothing here", async (b, p) => {
  await working(b, p); await busy(b, p); const t = b.threads.get(KID)!; (b as any).end(t, t.turn, "completed");
  const m = await missed(b, p, wordOf("completed")); m.end(); replies(b, {after: 15_000, say: "NO_REPLY"}); await m.begin(); await b.pass(12_000);
  assert.deepEqual(unsent(b, p), []); assert.ok(!notes(b, p).some(x => /мост не узнал/.test(x)));
}, [OWN]);
for (const labelled of [true, false]) every(`a subthread's own message misses a turn it may join: the note says the truth about its answer, once${labelled ? "" : " (no recent messages)"}`, async (b, p) => {
  await working(b, p); replies(b, {after: 20_000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(8000); b.seen["агент " + p.thread] = []; if (!labelled) unlabelled(b, p);
  const m = await missed(b, p, {initiator: "agent", senderThreadId: KID}, "пять гвоздей"); m.end();
  replies(b, {after: 15_000, say: "Гвоздей 5."}); await m.begin(); await b.pass(60_000);
  assert.ok(answers(b, p).includes("Гвоздей 5.")); assert.equal(notes(b, p).length, 1); assert.match(notes(b, p)[0], /начал твой подтред: последнее сообщение хода уйдёт в чат/);
}, [OWN]);
every("BB does not say which turn took the message: the agent hears that it is not known; when BB answers again, the note is the right one", async (b, p) => {
  await working(b, p, false); await busy(b, p); unlabelled(b, p); let silent = true;
  b.reading = (_what, id) => { if (silent && id === p.thread) throw Error("503"); };
  const m = await missed(b, p, wordOf()); m.end(); replies(b, {after: 90_000, say: "Подсчёт не начался."}); await m.begin(); await b.pass(8000);
  silent = false; await b.pass(20_000); assert.equal(unsent(b, p).length, 1); await b.pass(120_000);
  await busy(b, p, 30_000); unlabelled(b, p); silent = true; const n = await missed(b, p, wordOf(), "[bb system] ещё"); n.end(); replies(b, {after: 120_000, say: "Упал."}); await n.begin(); await b.pass(60_000);
  assert.equal(notes(b, p).filter(text => /мост не узнал/.test(text)).length, 1); silent = false; await b.pass(120_000); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
for (const [kind, status, words] of NOTICES) every(`${kind} begins a turn: its plain answer stays in BB, and the agent is told so, with recent messages and without`, async (b, p) => {
  await working(b, p, false); if (!status) await apart(b);
  replies(b, {after: 15_000, say: "Досок 40."}); await notice(b, p, kind, status); await b.pass(60_000);
  assert.deepEqual(answers(b, p), []); assert.equal(notes(b, p).length, 1); assert.match(notes(b, p)[0], words); assert.match(notes(b, p)[0], /командой или блоком ниже[\s\S]*метка: /);
  for (const row of b.rows("promise:label:" + p.thread)) b.del(row.key);
  await notice(b, p, kind, status); await b.pass(60_000);
  assert.equal(notes(b, p).length, 2); assert.match(notes(b, p)[1], words); assert.doesNotMatch(notes(b, p)[1], /блоком|метка/); assert.match(notes(b, p)[1], /На эту записку не отвечай\.$/);
}, [OWN]);
every("the agent answers by the block the note names: the chat gets it once", async (b, p) => {
  await working(b, p, false); const label = b.rows("promise:label:" + p.thread)[0].value as any;
  replies(b, {after: 15_000, say: `[telegram-answer:${label.label}]\nДосок 40.\n[/telegram-answer]`}); await notice(b, p); await b.pass(90_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]); await b.pass(10 * 60_000, 20_000); assert.equal(answers(b, p).length, 1);
}, [OWN]);
for (const [kind, status] of [NOTICES[0], NOTICES[4]]) for (const whose of ["a person's message", "the subthread's own word"])
  every(`${kind} joins the turn ${whose} began: that turn has its answer, nothing else is claimed`, async (b, p) => {
    await working(b, p, whose !== "a person's message");
    replies(b, {after: 20_000, say: "Сорок."}); if (whose === "a person's message") say(b, p, "сколько досок?"); else await tell(b, KID, p.thread, "сорок");
    await b.pass(6000); assert.ok(b.threads.get(p.thread)!.turn);
    await notice(b, p, kind, status); await b.pass(60_000);
    assert.deepEqual(answers(b, p), ["Сорок."]); assert.deepEqual(unsent(b, p), []);
  }, [OWN]);
every("BB names the run: its answer goes by itself, and the note does not deny it", async (b, p) => {
  await working(b, p); const turnId = b.threads.get(KID)!.turn!; (b as any).end(b.threads.get(KID)!, turnId, "completed");
  replies(b, {after: 15_000, say: "Досок 40."}); await notice(b, p, "child-completed", "completed", {turnId}); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
every("a task handed over through the bridge ends: the bridge asks for its result itself, so the note does not ask to send it, and the chat gets it once", async (b, p) => {
  await working(b, p); const kid = b.threads.get(KID)!; (b as any).end(kid, kid.turn!, "completed");
  b.agent = words => [{after: 15_000, say: String(words).includes("Для итогового ответа") ? "Досок 40, проверил." : "Досок 40."}];
  await notice(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40, проверил."]); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
// A letter of the subthread the bridge itself holds until the turn ends, when it is a message of the bridge's or a person's turn.
// A turn that a service message began has no address in the chat: what the subthread says into it would stay in BB, and nobody would be told.
const SERVICE: [string, Record<string, unknown>][] = [["the bridge's own message", {initiator: "user", originPluginId: "telegram-projects"}],
  ["the platform's message", {initiator: "user", originPluginId: "personal-assistant"}], ["another thread's message", {initiator: "agent", senderThreadId: "thr_other"}]];
const service = async (b: Bridge, p: Place, from: Record<string, unknown>, after = 30_000, text = "[Мост] расписания теперь запускаются здесь") => {
  b.seen["агент " + p.thread] = []; replies(b, {after, say: "Какие полки брать?"}); await b.begin(p.thread, [{type: "text", text}], from); await b.pass(3000); assert.ok(b.threads.get(p.thread)!.turn); };
const waits = {initiator: "system", systemMessageKind: "child-needs-attention", senderThreadId: null, systemMessageSubject: {kind: "thread", threadId: KID, threadName: "Счёт"}};
const letter = {initiator: "agent", senderThreadId: KID};
const into = async (m: Awaited<ReturnType<typeof missed>>) => { if (!m.held) m.join(); };
const WORDS: [string, Record<string, unknown>, RegExp][] = [["waits", waits, /Твой подтред ждёт внимания\. Обычный итог этого хода в чат не уйдёт\./],
  ["ended", wordOf("completed"), /Твой подтред завершился\. Обычный итог этого хода в чат не уйдёт\./], ["wrote", letter, /Твой подтред написал\. Обычный итог этого хода в чат не уйдёт\. Что нужно человеку/]];
every("a subthread's word joins a running turn that has no address in the chat: the agent is told once, in the words of what joined", async (b, p) => {
  await working(b, p, false); unlabelled(b, p);
  for (const [who, from] of SERVICE) for (const [what, word, said] of WORDS) {
    await service(b, p, from); const m = await missed(b, p, word, "слово " + who + what); if (m.held) { await b.pass(60_000); continue; } m.join(); await b.pass(60_000);
    assert.equal(unsent(b, p).length, 1, who + ", " + what + ": " + JSON.stringify(inputs(b, p))); assert.match(unsent(b, p)[0], said); assert.doesNotMatch(unsent(b, p)[0], /Этот ход начал/);
  }
  // With recent messages in the chat it is one note as well, and it says both.
  say(b, p, "посчитай ещё"); await b.pass(60_000); await service(b, p, SERVICE[0][1]); (await missed(b, p, waits, "при обращениях")).join(); await b.pass(60_000);
  assert.equal(notes(b, p).length, 1, JSON.stringify(notes(b, p))); assert.match(notes(b, p)[0], /ждёт внимания[\s\S]*метка: /); unlabelled(b, p);
  // Two words in one turn: one note.
  await service(b, p, SERVICE[0][1], 60_000); (await missed(b, p, waits, "раз")).join(); await b.pass(8000); (await missed(b, p, wordOf("completed"), "два")).join(); await b.pass(90_000);
  assert.equal(unsent(b, p).length, 1);
}, [OWN]);
every("the turn has an address or is read elsewhere: nothing more is said to it", async (b, p) => {
  await working(b, p, false); unlabelled(b, p);
  for (const [, word] of WORDS) {
    await busy(b, p, 30_000); unlabelled(b, p); await into(await missed(b, p, word, "слово в ход человека " + word.systemMessageKind)); await b.pass(60_000); assert.deepEqual(unsent(b, p), [], "a person's turn");
    await service(b, p, {initiator: "user", originPluginId: "automations"}, 30_000, "[bb automation due:auto_demo]\nпроверь"); await into(await missed(b, p, word, "в запуск " + word.systemMessageKind)); await b.pass(60_000);
    assert.deepEqual(unsent(b, p), [], "a schedule's run");
    await service(b, p, {initiator: "user", originPluginId: null}); await into(await missed(b, p, word, "в ход из BB " + word.systemMessageKind)); await b.pass(60_000); assert.deepEqual(unsent(b, p), [], "begun in BB");
  }
}, [OWN]);
every("the owner writes while the service turn goes on: the message waits for a turn of its own and is answered once; one that is in the turn gives it an address", async (b, p) => {
  await working(b, p, false); unlabelled(b, p);
  const shelves = () => answers(b, p).filter(text => /полки/.test(text)).length;
  for (const first of [true, false]) {
    const was = shelves(); await service(b, p, SERVICE[0][1], 40_000);
    if (first) { await say(b, p, "ещё вопрос"); await b.pass(3000); }
    (await missed(b, p, waits, "слово " + first)).join(); await b.pass(8000);
    if (!first) { await say(b, p, "и ещё"); await b.pass(3000); }
    assert.equal(notes(b, p).length, 1); assert.match(notes(b, p)[0], /ждёт внимания\. Обычный итог этого хода в чат не уйдёт/); assert.equal(shelves(), was, "the service turn says nothing to the chat");
    await b.pass(120_000); assert.equal(shelves(), was + 1, "the owner is answered once, by the turn of that message"); unlabelled(b, p);
  }
  // The owner's message as BB keeps it, taken into the service turn itself: its words may go to the chat.
  const own = b.threads.get(p.thread)!.events.findLast((e: any) => e.type === "client/turn/requested" && e.data.originPluginId === "telegram-projects" && JSON.stringify(e.data.input).includes("и ещё")) as any;
  await service(b, p, SERVICE[0][1]); b.join(p.thread, own.data.input, {initiator: "user", originPluginId: "telegram-projects"}); await b.pass(1000);
  (await missed(b, p, waits, "после слова владельца")).join(); await b.pass(25_000); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
every("a person's answer the bridge brought began the turn, and the subthread's word joins it: its final goes to the chat once and nothing is said, also before the bridge wrote the address down", async (b, p) => {
  await working(b, p, false); unlabelled(b, p);
  const goes = b.rows("reply:").map(row => row.value as any).find(v => v?.kind === "telegram" && v.chatId === OWNER && v.messageId); assert.ok(goes);
  const store = {get: (key: string) => b.rows(key).find(row => row.key === key)?.value, put: (key: string, value: unknown) => b.put(key, value), del: (key: string) => b.del(key), list: (prefix: string) => b.rows(prefix)};
  let n = 0;
  for (const written of [true, false]) for (const [what, word] of WORDS) {
    const id = `00000000-0000-4000-8000-00000000000${++n}`, final = "Мира выбрала полку " + n; recordAnswer(store as never, p.thread, MIRA, "a1b2c3d" + n, id, [], goes);
    b.seen["агент " + p.thread] = []; replies(b, {after: 30_000, say: final});
    await b.begin(p.thread, [{type: "text", text: "[Мост Telegram] Человек ответил на твой вопрос"}, {type: "text", visibility: "agent-only", text: answerMarkerText(id)}] as never, {initiator: "user", originPluginId: "telegram-projects"});
    await b.pass(3000); const rows = b.rows("reply:child-words:"); assert.ok(rows.length);
    if (!written) for (const row of rows) b.del(row.key);
    const m = await missed(b, p, word, "слово при ответе " + n); if (!m.held) m.join(); await b.pass(15_000);
    if (!written) for (const row of rows) b.put(row.key, row.value);
    await b.pass(60_000); assert.deepEqual(unsent(b, p), [], what + ", written " + written); assert.equal(answers(b, p).filter(text => text.includes(final)).length, 1, what + ", written " + written);
  }
}, [OWN]);
every("what joins a service turn needs no words of its own: with recent messages the agent is told of them once, without them nothing", async (b, p) => {
  await working(b, p); const foreign = {initiator: "agent", senderThreadId: "thr_other"}, t = b.threads.get(KID)!; (b as any).end(t, t.turn!, "completed"); await b.pass(60_000);
  // Another thread's letter joins only a turn that a thread began; the rest the bridge holds till the turn ends.
  for (const [what, word, into] of [["another thread's letter", foreign, 2], ["the end of a task handed over", wordOf("completed"), 0], ["the same in the platform's turn", wordOf("completed"), 1]] as [string, Record<string, unknown>, number][]) {
    const joins = async (text: string) => { await service(b, p, SERVICE[into][1]); const m = await missed(b, p, word, text); assert.equal(m.held, false, what); m.join(); await b.pass(60_000); };
    say(b, p, "посчитай ещё"); await b.pass(60_000); await joins("при обращениях");
    assert.equal(notes(b, p).length, 1, what + ": " + JSON.stringify(inputs(b, p))); assert.match(notes(b, p)[0], /метка: /); assert.equal(/Этот ход начат не из Telegram/.test(notes(b, p)[0]), word === foreign, what); assert.deepEqual(unsent(b, p), []);
    unlabelled(b, p); await joins("без обращений"); assert.deepEqual(notes(b, p), [], what);
  }
}, [OWN]);
every("a task handed over through the bridge ends within a service turn: its result the bridge asks for itself, nothing is said", async (b, p) => {
  await working(b, p); unlabelled(b, p); await service(b, p, SERVICE[0][1]);
  const t = b.threads.get(KID)!, turnId = t.turn!; (b as any).end(t, turnId, "completed"); (await missed(b, p, wordOf("completed"))).join(); await b.pass(25_000); assert.deepEqual(unsent(b, p), []);
}, [OWN]);
every("a task handed over through the bridge waits for somebody: nothing comes by itself yet, and the agent is told", async (b, p) => {
  await working(b, p);
  replies(b, {after: 15_000, say: "Досок 40."}); await notice(b, p, "child-needs-attention", undefined); await b.pass(60_000);
  assert.deepEqual(answers(b, p), []); assert.equal(unsent(b, p).length, 1); assert.match(unsent(b, p)[0], /Твой подтред ждёт внимания/);
}, [OWN]);
every("the subthread's open question: the agent is given the form of the answer with its own numbers; not read — the note goes without them", async (b, p) => {
  const asks = (id: string, questions: object[], more: object = {}) => b.interactions.push({id, threadId: KID, status: "pending", createdAt: Date.now(),
    origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, payload: {kind: "plugin", data: {questions}}, ...more});
  const told = async () => { const had = notes(b, p).length; replies(b, {after: 15_000, say: "NO_REPLY"});
    await notice(b, p, "child-needs-attention", undefined); await b.pass(60_000); const all = notes(b, p); assert.equal(all.length, had + 1); return all.at(-1)!; };
  await working(b, p, false);
  asks("ask-old", [{title: "Прежний", options: ["Да"]}], {status: "resolved"}); asks("ask-kid", [{title: "Какие крючки?", options: ["Малые", "Большие"]}]);
  const text = await told();
  assert.ok(text.includes(`respond ask-kid ${KID} --value "$(cat <<'JSON'\n{"answers":{"question-1":{"selected":["option-N"]}}}\nJSON\n)"`), text); assert.match(text, /option-2 «Большие»/); assert.doesNotMatch(text, /Прежний/);
  // Two open at once, or a request of another kind: nothing is guessed.
  asks("ask-two", [{title: "Ещё", options: ["Да"]}]); assert.match(await told(), /по навыку провайдера подтреда/);
  b.interactions.splice(0, Infinity, {id: "ask-run", threadId: KID, status: "pending", createdAt: Date.now(), payload: {kind: "approval"}}); assert.match(await told(), /по навыку провайдера подтреда/);
}, [OWN]);
every("BB cannot show what the subthread did: the owner's next message is answered all the same", async (b, p) => {
  await working(b, p, false);
  let failed = 0; b.looking = thread => { if (thread === KID) { failed++; throw Error("500 BB cannot read it"); } };
  replies(b, {after: 8000, say: "Досок 40."}); await notice(b, p); await b.pass(30_000); assert.ok(failed > 0);
  replies(b, {after: 4000, say: "Гвоздей 200."}); say(b, p, "а гвозди?"); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Гвоздей 200."]);
}, [OWN]);
for (const last of ["the notice", "the note that joined it"]) every(`the turn breaks off and is repeated, BB names ${last}: told the same again, and again`, async (b, p) => {
  await working(b, p, false);
  replies(b, {after: 15_000, end: "failed"}); await notice(b, p); await b.pass(30_000); assert.equal(unsent(b, p).length, 1);
  const asked = () => b.threads.get(p.thread)!.events.filter(e => e.type === "client/turn/requested");
  const of = (note: boolean) => asked().filter(e => JSON.stringify(e.data.input).includes(NOTE) === note).at(-1)!.data.requestId as string;
  for (const times of [2, 3]) {
    replies(b, {after: 15_000, ...(times === 2 ? {end: "failed" as const} : {say: "Досок 40."})}); await b.repeat(p.thread, of(last !== "the notice")); await b.pass(40_000);
    assert.equal(unsent(b, p).length, times); assert.match(unsent(b, p).at(-1)!, /Твой подтред завершился/);
  }
  assert.deepEqual(answers(b, p), []);
}, [OWN]);
for (const [kind, status] of [NOTICES[0], NOTICES[4], NOTICES[5]]) every(`${kind} in a topic or a person's chat: the note is as it was`, async (b, p) => {
  await working(b, p, false);
  replies(b, {after: 15_000, say: "Досок 40."}); await notice(b, p, kind, status); await b.pass(60_000);
  assert.deepEqual(unsent(b, p), []);
}, [PERSON, GROUPS]);
// The bridge asks for the result of a task handed over through it. What the subthread wrote in the same turn of its own may be answered already.
const asks = (b: Bridge, p: Place) => inputs(b, p).filter(text => text.startsWith("Для итогового ответа"));
const over = async (b: Bridge, p: Place, status = "completed") => { const kid = b.threads.get(KID)!; (b as any).end(kid, kid.turn!, status); await notice(b, p, status === "completed" ? "child-completed" : "child-" + status, status); };
/** What the agent says: to the subthread's word, to BB's word that it ended, and to the bridge's request. */
const speaks = (b: Bridge, word: string, result: string, more: object = {}) => {
  b.agent = words => [{after: 6000, say: /^Для итогового/.test(String(words)) ? result : /^\[bb system\]/.test(String(words)) ? "NO_REPLY" : word, ...more}]; };
every("a word that is the result, then the end: the request names what was sent, and the chat has one answer", async (b, p) => {
  await working(b, p); speaks(b, "Досок «40»,\n[шт].", "NO_REPLY");
  await tell(b, KID, p.thread, "сорок"); await b.pass(30_000); await over(b, p); await b.pass(20 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок «40»,\n[шт]."]); assert.equal(asks(b, p).length, 1, "NO_REPLY closes the request");
  assert.ok(asks(b, p)[0].includes(`(статус completed). С начала этой работы владельцу отправлено: «Поручил, вернусь.»; «Досок "40", шт .». Если результата этого хода среди них нет, он другой или ушёл не весь — сообщи недостающее. Ушёл весь — ответь ровно NO_REPLY. Владельцу нужен один полный ответ. Короткая запись при закрытии дела его не заменяет: вопрос, вывод или файл, которых в чате ещё нет, напиши последним сообщением, только их: уже отправленное не повторяй. Весь результат уже отправлен в этом ходе командой — закончи ход ровно NO_REPLY. `), asks(b, p)[0]);
  assert.doesNotMatch(asks(b, p)[0], /Сообщи результат/);
}, [OWN]);
every("the same words to the request do not go again; a lone mark is not compared", async (b, p) => {
  await working(b, p); speaks(b, "Досок 40.", "Досок — 40!");
  await tell(b, KID, p.thread, "сорок"); await b.pass(30_000); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]); assert.equal(asks(b, p).length, 1);
}, [OWN]);
every("a lone mark answered the word and the request: both go", async (b, p) => {
  await working(b, p); speaks(b, "👍", "👍");
  await tell(b, KID, p.thread, "сорок"); await b.pass(30_000); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["👍", "👍"]);
}, [OWN]);
for (const status of ["completed", "failed", "interrupted"]) every(`a word half-way, then another result (${status}): both come`, async (b, p) => {
  await working(b, p); speaks(b, "Готова половина.", "Всего досок 40.");
  await tell(b, KID, p.thread, "половина"); await b.pass(60_000); await over(b, p, status); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Готова половина.", "Всего досок 40."]); assert.ok(asks(b, p)[0].includes(`(статус ${status}). С начала этой работы владельцу отправлено: «Поручил, вернусь.»; «Готова половина.».`));
}, [OWN]);
every("the end joins the turn its word began: the request names that answer", async (b, p) => {
  await working(b, p); speaks(b, "Досок 40.", "NO_REPLY", {after: 15_000});
  await tell(b, KID, p.thread, "сорок"); await b.pass(3000); assert.ok(b.threads.get(p.thread)!.turn); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]); assert.match(asks(b, p)[0], /владельцу отправлено: «Поручил, вернусь\.»; «Досок 40\.»\. Если/);
}, [OWN]);
every("the answer to the word waits for Telegram: the request waits too; Telegram refused it for good: the request does not name it", async (b, p) => {
  await working(b, p); speaks(b, "Досок 40.", "Всего досок 40.");
  let busy = true; b.fail = (m, body) => m === "sendMessage" && body.text === "Досок 40." ? busy ? {code: 429, retry: 30} : {code: 400, description: "Bad Request: chat not found"} : undefined;
  await tell(b, KID, p.thread, "сорок"); await b.pass(20_000); await over(b, p); await b.pass(60_000); assert.equal(asks(b, p).length, 0);
  busy = false; await b.pass(10 * 60_000, 20_000);
  assert.equal(asks(b, p).length, 1); assert.match(asks(b, p)[0], /отправлено: «Поручил, вернусь\.»\. Если/); assert.ok(answers(b, p).includes("Всего досок 40."));
}, [OWN]);
every("two turns of one subthread: the word of the first is not named in the request about the second", async (b, p) => {
  await working(b, p); speaks(b, "Досок 40.", "NO_REPLY"); await tell(b, KID, p.thread, "сорок"); await b.pass(30_000); await over(b, p); await b.pass(60_000);
  assert.equal(asks(b, p).length, 1); b.agent = (_w, thread) => thread === KID ? [{after: 100 * 3600_000}] : [{after: 1000, run: async () => {
    const token = /\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(inputs(b, p).at(-1)!)![1];
    await rpc(b, "sendDelegated", {parentThreadId: p.thread, routeToken: token, threadId: KID, text: "а гвозди?", deliveryId: "delivery-2"}); }}, {after: 1000, say: "Спрошу."}];
  say(b, p, "а гвозди?"); await b.pass(20_000); assert.ok(b.threads.get(KID)!.turn);
  speaks(b, "", "Гвоздей 200."); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Спрошу.", "Гвоздей 200."]); assert.match(asks(b, p).at(-1)!, /отправлено: «Спрошу\.»\. Если/);
}, [OWN]);
const logged = (b: Bridge) => ((b.host.harness.inspection as any).logEntries as unknown[]).map(line => JSON.stringify(line));
every("the rights of such a turn are those it had", async (b, p) => {
  await working(b, p);
  replies(b, {after: 20_000, say: "Досок 40."}); await tell(b, KID, p.thread, "сорок"); await b.pass(5000);
  const {bb} = b.host as any, store = {get: (k: string) => b.rows(k).find(r => r.key === k)?.value, list: (k: string) => b.rows(k), put() {}, del() {}, atomic: (f: () => void) => f()};
  const asked = await turnAskers({store, bot: BOT, owner: OWNER, threads: bb.sdk.threads} as any, p.thread);
  assert.deepEqual([[...asked.people], asked.unknown.length], [[p === OWN ? OWNER : MIRA], 0]);
  const other = await b.cli(p.thread, "send", "--chat", String(GUEST), "--text", "x"); assert.notEqual(other.exitCode, 0);
});

// The result may have gone by command already (a case closed with its answer): the bridge's request does not repeat the same words.
const command = (b: Bridge, p: Place, text: string) => b.cli(p.thread, "send", "--person", "owner", "--text", text).then(r => assert.equal(r.exitCode, 0, String(r.stderr)));
/** In the turn of BB's word that a subthread ended the agent sends these by command; to the bridge's request it says `result`. */
const sends = (b: Bridge, p: Place, texts: string[], result: string) => {
  b.agent = words => /^Для итогового/.test(String(words)) ? [{after: 6000, say: result}] : /^\[bb system\]|^готово/.test(String(words)) && texts.length
    ? [{after: 3000, run: async () => { for (const text of texts.splice(0)) await command(b, p, text); }}, {after: 1000, say: "NO_REPLY"}] : [{after: 3000, say: "NO_REPLY"}]; };
const hung = (b: Bridge, p: Place) => ((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.method === "sendMessage" && /^⏳/.test(m.text)).length -
  ((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.method === "deleteMessage").length;
every("sent by command, then the same words to the request: once; other words come", async (b, p) => {
  await working(b, p); sends(b, p, ["Досок 40."], "**Досок** 40"); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40."]); assert.equal(asks(b, p).length, 1, "the request is closed"); assert.ok(hung(b, p) <= 0);
  b.agent = () => [{after: 3000, say: "Досок 40."}]; say(b, p, "сколько досок?"); await b.pass(60_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Досок 40."], "a person's own question is answered in the same words");
}, [OWN]);
every("sent by command, then other words to the request: both come", async (b, p) => {
  await working(b, p); sends(b, p, ["Досок 40."], "Досок 40, две с трещиной."); await over(b, p); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), ["Досок 40.", "Досок 40, две с трещиной."]);
  assert.match(asks(b, p)[0], /отправлено: «Поручил, вернусь\.»; «Досок 40\.»\. Если/, "the agent sees what it sent by command");
}, [OWN]);
every("the request shows the last five texts since the work began, files by name, nothing said before it", async (b, p) => {
  await command(b, p, "Старое."); await b.pass(5000); b.seen["чат " + p.chat] = [];
  await working(b, p); sends(b, p, ["Раз.", "Два.", "Три.", "Четыре."], "NO_REPLY"); const file = b.dir + "/смета.txt"; writeFileSync(file, "доски");
  assert.equal((await b.cli(p.thread, "send", "--person", "owner", "--file", file)).exitCode, 0); await over(b, p); await b.pass(5 * 60_000, 20_000);
  assert.match(asks(b, p)[0], /отправлено: файл «смета\.txt»; «Раз\.»; «Два\.»; «Три\.»; «Четыре\.»\. Если/);
}, [OWN]);
for (const why of ["before the subthread's turn", "its beginning is not known", "long ago"]) every(`the same words by command, ${why}: the result comes`, async (b, p) => {
  if (why.startsWith("before")) { await command(b, p, "Готово."); await b.pass(5000); b.seen["чат " + p.chat] = []; }
  await working(b, p);
  if (why === "long ago") { await command(b, p, "Готово."); await b.pass(11 * 60_000, 20_000); }
  if (why.startsWith("its")) b.looking = thread => { if (thread === KID) throw Error("500 BB cannot read it"); };
  sends(b, p, why.startsWith("its") ? ["Готово."] : [], "Готово."); await over(b, p); await b.pass(5 * 60_000, 20_000);
  assert.deepEqual(answers(b, p), why.startsWith("before") ? ["Готово."] : ["Готово.", "Готово."]);
}, [OWN]);
test("one message by command stands in for one result; the same result asked again finds its own", () => {
  const rows = new Map<string, any>(), store = {get: (k: string) => rows.get(k), put: (k: string, v: any) => void rows.set(k, v)} as any, place = {chat: 1, topic: 0};
  const silent = (result: string, since = 0) => { const at = sentInstead(store, "t", place, "готово", result, since); if (at !== undefined) standsIn(store, "t", at, result); return at !== undefined; };
  rememberOwnSend(store, "t", place, "Готово", Date.now() - 2000);
  assert.deepEqual([silent("a"), silent("b"), silent("a")], [true, false, true]);
  rememberOwnSend(store, "t", place, "Готово!", Date.now() - 1000);
  assert.deepEqual([silent("a"), silent("b"), silent("c")], [true, true, false], "a repeat spends nothing, two messages stand in for two results");
  assert.equal(sentInstead(store, "t", {chat: 2, topic: 0}, "готово", "a", 0), undefined); assert.equal(sentInstead(store, "t", {chat: 1, topic: 7}, "готово", "a", 0), undefined);
  rememberOwnSend(store, "t", place, "👍"); assert.equal(sentInstead(store, "t", place, "", "d", 0), undefined, "empty words are not compared");
});

// A turn BB's word about a subthread began: the file its last message links to goes after the text; one that cannot go is named to the agent.
const files = (b: Bridge, p: Place) => ((b.seen["чат " + p.chat] ?? []) as any[]).filter(m => m.method === "sendDocument");
for (const how of ["its file", "no such file", "Telegram refuses it"]) every(`a subthread ended, the answer links to a file: ${how}`, async (b, p) => {
  await working(b, p); mkdirSync(b.dir + "/outputs", {recursive: true});
  if (how.startsWith("Telegram")) b.fail = m => m === "sendDocument" ? {code: 400, description: "Bad Request: file is wrong"} : undefined;
  b.agent = words => String(words).includes("Файл не приложен") ? [{after: 1000, say: "NO_REPLY"}] :
    [{after: 2000, run: async () => { if (how !== "no such file") writeFileSync(b.dir + "/outputs/смета.pdf", "доски"); }}, {after: 1000, say: "Готово: [смета](outputs/смета.pdf)."}];
  await notice(b, p); await b.pass(3 * 60_000, 20_000);
  // Telegram's refusal is told to people too, once, where they wait for the file.
  assert.deepEqual(answers(b, p).slice(1), how.startsWith("Telegram") ? ["Не отправилось: смета.pdf. Telegram не принял этот файл."] : []); assert.match(answers(b, p)[0], how === "no such file" ? /^Готово: смета \(файл не приложен\)\.$/ : /^Готово: смета\.$/);
  assert.equal(files(b, p).length, how === "its file" ? 1 : 0);
  const told = inputs(b, p).filter(text => text.includes("Файл не приложен")); assert.equal(told.length, how === "its file" ? 0 : 1); if (told[0]) assert.match(told[0], /смета\.pdf/);
}, [PERSON, GROUPS]);
every("the result the bridge asked for links to a file: it goes", async (b, p) => {
  await working(b, p); mkdirSync(b.dir + "/outputs", {recursive: true}); writeFileSync(b.dir + "/outputs/смета.pdf", "доски");
  speaks(b, "", "Готово: [смета](" + b.dir + "/outputs/смета.pdf)."); await over(b, p); await b.pass(3 * 60_000, 20_000);
  assert.equal(files(b, p).length, 1);
}, [OWN]);
