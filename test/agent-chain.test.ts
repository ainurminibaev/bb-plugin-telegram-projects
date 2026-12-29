import assert from "node:assert/strict";
import {test} from "node:test";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

/** С74 on the whole bridge: what a colleague agent writes beyond the limit waits, and a person decides. */
const COLLEAGUE = 777, MIN = 60_000;
const bot = {from: {id: COLLEAGUE, is_bot: true, first_name: "Коллега", username: "colleague_bot"}};
const sent = (b: Bridge) => ((b.seen["чат " + GROUP] ?? []) as any[]).filter(one => /^(send|edit)/.test(one.method ?? ""));
const stops = (b: Bridge) => sent(b).filter(one => one.method === "sendMessage" && String(one.text).startsWith("⏸"));
const turns = (b: Bridge) => b.threads.get("thr_group")!.events.filter(e => e.type === "client/turn/requested").map(e => JSON.stringify(e.data));
const ask = (b: Bridge, text: string) => b.say(COLLEAGUE, "@bot " + text, bot, GROUP);

async function open(run: (b: Bridge) => Promise<void>, limit = 2) {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", agentBots: String(COLLEAGUE), agentChainLimit: limit});
  try {
    b.put(`chat:agent-name:${COLLEAGUE}`, "@colleague_bot"); b.put(`chat:agents:${BOT}:${GROUP}`, [COLLEAGUE]);
    b.access(GROUP, {data: "internal"});
    b.agent = () => [{after: 500, say: "Сделано."}];
    b.start(); await b.pass(3000);
    b.say(OWNER, "@bot начнём", {}, GROUP); await b.pass(8000);
    for (let i = 1; i <= limit; i++) { ask(b, "вопрос " + i); await b.pass(8000); }
    await run(b);
  } finally { await b.close(); }
}

test("the message beyond the limit is not a turn; the line answers it, asks the person and has buttons", () => open(async b => {
  const before = turns(b).length, id = ask(b, "третья просьба"); await b.pass(8000);
  ask(b, "четвёртая просьба"); await b.pass(8000);
  assert.equal(turns(b).length, before);
  assert.equal(stops(b).length, 1);
  assert.equal(stops(b)[0].reply_parameters.message_id, id);
  assert.match(stops(b)[0].text, /tg:\/\/user\?id=101">Хозяин<\/a>, продолжать\?/);
  b.pressAs(GUEST, "Продолжить", GROUP); await b.pass(5000);
  assert.equal(turns(b).length, before, "a person without access decides nothing");
  await b.restart(); await b.pass(3000);
  b.pressAs(OWNER, "Продолжить", GROUP); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1, "one turn for all that waited");
  assert.match(turns(b).at(-1)!, /третья просьба[\s\S]*четвёртая просьба/);
  assert.equal(sent(b).filter(one => one.method === "sendMessage").at(-1).text, "Сделано.");
  const line = sent(b).filter(one => one.method === "editMessageText" && String(one.text).startsWith("⏸")).at(-1);
  assert.match(line.text, /Продолжаем/); assert.equal(line.reply_markup, undefined);
  b.pressAs(OWNER, "Продолжить", GROUP); await b.pass(5000);
  assert.equal(turns(b).length, before + 1, "a second press gives nothing");
}));

test("the message the line stands under is given and answered", () => open(async b => {
  const before = turns(b).length, id = ask(b, "единственная просьба"); await b.pass(8000);
  b.pressAs(OWNER, "Продолжить", GROUP); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  const answer = sent(b).filter(one => one.method === "sendMessage").at(-1);
  assert.deepEqual([answer.text, answer.reply_parameters.message_id], ["Сделано.", id]);
}));

test("«Не нужно»: nothing is given, and what comes after waits without another line", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  const before = turns(b).length;
  b.pressAs(OWNER, "Не нужно", GROUP); await b.pass(5000);
  ask(b, "четвёртая"); await b.pass(8000);
  assert.equal(turns(b).length, before);
  assert.equal(stops(b).length, 1);
}));

/** The turns whose request is the colleague's kept words; the topic's quotes around any message are something else. */
const carries = (t: string) => t.includes("был предел сообщений без человека");
for (const [who, name] of [[OWNER, "the owner"], [MIRA, "a person with access"]] as const) {
  test(`${name} says «go on» to the agent: the colleague's words come in the colleague's own turn`, () => open(async b => {
    ask(b, "третья"); await b.pass(8000);
    const before = turns(b).length;
    b.say(who, "@bot продолжайте", {}, GROUP); await b.pass(25_000);
    const fresh = turns(b).slice(before), kept = fresh.filter(carries), own = fresh.filter(t => !carries(t));
    assert.deepEqual([kept.length, own.length], [1, 1]);
    assert.match(kept[0], /Текущее обращение от пользователя 777/); assert.match(kept[0], /коллега-агент/);
    assert.match(own[0], new RegExp(`Текущее обращение от пользователя ${who}`)); assert.match(own[0], /отдельным ходом/);
  }));

  test(`${name} says it while the colleague's turn runs: their own turn comes after it`, () => open(async b => {
    b.agent = () => [{after: 30_000, say: "Сделано."}];
    ask(b, "третья"); await b.pass(8000);
    b.say(who, "@bot продолжайте", {}, GROUP); await b.pass(15_000);
    assert.equal(turns(b).filter(carries).length, 1);
    const started = b.threads.get("thr_group")!.events.filter(e => e.type === "turn/started").length;
    await b.pass(60_000);
    assert.equal(b.threads.get("thr_group")!.events.filter(e => e.type === "turn/started").length, started + 1, "one after the other");
    assert.ok(!carries(turns(b).at(-1)!)); assert.match(turns(b).at(-1)!, new RegExp(`Текущее обращение от пользователя ${who}`));
  }));
}

test("the turn with the kept words breaks off and is repeated: still the colleague's", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  b.limited = Date.now() + 40_000;
  b.pressAs(OWNER, "Продолжить", GROUP); await b.pass(8000);
  b.cut("thr_group"); await b.pass(3000);
  assert.equal(b.waiting("thr_group"), 1);
  b.limited = Date.now(); await b.release("thr_group"); await b.pass(60_000);
  const t = b.threads.get("thr_group")!.events.filter(e => e.type === "client/turn/requested");
  const kept = t.filter(e => carries(JSON.stringify(e.data)));
  assert.equal(kept.length, 1); assert.match(JSON.stringify(kept[0].data), /Текущее обращение от пользователя 777/);
  assert.equal(t.filter(e => (e.data as any).retryOfRequestId === (kept[0].data as any).requestId).length, 1, "BB repeats the colleague's own request");
  assert.equal(sent(b).filter(one => one.text === "Сделано.").length, 4, "answered once");
}));

test("refused, then half an hour of silence: the colleague's new message comes with the refusal", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  b.pressAs(OWNER, "Не нужно", GROUP); await b.pass(5000);
  const before = turns(b).length;
  await b.pass(31 * MIN, 5000);
  ask(b, "ещё одна"); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  assert.match(turns(b).at(-1)!, /До этого продолжать отказались: Хозяин\.[\s\S]*ещё одна/);
}));

test("a word that is not for the agent gives one turn with what waited", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  const before = turns(b).length;
  b.say(OWNER, "ну и дела", {}, GROUP); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  assert.match(turns(b).at(-1)!, /ну и дела[\s\S]*третья/);
}));

test("the colleague is taken off the list while its words wait: nobody carries them out", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  await (b as any).host.harness.behavior.setSettings({agentBots: ""}); await b.pass(3000);
  b.say(OWNER, "@bot продолжайте", {}, GROUP); await b.pass(25_000);
  assert.ok(!turns(b).some(carries));
  assert.match(turns(b).at(-1)!, /продолжайте/);
}));

test("a week without an answer: said to the colleague, and nothing is given later", () => open(async b => {
  const id = ask(b, "третья"); await b.pass(8000);
  const before = turns(b).length;
  await b.pass(7 * 24 * 60 * MIN + 10 * MIN, 60 * MIN);
  const last = stops(b).at(-1);
  assert.match(last.text, /Неделю никто не решил/); assert.equal(last.reply_parameters.message_id, id);
  assert.equal(stops(b).length, 2);
  b.pressAs(OWNER, "Продолжить", GROUP); await b.pass(5000);
  assert.equal(turns(b).length, before);
}));

test("Telegram refuses the line for a moment: it goes later, once", () => open(async b => {
  let refused = 0;
  b.fail = (method, body) => method === "sendMessage" && String(body.text).startsWith("⏸") && !refused++ ? {code: 429, retry: 5} : undefined;
  ask(b, "третья"); await b.pass(20_000);
  assert.equal(refused >= 1, true);
  assert.equal(stops(b).filter(one => one.id).length, 1);
}));

test("the colleague stopped the exchange: the agent hears it, and its silence stays silence", () => open(async b => {
  b.agent = words => [{after: 500, say: words.includes("просьбу не взял") ? "NO_REPLY" : "Сделано."}];
  const before = turns(b).length, said = sent(b).length;
  b.say(COLLEAGUE, "⏸ Остановил обмен с агентом Бот: 12 сообщений подряд без человека.", {...bot, reply_to_message: {message_id: sent(b).filter(one => one.id).at(-1).id, date: 1, chat: {id: GROUP, type: "supergroup"}, from: {id: BOT, is_bot: true, first_name: "Бот"}, text: "Сделано."}}, GROUP);
  await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  assert.equal(sent(b).length, said);
}));
