// A person's answer to a question asked from the owner's chat begins a turn of the owner's thread: its final goes to the chat he
// asked in, once, and gives the turn no rights. A thread that leads no chat says it by command, and is told so.
import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {BOT, Bridge, GUEST, MIRA, OWNER, type Step} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";

const THREAD = "thr_owner", MIRAS = "thr_mira", tool = {type: "commandExecution"}, quiet: Step[] = [{after: 500, say: "NO_REPLY"}];
const inBench = (name: string, run: (b: Bridge) => Promise<void>, settings: any = {}) => test(name, async () => {
  forgetUsage();
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...settings});
  b.thread(MIRAS);
  b.put(`group:policy:${MIRA}:0`, {chatId: MIRA, topicId: 0, threadId: MIRAS, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "rmira",
    ownerOnly: false, requireMention: false, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1, privateChat: true});
  b.put("group:thread:" + MIRAS, `group:policy:${MIRA}:0`);
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
});
const said = (b: Bridge, chat = OWNER) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => /^send/.test(m.method) && !/^⏳/.test(m.text ?? "")).map(m => String(m.text ?? m.caption ?? m.method));
const inputs = (b: Bridge, thread = THREAD) => ((b.seen["агент " + thread] ?? []) as any[]).map(m => m.input.join("\n") as string);
/** The owner has Mira asked from his chat; the agent's own words there are left out of what follows. */
async function ask(b: Bridge, thread = THREAD) {
  let r: any;
  b.agent = (_w, at) => at !== THREAD || r ? quiet : [{after: 1500, run: async () => { r = await b.cli(thread, "send", "--person", "Мира", "--ask", "--text", "Когда привезёшь ключи?"); }, tool}, ...quiet];
  b.say(OWNER, "спроси Миру про ключи"); await b.pass(15_000);
  assert.equal(r?.exitCode, 0, r?.stderr);
  b.seen["чат " + OWNER] = []; b.seen["агент " + THREAD] = [];
  return JSON.parse(r.stdout).ask as string;
}
/** Mira answers in her chat, the agent there passes it on; `steps` are the turn it begins in the owner's thread. */
async function answer(b: Bridge, id: string, steps: Step[], wait = 40_000, rest: Step[] = quiet) {
  let passed: any, begun = 0;
  b.agent = (_w, at) => at === MIRAS ? passed ? quiet : [{after: 1500, run: async () => { passed = await b.cli(MIRAS, "send", "--answer", id, "--text", "В 18:00"); }, tool}, ...quiet]
    : at === THREAD ? begun++ ? rest : steps : quiet;
  b.say(MIRA, "в 18:00"); await b.pass(wait);
  assert.equal(passed?.exitCode, 0, passed?.stderr);
}
const FINAL = "Мира привезёт ключи в 18:00.", final: Step[] = [{after: 3000, say: FINAL}];

inBench("the final goes to the owner's chat, under his request, once; the note says so", async b => {
  await answer(b, await ask(b), final); await b.pass(20 * 60_000, 20_000);
  assert.deepEqual(said(b), [FINAL]);
  assert.match(inputs(b)[0], /итог этого хода уйдёт владельцу сам/); assert.doesNotMatch(inputs(b)[0], /в чат не уйдёт/);
});
inBench("NO_REPLY and an empty end are silent; a word on the way is not the answer", async b => {
  await answer(b, await ask(b), quiet); assert.deepEqual(said(b), []);
  await answer(b, await ask(b), [{after: 2000}]); assert.deepEqual(said(b), []);
  await answer(b, await ask(b), [{after: 2000, say: "Читаю карточку"}, {after: 3000, tool}, {after: 3000, say: FINAL}]);
  assert.deepEqual(said(b), [FINAL]);
});
inBench("sent by command already: the same words do not go again, anything else does", async b => {
  const by = (text: string): Step => ({after: 2000, run: async () => { const r = await b.cli(THREAD, "send", "--person", "owner", "--text", text); assert.equal(r.exitCode, 0, r.stderr); }, tool});
  await answer(b, await ask(b), [by(FINAL), ...final]); assert.deepEqual(said(b), [FINAL]);
  await answer(b, await ask(b), [by("Сейчас посмотрю"), ...final]); assert.deepEqual(said(b), ["Сейчас посмотрю", FINAL]);
});
inBench("a message of the owner in that turn is answered once", async b => {
  const id = await ask(b);
  let wrote = false;
  await answer(b, id, [{after: 3000, run: async () => { wrote = true; b.say(OWNER, "и спроси про сейф"); }, tool}, {after: 9000, say: "Мира привезёт ключи в 18:00, про сейф спрошу."}]);
  await b.pass(60_000); assert.ok(wrote);
  assert.equal(said(b).filter(text => /18:00/.test(text)).length, 1, JSON.stringify(said(b)));
});
inBench("a turn that broke and was repeated: the final goes once", async b => {
  await answer(b, await ask(b), [{after: 3000, end: "failed"}]);
  assert.deepEqual(said(b).filter(text => text === FINAL), []);
  const original = (b.threads.get(THREAD)!.events as any[]).filter(e => e.type === "client/turn/requested").at(-1).data.requestId;
  b.agent = (_w, at) => at === THREAD ? final : quiet;
  await b.repeat(THREAD, original); await b.pass(60_000);
  assert.equal(said(b).filter(text => text === FINAL).length, 1, JSON.stringify(said(b)));
  assert.doesNotMatch(inputs(b).join("\n"), /подтред/, "a person's answer is no subthread's word, in the repeat too");
});
inBench("a file sent by command and the answer in the final: both come", async b => {
  writeFileSync(join(b.dir, "акт.pdf"), "%PDF-1.4 акт");
  await answer(b, await ask(b), [{after: 2000, run: async () => { const r = await b.cli(THREAD, "send", "--person", "owner", "--file", join(b.dir, "акт.pdf")); assert.equal(r.exitCode, 0, r.stderr); }, tool}, ...final]);
  assert.equal(((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendDocument").length, 1); assert.ok(said(b).includes(FINAL), JSON.stringify(said(b)));
});
inBench("the turn has the rights it had: nobody asked, no tools from it, no address of its own", async b => {
  const heard: any[] = [], look = async () => {
    const r = await b.cli(THREAD, "check-data-access"), of = await b.host.harness.behavior.callRpc("resolveThreadCaller", {threadId: THREAD, askedBy: true}) as any;
    heard.push([r.exitCode, r.stdout, r.stderr, of?.askedBy]);
  };
  await answer(b, await ask(b), [{after: 2000, run: look, tool}, ...final]);
  const id = await ask(b);   // the same without the way out
  for (const {key, value} of b.rows(`send:ask:${BOT}:${id}`)) b.put(key, {...value as any, task: undefined});
  await answer(b, id, [{after: 2000, run: look, tool}, ...final]);
  assert.equal(heard.length, 2); assert.deepEqual(heard[0], heard[1]);
  assert.deepEqual(said(b), [], "a question without an address: the final stays"); assert.match(inputs(b)[0], /итог этого хода в чат не уйдёт/);
});
inBench("the thread leads the chat no more: nothing goes there by itself, and it is told to send by command", async b => {
  const id = await ask(b);
  for (const {key, value} of b.rows("chat:binding:")) if ((value as any).threadId === THREAD) b.put(key, {...value as any, topicId: 77});
  await answer(b, id, final); assert.deepEqual(said(b), []); assert.match(inputs(b)[0], /итог этого хода в чат не уйдёт/);
});

const answerOf = (b: Bridge, threadId: string, pluginId = "personal-assistant") =>
  b.host.harness.behavior.callRpc("turnAnswer", {threadId}, {experimental_caller: {kind: "plugin", pluginId}} as any) as Promise<any>;
inBench("turnAnswer: which question, at whose request, and whether there is nobody else in the turn", async b => {
  const id = await ask(b); let got: any, mixed: any;
  await answer(b, id, [{after: 2000, run: async () => { got = await answerOf(b, THREAD); }, tool}, ...quiet]);
  assert.deepEqual(got, {ask: id, askedBy: OWNER, askedByAccess: true, onlyAnswer: true});
  const next = await ask(b);
  await answer(b, next, [{after: 2000, run: () => { b.join(THREAD, [{type: "text", text: "и про сейф"}], {initiator: "agent", senderThreadId: "thr_else"}); }, tool}, {after: 8000, run: async () => { mixed = await answerOf(b, THREAD); }, tool}, ...quiet]);
  assert.equal(mixed.ask, next); assert.equal(mixed.onlyAnswer, false);
  let plain: any = "не спрошено";
  b.agent = (_w, at) => at === THREAD ? [{after: 1500, run: async () => { plain = await answerOf(b, THREAD); }, tool}, ...quiet] : quiet;
  b.say(OWNER, "привет"); await b.pass(15_000); assert.equal(plain, null);
  await assert.rejects(answerOf(b, THREAD, "other-plugin"));
});

inBench("asked from a person's chat: an outsider's answer is refused aloud, told of by --status without the words, and passed on once there is access", async b => {
  let r: any; const GROUP = -1001, heard: string[] = [];
  b.put(`visibility:${BOT}:privacy`, false); b.access(GROUP, {data: "internal", workingTools: true});
  b.agent = (_w, at) => at !== MIRAS || r ? quiet : [{after: 1500, run: async () => { r = await b.cli(MIRAS, "send", "--chat", String(GROUP), "--ask", "--text", "Какой номер пункта?"); }, tool}, ...quiet];
  b.say(MIRA, "спроси номер в «Стройке»"); await b.pass(15_000); assert.equal(r?.exitCode, 0, r?.stderr);
  const id = JSON.parse(r.stdout).ask, status = async () => JSON.parse((await b.cli(MIRAS, "ask-outcome", "--status", "--ask", id)).stdout!);
  const pass = async () => {
    let done: any; heard.length = 0;
    b.agent = (w, at) => at === MIRAS ? (heard.push(JSON.stringify(w)), quiet) : at === "thr_group" && !done ? [{after: 2000, run: async () => { done = await b.cli("thr_group", "send", "--answer", id, "--text", "Номер 2.7"); }, tool}, ...quiet] : quiet;
    b.say(GUEST, "@bot номер 2.7", {}, GROUP); await b.pass(25_000); return done;
  };
  const before = said(b, MIRA).length, refused = await pass();
  assert.equal(refused.exitCode, 1); assert.match(refused.stderr, /^not_admitted_there: /); assert.equal(heard.length, 0); assert.equal(said(b, MIRA).length, before);
  const told = await status(); assert.match(told.questions[0].says, /ответил человек без доступа к агенту .*, ответ не передан/); assert.doesNotMatch(JSON.stringify(told), /2\.7/);
  assert.equal(told.questions[0].state, "waiting");
  const [row] = b.rows(`send:ask:${BOT}:${id}`); b.put(row.key, {...row.value as any, nothing: true});
  assert.match((await status()).questions[0].says, /сообщить пока нечего/); assert.doesNotMatch(JSON.stringify(await status()), /без доступа/);
  b.put(row.key, row.value);
  b.put(`rights:${BOT}:access`, [...((b.rows(`rights:${BOT}:access`)[0]?.value as any[]) ?? []), {id: GUEST, name: "Гость"}]);
  const passed = await pass(); assert.equal(passed.exitCode, 0, passed.stderr);
  assert.equal(heard.filter(text => text.includes("2.7")).length, 1); assert.equal((await status()).questions[0].state, "answered");
});
