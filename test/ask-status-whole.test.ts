// С183: the conversation that asked a person learns from the bridge whether there is an answer; no other one does.
import test from "node:test";
import assert from "node:assert/strict";
import {BOT, Bridge, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

const EMPLOYEE = {installKind: "employee", leadsChatsByDefault: "no"};   // answers people without access in its groups too
const inBench = (name: string, run: (b: Bridge) => Promise<void>, settings = {}) => test(name, async () => {
  const b = await Bridge.open(settings);
  try {
    const group = b.rows(`group:policy:${GROUP}:0`)[0].value as any;
    b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
    b.put(`group:policy:${MIRA}:0`, {...group, threadId: "thr_mira", chatId: MIRA, topicId: 0, privateChat: true, requireMention: false, revision: "r-mira"});
    b.thread("thr_sub", {parentThreadId: "thr_group"}); b.thread("thr_osub", {parentThreadId: "thr_owner"}); b.thread("thr_plain");
    b.start(); await b.pass(2000); await run(b);
  } finally { await b.close(); }
});
/** The agent of the thread asks Mira in the turn of the owner's message. */
async function ask(b: Bridge, thread: string, ...more: string[]) {
  let said: any;
  b.agent = (_w, at) => at !== thread ? [{after: 500, say: "NO_REPLY"}] : [{after: 1500, run: async () => { said = await b.cli(thread, "send", "--person", "Мира", "--ask", "--text", "Когда отчёт?", ...more); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(OWNER, thread === "thr_group" ? "@bot узнай у Миры" : "узнай у Миры", {}, thread === "thr_group" ? GROUP : OWNER); await b.pass(15_000);
  assert.ok(said, "the agent ran the command");
  return said as {exitCode: number; stdout?: string; stderr?: string};
}
const status = async (b: Bridge, thread: string, ...more: string[]) => {
  const r = await b.cli(thread, "ask-outcome", "--status", ...more);
  return {code: r.exitCode, error: r.stderr, ...(r.stdout && JSON.parse(r.stdout))} as any;
};
/** The status as the agent of the group reads it in a turn of these people's messages. */
async function statusFor(b: Bridge, thread: string, chat: number, ...people: number[]) {
  let said: any;
  b.agent = (_w, at) => at !== thread ? [{after: 500, say: "NO_REPLY"}] : [{after: 4000, run: async () => { said = await status(b, thread); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  for (const from of people) { b.say(from, chat < 0 ? "@bot есть ответ?" : "есть ответ?", {}, chat); await b.pass(700); }
  await b.pass(15_000); assert.ok(said, "the agent ran the command");
  return said;
}
/** Mira writes; the agent of her chat passes the words on (or tries to). */
async function answer(b: Bridge, id: string, words: string) {
  let said: any;
  b.agent = (_w, at) => at !== "thr_mira" ? [{after: 500, say: "Понял."}] : [{after: 1000, run: async () => { said = await b.cli("thr_mira", "send", "--answer", id, "--text", words); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, words); await b.pass(15_000);
  return said;
}

inBench("no answer yet, then the term passes, then the answer: each is told as it is", async b => {
  const sent = await ask(b, "thr_group", "--until", "1h"); assert.equal(sent.exitCode, 0, sent.stderr);
  const {ask: id, status: hint} = JSON.parse(sent.stdout!);
  assert.match(hint, new RegExp(`ask-outcome --status --ask ${id}`)); assert.match(hint, /не пиши в её задании «сообщи и закрой дело»/);
  const first = await statusFor(b, "thr_group", GROUP, MIRA);
  assert.deepEqual(first.questions.map((q: any) => [q.ask, q.to, q.question, q.delivered, q.state, q.termPassed]), [[id, "Мира", "Когда отчёт?", "yes", "waiting", undefined]]);
  assert.match(first.questions[0].says, /Мира, спрошено сегодня в .*ответа пока нет, вопрос доставлен, ждём до/);
  b.agent = () => [{after: 500, say: "NO_REPLY"}];
  await b.pass(3700_000, 5000);
  const late = await status(b, "thr_group", "--ask", id);
  assert.equal(late.questions[0].state, "waiting"); assert.equal(late.questions[0].termPassed, true);
  assert.match(late.questions[0].says, /ответа пока нет.*срок прошёл/); assert.match(late.note, /что сделаешь дальше и когда посмотришь снова.*перенеси проверку.*Дело не закрывай/);
  assert.equal((await answer(b, id, "В среду")).exitCode, 0);
  const done = await status(b, "thr_group");
  assert.equal(done.questions[0].state, "answered"); assert.ok(done.questions[0].answered);
  assert.match(done.note, /не переспрашивай.*один раз спроси того же человека/); assert.doesNotMatch(JSON.stringify(done), /среду/);   // the answer came as a turn of its own
});

inBench("what the person wrote before the question is no answer; their other words are not told", async b => {
  b.agent = () => [{after: 500, say: "Привет."}]; b.say(MIRA, "у меня секрет"); await b.pass(10_000);
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  const early = await b.cli("thr_mira", "send", "--answer", id, "--text", "у меня секрет");
  assert.equal(early.exitCode, 1); assert.match(early.stderr!, /ещё ничего не написал/);
  b.agent = () => [{after: 500, say: "Хорошо."}]; b.say(MIRA, "ещё один секрет"); await b.pass(10_000);   // written after, but about something else
  const seen = await status(b, "thr_group");
  assert.equal(seen.questions[0].state, "waiting"); assert.doesNotMatch(JSON.stringify(seen), /секрет/);
});

inBench("an answer the person asked to keep is an answer: the fact goes back, the words do not", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  let kept: any, got = ""; const wrong: any[] = [];
  b.agent = (w, at) => at !== "thr_mira" ? (got += JSON.stringify(w), [{after: 500, say: "Ответ получен. Решение уточните у Миры."}]) : [{after: 1000, run: async () => {
    for (const more of [["--text", "В среду"], ["--ask"]]) wrong.push(await b.cli("thr_mira", "send", "--answer", id, "--kept", ...more));
    wrong.push(await b.cli("thr_mira", "send", "--person", "owner", "--kept"));
    kept = await b.cli("thr_mira", "send", "--answer", id, "--kept"); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, "В среду, но туда не говори"); await b.pass(20_000);
  assert.deepEqual(wrong.map(r => r.exitCode), [2, 2, 2]);
  assert.equal(kept.exitCode, 0, kept.stderr);
  assert.match(got, /Ответ получен, самих слов здесь не будет.*Мира/); assert.doesNotMatch(got, /среду|туда не говори/);
  const seen = await status(b, "thr_group");
  assert.equal(seen.questions[0].state, "answered"); assert.equal(seen.questions[0].ask_person, true); assert.doesNotMatch(JSON.stringify(seen), /kept/);
  assert.match(seen.note, /Решение уточните у/); assert.doesNotMatch(JSON.stringify(seen), /среду|пришёл сюда отдельным ходом/);
});

inBench("asked to keep even that they answered: neither «answered» nor «no answer», at the term too; the words may come later", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group", "--until", "1h")).stdout!);
  let done: any, got = ""; const wrong: any[] = [];
  const mira = (...how: string[]) => { b.agent = (w, at) => at !== "thr_mira" ? (got += JSON.stringify(w), [{after: 500, say: "NO_REPLY"}])
    : [{after: 1000, run: async () => { done = await b.cli("thr_mira", "send", "--answer", id, ...how); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}]; };
  mira("--nothing-yet", "--kept"); b.say(MIRA, "В среду, и что я ответила, не говори"); await b.pass(15_000); wrong.push(done.exitCode);
  mira("--nothing-yet"); b.say(MIRA, "Договорились?"); await b.pass(15_000);
  assert.deepEqual(wrong, [2]); assert.equal(done.exitCode, 0, done.stderr);
  assert.equal(got, "", "the asking conversation is not told at that moment");
  const seen = await status(b, "thr_group");
  assert.equal(seen.questions[0].state, "nothing_to_tell"); assert.match(seen.note, /ровно «По этому вопросу сообщить пока нечего».*он ответил.*чего ждём.*какой статус.*не «ждём…».*из карточки дела не повторяй.*дело не закрывай/);
  assert.doesNotMatch(JSON.stringify(seen.questions[0]), /среду|ответ|kept|nothing"/i);
  await b.pass(3700_000, 5000);
  assert.match(got, /Срок вопроса прошёл.*По этому вопросу сообщить пока нечего/); assert.doesNotMatch(got, /Ответа пока нет|среду/);
  const passed = await status(b, "thr_group"); assert.equal(passed.questions[0].state, "nothing_to_tell"); assert.doesNotMatch(JSON.stringify(passed), /ответа пока нет/);
  mira("--text", "В среду"); b.say(MIRA, "Теперь можно: в среду"); await b.pass(15_000);
  assert.equal(done.exitCode, 0, done.stderr); assert.match(got, /В среду/);
  assert.equal((await status(b, "thr_group")).questions[0].state, "answered");
});

inBench("nothing to tell stays so after the question's time is over; plain silence is told as before", async b => {
  const {ask: quiet} = JSON.parse((await ask(b, "thr_group", "--until", "1h")).stdout!);
  let done: any;
  b.agent = (_w, at) => at !== "thr_mira" ? [{after: 500, say: "NO_REPLY"}] : [{after: 1000, run: async () => { done = await b.cli("thr_mira", "send", "--answer", quiet, "--nothing-yet"); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, "ок, посмотрю"); await b.pass(15_000); assert.equal(done.exitCode, 0, done.stderr);
  const kept = b.rows(`send:ask:${BOT}:${quiet}`)[0].value as any, silent = {...kept, id: "11111111", nothing: undefined, question: "А кто?"}, week = 11 * 86400_000;
  const put = (...asks: any[]) => asks.forEach(q => b.put(`send:ask:${BOT}:${q.id}`, q));
  const states = async () => Object.fromEntries((await status(b, "thr_group")).questions.map((q: any) => [q.ask, q.state]));
  put(silent); assert.deepEqual(await states(), {[quiet]: "nothing_to_tell", 11111111: "waiting"});
  put(...[kept, silent].map(q => ({...q, at: q.at - week, until: q.until - week, late: true})));
  assert.deepEqual(await states(), {[quiet]: "nothing_to_tell", 11111111: "closed_without_answer"});
});

/** A person's reaction to a message of the bot in their private chat; none — taken off. */
const react = (b: Bridge, from: number, message: number, ...emoji: string[]) => b.raw({message_reaction: {chat: {id: from, type: "private"}, message_id: message,
  user: {id: from, is_bot: false, first_name: "Человек"}, date: Math.floor(Date.now() / 1000), old_reaction: [], new_reaction: emoji.map(e => ({type: "emoji", emoji: e}))}});

inBench("a reaction to the question is «seen», not an answer; it wakes nobody, a removed one is not told", async b => {
  const {ask: id, messageId} = JSON.parse((await ask(b, "thr_group", "--until", "1h")).stdout!);
  let turns = 0; b.agent = () => (turns++, [{after: 500, say: "NO_REPLY"}]);
  const one = async () => { const agent = b.agent, s = await statusFor(b, "thr_group", GROUP, MIRA); b.agent = agent; return {...s.questions[0], note: s.note}; };
  react(b, OWNER, messageId, "🔥"); react(b, MIRA, messageId + 500, "🔥"); await b.pass(5000);   // another person's, and on another message
  assert.equal((await one()).reaction, undefined);
  react(b, MIRA, messageId, "👍"); await b.pass(20_000);
  assert.equal(turns, 0, "no turn from a reaction");
  const seen = await one(); assert.equal(seen.state, "waiting"); assert.deepEqual(seen.reaction, ["👍"]); assert.ok(seen.reacted);
  assert.match(seen.says, /увидел, поставил 👍 сегодня в \d\d:\d\d, словами не ответил, ждём до/); assert.doesNotMatch(seen.says, /ответа пока нет/);
  assert.match(seen.note, /не ответ и не «сделано».*проверь по источнику.*коротко уточни/);
  react(b, MIRA, messageId); await b.pass(5000);
  const off = await one(); assert.equal(off.reaction, undefined); assert.match(off.says, /ответа пока нет/); assert.doesNotMatch(JSON.stringify(off), /👍/);
  react(b, MIRA, messageId, "👍"); await b.pass(3700_000, 5000);
  assert.match((await one()).says, /поставил 👍.*словами не ответил, срок прошёл/);
  let done: any;
  b.agent = (_w, at) => at !== "thr_mira" ? [{after: 500, say: "NO_REPLY"}] : [{after: 1000, run: async () => { done = await b.cli("thr_mira", "send", "--answer", id, "--nothing-yet"); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, "ок, посмотрю"); await b.pass(15_000); assert.equal(done.exitCode, 0, done.stderr);
  const quiet = await one(); assert.equal(quiet.state, "nothing_to_tell"); assert.doesNotMatch(JSON.stringify(quiet), /👍|reaction|reacted|увидел/);
  await answer(b, id, "В среду");
  const answered = await one(); assert.equal(answered.state, "answered"); assert.doesNotMatch(JSON.stringify(answered), /👍|увидел/);
});

inBench("a turn with a person without access is not told of the reaction", async b => {
  const {messageId} = JSON.parse((await ask(b, "thr_group")).stdout!);
  b.agent = () => [{after: 500, say: "NO_REPLY"}]; react(b, MIRA, messageId, "👍"); await b.pass(5000);
  assert.deepEqual((await statusFor(b, "thr_group", GROUP, MIRA)).questions[0].reaction, ["👍"]);
  for (const people of [[GUEST], [MIRA, GUEST]]) {
    const seen = await statusFor(b, "thr_group", GROUP, ...people);
    assert.equal(seen.questions[0].state, "waiting"); assert.doesNotMatch(JSON.stringify(seen), /👍|reaction|reacted|увидел/);
  }
}, EMPLOYEE);

inBench("only the conversation that asked sees the question, its subthread too", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  assert.equal((await status(b, "thr_sub")).questions[0].ask, id);
  for (const other of ["thr_other", "thr_owner", "thr_osub", "thr_mira", "thr_plain"]) {
    assert.deepEqual((await status(b, other)).questions, [], other);
    const named = await status(b, other, "--ask", id), none = await status(b, other, "--ask", "00000000");
    assert.equal(named.code, 1, other); assert.equal(named.error, none.error);   // a foreign one and none at all look alike
  }
});

inBench("a question from the owner's chat is seen there and from its subthread, not from a group that thread leads", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_owner")).stdout!);
  assert.equal((await status(b, "thr_owner")).questions[0].ask, id);
  assert.equal((await status(b, "thr_osub")).questions[0].ask, id);
  assert.deepEqual((await status(b, "thr_group")).questions, []);
  // The thread leads a group now: people there read its place.
  b.del("chat:binding:0"); b.put("group:thread:thr_owner", `group:policy:${GROUP}:0`);
  b.put(`group:policy:${GROUP}:0`, {...b.rows(`group:policy:${GROUP}:0`)[0].value as any, threadId: "thr_owner"});
  assert.deepEqual((await status(b, "thr_owner")).questions, []);
});

inBench("a question Telegram refused, one with an unknown outcome, and one taken back", async b => {
  b.fail = (m, body) => m === "sendMessage" && body.chat_id === MIRA ? {code: 403, description: "Forbidden: bot was blocked by the user"} : undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 1);
  assert.deepEqual((await status(b, "thr_group")).questions.map((q: any) => [q.delivered, q.state]), [["no", "not_delivered"]]);
  b.fail = (m, body) => m === "sendMessage" && body.chat_id === MIRA ? "network" : undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 1);
  assert.deepEqual((await status(b, "thr_group")).questions.map((q: any) => [q.delivered, q.state]), [["unknown", "waiting"]]);
  b.fail = () => undefined;
  assert.equal((await ask(b, "thr_group")).exitCode, 0);
  const [q] = (await status(b, "thr_group")).questions; assert.deepEqual([q.delivered, q.state], ["yes", "waiting"]);
  const own = await b.cli("thr_group", "send", "--person", "owner", "--ask", "--text", "Можно?");
  assert.equal(own.exitCode, 0, own.stderr);
  const {ask: id} = JSON.parse(own.stdout!);
  assert.equal((await status(b, "thr_group", "--ask", id)).questions[0].to, "владелец");
  assert.equal((await b.cli("thr_group", "ask-outcome", "--withdraw", "--ask", id)).exitCode, 0);
  assert.equal((await status(b, "thr_group", "--ask", id)).questions[0].state, "withdrawn");
  assert.equal(b.rows(`ask:closed:${BOT}:`).length, 1);
});

inBench("the words of a group's question are for people with access; a guest's turn learns only whom, when and whether", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  for (const [people, words] of [[[GUEST], false], [[MIRA, GUEST], false], [[MIRA], true], [[OWNER], true]] as [number[], boolean][]) {
    const seen = await statusFor(b, "thr_group", GROUP, ...people);
    assert.equal(seen.questions[0].question, words ? "Когда отчёт?" : undefined, people.join());
    assert.deepEqual([seen.questions[0].ask, seen.questions[0].to, seen.questions[0].state], [id, "Мира", "waiting"]);
    assert.equal(/людям|люди с доступом/.test(seen.note), !words);
  }
  assert.equal((await status(b, "thr_group")).questions[0].question, undefined);   // nobody known asks now
}, EMPLOYEE);

inBench("a schedule's run in the group: the words are there when the one who set it has access", async b => {
  await ask(b, "thr_group");
  for (const [by, words] of [[MIRA, true], [GUEST, false]] as const) {
    const auto = by === MIRA ? "auto_mira" : "auto_guest"; let said: any;
    b.schedules.push({id: auto, name: "Проверка", thread: "thr_group", enabled: true});
    b.put(`schedule:req:${BOT}:thr_group:${auto}`, by);
    b.agent = () => [{after: 1500, run: async () => { said = await status(b, "thr_group"); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
    await b.due("thr_group", auto); await b.pass(15_000);
    assert.equal(said.questions[0].state, "waiting"); assert.equal(!!said.questions[0].question, words, auto);
  }
});

inBench("what a subthread asked for the owner's chat is seen by the chat itself; an old one is not shown at all", async b => {
  const sent = await b.cli("thr_osub", "send", "--person", "Мира", "--ask", "--text", "Когда отчёт?"); assert.equal(sent.exitCode, 0, sent.stderr);
  const {ask: id} = JSON.parse(sent.stdout!);
  assert.equal((await status(b, "thr_owner")).questions[0].ask, id);
  assert.deepEqual((await status(b, "thr_plain")).questions, []);
  assert.equal((await answer(b, id, "В среду")).exitCode, 0);
  assert.doesNotMatch(JSON.stringify(b.rows("ask:closed:")), /среду/);
  const [{key, value}] = b.rows("ask:closed:") as any[], old = Date.now() - 31 * 86400_000;
  b.put(key, {...value, at: old, ask: {...value.ask, at: old}});
  assert.equal((await status(b, "thr_owner", "--ask", id)).code, 1);
});

inBench("the group got a new number: its questions are still its own", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!);
  b.raw({message: {message_id: 9000, date: Math.floor(Date.now() / 1000), chat: {id: GROUP, type: "group", title: "Стройка"}, from: {id: OWNER, is_bot: false, first_name: "Владелец"}, migrate_to_chat_id: -1007}});
  await b.pass(2000);
  assert.equal((await status(b, "thr_group", "--ask", id)).questions[0].state, "waiting");
});

inBench("an answer without a text — a contact — is passed on", async b => {
  const {ask: id} = JSON.parse((await ask(b, "thr_group")).stdout!); let said: any;
  b.agent = (_w, at) => at !== "thr_mira" ? [{after: 500, say: "Понял."}] : [{after: 1000, run: async () => { said = await b.cli("thr_mira", "send", "--answer", id, "--text", "Прислала контакт"); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(MIRA, undefined, {contact: {phone_number: "+70000000000", first_name: "Пётр"}}); await b.pass(15_000);
  if (said) assert.equal(said.exitCode, 0, said.stderr);   // where such a message begins a turn
  else assert.equal((await status(b, "thr_group")).questions[0].state, "waiting");
});
