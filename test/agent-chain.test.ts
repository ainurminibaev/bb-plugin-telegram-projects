import assert from "node:assert/strict";
import {test} from "node:test";
import {Bridge, BOT, GROUP, GUEST, OWNER} from "./whole-bridge";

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

test("a word of the owner in the topic: their own turn takes what waited; not addressed to the agent, it gives one turn", () => open(async b => {
  ask(b, "третья"); await b.pass(8000);
  let before = turns(b).length;
  b.say(OWNER, "@bot продолжайте", {}, GROUP); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  assert.match(turns(b).at(-1)!, /третья[\s\S]*продолжайте/);
  for (const text of ["пятая", "шестая", "седьмая"]) { ask(b, text); await b.pass(8000); }
  assert.equal(stops(b).length, 2);
  before = turns(b).length;
  b.say(OWNER, "ну и дела", {}, GROUP); await b.pass(12_000);
  assert.equal(turns(b).length, before + 1);
  assert.match(turns(b).at(-1)!, /ну и дела[\s\S]*седьмая/);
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
