// С158 on the whole bridge: the model's limit is used up, messages keep coming, the limit opens. BB keeps one repeat of a
// thread's last broken turn and drops it for anything newer, as BB 0.52 does; the platform lets the repeat go.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {sendParticipants} from "../delete-command";
import {topicModeKey} from "../topic-mode";

const H = 3600_000, thread = "thr_group";
beforeEach(forgetUsage);
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const said = (b: Bridge, chat = GROUP) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage").map(m => ({text: String(m.text), to: m.reply_parameters?.message_id}));
const lines = (b: Bridge, chat = GROUP) => said(b, chat).filter(m => /Кончился лимит/.test(m.text));
const answers = (b: Bridge, chat = GROUP) => said(b, chat).filter(m => !/Кончился лимит|^⏳/.test(m.text));
const given = (b: Bridge, id = thread) => ((b.seen["агент " + id] ?? []) as any[]).map(m => m.input.join("\n")).filter(w => !w.startsWith("[bb-telegram-promise-note]"));
/** The clock goes far ahead while nothing but waiting happens. */
const until = async (b: Bridge, at: number) => { if (at > Date.now()) await b.pass(at - Date.now(), 60_000); await b.pass(3000); };
const labelled = (words: string) => [...words.matchAll(/\[telegram-answer:([a-f0-9-]+)\]/g)].map(m => m[1]);
/** An agent that answers the turn and, in marked blocks, everything that joined it since. */
const answering = (b: Bridge, from: number, own: string, joined: string) => () => [{after: 20_000, run: () => {
  const text = [own, ...labelled(given(b).slice(from).join("\n")).map(l => `[telegram-answer:${l}]\n${joined}\n[/telegram-answer]`)].join("\n"), t = b.threads.get(thread)!;
  (b as any).event(t, "item/completed", {item: {id: "said", type: "agentMessage", text}}, t.turn);
}}, {after: 1000}];

test("three messages of two people while the limit is closed: two answers when it opens, nothing twice", bench(async b => {
  b.limited = Date.now() + H / 4;
  const first = b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(8000);
  assert.equal(b.waiting(thread), 1);
  const second = b.say(MIRA, "@bot и по второму дому", {}, GROUP); await b.pass(3000);
  const guest = b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(8000);
  assert.equal(given(b).length, 1, "nothing newer takes the repeat's place");
  assert.equal(b.waiting(thread), 1);
  assert.deepEqual(lines(b).map(l => l.to), [first, guest], "each hears of the limit once");
  assert.match(lines(b)[0].text, /Продолжу сам примерно 23 декабря в 12:1\d МСК, возможно раньше; повторять просьбу не нужно/);
  assert.equal(answers(b).length, 0);
  await until(b, b.limited + 1000);
  b.agent = answering(b, 1, "Обе сметы готовы.", "Сдача в мае.");
  await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]).sort(), [["Обе сметы готовы.", second], ["Сдача в мае.", guest]].sort());
  assert.equal(given(b).length, 3);
  assert.match(given(b).find(w => w.includes("по второму дому"))!, /тот же человек[\s\S]*одним итогом/);
  await b.pass(30 * 60_000, 30_000);
  assert.equal(answers(b).length, 2); assert.equal(given(b).length, 3);
  assert.equal(b.rows(`group:in:${BOT}:`).length, 0);
}));

test("a turn cut off in the middle is carried on and its answer comes once", bench(async b => {
  b.agent = () => [{after: 60_000, say: "не дойдёт"}];
  const ask = b.say(MIRA, "@bot собери отчёт", {}, GROUP); await b.pass(10_000);
  b.limited = Date.now() + H; b.cut(thread); await b.pass(8000);
  assert.equal(lines(b).length, 1); assert.equal(b.waiting(thread), 1);
  b.agent = () => [{after: 3000, say: "Отчёт готов."}];
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(15_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Отчёт готов.", ask]]);
  assert.equal(given(b).length, 1, "the bridge itself gives nothing again");
}));

test("while the repeat works, whose word it is is known: its agent may send as in the first turn", bench(async b => {
  b.agent = () => [{after: 60_000, say: "не дойдёт"}];
  b.say(MIRA, "@bot собери отчёт", {}, GROUP); await b.pass(10_000);
  const store = {get: (key: string) => b.rows("").find((r: any) => r.key === key)?.value, list: (p: string) => b.rows("").filter((r: any) => r.key.startsWith(p))} as any;
  const people = () => sendParticipants(store, thread, b.threads.get(thread)!.turn!);
  assert.deepEqual(people(), [MIRA]);
  b.limited = Date.now() + H; b.cut(thread); await b.pass(8000);
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(5000);
  assert.deepEqual(people(), [MIRA]);
}));

test("a message given while the thread's opening turn was going: told of the limit, answered once when it opens", bench(async b => {
  b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
  await b.begin(thread, [{type: "text", text: "This thread is the Telegram conversation. Reply with NO_REPLY."}], {originPluginId: "telegram-projects", initiator: "agent"});
  b.threads.get(thread)!.status = "starting"; await b.pass(1000);
  const ask = b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  assert.equal(b.threads.get(thread)!.queue.length, 1, "BB keeps it behind the running turn");
  b.limited = Date.now() + H; b.cut(thread); await b.pass(20_000);
  assert.deepEqual(lines(b).map(l => l.to), [ask]); assert.match(lines(b)[0].text, /Продолжу сам примерно/);
  assert.equal(b.threads.get(thread)!.queue.length, 0); assert.equal(b.waiting(thread), 1, "the opening turn's repeat stays");
  const later = b.say(MIRA, "@bot и по второму дому", {}, GROUP); await b.pass(8000); assert.equal(lines(b).length, 1);
  await until(b, b.limited + 1000);
  const before = given(b).length; b.agent = said => [{after: 2000, say: /Please continue/.test(said) ? "NO_REPLY" : "Обе сметы готовы."}];
  await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Обе сметы готовы.", later]]);
  assert.equal(given(b).length, before + 1); assert.match(given(b).at(-1)!, /посчитай смету[\s\S]*по второму дому/);
  assert.doesNotMatch(given(b).at(-1)!, /Ход по этому сообщению оборвал/);
  await b.pass(30 * 60_000, 30_000); assert.equal(answers(b).length, 1); assert.equal(b.rows(`group:in:${BOT}:`).length, 0);
}));

for (const how of ["the opening turn begins after the message came", "its repeat went too early and was cut off again", "the numbers read before still say the limit is open"])
  test("a message behind the opening turn, " + how + ": told of the limit, answered once", bench(async b => {
    b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
    await b.begin(thread, [{type: "text", text: "This thread is the Telegram conversation. Reply with NO_REPLY."}], {originPluginId: "telegram-projects", initiator: "agent"});
    const t = b.threads.get(thread)!; t.status = "starting"; await b.pass(1000);
    const ask = b.say(OWNER, "@bot посчитай смету", {}, GROUP); await b.pass(3000); assert.equal(t.queue.length, 1);
    if (how.startsWith("the opening")) { (b as any).event(t, "turn/input/accepted", {clientRequestId: t.events.find((e: any) => e.type === "turn/input/accepted").data.clientRequestId}, t.turn); await b.pass(1000); }
    b.limited = Date.now() + H;
    if (how.startsWith("the numbers")) b.numbers = () => ({"claude-code": {windows: [{usedPercent: 3, resetsAt: new Date(Date.now() + 5 * H).toISOString()}]}});
    if (how.startsWith("its repeat")) { const at = b.limited; b.limited = Date.now() + 1; b.cut(thread); await b.pass(1500, 100); b.limited = at; await b.release(thread); await b.pass(1000); assert.equal(t.queue.length, 1); }
    b.cut(thread); await b.pass(20_000);
    assert.deepEqual(lines(b).map(l => l.to), [ask]); assert.equal(t.queue.length, 0); assert.equal(b.waiting(thread), 1);
    assert.equal(said(b, OWNER).filter(m => /Кончился лимит/.test(m.text)).length, 1);
    b.numbers = undefined; await until(b, b.limited + 1000);
    b.agent = words => [{after: 2000, say: /Please continue/.test(words) ? "NO_REPLY" : "Смета готова."}];
    await b.release(thread); await b.pass(30 * 60_000, 10_000);
    assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Смета готова.", ask]]); assert.equal(lines(b).length, 1);
  }));
for (const behind of [true, false])
  test("the limit is open and the repeats go one by one, minutes later" + (behind ? ", the message stood behind the opening turn" : "") + ": no second line, the answer comes", bench(async b => {
    const t = b.threads.get(thread)!; b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
    if (behind) { await b.begin(thread, [{type: "text", text: "This thread is the Telegram conversation. Reply with NO_REPLY."}], {originPluginId: "telegram-projects", initiator: "agent"}); t.status = "starting"; await b.pass(1000); }
    else b.limited = Date.now() + H / 15;
    const ask = b.say(OWNER, "@bot посчитай смету", {}, GROUP); await b.pass(3000);
    if (behind) { b.limited = Date.now() + H / 15; b.cut(thread); }
    await b.pass(20_000); const guest = b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(5000);
    assert.deepEqual(lines(b).map(l => l.to), [ask, guest]);
    await until(b, b.limited! + 90_000);
    // Behind the opening turn both are given one after the other, and the guest's joins the first one's turn; otherwise the
    // guest's own turn begins with the lines of the topic, where the first question is quoted.
    b.agent = words => behind ? /^@bot посчитай/.test(words) ? answering(b, 1, "Смета готова.", "Сдача в мае.")() : [{after: 2000, say: "NO_REPLY"}]
      : [{after: 2000, say: /^Реплики/.test(words) ? "Сдача в мае." : "Смета готова."}];
    await b.release(thread); await b.pass(40 * 60_000, 5000);
    assert.deepEqual(answers(b).map(a => [a.text, a.to]).sort(), [["Сдача в мае.", guest], ["Смета готова.", ask]]);
    assert.equal(lines(b).length, 2); assert.equal(said(b, OWNER).filter(m => /Кончился лимит/.test(m.text)).length, 1);
  }));
test("the limit closes anew while a message waits: a second line, and neither passes for the answer", bench(async b => {
  b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
  await b.begin(thread, [{type: "text", text: "This thread is the Telegram conversation. Reply with NO_REPLY."}], {originPluginId: "telegram-projects", initiator: "agent"});
  b.threads.get(thread)!.status = "starting"; await b.pass(1000);
  const ask = b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(3000);
  b.limited = Date.now() + H; b.cut(thread); await b.pass(20_000); assert.equal(lines(b).length, 1);
  await until(b, b.limited + 1000); b.limited = Date.now() + 5 * H; await b.release(thread); await b.pass(30_000);
  assert.deepEqual(lines(b).map(l => l.to), [ask, ask]);
  await until(b, b.limited + 1000); b.agent = words => [{after: 2000, say: /Please continue/.test(words) ? "NO_REPLY" : "Смета готова."}];
  await b.release(thread); await b.pass(30 * 60_000, 10_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Смета готова.", ask]]); assert.equal(lines(b).length, 2);
}));
test("access taken away while the message taken back from BB waits: its turn has no working tools", bench(async b => {
  const codes: unknown[] = [];
  for (const taken of [false, true]) {
    b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
    await b.begin(thread, [{type: "text", text: "This thread is the Telegram conversation. Reply with NO_REPLY."}], {originPluginId: "telegram-projects", initiator: "agent"});
    b.threads.get(thread)!.status = "starting"; await b.pass(1000);
    b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
    b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(20_000);
    assert.equal(b.threads.get(thread)!.queue.length, 0, "taken back");
    if (taken) b.put(`rights:${BOT}:access`, []);
    await until(b, b.limited + 1000);
    b.agent = said => /Please continue/.test(said) ? [{after: 2000, say: "NO_REPLY"}] : [{after: 4000, run: async () => {
      const r = await b.cli(thread, "check-data-access"); codes.push(r.exitCode ? /tools_[a-z_]+/.exec(String(r.stderr))?.[0] : "open"); }}, {after: 1000, say: "Готово."}];
    await b.release(thread); await b.pass(60_000); b.limited = undefined;
  }
  assert.deepEqual(codes, ["open", "tools_asked_by_outsider"]);
}));

const plugin = {originPluginId: "telegram-projects", initiator: "agent"}, clock = {originPluginId: "automations", initiator: "system"};
for (const [name, from, status] of [["waits behind the opening turn", plugin, "starting"], ["joined the opening turn", plugin, "active"], ["joined a schedule's run", clock, "active"]] as const)
  test("the owner's own chat, the message " + name + " the limit broke: one line about the limit, one answer", bench(async b => {
    const id = "thr_owner", t = () => b.threads.get(id)!, limit = () => said(b, OWNER).filter(m => /достигнут лимит модели/.test(m.text));
    b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
    await b.begin(id, [{type: "text", text: from === clock ? "[bb automation due:auto_x]\nпора" : "Reply with NO_REPLY."}], from);
    t().status = status; await b.pass(1000);
    b.say(OWNER, "посчитай смету"); await b.pass(5000);
    assert.equal(t().queue.length, status === "starting" ? 1 : 0);
    b.limited = Date.now() + H; b.cut(id); await b.pass(20_000);
    assert.equal(limit().length, 1); assert.match(limit()[0].text, /ответа на ваше сообщение пока нет\.\nАвтоматическая повторная попытка/);
    await until(b, b.limited + 1000); assert.equal(limit().length, 1);
    b.agent = words => [{after: 2000, run: () => {
      const label = labelled(given(b, id).join("\n"))[0], text = !/Please continue/.test(words) ? "Смета готова." : label ? `[telegram-answer:${label}]\nСмета готова.\n[/telegram-answer]` : "NO_REPLY";
      (b as any).event(t(), "item/completed", {item: {id: "said" + Date.now(), type: "agentMessage", text}}, t().turn);
    }}, {after: 1000}];
    await b.release(id); await b.pass(60_000);
    if (!t().turn && t().queue.length) { const q = t().queue.shift()!; await (b as any).turn(t(), q.input, q.from); }   // BB gives what stood behind the repeat
    await b.pass(30 * 60_000, 30_000);
    assert.equal(said(b, OWNER).filter(m => m.text === "Смета готова.").length, 1); assert.equal(limit().length, 1);
  }));
for (const [hours, told] of [[2, 1], [25, 0]])
  test(`the owner's own chat, the bridge was off when the limit broke the turn and is back in ${hours} hours: ${told ? "told" : "an old story is not told"}`, bench(async b => {
    b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
    await b.begin("thr_owner", [{type: "text", text: "Reply with NO_REPLY."}], plugin); await b.pass(1000);
    b.say(OWNER, "посчитай смету"); await b.pass(5000);
    await b.stop(); b.limited = Date.now() + 48 * H; b.cut("thr_owner"); await b.pass(hours * H, 60_000);
    await b.restart(); await b.pass(2 * 60_000, 5000);
    assert.equal(said(b, OWNER).filter(m => /достигнут лимит модели/.test(m.text)).length, told);
  }));
test("the owner's own chat, nobody asked anything: the limit that broke the opening turn is not told", bench(async b => {
  b.agent = () => [{after: 60_000, say: "NO_REPLY"}];
  await b.begin("thr_owner", [{type: "text", text: "Reply with NO_REPLY."}], plugin); await b.pass(1000);
  b.limited = Date.now() + H; b.cut("thr_owner"); await b.pass(5 * 60_000, 5000);
  assert.deepEqual(said(b, OWNER), []);
}));
test("the repeat comes after 25 hours, and earlier than was told", bench(async b => {
  for (const [hours, early] of [[25, false], [4, true]] as const) {
    b.limited = Date.now() + hours * H; b.numbers = undefined; forgetUsage();
    const before = answers(b).length, ask = b.say(MIRA, `@bot вопрос ${hours}`, {}, GROUP); await b.pass(8000);
    assert.equal(b.waiting(thread), 1);
    if (early) { await b.pass(60_000); b.limited = Date.now(); } else await until(b, b.limited + 1000);
    b.agent = () => [{after: 3000, say: `Ответ ${hours}.`}];
    await b.release(thread); await b.pass(15_000);
    assert.deepEqual(answers(b).slice(before).map(a => [a.text, a.to]), [[`Ответ ${hours}.`, ask]]);
  }
}));

test("the provider names no time yet: the owner is told the one BB repeats the turn at, and hears it once", bench(async b => {
  b.limited = Date.now() + H; b.numbers = () => ({providers: []});
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(10_000);
  const told = () => said(b, OWNER).filter(m => /Кончился лимит/.test(m.text));
  assert.equal(told().length, 1); assert.match(told()[0].text, /До 23 декабря в 1[23]:\d\d МСК никому не отвечаю/);
  b.numbers = undefined; forgetUsage(); b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(5 * 60_000, 2000); assert.equal(told().length, 1);
}));
test("when the limit opens is not known: the waiting messages do not keep asking for the numbers", bench(async b => {
  let reads = 0;
  b.limited = Date.now() + H; b.numbers = () => { reads++; return {providers: []}; };
  b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(8000);
  b.say(MIRA, "@bot и по второму дому", {}, GROUP); b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(8000);
  reads = 0; await b.pass(10 * 60_000, 5000);
  assert.ok(reads <= 12, `${reads} reads in ten minutes`);
  assert.equal(given(b).length, 1); assert.equal(b.waiting(thread), 1);
}));

test("the limit closes again: no second line for the same closing, one answer in the end", bench(async b => {
  const opens = Date.now() + H / 2; b.limited = opens;
  const ask = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  await b.release(thread); await b.pass(10_000);   // let go too early
  assert.equal(b.waiting(thread), 1); assert.equal(lines(b).length, 1);
  await until(b, opens + 1000); await b.release(thread); await b.pass(15_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Готово.", ask]]);
}));

test("BB does not repeat: the person is asked to come again, as before", bench(async b => {
  b.limited = Date.now() + 10 * H; b.noRepeats = true;
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(10_000);
  assert.match(lines(b)[0].text, /повторите, пожалуйста, просьбу тогда/);
  assert.equal(b.rows(`group:in:${BOT}:`).length, 0);
}));

test("the repeat was taken off by hand: said honestly", bench(async b => {
  b.limited = Date.now() + 2 * H;
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  b.threads.get(thread)!.repeats = []; await b.pass(60_000);
  assert.match(lines(b).at(-1)!.text, /повторите, пожалуйста, просьбу/); assert.equal(lines(b).length, 2);
  assert.equal(b.rows(`group:in:${BOT}:`).length, 0);
}));

test("something else took the repeat's place: the message is given again, once, with a word that its turn was cut off", bench(async b => {
  b.limited = Date.now() + H / 4;
  const ask = b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(8000);
  await b.begin(thread, [{type: "text", text: "из окна"}], {initiator: "user"}); await b.pass(60_000);
  assert.equal(given(b).length, 1, "the limit is closed: nothing is given");
  b.agent = answering(b, 1, "Окно.", "Смета готова.");
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(60_000);
  assert.equal(given(b).length, 2); assert.match(given(b)[1], /посчитай смету[\s\S]*оборвал исчерпанный лимит[\s\S]*не делай и не отправляй/);
  assert.deepEqual(answers(b), [{text: "Смета готова.", to: ask}]);
}));

test("words the agent never got: BB would keep them for ever, the bridge takes them and gives them once", bench(async b => {
  b.limited = Date.now() + H / 4;
  const ask = b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(8000);
  Object.assign(b.threads.get(thread)!.repeats![0], {accepted: false});
  await b.begin(thread, [{type: "text", text: "из окна"}], {initiator: "user"}); await b.pass(60_000);
  assert.equal(b.threads.get(thread)!.repeats!.filter(r => r.waitingOn).length, 0);
  b.agent = answering(b, 1, "Окно.", "Смета готова.");
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(60_000);
  assert.equal(given(b).length, 2); assert.deepEqual(answers(b), [{text: "Смета готова.", to: ask}]);
}));

test("at night: a message of the evening waits for the morning, a fresh one and the owner's are answered", bench(async b => {
  await until(b, Date.UTC(2026, 11, 23, 16, 0));            // 19:00 in Moscow
  b.limited = Date.UTC(2026, 11, 23, 20, 0);                 // opens at 23:00
  const evening = b.say(MIRA, "@bot вечерний вопрос", {}, GROUP); await b.pass(8000);
  assert.match(lines(b)[0].text, /примерно 24 декабря в 09:00 МСК/);
  await until(b, b.limited + 60_000);
  assert.equal(answers(b).length, 0);
  const fresh = b.say(GUEST, "@bot ночной вопрос", {}, GROUP); await b.pass(30_000);
  assert.deepEqual(answers(b).map(a => a.to), [fresh]);
  const own = b.say(OWNER, "@bot вопрос владельца", {}, GROUP); await b.pass(30_000);
  assert.deepEqual(answers(b).map(a => a.to), [fresh, own]);
  await until(b, Date.UTC(2026, 11, 24, 5, 58)); assert.equal(answers(b).length, 2);
  await until(b, Date.UTC(2026, 11, 24, 6, 2)); assert.deepEqual(answers(b).map(a => a.to), [fresh, own, evening]);
}));

test("a restart of the bridge in the middle of the waiting loses nothing", bench(async b => {
  b.limited = Date.now() + H / 4;
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  const last = b.say(MIRA, "@bot и ещё", {}, GROUP); await b.pass(8000);
  await b.restart(); await b.pass(8000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 20_000, say: "Всё готово."}];
  await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Всё готово.", last]]);
  assert.equal(lines(b).length, 1);
}));

test("a private chat of a person is carried on the same way", bench(async b => {
  const before = answers(b, MIRA).length, id = "thr_mira"; b.thread(id);
  b.put(`group:policy:${MIRA}:0`, {chatId: MIRA, topicId: 0, threadId: id, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r-mira",
    ownerOnly: false, requireMention: false, inOwnerProject: true, privateChat: true, acceptAfterSecond: 1});
  b.put("group:thread:" + id, `group:policy:${MIRA}:0`);
  b.limited = Date.now() + H / 4;
  const ask = b.say(MIRA, "посчитай"); await b.pass(30_000);
  assert.equal(lines(b, MIRA).length, 1);
  await until(b, b.limited + 1000); await b.release(id); await b.pass(15_000);
  assert.deepEqual(answers(b, MIRA).slice(before).map(a => a.to), [ask]);
}));

test("the owner's own chat: the message that takes the repeat's place answers for the one before it", bench(async b => {
  b.limited = Date.now() + H / 4;
  b.say(OWNER, "первое"); await b.pass(8000); b.say(OWNER, "второе"); await b.pass(8000);
  assert.equal(given(b, "thr_owner").length, 2); assert.doesNotMatch(given(b, "thr_owner")[0], /оборвал исчерпанный лимит/);
  assert.match(given(b, "thr_owner")[1], /оборвал исчерпанный лимит/);
}));

test("a schedule's result is not swallowed by a message that waits for its repeat", bench(async b => {
  b.limited = Date.now() + 2 * H;
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  b.limited = Date.now();   // the account was changed; the platform has not let the repeat go yet
  b.agent = () => [{after: 2000, say: "Сводка за день."}];
  await b.begin(thread, [{type: "text", text: "[bb automation due:auto_day]\nсводка"}], {originPluginId: "automations", initiator: "user"}); await b.pass(10_000);
  assert.equal(answers(b).filter(a => a.text === "Сводка за день.").length, 1);
}));

test("the limit is open and the repeat waits for its turn: a new message is answered at once and takes the waiting one with it", bench(async b => {
  b.limited = Date.now() + 2 * H;
  const first = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  b.limited = Date.now(); forgetUsage(); await b.pass(6 * 60_000, 5000);
  assert.equal(answers(b).length, 0);
  const next = b.say(MIRA, "@bot и второй дом", {}, GROUP); await b.pass(15_000);
  assert.equal(b.waiting(thread), 0, "BB's repeat is taken off: the work is done once");
  assert.equal(given(b).length, 2); assert.match(given(b)[1], /посчитай[\s\S]*и второй дом[\s\S]*оборвал исчерпанный лимит/);
  assert.deepEqual(answers(b).map(a => a.to), [next]); assert.notEqual(first, next);
}));

test("overloaded for a moment, not a limit: nothing is said, the answer of the repeat arrives", bench(async b => {
  b.limited = Date.now() + 60_000; b.reason = "Provider overloaded";
  const ask = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  assert.equal(said(b).filter(m => !/^⏳/.test(m.text)).length, 0);
  b.limited = undefined; await b.release(thread); await b.pass(10_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]), [["Готово.", ask]]);
}));

test("somebody without access joined the turn the limit broke: the carried-on turn has no tools", bench(async b => {
  const codes: unknown[] = [], check = async () => { const r = await b.cli(thread, "check-data-access"); codes.push(r.exitCode ? /tools_[a-z_]+/.exec(String(r.stderr))?.[0] : "open"); };
  for (const joined of [false, true]) {
    b.agent = () => [{after: 60_000, say: "не дойдёт"}];
    b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
    if (joined) { b.say(GUEST, "@bot привет", {}, GROUP); await b.pass(8000); }
    b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000);
    await until(b, b.limited + 1000); b.agent = () => [{after: 4000, run: check}, {after: 1000, say: "Готово."}];
    await b.release(thread); await b.pass(30_000); b.limited = undefined;
  }
  assert.deepEqual(codes.slice(0, 2), ["open", "tools_asked_by_outsider"]);
}));

test("two people were in the turn the limit broke: the carried-on turn answers each by the label they already have", bench(async b => {
  b.agent = () => [{after: 60_000, say: "не дойдёт"}];
  const first = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  const guest = b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(8000);
  b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000);
  assert.equal(b.waiting(thread), 1, "the second message is not sent again over the repeat"); assert.equal(given(b).length, 2);
  b.agent = answering(b, 1, "Смета готова.", "Сдача в мае.");
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]).sort(), [["Сдача в мае.", guest], ["Смета готова.", first]]);
  assert.equal(given(b).length, 2);
}));

test("a message had joined the carried-on turn, and the limit broke it again: still one answer for the person", bench(async b => {
  b.limited = Date.now() + H / 4;
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000); b.say(MIRA, "@bot и второй дом", {}, GROUP); await b.pass(8000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 60_000, say: "не дойдёт"}];
  await b.release(thread); await b.pass(15_000); assert.equal(given(b).length, 2);
  b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 3000, say: "Обе сметы готовы."}];
  await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => a.text), ["Обе сметы готовы."]);
  await b.pass(40 * 60_000, 30_000);
  assert.equal(given(b).length, 2); assert.equal(answers(b).length, 1); assert.equal(b.rows(`group:in:${BOT}:`).length, 0);
}));

test("a schedule's run broken by the limit: its repeat brings the result once, a person's message waits for it", bench(async b => {
  b.limited = Date.now() + H / 4;
  await b.begin(thread, [{type: "text", text: "[bb automation due:auto_day]\nсводка"}], {originPluginId: "automations", initiator: "user"}); await b.pass(8000);
  const ask = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  assert.equal(b.waiting(thread), 1); assert.equal(given(b).length, 0); assert.deepEqual(lines(b).map(l => l.to), [ask]);
  b.agent = answering(b, 0, "Сводка за день.", "Смета готова.");
  await until(b, b.limited + 1000); await b.release(thread); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => a.text).sort(), ["Сводка за день.", "Смета готова."]);
}));

test("a person's message joined a schedule's run: both the result and the answer arrive", bench(async b => {
  b.agent = answering(b, 0, "Сводка за день.", "Смета готова.");
  await b.begin(thread, [{type: "text", text: "[bb automation due:auto_day]\nсводка"}], {originPluginId: "automations", initiator: "user"}); await b.pass(3000);
  b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(60_000);
  assert.deepEqual(answers(b).map(a => a.text).sort(), ["Сводка за день.", "Смета готова."]);
}));

const privately = (b: Bridge) => {
  const id = "thr_mira"; b.thread(id);
  b.put(`group:policy:${MIRA}:0`, {chatId: MIRA, topicId: 0, threadId: id, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r-mira",
    ownerOnly: false, requireMention: false, inOwnerProject: true, privateChat: true, acceptAfterSecond: 1});
  b.put("group:thread:" + id, `group:policy:${MIRA}:0`);
  return id;
};
const forwarded = {forward_origin: {type: "hidden_user", sender_user_name: "Посторонний", date: 5}};
const apart = (first: object, second: object) => bench(async b => {
  const id = privately(b); b.limited = Date.now() + 3 * H;
  b.say(MIRA, "начало"); await b.pass(15_000); const from = given(b, id).length;
  b.say(MIRA, "первое", first); await b.pass(H, 60_000); b.say(MIRA, "второе", second); await b.pass(15_000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 60_000, say: "Готово."}];
  await b.release(id); await b.pass(40_000);
  const got = given(b, id).slice(from);
  assert.equal(got.length, 2); assert.ok(!got.some(w => w.includes("первое") && w.includes("второе")));
  assert.ok(b.rows("reply:turn-forwarded:").length > 0, "the turn is marked as forwarded");
});
test("forwarded words, an hour later their own: two requests", apart(forwarded, {}));
test("own words, an hour later forwarded: two requests", apart({}, forwarded));
test("two forwarded messages are one request and stay forwarded", bench(async b => {
  const id = privately(b); b.limited = Date.now() + 3 * H;
  b.say(MIRA, "начало"); await b.pass(15_000); const from = given(b, id).length;
  b.say(MIRA, "первое", forwarded); await b.pass(H, 60_000); b.say(MIRA, "второе", forwarded); await b.pass(15_000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 60_000, say: "Готово."}];
  await b.release(id); await b.pass(40_000);
  const got = given(b, id).slice(from);
  assert.equal(got.length, 1); assert.match(got[0], /первое[\s\S]*второе/); assert.ok(b.rows("reply:turn-forwarded:").length > 0);
}));

test("said by the way, then asked with a mention: the whole is a request", bench(async b => {
  b.put(topicModeKey(BOT, GROUP, 0), {mode: "lead", by: OWNER, at: 1});
  b.limited = Date.now() + H / 4;
  b.say(MIRA, "@bot начало", {}, GROUP); await b.pass(8000);
  b.say(MIRA, "завтра привезут кирпич", {}, GROUP); await b.pass(60_000);
  assert.ok(b.rows(`group:in:${BOT}:`).some(r => r.value.route.leaderUnaddressed), "the first is not addressed");
  b.say(MIRA, "@bot сколько машин нужно?", {}, GROUP); await b.pass(8000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 30_000, say: "Готово."}]; await b.release(thread); await b.pass(50_000);
  const joined = given(b).find(w => w.includes("кирпич"))!;
  assert.match(joined, /сколько машин/); assert.doesNotMatch(joined, /без отметки/);
}));

test("the machine takes the repeat ninety seconds after BB asked: the words are given once, nobody hears of a failure", bench(async b => {
  b.limited = Date.now() + H / 4;
  const ask = b.say(MIRA, "@bot посчитай", {}, GROUP); await b.pass(8000);
  await until(b, b.limited + 1000); b.slowStart = 90_000;
  void b.release(thread); await b.pass(8000);
  const guest = b.say(GUEST, "@bot когда сдача?", {}, GROUP); await b.pass(78_000);
  b.agent = answering(b, 1, "Смета готова.", "Сдача в мае."); await b.pass(60_000);
  assert.equal(given(b).length, 2, "the first message and the guest's, each once"); assert.equal(lines(b).length, 1);
  assert.deepEqual(answers(b).map(a => [a.text, a.to]).sort(), [["Сдача в мае.", guest], ["Смета готова.", ask]]);
}));

test("a waiting message that was answered meanwhile is not given with the next one", bench(async b => {
  b.limited = Date.now() + H / 4;
  b.say(MIRA, "@bot начало", {}, GROUP); await b.pass(8000);
  const done = b.say(MIRA, "@bot где лежит план?", {}, GROUP); await b.pass(8000);
  const sent = await b.cli("thr_owner", "send", "--chat", String(GROUP), "--reply-to", String(done), "--text", "План в папке проекта.");
  assert.equal(sent.exitCode, 0, String(sent.stderr)); await b.pass(5000);
  b.say(MIRA, "@bot сколько машин нужно?", {}, GROUP); await b.pass(8000);
  await until(b, b.limited + 1000); b.agent = () => [{after: 30_000, say: "Готово."}]; await b.release(thread); await b.pass(50_000);
  const own = given(b).slice(1).map(w => w.split("Правила")[0]);
  assert.equal(given(b).length, 2); assert.match(given(b)[1], /сколько машин/); assert.doesNotMatch(own[0], /того же человека\][^\[]*где лежит план/);
}));
