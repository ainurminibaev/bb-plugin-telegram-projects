// A subthread the agent started in the owner's chat ends, and BB begins a turn with its own word about it, not naming the run.
// The answer goes to the chat by itself, once, under the task the subthread was given in; what is not certain stays as it was.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {turnAskers} from "../turn-askers";

beforeEach(forgetUsage);
const KID = "thr_kid", HOME = "thr_owner", SPAWN = {initiator: "user", source: "spawn", senderThreadId: null, senderUserId: "u"};
const own = (name: string, run: (b: Bridge) => Promise<void>) => test(name, async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
});
const sent = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage" && !/^⏳/.test(m.text));
const answers = (b: Bridge) => sent(b).map(m => String(m.text));
const under = (b: Bridge) => sent(b).map(m => m.reply_parameters?.message_id);
const inputs = (b: Bridge, thread = HOME) => ((b.seen["агент " + thread] ?? []) as any[]).map(m => m.input.join("\n") as string);
const notes = (b: Bridge) => inputs(b).filter(text => text.includes("[bb-telegram-promise-note]"));
const asked = (b: Bridge) => inputs(b).filter(text => text.includes("в чат не ушло: «"));
const hook = (b: Bridge, ctx: any) => (b.host.harness.inspection as any).registrations.hooks["message.dispatch"](ctx);
const replies = (b: Bridge, ...steps: Step[]) => { b.agent = (_words, thread) => thread.startsWith("thr_kid") ? [{after: 100 * 3600_000}] : steps; };
const command = (b: Bridge, text: string) => b.cli(HOME, "send", "--person", "owner", "--text", text).then(r => assert.equal(r.exitCode, 0, String(r.stderr)));
const write = (b: Bridge, text: string) => { void b.say(OWNER, text); return (b as any).message as number; };
const clear = (b: Bridge) => { b.seen["чат " + OWNER] = []; b.seen["агент " + HOME] = []; };
/** The owner asks, the agent starts a subthread in that turn with `bb thread spawn` and answers. Returns the number of the owner's message. */
const given = async (b: Bridge, text = "посчитай доски", kid = KID, from: object = SPAWN, more: object = {}) => {
  if (!b.threads.has(kid)) b.thread(kid, {parentThreadId: HOME, ...more});
  b.agent = (_words, thread) => thread.startsWith("thr_kid") ? [{after: 100 * 3600_000}] :
    [{after: 1000, run: async () => void await b.begin(kid, [{type: "text", text: "посчитай"}], from)}, {after: 1000, say: "Поручил, вернусь."}];
  const message = write(b, text); await b.pass(20_000);
  assert.ok(b.threads.get(kid)!.turn, "the subthread works"); clear(b);
  return message;
};
const over = (b: Bridge, kid = KID, how = "completed") => { const t = b.threads.get(kid)!; (b as any).end(t, t.turn, how); };
/** BB's word, as it is live: the plugin is asked first. */
const word = async (b: Bridge, kids = [KID], status = "completed", kind = kids.length > 1 ? "child-outcome-batch" : "child-" + status) => {
  const t = b.threads.get(HOME)!, input = [{type: "text", text: "[bb system] подтред"}];
  const from = {initiator: "system", systemMessageKind: kind, senderThreadId: null, systemMessageSubject: {kind: kids.length > 1 ? "thread-batch" : "thread",
    ...(kids.length === 1 && {threadId: kids[0], threadName: "Счёт"}), ...(kind !== "child-needs-attention" && {outcomes: kids.map(threadId => ({threadId, status}))})}};
  const said = await hook(b, {thread: {id: HOME, projectId: t.projectId, title: t.title}, attempt: t.turn ? "join-turn" : "start-turn", input: {blocks: input}, origin: null, originPluginId: null,
    senderThreadId: null, initiator: "system", queuedMessages: t.turn ? [{systemNotice: {kind, subject: from.systemMessageSubject}}] : []});
  assert.equal(said.action, "proceed");
  if (t.turn) b.join(HOME, input, from); else await b.begin(HOME, input, from);
};
const stays = async (b: Bridge) => {
  replies(b, {after: 15_000, say: "Досок 40."}); await word(b); await b.pass(60_000);
  assert.deepEqual(answers(b), []); assert.match(notes(b)[0], /Обычный итог этого хода в чат не уйдёт/);
};

for (const status of ["completed", "failed", "interrupted"]) own(`${status}: the answer comes once under the task it was given in, and the agent knows that it goes`, async b => {
  const task = await given(b); await b.say(OWNER, "а погода?"); replies(b, {after: 1000, say: "Ясно."}); await b.pass(20_000); clear(b);
  over(b, KID, status); replies(b, {after: 15_000, say: "Досок 40."}); await word(b, [KID], status); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Досок 40."]); assert.deepEqual(under(b), [task]);
  assert.equal(notes(b).length, 1); assert.match(notes(b)[0], /подтред завершился\. Последнее сообщение этого хода уйдёт в чат/);
  await b.pass(10 * 60_000, 20_000); assert.equal(answers(b).length, 1); assert.deepEqual(asked(b), []);
});
own("NO_REPLY and an empty end stay silent", async b => {
  await given(b); over(b); replies(b, {after: 5000, say: "NO_REPLY"}); await word(b); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b), []); assert.deepEqual(asked(b), []);
});
own("a long turn that ends with NO_REPLY: its «⏳» line was there and is removed, nothing else comes", async b => {
  await given(b); over(b); const step: Step = {after: 15_000, tool: {type: "commandExecution", id: "c", command: "ls"}};
  replies(b, step, step, step, {after: 15_000, say: "NO_REPLY"}); await word(b); await b.pass(40_000);
  const all = () => (b.seen["чат " + OWNER] ?? []) as any[], shown = all().filter(m => m.method === "sendMessage" && /^⏳/.test(m.text)).length;
  assert.ok(shown > 0, "the line is shown while the agent works"); await b.pass(5 * 60_000, 5000);
  assert.equal(all().filter(m => m.method === "deleteMessage").length, all().filter(m => m.method === "sendMessage").length, JSON.stringify(all().map(m => [m.method, m.text])));
  assert.deepEqual(answers(b), []);
});
own("such a turn is stopped: the owner is told under the task's chat, once", async b => {
  await given(b); over(b); replies(b, {after: 60_000, say: "не дойдёт"}); await word(b); await b.pass(8000); b.halt(HOME, "manual-stop"); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Остановлено."]);
});
// The model's limit, or another failure, cuts off the turn a subthread's word began: nobody else would tell the owner.
const LIMIT = /^⚠️ Помощник: достигнут лимит модели[\s\S]*Автоматическая повторная попытка: примерно \d\d\.\d\d/;
const limited = async (b: Bridge, meanwhile?: () => unknown, ...as: any[]) => {
  replies(b, {after: 60_000, say: "не дойдёт"}); await (word as any)(b, ...as); await b.pass(5000);
  if (meanwhile) { await meanwhile(); await b.pass(5000); }
  b.limited = Date.now() + 15 * 60_000; b.cut(HOME); await b.pass(180_000, 10_000); assert.equal(b.waiting(HOME), 1, "BB repeats it later");
};
const opens = async (b: Bridge, ...steps: Step[]) => { b.limited = Date.now(); replies(b, ...steps); await b.release(HOME); await b.pass(90_000); };
own("the model's limit: one line under the task with the time of the repeat, and the result once after it", async b => {
  const task = await given(b); over(b); await limited(b);
  assert.equal(answers(b).length, 1); assert.match(answers(b)[0], LIMIT); assert.deepEqual(under(b), [task]);
  await opens(b, {after: 5000, say: "Досок 40."}); assert.deepEqual(answers(b).slice(1), ["Досок 40."]);
  assert.equal(notes(b).length, 2); assert.match(notes(b)[1], /уйдёт в чат/); assert.doesNotMatch(notes(b)[1], /не уйдёт/);
});
for (const joins of [false, true]) own(`the same, and the owner's message ${joins ? "had joined the turn" : "waits behind it"}: one line, not two, and the answer to it after the repeat`, async b => {
  const task = await given(b); over(b);
  await limited(b, async () => {
    write(b, "а полок сколько?"); await b.pass(8000); const [waits] = b.threads.get(HOME)!.queue; assert.ok(waits, "it is in the queue of BB");
    if (joins) { b.threads.get(HOME)!.queue.shift(); b.join(HOME, waits.input, waits.from); }   // BB sent it into the running turn
  });
  assert.equal(answers(b).length, 1); assert.match(answers(b)[0], LIMIT); assert.deepEqual(under(b), [task]);
  b.agent = words => [{after: 5000, say: joins ? "Досок 40, полок 7." : /полок/.test(words) ? "Полок 7." : "Досок 40."}];
  b.limited = Date.now(); await b.release(HOME); await b.pass(90_000);
  assert.deepEqual(answers(b).slice(1), joins ? ["Досок 40, полок 7."] : ["Досок 40.", "Полок 7."]);
});
own("a subthread that still works began the turn, and the limit cuts it off: one line", async b => {
  const task = await given(b); await limited(b, undefined, [KID], "", "child-needs-attention");
  assert.equal(answers(b).length, 1); assert.match(answers(b)[0], LIMIT); assert.deepEqual(under(b), [task]);
});
own("another failure: one line", async b => {
  const task = await given(b); over(b); replies(b, {after: 60_000, say: "не дойдёт"}); await word(b); await b.pass(5000); b.cut(HOME); await b.pass(120_000, 10_000);
  assert.equal(answers(b).length, 1); assert.match(answers(b)[0], /^⚠️ Помощник: /); assert.deepEqual(under(b), [task]);
});
own("the owner writes as the subthread ends: their answer and the result, each once and under its own message", async b => {
  const task = await given(b); over(b); replies(b, {after: 20_000, say: "Досок 40."}); await word(b); await b.pass(5000);
  const other = write(b, "ты тут?"); await b.pass(3000); replies(b, {after: 4000, say: "Да."}); await b.pass(90_000);
  assert.deepEqual(answers(b), ["Досок 40.", "Да."]); assert.deepEqual(under(b), [task, other]);
});
own("two subthreads of one task, two of different tasks: one answer, under the task or under none", async b => {
  const task = await given(b); b.thread("thr_kid2", {parentThreadId: HOME});
  replies(b, {after: 1000, run: async () => void await b.begin("thr_kid2", [{type: "text", text: "и гвозди"}], SPAWN)}, {after: 1000, say: "И гвозди считаю."});
  await b.say(OWNER, "и гвозди"); await b.pass(20_000); clear(b); over(b); over(b, "thr_kid2");
  replies(b, {after: 10_000, say: "Досок 40, гвоздей 5."}); await word(b, [KID, "thr_kid2"]); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Досок 40, гвоздей 5."]); assert.deepEqual(under(b), [undefined]); assert.ok(task);
});
own("the second end joins the turn the first began: one answer, also when only the second has an address", async b => {
  await given(b); b.thread("thr_kid2", {parentThreadId: HOME}); await b.begin("thr_kid2", [{type: "text", text: "сам"}], SPAWN);
  over(b, "thr_kid2"); over(b); replies(b, {after: 20_000, say: "Оба закончили."});
  await word(b, ["thr_kid2"]); await b.pass(6000); await word(b); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Оба закончили."]);
});
own("a chain: the turn a subthread's end began starts another, and its result comes under the same task", async b => {
  const task = await given(b); over(b); b.thread("thr_kid2", {parentThreadId: HOME});
  replies(b, {after: 1000, run: async () => void await b.begin("thr_kid2", [{type: "text", text: "проверь"}], SPAWN)}, {after: 5000, say: "Посчитано, проверяю."});
  await word(b); await b.pass(30_000); over(b, "thr_kid2"); replies(b, {after: 5000, say: "Верно, 40."}); await word(b, ["thr_kid2"]); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Посчитано, проверяю.", "Верно, 40."]); assert.deepEqual(under(b), [task, task]);
});
own("used again by `bb thread tell`: the result goes under the later task", async b => {
  await given(b); over(b); replies(b, {after: 3000, say: "Досок 40."}); await word(b); await b.pass(30_000);
  const later = await given(b, "теперь гвозди", KID, {initiator: "agent", senderThreadId: HOME});
  over(b); replies(b, {after: 3000, say: "Гвоздей 5."}); await word(b); await b.pass(30_000);
  assert.deepEqual(answers(b), ["Гвоздей 5."]); assert.deepEqual(under(b), [later]);
});

// What is not certain has no address, and the agent is told so.
own("started after the turn was over: no address", async b => {
  replies(b, {after: 1000, say: "Хорошо."}); await b.say(OWNER, "привет"); await b.pass(20_000); clear(b);
  b.thread(KID, {parentThreadId: HOME}); await b.begin(KID, [{type: "text", text: "посчитай"}], SPAWN); await b.pass(5000); over(b); await stays(b);
});
own("started by a plugin: no address", async b => { await given(b, "посчитай", KID, {...SPAWN, originPluginId: "automations"}); over(b); await stays(b); });
own("a subthread of another thread: no address", async b => { await given(b, "посчитай", KID, SPAWN, {parentThreadId: "thr_else"}); over(b); await stays(b); });
own("its later turn was begun by the owner in BB: no address", async b => {
  await given(b); over(b); replies(b, {after: 3000, say: "Досок 40."}); await word(b); await b.pass(30_000); clear(b);
  await b.begin(KID, [{type: "text", text: "а гвозди?"}], {initiator: "user", senderThreadId: null, senderUserId: "u"}); await b.pass(5000); over(b); await stays(b);
});
for (const [name, from] of [["the owner in BB", {initiator: "user", senderThreadId: null}], ["another thread", {initiator: "agent", senderThreadId: "thr_else"}], ["a schedule", {initiator: "user", originPluginId: "automations", senderThreadId: null}]] as const)
  own(`the turn it was given in was begun by ${name}: no address`, async b => {
    b.thread("thr_else"); b.thread(KID, {parentThreadId: HOME});
    replies(b, {after: 1000, run: async () => void await b.begin(KID, [{type: "text", text: "посчитай"}], SPAWN)}, {after: 1000, say: "Поручил."});
    await b.begin(HOME, [{type: "text", text: "посчитай"}], from); await b.pass(20_000); clear(b); over(b); await stays(b);
  });
own("two of its turns ended and BB told of neither: no address", async b => {
  await given(b); over(b); await b.pass(3000); await given(b, "и гвозди", KID, {initiator: "agent", senderThreadId: HOME}); over(b); await stays(b);
});
own("BB does not show the events: no address, and the chat goes on", async b => {
  await given(b); over(b); b.unread = KID;
  setTimeout(() => { b.unread = undefined; }, 8000);
  await stays(b); clear(b); replies(b, {after: 1000, say: "Да."}); await b.say(OWNER, "ты тут?"); await b.pass(20_000); assert.deepEqual(answers(b), ["Да."]);
});

// Repeats.
own("the same words by command: once, and nothing is asked", async b => {
  await given(b); over(b); replies(b, {after: 3000, run: async () => command(b, "Досок 40.")}, {after: 3000, say: "Досок 40."}); await word(b); await b.pass(10 * 60_000, 20_000);
  assert.deepEqual(answers(b), ["Досок 40."]); assert.deepEqual(asked(b), []);
});
for (const [name, say, came] of [["NO_REPLY", "NO_REPLY", []], ["what is new", "Какой срок?", ["Какой срок?"]], ["what it sent", "Дело закрыто.", []]] as const)
  own(`it wrote by command and ended with other words: asked once, and its plain answer is ${name}`, async b => {
    const task = await given(b); over(b);
    b.agent = words => String(words).includes("в чат не ушло") ? [{after: 3000, say}] : [{after: 3000, run: async () => command(b, "Дело закрыто.")}, {after: 3000, say: "Дело закрыто. Какой срок ставим на гвозди?"}];
    await word(b); await b.pass(20 * 60_000, 20_000);
    assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /Какой срок ставим/); assert.deepEqual(answers(b), ["Дело закрыто.", ...came]); assert.deepEqual(under(b).slice(1), came.map(() => task));
  });
own("asked, and it writes by command again: its last words do not go, and it is not asked again", async b => {
  await given(b); over(b);
  b.agent = words => String(words).includes("в чат не ушло") ? [{after: 3000, run: async () => command(b, "Какой срок?")}, {after: 3000, say: "Спросил про срок."}]
    : [{after: 3000, run: async () => command(b, "Дело закрыто.")}, {after: 3000, say: "Какой срок ставим?"}];
  await word(b); await b.pass(20 * 60_000, 20_000); assert.equal(asked(b).length, 1); assert.deepEqual(answers(b), ["Дело закрыто.", "Какой срок?"]);
});
own("the turn breaks and BB repeats it: once, under the task", async b => {
  const task = await given(b); over(b); replies(b, {after: 60_000, say: "не дойдёт"}); await word(b); await b.pass(5000);
  replies(b, {after: 5000, say: "Досок 40."}); b.halt(HOME, "host-daemon-restarted"); await b.carryOn(HOME); await b.pass(3000);
  assert.deepEqual(answers(b), [], "it goes on by itself: no «⚠️»"); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Досок 40."]); assert.deepEqual(under(b), [task]);
});
own("the bridge restarts between the end and the answer: once", async b => {
  await given(b); over(b); replies(b, {after: 30_000, say: "Досок 40."}); await word(b); await b.pass(5000); await b.restart(); await b.pass(90_000);
  assert.deepEqual(answers(b), ["Досок 40."]);
});
own("the subthread waits for somebody: the agent's question goes to the chat", async b => {
  await given(b); replies(b, {after: 5000, say: "Какие доски считать?"}); await word(b, [KID], "", "child-needs-attention"); await b.pass(60_000);
  assert.deepEqual(answers(b), ["Какие доски считать?"]); assert.match(notes(b)[0], /ждёт внимания[\s\S]*уйдёт в чат/);
});
own("the rights of such a turn are those it has without an address", async b => {
  const {bb} = b.host as any, store = {get: (k: string) => b.rows(k).find(r => r.key === k)?.value, list: (k: string) => b.rows(k), put() {}, del() {}, atomic: (f: () => void) => f()};
  const who = async () => { const asked = await turnAskers({store, bot: BOT, owner: OWNER, threads: bb.sdk.threads} as any, HOME); return [[...asked.people], asked.unknown.length]; };
  await given(b); over(b); replies(b, {after: 20_000, say: "Досок 40."}); await word(b); await b.pass(6000); const addressed = await who(); await b.pass(60_000); assert.equal(answers(b).length, 1);
  await b.begin(KID, [{type: "text", text: "сам"}], {initiator: "user", senderThreadId: null}); over(b); await word(b); await b.pass(6000); assert.deepEqual(await who(), addressed);
  await b.pass(60_000); assert.equal(answers(b).length, 1);
});

// After /new the former thread still has its subthreads, and their result belongs to the chat it was asked in.
const fresh = async (b: Bridge) => { await b.say(OWNER, "/new"); await b.pass(8000); replies(b, {after: 1000, say: "Слушаю."}); await b.say(OWNER, "новое"); await b.pass(20_000); clear(b); };
own("after /new: the result comes once under its task, named as the former conversation's, and the agent knows that it goes", async b => {
  const task = await given(b); await fresh(b); assert.deepEqual(inputs(b), []);
  over(b); replies(b, {after: 15_000, say: "Досок 40."}); await word(b); await b.pass(60_000); await b.restart(); await b.pass(5 * 60_000, 20_000);
  assert.deepEqual(answers(b), ["К прежнему разговору:\n\nДосок 40."]); assert.deepEqual(under(b), [task]);
  assert.equal(notes(b).length, 1); assert.match(notes(b)[0], /уйдёт в чат — ответом на поручение/);
});
own("after /new, the topic has another project now: nothing is sent, and the log says so", async b => {
  await given(b); await fresh(b); const [row] = b.rows("chat:binding:"); b.put(row.key, {...row.value as object, projectId: "other"});
  over(b); replies(b, {after: 5000, say: "Досок 40."}); await word(b); await b.pass(30_000);
  assert.deepEqual(answers(b), []); assert.ok(((b.host.harness.inspection as any).logEntries as unknown[]).some(line => /no longer of thr_owner/.test(JSON.stringify(line))));
});
own("the bridge restarts before the agent is asked about the words that did not go: asked once", async b => {
  await given(b); over(b);
  b.agent = words => String(words).includes("в чат не ушло") ? [{after: 3000, say: "Какой срок?"}] : [{after: 3000, run: async () => command(b, "Дело закрыто.")}, {after: 3000, say: "Какой срок ставим?"}];
  await word(b); await b.pass(5000); await b.restart(); await b.pass(60_000); await b.restart(); await b.pass(20 * 60_000, 20_000);
  assert.equal(asked(b).length, 1); assert.deepEqual(answers(b), ["Дело закрыто.", "Какой срок?"]);
});
own("the task was stopped: its subthread's end has no address", async b => {
  await given(b); const task = b.rows("reply:").map(r => r.value as any).flatMap(v => v?.kind === "telegram" ? [v] : v?.route?.kind === "telegram" ? [v.route] : []).at(-1);
  b.put("reply:cancelled:" + JSON.stringify([task.chatId, task.topicId, task.updateId]), true); over(b); await stays(b);
});
