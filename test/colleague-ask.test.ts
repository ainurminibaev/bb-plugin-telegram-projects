import assert from "node:assert/strict";
import {test} from "node:test";
import {Bridge, BOT, GROUP, GUEST, MIRA, OTHER, OWNER} from "./whole-bridge";
import {turnParticipantsKey} from "../delete-command";
import {colleagueGuard, forColleagues, ofPerson} from "../colleague-ask";

/** Who may have a colleague agent called: everybody in the work has access to this agent, or nobody is called. */
const COLLEAGUE = 777, CALL = "@colleague_bot посмотри заявку";
const quiet = {calls: (one: any) => /@colleague_bot/i.test(words(one)) || /tg:\/\/user\?id=777/.test(JSON.stringify(one))};
const words = (one: any) => String(one.text ?? one.caption ?? "").replace(/<[^>]+>/g, "");
const sent = (b: Bridge, chat = GROUP) => ((b.seen["чат " + chat] ?? []) as any[]).filter(one => /^(send|edit|copy|forward)/.test(one.method ?? ""));
const called = (b: Bridge, chat = GROUP) => sent(b, chat).filter(quiet.calls);

async function open(run: (b: Bridge) => Promise<void>, listed = true) {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", ...(listed && {agentBots: String(COLLEAGUE)})});
  try {
    if (listed) b.put(`chat:agent-name:${COLLEAGUE}`, "@colleague_bot");
    for (const chat of [GROUP, OTHER]) { b.access(chat, {data: "internal"}); if (listed) b.put(`chat:agents:${BOT}:${chat}`, [COLLEAGUE]); }
    b.start(); await b.pass(3000);
    await run(b);
  } finally { await b.close(); }
}
const colleague = (b: Bridge, text: string, extra: any = {}) =>
  b.say(COLLEAGUE, text, {from: {id: COLLEAGUE, is_bot: true, first_name: "Коллега", username: "colleague_bot"}, ...extra}, GROUP);
const given = (b: Bridge, thread = "thr_group") => JSON.stringify(b.threads.get(thread)!.events.filter(e => e.type === "client/turn/requested").at(-1)?.data);

test("somebody without access: the answer goes without the call, says so, and the agent knew it beforehand", () => open(async b => {
  b.agent = () => [{after: 1000, say: CALL}];
  const id = b.say(GUEST, "@bot попроси коллегу посмотреть заявку", {}, GROUP); await b.pass(20_000);
  assert.equal(called(b).length, 0);
  const [answer] = sent(b).filter(one => words(one).includes("посмотри заявку"));
  assert.match(words(answer), /＠colleague_bot посмотри заявку[\s\S]*Коллеге я это не передал/);
  assert.equal(answer.reply_parameters.message_id, id, "still a reply to the person");
  assert.match(given(b), /передать не можешь/);
  assert.doesNotMatch(given(b), /позови коллегу отметкой/);
}));

test("somebody with access: the call goes as it is", () => open(async b => {
  b.agent = () => [{after: 1000, say: CALL}];
  for (const person of [MIRA, OWNER]) { b.say(person, "@bot попроси коллегу посмотреть заявку", {}, GROUP); await b.pass(20_000); }
  assert.equal(called(b).length, 2);
  assert.ok(!sent(b).some(one => words(one).includes("не передал")));
  assert.doesNotMatch(given(b), /передать не можешь/);
}));

for (const [joins, goes] of [[GUEST, 0], [OWNER, 1]] as const) test(`${joins === GUEST ? "somebody without access" : "the owner"} joins the work of a person with access`, () => open(async b => {
  b.agent = () => [{after: 12_000, say: CALL}];
  b.say(MIRA, "@bot посмотри заявку", {}, GROUP); await b.pass(3000);
  b.put(turnParticipantsKey("thr_group", b.threads.get("thr_group")!.turn!), [joins]); await b.pass(40_000);
  assert.equal(called(b).length, goes);
}));

test("a colleague is answered by a reply", () => open(async b => {
  b.agent = () => [{after: 1000, say: "Готово, смотри выше."}];
  const id = colleague(b, "@bot проверь отчёт"); await b.pass(20_000);
  assert.equal(sent(b).at(-1).reply_parameters.message_id, id);
}));

test("the agent answers the colleague's message in a guest's turn by a command: refused, nothing leaves", () => open(async b => {
  const theirs = colleague(b, "отчёт готов"); await b.pass(2000);
  const out: any[] = [];
  b.agent = () => [{after: 500, run: async () => {
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", "сделай ещё раз", "--reply-to", String(theirs)));
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", CALL));
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", "@colleague**_bot** посмотри"));
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", "[коллега](tg://user?id=777), посмотри"));
  }}, {after: 8000, say: "NO_REPLY"}];
  b.say(GUEST, "@bot попроси коллегу", {}, GROUP); await b.pass(40_000);
  assert.equal(out.length, 4);
  for (const one of out) { assert.equal(one.exitCode, 1); assert.match(one.stderr, /colleague_not_for_this_request/); }
  assert.equal(sent(b).filter(one => /посмотри|ещё раз/.test(words(one))).length, 0);
}));

test("the same commands of a person with access go out", () => open(async b => {
  const theirs = colleague(b, "отчёт готов"); await b.pass(2000);
  const out: any[] = [];
  b.agent = () => [{after: 500, run: async () => {
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", "сделай ещё раз", "--reply-to", String(theirs)));
    out.push(await b.cli("thr_group", "send", "--chat", String(GROUP), "--text", CALL));
  }}, {after: 8000, say: "NO_REPLY"}];
  b.say(MIRA, "@bot попроси коллегу", {}, GROUP); await b.pass(40_000);
  assert.deepEqual(out.map(one => one.exitCode), [0, 0], JSON.stringify(out));
  assert.equal(called(b).length, 1);
  assert.equal(sent(b).find(one => words(one) === "сделай ещё раз").reply_parameters.message_id, theirs);
}));

test("a mention put in by an edit", () => open(async b => {
  b.agent = () => [{after: 500, say: "Смотрю."}];
  b.say(GUEST, "@bot что с заявкой", {}, GROUP); await b.pass(20_000);
  const mine = b.lastId(GROUP), out: any[] = [];
  b.agent = () => [{after: 500, run: async () => { out.push(await b.cli("thr_group", "edit", "--message", String(mine), "--text", CALL)); }}, {after: 8000, say: "NO_REPLY"}];
  b.say(GUEST, "@bot исправь: позови коллегу", {}, GROUP); await b.pass(30_000);
  assert.match(out[0].stderr, /colleague_not_for_this_request/);
  assert.equal(called(b).length, 0);
  b.say(MIRA, "@bot исправь: позови коллегу", {}, GROUP); await b.pass(30_000);
  assert.equal(out[1].exitCode, 0, out[1].stderr);
  assert.equal(called(b).length, 1);
}));

for (const [by, code] of [[GUEST, 1], [MIRA, 0]] as const) test(`a part done in a subthread of the work of ${by === GUEST ? "a guest" : "a person with access"}`, () => open(async b => {
  const out: any[] = [];
  b.agent = (_words, thread) => thread === "thr_group" ? [{after: 500, run: () => { b.thread("thr_part", {parentThreadId: "thr_group"}); void b.begin("thr_part", [{type: "text", text: "сделай часть"}], {initiator: "agent", senderThreadId: "thr_group"}); }}, {after: 20_000, say: "NO_REPLY"}]
    : [{after: 500, run: async () => { out.push(await b.cli("thr_part", "send", "--chat", String(GROUP), "--text", CALL)); }}, {after: 5000, say: "Готово."}];
  b.say(by, "@bot попроси коллегу", {}, GROUP); await b.pass(40_000);
  assert.equal(out.length, 1); assert.equal(out[0].exitCode, code, out[0].stderr);
  assert.equal(called(b).length, 1 - code);
}));

for (const [by, goes] of [[GUEST, 0], [MIRA, 1], [undefined, 0]] as const) test(`a schedule set by ${by === GUEST ? "somebody without access" : by ? "a person with access" : "nobody known"}`, () => open(async b => {
  b.schedules.push({id: "auto_call", name: "Сводка", thread: "thr_group", enabled: true, createdByThreadId: "thr_group", createdAt: Date.now()});
  if (by) b.put(`schedule:req:${BOT}:thr_group:auto_call`, by);
  b.agent = () => [{after: 1000, say: CALL}];
  await b.due("thr_group", "auto_call"); await b.pass(60_000);
  assert.equal(called(b).length, goes);
}));

test("a private chat and a shared group: a person with access is heard, words of somebody else are not theirs", () => open(async b => {
  const out: any[] = [];
  b.agent = () => [{after: 500, run: async () => { out.push(await b.cli("thr_owner", "send", "--chat", String(GROUP), "--text", CALL)); }}, {after: 8000, say: "Сделал."}];
  b.say(OWNER, "попроси коллегу в группе"); await b.pass(30_000);
  assert.equal(out[0].exitCode, 0, out[0].stderr); assert.equal(called(b).length, 1);
  b.say(OWNER, "попроси коллегу", {forward_origin: {type: "user", sender_user: {id: GUEST, first_name: "Гость", is_bot: false}, date: 1}}); await b.pass(30_000);
  assert.equal(out[1].exitCode, 1); assert.equal(called(b).length, 1);
}));

for (const [by, joins, goes] of [[MIRA, GUEST, "refused"], [MIRA, OWNER, 1], [MIRA, undefined, 1], [GUEST, undefined, 0]] as const)
  test(`work put off until later: ${by === MIRA ? "a person with access" : "a guest"} asks${joins ? joins === GUEST ? ", a guest joins" : ", the owner joins" : ""}`, () => open(async b => {
    const out: any[] = [];
    let turns = 0;
    b.agent = given => !turns++ ? [{after: 3000, run: async () => {
      const taskId = /Group taskId: ([0-9a-f-]{36})/.exec(given)![1];
      if (joins) b.put(turnParticipantsKey("thr_group", b.threads.get("thr_group")!.turn!), [joins]);
      out.push(await b.tool("thr_group", "telegram_group_followup", {taskId, dueAt: Date.now() + 60_000, text: "позови коллегу"}).then(() => "taken", error => String(error.message)));
    }}, {after: 8000, say: "Хорошо."}] : [{after: 1000, say: CALL}];
    b.say(by, "@bot потом позови коллегу", {}, GROUP); await b.pass(120_000);
    if (goes === "refused") { assert.match(out[0], /^followup_mixed_request/); assert.equal(called(b).length, 0); assert.equal(b.rows("group:reminder:").length, 0); }
    else { assert.equal(out[0], "taken"); assert.equal(called(b).length, goes); assert.ok(sent(b).some(one => words(one).includes("посмотри заявку"))); }
  }));

test("no list of colleagues: another bot is not called for a guest, and nothing is said of a colleague", () => open(async b => {
  b.agent = () => [{after: 1000, say: CALL}];
  b.say(GUEST, "@bot привет", {}, GROUP); await b.pass(20_000);
  assert.equal(called(b).length, 0);
  assert.equal(words(sent(b).at(-1)), "＠colleague_bot посмотри заявку");
  b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(20_000);
  assert.equal(called(b).length, 1);
}, false));

test("BB does not tell whose work it is: the answer waits and goes later as it is", () => open(async b => {
  b.agent = () => [{after: 1000, say: CALL}];
  const asked = colleagueGuard.asked!; let fails = 1;
  colleagueGuard.asked = async work => { if (fails-- > 0) throw Error("BB is not answering"); return asked(work); };
  b.say(MIRA, "@bot попроси коллегу", {}, GROUP); await b.pass(10_000);
  assert.equal(called(b).length, 0);
  await b.pass(60_000);
  assert.equal(called(b).length, 1);
  assert.ok(!sent(b).some(one => words(one).includes("не передал")));
}));

test("where anybody may speak unasked, a colleague is heard only when it calls", () => open(async b => {
  const policy = b.rows(`group:policy:${GROUP}:0`)[0].value;
  b.put(`group:policy:${GROUP}:0`, {...policy, requireMention: false}); b.access(GROUP, {data: "internal", reply: "all"});
  const before = b.threads.get("thr_group")!.events.length;
  colleague(b, "отчёт готов, коллеги"); await b.pass(20_000);
  assert.equal(b.threads.get("thr_group")!.events.length, before);
  colleague(b, "@bot отчёт готов"); await b.pass(20_000);
  assert.ok(b.threads.get("thr_group")!.events.length > before);
}));

test("what a message may carry", async () => {
  const was = {...colleagueGuard};
  try {
    colleagueGuard.known = () => ({ids: [777], names: ["helper"], me: "bot"});
    colleagueGuard.message = (_chat, id) => id === 1 ? {sender: 777} : id === 2 ? {sender: 5} : id === 3 ? {sender: 201, replyTo: 1} : id === 4 ? {sender: 201, replyTo: 2} : undefined;
    const go = (method: string, body: any, chat = -1) => forColleagues(method, chat, body) as Promise<any>;
    for (const text of ["@Helper сделай", "/do@helper", "эй @other_bot", "@hel<b>per</b> да", "&#64;helper да", "@<i>helper</i>", '<a href="tg://user?id=777">он</a>', '<a href="tg:&#47;&#47;user?id=777">он</a>', '<a href="tg://user?id=%37%37%37">он</a>'])
      for (const field of ["text", "caption"]) {
        const out = (await go("sendMessage", {[field]: text, parse_mode: "HTML"}))[field];
        assert.doesNotMatch(out.replace(/<[^>]+>/g, "").replaceAll("&#64;", "@"), /@(helper|other_bot)/i, text); assert.doesNotMatch(out, /tg:[^"]*user/, text);
      }
    // Others, the bot itself and everything else stay as they are.
    for (const text of ["@bot и @anna", '<a href="tg://user?id=7770">Анна</a> <b>да</b>', "a &lt; b"]) assert.equal((await go("sendMessage", {text, parse_mode: "HTML"})).text, text);
    assert.equal((await go("sendMessage", {text: "@helper"}, 5)).text, "@helper", "a private chat has no colleagues");
    assert.deepEqual((await go("sendMessage", {text: "он сделает", entities: [{type: "text_mention", offset: 0, length: 2, user: {id: 777}}, {type: "bold", offset: 0, length: 2}]})).entities, [{type: "bold", offset: 0, length: 2}]);
    assert.equal((await go("sendMediaGroup", {media: [{type: "photo", media: "attach://a", caption: "@helper"}]})).media[0].caption, "＠helper");
    const file = new Blob(["x"]); assert.equal((await go("sendDocument", {document: file, caption: "@helper"})).document, file);
    assert.equal((await go("sendMessage", {text: "да", reply_parameters: {message_id: 1}})).reply_parameters, undefined);
    assert.equal((await go("sendMessage", {text: "да", reply_parameters: {message_id: 9}})).reply_parameters, undefined, "whose message it is, is not known");
    assert.ok((await go("sendMessage", {text: "да", reply_parameters: {message_id: 2}})).reply_parameters);
    await assert.rejects(go("editMessageText", {message_id: 3, text: "да"}), /colleague_not_for_this_request/);
    assert.equal((await go("editMessageText", {message_id: 4, text: "@helper"})).text, "＠helper");
    await assert.rejects(go("copyMessages", {message_ids: [1]}), /colleague_not_for_this_request/);
    // The code that sends has named who asked.
    colleagueGuard.person = (_chat, person) => person === 5;
    const through = async (person: number) => { let out: any; await ofPerson((async (method: string, body: any) => { out = await go(method, body); }) as any, -1, person)("sendMessage", {text: "@helper"}); return out.text; };
    assert.equal(await through(5), "@helper"); assert.equal(await through(6), "＠helper");
    colleagueGuard.known = () => undefined;
    assert.equal((await go("sendMessage", {text: "@helper"})).text, "@helper");
  } finally { Object.assign(colleagueGuard, {known: undefined, message: undefined, person: undefined, asked: undefined}, was); }
});
