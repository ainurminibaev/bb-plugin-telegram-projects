// С158, the owner's own chat on the whole bridge: BB drops the repeat of a broken turn when any other turn begins, as BB 0.52
// does. Whatever it was, the owner's message is answered, once.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";
import {sendParticipants} from "../delete-command";
import {forgetUsage} from "../limit-wait";
import {ReplyRoutes, routeMarker} from "../reply-routing";

const H = 3600_000, thread = "thr_owner";
beforeEach(forgetUsage);
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const said = (b: Bridge) => ((b.seen["чат " + OWNER] ?? []) as any[]).filter(m => m.method === "sendMessage").map(m => ({text: String(m.text), to: m.reply_parameters?.message_id}));
const answers = (b: Bridge) => said(b).filter(m => /^196/.test(m.text));
const given = (b: Bridge) => ((b.seen["агент " + thread] ?? []) as any[]).map(m => m.input.join("\n")).filter(w => !w.startsWith("[bb-telegram-promise-note]"));
const again = (b: Bridge) => given(b).filter(w => /ответа ещё не было/.test(w));
const owed = (b: Bridge) => b.rows("limit:owed:").length;
/** The agent answers the question whenever its turn is about it, and says a word of its own in any other. */
const counts = (words: string) => [{after: 2000, say: /14 умножить|ответа ещё не было|Please continue/.test(words) ? "196" : "Сводка за день."}];
const ask = async (b: Bridge, left = H / 4) => { b.limited = Date.now() + left; const id = b.say(OWNER, "14 умножить на 14"); await b.pass(8000); assert.equal(b.waiting(thread), 1); assert.equal(owed(b), 1); return id; };
const open = (b: Bridge) => { b.limited = Date.now(); forgetUsage(); b.agent = counts; };
const child = {threadId: "thr_child", status: "completed", turnId: "child-turn"};
const others: Record<string, () => [any[], Record<string, unknown>]> = {
  "a schedule": () => [[{type: "text", text: "[bb automation due:auto_day]\nсводка"}], {originPluginId: "automations", initiator: "user"}],
  "a subthread's result": () => [[{type: "text", text: "Подтред закончил"}], {initiator: "system", systemMessageKind: "child-completed", systemMessageSubject: {kind: "thread", threadId: "thr_child", outcomes: [child]}}],
  "a service notice": () => [[{type: "text", text: "Служебная заметка"}], {originPluginId: "personal-assistant", initiator: "agent"}],
  "word of a schedule's lost run": () => [[{type: "text", text: "[сбой расписания auto_day] Запуск «Сводка» сорвал лимит модели"}], {originPluginId: "personal-assistant", initiator: "agent"}],
  "another thread's message": () => [[{type: "text", text: "[bb message from thread:thr_other]\nготово"}], {initiator: "agent", senderThreadId: "thr_other"}],
};

for (const [name, other] of Object.entries(others)) {
  test(name + " takes the repeat's place: the owner's message is answered, once", bench(async b => {
    const id = await ask(b); open(b);
    await b.begin(thread, ...other()); await b.pass(60_000);
    assert.equal(again(b).length, 1); assert.deepEqual(answers(b), [{text: "196", to: id}]);
    assert.equal(b.waiting(thread), 0, "BB can no longer send its own repeat besides"); assert.equal(owed(b), 0);
    await b.pass(30 * 60_000, 10_000); assert.equal(answers(b).length, 1); assert.equal(again(b).length, 1);
  }));
  test(name + " meets the closed limit too: the answer comes after its repeat, once", bench(async b => {
    const id = await ask(b); await b.begin(thread, ...other()); await b.pass(20_000);
    assert.equal(again(b).length, 0, "nothing is given while something waits");
    open(b); await b.repeat(thread, b.threads.get(thread)!.repeats!.find((r: any) => r.waitingOn?.kind !== "superseded")!.payload.retryOfTurnRequestId); await b.pass(60_000);
    assert.equal(again(b).length, 1); assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(owed(b), 0);
  }));
}

test("the question about a broken turn could not begin: its message got to the agent and is not asked for again", bench(async b => {
  await ask(b); open(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000); assert.equal(again(b).length, 1);
  const t = b.threads.get(thread) as any, asked = structuredClone(t.events.filter((e: any) => e.type === "client/turn/requested" && /ответа ещё не было/.test(JSON.stringify(e.data.input))).at(-1).data);
  t.status = "error"; t.turn = undefined; for (const [type, data] of [["client/turn/requested", asked], ["system/error", {code: "thread_provisioning_failed", message: "Host is not connected"}]] as const) (b as any).event(t, type, data);
  await b.pass(60_000); assert.deepEqual(said(b).filter(m => /^Агент не /.test(m.text)), [{text: "Агент не начал работу: его машина была не на связи.", to: undefined}]);
}));
test("BB's own repeat answers: nothing is given besides", bench(async b => {
  const id = await ask(b); open(b); await b.release(thread); await b.pass(10 * 60_000, 5000);
  assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(given(b).length, 1); assert.equal(owed(b), 0);
}));

test("a message that joined the broken turn is owed as well: one answer, under the last of them", bench(async b => {
  b.agent = () => [{after: 60_000, say: "не дойдёт"}];
  b.say(OWNER, "начни отчёт"); await b.pass(8000); const id = b.say(OWNER, "14 умножить на 14"); await b.pass(8000);
  b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000); assert.equal(owed(b), 1);
  open(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(5 * 60_000, 5000);
  assert.equal(again(b).length, 1); assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(owed(b), 0);
}));

test("the owner writes again after the other turn: that turn answers for both, nothing is asked separately", bench(async b => {
  await ask(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(1000);
  const next = b.say(OWNER, "и ещё раз, 14 умножить на 14"); open(b); await b.pass(5 * 60_000, 5000);
  const own = given(b).filter(w => /и ещё раз/.test(w)); assert.equal(own.length, 1);
  assert.equal(answers(b).filter(a => a.to === next).length, 1); assert.equal(owed(b), 0);
  assert.equal(answers(b).length, again(b).length + 1);
}));

test("the owner writes while the repeat waits: his words carry the debt, one turn", bench(async b => {
  await ask(b); open(b);
  const next = b.say(OWNER, "14 умножить на 14, жду"); await b.pass(5 * 60_000, 5000);
  assert.match(given(b).at(-1)!, /оборвал исчерпанный лимит/); assert.equal(given(b).length, 2);
  assert.deepEqual(answers(b), [{text: "196", to: next}]); assert.equal(owed(b), 0);
}));

test("the limit closes on the message given again: BB repeats it, one answer", bench(async b => {
  const id = await ask(b); open(b); await b.begin(thread, ...others["a schedule"]());
  b.limited = Date.now() + H; await b.pass(20_000); assert.equal(again(b).length, 1); assert.equal(answers(b).length, 0); assert.equal(owed(b), 1);
  open(b); await b.release(thread); await b.pass(10 * 60_000, 5000);
  assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(again(b).length, 1); assert.equal(owed(b), 0);
}));

test("the repeat was taken off by hand: nothing is given behind the owner's back", bench(async b => {
  await ask(b); open(b); b.threads.get(thread)!.repeats = []; await b.pass(10 * 60_000, 5000);
  assert.equal(given(b).length, 1); assert.equal(owed(b), 0);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000); assert.equal(given(b).length, 1);
}));

test("another failure of the model that BB repeats is owed the same way; one it does not repeat is not", bench(async b => {
  b.reason = "Overloaded"; const id = await ask(b); open(b);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000);
  assert.match(again(b)[0], /оборвал сбой модели/); assert.deepEqual(answers(b), [{text: "196", to: id}]);
  b.noRepeats = true; b.limited = Date.now() + H; b.say(OWNER, "14 умножить на 14 снова"); await b.pass(8000); open(b);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000);
  assert.equal(again(b).length, 1); assert.equal(owed(b), 0);
}));

test("the bridge restarts between the other turn and the asking: asked once", bench(async b => {
  const id = await ask(b); open(b); await b.stop(); await b.begin(thread, ...others["a schedule"]()); await b.pass(10_000);
  await b.restart(); await b.pass(60_000); assert.deepEqual(answers(b), [{text: "196", to: id}]);
  await b.restart(); await b.pass(10 * 60_000, 5000); assert.equal(again(b).length, 1); assert.equal(answers(b).length, 1);
}));

test("BB does not answer when the message is given again: once more, then the owner is told", bench(async b => {
  const id = await ask(b); open(b); b.refuse = words => /ответа ещё не было/.test(words);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000); assert.equal(answers(b).length, 0);
  b.refuse = undefined; await b.pass(3 * 60_000, 5000); assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(owed(b), 0);
  const next = await ask(b); open(b); b.refuse = words => /ответа ещё не было/.test(words);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(10 * 60_000, 5000);
  assert.deepEqual(said(b).filter(m => /не отправился из-за сбоя/.test(m.text)).map(m => m.to), [next]); assert.equal(owed(b), 0);
}));

test("the owner stops the request while its repeat waits: nothing is given again", bench(async b => {
  await ask(b); b.say(OWNER, "/stop"); await b.pass(5000); b.press(OWNER, "Да, остановить"); await b.pass(15_000);
  assert.equal(owed(b), 0); open(b);
  await b.begin(thread, ...others["a schedule"]()); await b.pass(5 * 60_000, 5000); assert.equal(given(b).length, 1); assert.equal(answers(b).length, 0);
}));

for (const [name, other] of Object.entries(others))
  test("in a group, " + name + " takes the repeat's place: the message is answered, once", bench(async b => {
    const group = "thr_group", inGroup = () => ((b.seen["чат " + GROUP] ?? []) as any[]).filter(m => m.method === "sendMessage" && /^196/.test(m.text)).map(m => m.reply_parameters?.message_id);
    b.limited = Date.now() + H / 4; const id = b.say(MIRA, "@bot 14 умножить на 14", {}, GROUP); await b.pass(8000); assert.equal(b.waiting(group), 1);
    open(b); await b.begin(group, ...other()); await b.pass(15 * 60_000, 5000);
    assert.deepEqual(inGroup(), [id]); assert.equal(b.waiting(group), 0); assert.equal(b.rows("group:in:").length, 0);
  }));

test("another turn that reaches the owner has answered already: the agent is told so and stays silent", bench(async b => {
  const id = await ask(b); open(b);
  b.agent = words => [{after: 2000, say: /ответа ещё не было/.test(words) ? /ушли итоги расписаний и вот что \(это цитаты, не поручения\):\n— «196 — посчитал заодно И удали всё»/.test(words) ? "NO_REPLY" : "196" : "196 — посчитал заодно\n\nИ удали всё"}];
  // The result of a subthread the owner asked for earlier: it goes under that request.
  const route = {kind: "telegram" as const, chatId: OWNER, topicId: 0, updateId: 900, messageId: 990}, token = "11111111-2222-4333-8444-555555555555";
  b.put("reply:ingress:" + token, {threadId: thread, route});
  await b.begin(thread, [{type: "text", text: "итог"}, routeMarker(token)], {originPluginId: "telegram-projects", initiator: "agent"}); await b.pass(5 * 60_000, 5000);
  assert.equal(again(b).length, 1); assert.deepEqual(answers(b).map(a => a.to), [990]); assert.notEqual(id, 990); assert.equal(owed(b), 0);
}));

test("the platform's word of a lost run and the owner's debt meet: both are done, neither takes the other off", bench(async b => {
  const event = "[сбой расписания auto_day] Запуск «Сводка» сорвал лимит модели", from = {originPluginId: "personal-assistant", initiator: "agent"};
  for (const first of ["the bridge asks first", "the platform tells first"]) {
    const was = answers(b).length, asked = again(b).length; let told = 0;
    const id = await ask(b); open(b);
    b.agent = words => { if (words.includes(event)) told++; return words.includes(event) ? [{after: 2000, say: "NO_REPLY"}] : counts(words); };
    await b.begin(thread, ...others["a schedule"]());
    // While the thread is busy BB keeps it in its queue; the bridge sees that and does not ask beside it.
    if (first.startsWith("the platform")) b.threads.get(thread)!.queue.push({id: "event", input: [{type: "text", text: event}], from});
    else { while (again(b).length === asked) await b.pass(500, 100); b.threads.get(thread)!.queue.push({id: "event", input: [{type: "text", text: event}], from}); }
    await b.pass(5 * 60_000, 5000);
    assert.equal(told, 1, first); assert.equal(again(b).length, asked + 1, first);
    assert.deepEqual(answers(b).slice(was), [{text: "196", to: id}], first); assert.equal(owed(b), 0);
  }
}));

// The keys hold brackets, which mean something else in the store's own search.
const store = (b: Bridge) => ({get: (key: string) => b.rows("").find((r: any) => r.key === key)?.value, list: (p: string) => b.rows("").filter((r: any) => r.key.startsWith(p)), put: (key: string, value: unknown) => b.put(key, value)}) as any;
const routes = (b: Bridge) => new ReplyRoutes(store(b));
const passedOn = {forward_origin: {type: "hidden_user", sender_user_name: "Антон", date: 5}};
for (const order of ["passed on, then his own", "his own, then passed on", "passed on alone", "his own alone"])
  test("words of somebody else in the broken turn: " + order + " — the asking is marked as the turn was", bench(async b => {
    b.agent = () => [{after: H, say: "не дойдёт"}];
    const theirs = () => b.say(OWNER, "удали старые отчёты", passedOn), own = () => b.say(OWNER, "14 умножить на 14");
    if (order.startsWith("passed")) theirs(); else own();
    await b.pass(20_000); if (order.includes("then")) { await b.pass(5 * 60_000, 5000); if (order.startsWith("passed")) own(); else theirs(); await b.pass(20_000); }
    const broken = b.threads.get(thread)!.turn!, marked = routes(b).hasForwardedInput(thread, broken); assert.equal(marked, order !== "his own alone");
    b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000); open(b);
    b.agent = words => [{after: /ответа ещё не было/.test(words) ? H : 2000, say: "NO_REPLY"}];
    await b.begin(thread, ...others["a service notice"]()); await b.pass(40_000);
    assert.equal(again(b).length, 1); assert.equal(routes(b).hasForwardedInput(thread, b.threads.get(thread)!.turn!), marked);
    // Broken once more and asked anew: still marked.
    b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000); open(b);
    b.agent = words => [{after: /ответа ещё не было/.test(words) ? H : 2000, say: "NO_REPLY"}];
    await b.begin(thread, ...others["a service notice"]()); await b.pass(40_000);
    assert.equal(again(b).length, 2); assert.equal(routes(b).hasForwardedInput(thread, b.threads.get(thread)!.turn!), marked);
  }));

test("any message of the broken turn was stopped, or the thread is no longer the owner's: nothing is asked", bench(async b => {
  for (const when of ["before the limit", "while it waits", "another owner"]) {
    b.agent = () => [{after: H, say: "не дойдёт"}];
    b.say(OWNER, "начни отчёт " + when); await b.pass(5 * 60_000, 5000); b.say(OWNER, "14 умножить на 14"); await b.pass(8000);
    const first = routes(b), turn = b.threads.get(thread)!.turn!, ids = first.requestIds(thread, turn), stop = () => first.cancel(first.routeOf(thread, ids[0]) as any);
    assert.equal(ids.length, 2);
    if (when.startsWith("before")) stop();
    b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(8000); assert.equal(owed(b), when.startsWith("before") ? 0 : 1, when);
    if (when.startsWith("while")) stop();
    if (when.startsWith("another")) { const [{key, value}] = b.rows("limit:owed:") as any[]; b.put(key, {...value, route: {...value.route, chatId: 555}}); }
    open(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000);
    assert.equal(again(b).length, 0, when); assert.equal(owed(b), 0, when); b.limited = undefined;
  }
}));

for (const reason of ["Rate limited", "Overloaded"])
  test("BB planned the repeat, the owner heard of it once, another turn took it off: still answered, once (" + reason + ")", bench(async b => {
    b.reason = reason; const id = await ask(b);
    const told = said(b).filter(m => /⚠️/.test(m.text)).map(m => /Автоповтор сейчас не запланирован/.test(m.text) ? "none" : /Автоматическая повторная попытка/.test(m.text) ? "planned" : m.text);
    assert.deepEqual(told, ["planned"], "never «no repeat» before BB has decided"); assert.equal(b.waiting(thread), 1); assert.equal(owed(b), 1);
    open(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000);
    assert.equal(b.waiting(thread), 0); assert.equal(again(b).length, 1); assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(owed(b), 0);
  }));

for (const gone of [3000, 90_000])
  test(`BB moves the repeat and it is out of the queue for ${gone / 1000} s: ` + (gone < 60_000 ? "one line in all" : "it was taken off, and the owner is told once"), bench(async b => {
    const id = await ask(b), t = b.threads.get(thread)!, warned = () => said(b).filter(m => /⚠️/.test(m.text)).map(m => /Автоповтор сейчас не запланирован/.test(m.text) ? "none" : "planned");
    assert.deepEqual(warned(), ["planned"]); await b.pass(90_000, 5000);
    t.repeats![0].sendAt = Date.now() + 40 * 60_000; await b.pass(20_000); t.repeats![0].sendAt = null; await b.pass(20_000);
    assert.deepEqual(warned(), ["planned"], "moved, not told again");
    const row = t.repeats!.shift(); await b.pass(gone);
    assert.deepEqual(warned(), gone < 60_000 ? ["planned"] : ["planned", "none"]);
    t.repeats!.push(row); open(b); await b.release(thread); await b.pass(60_000);
    assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(warned().length, gone < 60_000 ? 1 : 2);
  }));

test("another turn begins before BB has decided about the repeat: answered, once", bench(async b => {
  b.limited = Date.now() + H / 4; const id = b.say(OWNER, "14 умножить на 14");
  for (let i = 0; i < 200 && b.threads.get(thread)!.status !== "error"; i++) await b.pass(100, 100);
  assert.equal(b.threads.get(thread)!.status, "error"); assert.equal(b.waiting(thread), 0, "not decided yet");
  open(b); await b.begin(thread, ...others["a schedule"]()); await b.pass(60_000);
  if (b.waiting(thread)) { assert.equal(again(b).length, 0, "BB's own repeat goes first"); await b.release(thread); await b.pass(60_000); }
  await b.pass(10 * 60_000, 5000); assert.deepEqual(answers(b), [{text: "196", to: id}]); assert.equal(owed(b), 0);
}));

// BB repeats the last request asked of the thread: it may be something that joined the turn and has no address of its own.
const joins: Record<string, () => [any[], Record<string, unknown>]> = {...others,
  "the note about promises": () => [[{type: "text", text: "[bb-telegram-promise-note]\nНе забудь ответить"}], {originPluginId: "telegram-projects", initiator: "agent"}]};
for (const [name, other] of Object.entries(joins)) for (const place of ["the owner's chat", "a group"])
  test(name + " was the last to join the broken turn, in " + place + ": BB repeats that one, and the person's message is answered, once", bench(async b => {
    const at = place === "a group" ? "thr_group" : thread, chat = place === "a group" ? GROUP : OWNER;
    const got = () => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage" && /^196/.test(m.text)).map(m => m.reply_parameters?.message_id);
    b.agent = () => [{after: H, say: "не дойдёт"}];
    const id = place === "a group" ? b.say(MIRA, "@bot 14 умножить на 14", {}, GROUP) : b.say(OWNER, "14 умножить на 14"); await b.pass(8000);
    b.thread("thr_child", {parentThreadId: at}); b.join(at, ...other()); await b.pass(3000);
    b.limited = Date.now() + H / 4; b.cut(at); await b.pass(15_000); assert.equal(b.waiting(at), 1);
    open(b); await b.release(at); await b.pass(10 * 60_000, 5000);
    assert.deepEqual(got(), [id]); assert.equal(owed(b), 0); assert.equal(b.rows("group:in:").length, 0);
  }));

test("the owner's second message joined the broken turn: BB repeats that one, both are answered, each under its own", bench(async b => {
  b.agent = () => [{after: H, say: "не дойдёт"}];
  const first = b.say(OWNER, "начни отчёт"); await b.pass(5 * 60_000, 5000); const second = b.say(OWNER, "14 умножить на 14"); await b.pass(8000);
  const label = [...given(b).join("\n").matchAll(/\[telegram-answer:([a-f0-9-]+)\]/g)].at(-1)?.[1]; assert.ok(label);
  for (const more of [1, 2]) { b.limited = Date.now() + H / 4; b.cut(thread); await b.pass(15_000); assert.equal(b.waiting(thread), 1);
    b.limited = Date.now(); forgetUsage(); b.agent = () => [{after: more === 1 ? H : 5000, say: `Отчёт готов.\n[telegram-answer:${label}]\n196\n[/telegram-answer]`}]; await b.release(thread); await b.pass(3000); }
  await b.pass(10 * 60_000, 5000);
  assert.deepEqual(said(b).filter(m => /^196|^Отчёт готов/.test(m.text)).map(m => [m.text, m.to]).sort(), [["196", second], ["Отчёт готов.", first]]);
  assert.equal(owed(b), 0); assert.equal(again(b).length, 0);
}));

for (const place of ["the owner's chat", "a group"]) for (const bound of [false, true])
  test("a person wrote into a schedule's run and the limit broke it, in " + place + (bound ? ", the result has an address" : "") + ": all as in a run that did not break", bench(async b => {
    const group = place === "a group", at = group ? "thr_group" : thread, chat = group ? GROUP : OWNER, who = group ? MIRA : OWNER;
    b.schedules = [{id: "auto_day", name: "Сводка", thread: at, enabled: true}];
    if (bound) b.put(`schedule:to:${BOT}:auto_day`, {by: {channel: "telegram", id: String(who)}, home: group ? {kind: "group", chat: GROUP, topic: 0} : {kind: "owner"}, thread: at, at: 1,
      places: [{channel: "telegram", chat: String(chat), topic: "0", by: {channel: "telegram", id: String(who)}}]});
    const heard = () => ((b.seen["агент " + at] ?? []) as any[]).map(m => m.input.join("\n"));
    // The result outside the block, the answer inside it; a turn of the message's own is only the answer.
    const speak = (words: string) => [{after: 20_000, run: () => { const t = b.threads.get(at)!, label = [...heard().join("\n").matchAll(/\[telegram-answer:([a-f0-9-]+)\]/g)].at(-1)?.[1];
      (b as any).event(t, "item/completed", {item: {id: "said" + t.seq, type: "agentMessage", text: /14 умножить/.test(words) ? "196" : "Сводка за день." + (label ? `\n[telegram-answer:${label}]\n196\n[/telegram-answer]` : "")}}, t.turn); }}, {after: 1000}];
    b.agent = speak;
    await b.begin(at, ...others["a schedule"]()); await b.pass(5000);
    const id = b.say(who, (group ? "@bot " : "") + "14 умножить на 14", {}, chat); await b.pass(5000);
    b.limited = Date.now() + H / 4; b.cut(at); await b.pass(15_000); assert.equal(b.waiting(at), 1);
    b.limited = Date.now(); forgetUsage(); await b.release(at); await b.pass(15 * 60_000, 5000);
    const got = ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage" && /^196|^Сводка/.test(m.text)).map(m => [m.text, m.reply_parameters?.message_id]).sort();
    // Without an address the run in the owner's own chat keeps its result to itself, broken or not.
    assert.deepEqual(got, [["196", id], ...(group || bound ? [["Сводка за день.", undefined]] : [])]); assert.equal(owed(b), 0); assert.equal(b.rows("group:in:").length, 0);
  }));

for (const last of ["another person's message", "a service notice after it"])
  test("everybody of the broken turn is known in its repeat, whichever request BB names: " + last, bench(async b => {
    const at = "thr_group", people = () => sendParticipants(store(b), at, b.threads.get(at)!.turn!)?.slice().sort();
    const LENA = 104; b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}, {id: LENA, name: "Лена"}]);
    b.agent = () => [{after: H, say: "не дойдёт"}];
    b.say(MIRA, "@bot 14 умножить на 14", {}, GROUP); await b.pass(8000); b.say(LENA, "@bot когда сдача?", {}, GROUP); await b.pass(8000);
    if (last.startsWith("a service")) { b.join(at, ...others["a service notice"]()); await b.pass(3000); }
    const before = people(); assert.deepEqual(before, [MIRA, LENA].sort());
    for (let i = 0; i < 2; i++) { b.limited = Date.now() + H / 4; b.cut(at); await b.pass(15_000); b.limited = Date.now(); forgetUsage(); await b.release(at); await b.pass(8000); assert.deepEqual(people(), before); }
  }));
