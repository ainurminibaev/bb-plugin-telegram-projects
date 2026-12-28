// С175: access of a channel's own people by the owner's card in Telegram.
import test from "node:test";
import assert from "node:assert/strict";
import {ChannelAccess, channelAccessRows} from "../channels/access";
import {handleAccessAnswer} from "../access-ask";
import {canManageGroup, handleSetupUpdate} from "../setup-screens";
import {UNSURE} from "../channels/guard";
import {makeMessageDispatchHookContext} from "@get-bb/plugin-sdk/testing";
import {hasAccess, hasFullAccess, mayChangeRules} from "../rights";
import {ACCESS_LINES, ASKED_IN_TASK, answerStranger} from "../strangers";
import {type ChannelEvent, type Colleague, NO_TOPIC, type Place} from "../channels/channel";
import {bridge, memory, mention, open, OWNER, until} from "./channel-bridge";
import {said, TrainingChannel} from "./training-channel";

const D5 = {id: "5", name: "Сметный отдел"}, D1 = {id: "1", name: "Компания"}, D6 = {id: "6", name: "Кадры"};
const colleague = (n: number, more: Partial<Colleague> = {}): Colleague => ({id: String(n), name: "Сотрудник " + n, position: "инженер", departments: [D5, D1], ...more});
const direct = (chat: string): Place => ({chat, topic: "0", direct: true});
type Message = Extract<ChannelEvent, {type: "message"}>;

/** The module alone: a clock, a channel's staff, the owner's Telegram and what was given to the agent. */
function setup(staff: Colleague[] = []) {
  const base = memory(), channel = new TrainingChannel(), clock = {now: 1_800_000_000_000};
  base.put("channel:registry", ["training"]);
  channel.colleagues = staff;
  const cards: {id: number; text: string; buttons: {text: string; callback_data: string}[]; edits: number}[] = [], notices: string[] = [], down = {telegram: false};
  const tg = (async (method: string, body: any) => {
    if (method === "answerCallbackQuery") { notices.push(body.text); return true; }
    if (down.telegram) throw Object.assign(Error("away"), {code: "telegram_network"});
    const shown = {text: body.text, buttons: (body.reply_markup?.inline_keyboard ?? []).flat()};
    if (method === "sendMessage") { cards.push({id: 900 + cards.length, edits: 0, ...shown}); return {message_id: cards.at(-1)!.id}; }
    const card = cards.find(c => c.id === body.message_id)!;
    Object.assign(card, method === "editMessageReplyMarkup" ? {buttons: shown.buttons} : shown); card.edits++; return true;
  }) as any;
  const said: {chat: string; text: string; replyTo?: string}[] = [], given: Message[] = [], busy = new Set<number>();
  const access = new ChannelAccess({base, channel, self: "77", owner: "7", telegram: () => ({owner: OWNER, tg}), now: () => clock.now, wake: () => {}, log: () => {},
    give: event => { given.push(event); busy.add(given.length); return given.length; }, busy: n => busy.has(n),
    say: async (_, place, text, replyTo) => { said.push({chat: place.chat, text, ...(replyTo && {replyTo})}); },
    line: (account, w, at, outcome) => void answerStranger(base, {person: account, place: w.place.chat, at, now: clock.now, outcome}, async text => { said.push({chat: w.place.chat, text, ...(!w.place.direct && {replyTo: w.id})}); return {ok: true}; })});
  let last = 100;
  const ctx = {store: base, bot: 5, owner: OWNER, botUsername: "acme_bot", tg: () => tg, zones: [], role: ""} as any;
  return {base, channel, clock, cards, notices, down, tg, said, given, busy, access, ctx,
    write(account: string, text: string, place = direct(account)) {
      const id = String(++last);
      channel.kept.set(id, {type: "message", place, id, at: clock.now, from: {id: account, name: "Сотрудник " + account}, text});
      access.arrive(account, {place, id}, clock.now);
      return id;
    },
    async step(ms = 0) { clock.now += ms; await access.step(); await access.step(); },
    async settle() { await new Promise(resolve => setTimeout(resolve, 5)); await access.step(); await access.step(); },
    async press(text: string, by = OWNER, card = cards.at(-1)!) {
      const button = card.buttons.find(b => b.text.startsWith(text));
      assert.ok(button, `нет кнопки «${text}»: ${card.buttons.map(b => b.text).join(" | ")}`);
      const taken = await handleAccessAnswer(ctx, {callback_query: {id: "1", from: {id: by}, data: button.callback_data, message: {message_id: card.id, chat: {id: by}}}}, [access.source()]);
      assert.equal(taken, true); await access.step(); await access.step();
    },
    /** A button of «Кто может мне поручать». */
    async list(text: string, by = OWNER) {
      const button = channelAccessRows(base).buttons.flat().find(b => b.text.startsWith(text));
      assert.ok(button, `нет кнопки «${text}» в списке`);
      await handleSetupUpdate(ctx, {callback_query: {id: "2", from: {id: by}, data: button.callback_data, message: {message_id: cards[0].id, chat: {id: by, type: "private"}}}});
      await access.step();
    }};
}

test("a new person: one line to them, one card to the owner; after «Открыть» the first request is answered once", async () => {
  const s = setup([colleague(9)]);
  const id = s.write("9", "сколько осталось дней отпуска?");
  await s.step();
  assert.deepEqual(s.said, [{chat: "9", text: ACCESS_LINES.asked[0]}]);
  assert.equal(s.cards.length, 1);
  assert.match(s.cards[0].text, /Сотрудник 9, инженер, Сметный отдел обращается ко мне в Учебный/);
  assert.doesNotMatch(JSON.stringify([s.cards, (s.base as any).list("")]), /отпуск/, "что написано, не хранится и владельцу не пересказывается");
  s.write("9", "и ещё вопрос"); await s.step(10_000);
  assert.equal(s.said.length, 1); assert.equal(s.cards.length, 1); assert.equal(s.given.length, 0);
  await s.press("Открыть");
  assert.deepEqual(s.access.people(), [{id: "9", name: "Сотрудник 9"}]);
  assert.equal(s.given.length, 1, "обе реплики — одна просьба");
  assert.equal(s.given[0].text, "сколько осталось дней отпуска?\nи ещё вопрос");
  assert.match(s.cards[0].text, /Открыто: Сотрудник 9/); assert.equal(s.cards.length, 1);
  s.access.arrive("9", {place: direct("9"), id}, s.clock.now); await s.step();
  assert.equal(s.given.length, 1, "повтор события ничего не добавил");
});

test("«Не открывать»: a polite refusal, no more cards; the owner's list lets them in later and takes access back", async () => {
  const s = setup([colleague(9)]);
  s.write("9", "привет"); await s.step(); await s.press("Не открывать");
  assert.deepEqual(s.said.map(x => x.text), [ACCESS_LINES.asked[0], ACCESS_LINES.denied[0]]);
  s.clock.now += 2 * 3600_000; s.write("9", "ну пожалуйста"); await s.step();
  assert.equal(s.cards.length, 1); assert.equal(s.said.at(-1)!.text, ACCESS_LINES.denied[1]); assert.equal(s.given.length, 0); assert.equal(s.access.people().length, 0);
  await s.list("➕ Сотрудник 9"); assert.equal(s.access.people().length, 1); assert.match(channelAccessRows(s.base).lines.join(), /• Сотрудник 9 \(Учебный\)/);
  await s.list("✖ Сотрудник 9"); assert.equal(s.access.people().length, 0);
});

test("twenty people in a minute make one list; opened at once, they are answered two at a time and in turn", async () => {
  const s = setup(Array.from({length: 20}, (_, i) => colleague(100 + i)));
  for (let i = 0; i < 20; i++) { s.write(String(100 + i), "вопрос " + i); await s.step(3000); }
  await s.step(6000);
  assert.equal(s.cards.length, 1, "одна карточка"); assert.ok(s.cards[0].edits <= 12, "правок меньше, чем людей");
  assert.match(s.cards[0].text, /без доступа: 20/); assert.equal(s.said.length, 20);
  await s.press("Открыть всем из списка (20)");
  assert.equal(s.access.people().length, 20); assert.equal(s.given.length, 2);
  await s.step(5000); assert.equal(s.given.length, 2, "третий ждёт, пока идут два хода");
  for (let n = 1; n <= 20; n++) { s.busy.delete(n); await s.step(2000); }
  assert.deepEqual(s.given.map(e => e.from.id), Array.from({length: 20}, (_, i) => String(100 + i)));
});

test("one by one, and a press on a list that has changed decides nothing", async () => {
  const s = setup([colleague(1001), colleague(1002), colleague(1003)]);
  s.write("1001", "а"); s.write("1002", "б"); await s.step();
  const old = structuredClone(s.cards[0]);
  s.write("1003", "в"); await s.step(6000);
  await s.press("Открыть всем из списка (2)", OWNER, old);
  assert.match(s.notices.at(-1)!, /изменился/); assert.equal(s.access.people().length, 0);
  await s.press("Решить по одному"); await s.press("Открыть"); await s.press("Не открывать"); await s.press("Открыть");
  assert.deepEqual(s.access.people().map(p => p.id), ["1001", "1003"]);
  assert.match(s.cards.at(-1)!.text, /Открыто: Сотрудник 1001\.\nНе открыто: Сотрудник 1002\.\nОткрыто: Сотрудник 1003\./);
});

test("only the owner decides", async () => {
  const s = setup([colleague(9)]);
  s.write("9", "привет"); await s.step(); await s.press("Открыть", 8);
  assert.match(s.notices.at(-1)!, /решает владелец/); assert.equal(s.access.people().length, 0);
});

test("everybody by one decision, with the number of people; outsiders and those who left get nothing", async () => {
  const s = setup([colleague(9), colleague(10, {departments: [D6, D1]}), colleague(12), colleague(7)]);
  s.write("9", "привет"); await s.step(); await s.press("Всем сотрудникам"); await s.settle(); assert.match(s.cards.at(-1)!.text, /спрашивать о рабочих данных/);
  assert.match(s.cards.at(-1)!.text, /всем сотрудникам \(Учебный\): 3 человека\?/, "без самого владельца");
  assert.equal(s.access.people().length, 0, "до подтверждения ничего не открыто");
  await s.press("Да, открыть: 3 человека"); assert.equal(s.given.length, 1);
  s.write("10", "и я"); await s.step(3000);
  assert.deepEqual(s.access.people().map(p => p.id), ["10", "9"]); assert.equal(s.cards.length, 1); assert.equal(s.said.length, 1, "нового сотрудника не заставили ждать");
  s.write("11", "я гость"); await s.step(3000);
  assert.deepEqual(s.said.at(-1), {chat: "11", text: ACCESS_LINES.unasked[0]}); assert.equal(s.access.people().length, 2); assert.equal(s.cards.length, 1);
  s.channel.colleagues = s.channel.colleagues!.map(p => p.id === "9" ? {...p, external: true as const} : p).filter(p => p.id !== "10");
  s.clock.now += 61_000;
  assert.equal(await s.access.still("9"), false); assert.equal(await s.access.still("10"), false); assert.equal(s.access.people().length, 0);
});

test("a department with those under it; who moved out of it is asked about again, and taking the rule back closes it", async () => {
  const s = setup([colleague(9), colleague(10), colleague(12, {departments: [D6, D1]})]);
  s.write("9", "привет"); await s.step(); await s.press("Открыть отделу"); await s.press("Сметный отдел"); await s.settle();
  assert.match(s.cards.at(-1)!.text, /отделу «Сметный отдел» вместе с его подотделами \(Учебный\): 2 человека\?/); await s.press("Да, открыть");
  s.write("10", "привет"); s.write("12", "привет"); await s.step(3000);
  assert.deepEqual(s.access.people().map(p => p.id), ["10", "9"]); assert.match(s.cards.at(-1)!.text, /Сотрудник 12/);
  s.channel.colleagues![1] = colleague(10, {departments: [D6, D1]}); s.clock.now += 61_000;
  assert.equal(await s.access.still("10"), false);
  await s.list("✖ отдел");
  assert.equal(s.access.people().length, 0);
});

test("the channel does not say who it is: nothing is opened, the request waits; the same with Telegram and the card", async () => {
  const s = setup([colleague(9)]);
  s.channel.colleagues = undefined; s.write("9", "привет"); await s.step(); await s.step(61_000);
  assert.equal(s.said.length, 0); assert.equal(s.cards.length, 0); assert.match(s.access.trouble!, /не удаётся узнать людей/);
  s.channel.colleagues = [colleague(9)]; s.down.telegram = true; await s.step(61_000); assert.equal(s.cards.length, 0);
  s.down.telegram = false; await s.step(61_000); assert.equal(s.cards.length, 1); assert.equal(s.access.trouble, undefined);
  s.channel.colleagues = undefined; await s.press("Открыть"); assert.equal(s.given.length, 0, "портал молчит — просьба ждёт");
  assert.equal(await s.access.still("9"), undefined);
  s.channel.colleagues = [colleague(9)]; await s.step(61_000); assert.equal(s.given.length, 1);
});

test("who left is closed within the hour without writing; people who came long after the card are told of by a new one", async () => {
  const s = setup([colleague(9), colleague(10), colleague(12)]);
  s.write("9", "привет"); await s.step(); await s.press("Открыть"); s.busy.clear();
  s.write("10", "привет"); await s.step(3000); assert.equal(s.cards.length, 2, "прежняя карточка решена, эта новая");
  s.write("12", "привет"); await s.step(10_000); assert.equal(s.cards.length, 2);
  s.channel.colleagues = [colleague(10), colleague(12)]; await s.step(3601_000);
  assert.equal(s.access.people().length, 0); assert.equal(s.cards.length, 3); assert.match(s.cards[2].text, /без доступа: 2/); assert.equal(s.cards[1].buttons.length, 0);
});

test("under another account or owner of the channel nothing opened before is in force", () => {
  const s = setup(); s.base.put("channel:training:portal:open:9", {name: "Мира", at: 1, by: "person", checked: 1});
  const again = (owner: string) => new ChannelAccess({base: s.base, channel: s.channel, self: "77", owner} as any);
  s.base.put("channel:training:portal:open:9", {name: "Мира", at: 1, by: "person", checked: Date.now()});
  assert.equal(again("7").people().length, 1); assert.equal(again("8").people().length, 0);
});

test("the whole bridge: a stranger's message waits for the owner's press in Telegram and is then answered once", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)], t => "Ответ: " + t.words.slice(-30));
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true});
    assert.deepEqual(await b.connect(c), {owner: "7", chats: [], strangers: true, people: []});
    c.colleagues = [colleague(9)];
    const words = said("9", "9", "сколько осталось?") as Message; c.kept.set(words.id, {...words, at: Date.now()});
    await b.give(c, {type: "stranger", place: words.place, id: words.id, at: Date.now(), from: {id: "9"}});
    const card = () => { const i = b.telegram.findIndex(t => t.method === "sendMessage" && /Сотрудник 9/.test(t.body.text)); return i < 0 ? undefined : {id: i + 1, ...b.telegram[i].body}; };
    await until(card, "карточка владельцу"); await until(() => c.sent.length, "строка человеку");
    assert.equal(card()!.chat_id, OWNER); assert.equal(b.turns.length, 0);
    const data = card()!.reply_markup.inline_keyboard.flat()[0].callback_data;
    await b.press(data, card()!.id, 8); await new Promise(r => setTimeout(r, 300)); assert.equal(b.turns.length, 0, "не владелец");
    await b.press(data, card()!.id);
    await until(() => c.sent.some(m => /Ответ:/.test(m.text ?? "")), "ответ на первую просьбу");
    assert.equal(b.turns.length, 1); assert.match(b.turns[0].words, /сколько осталось\?/);
    assert.deepEqual((await b.connect(c) as any).people, ["9"]);
    await b.give(c, said("9", "9", "а теперь?")); await until(() => b.turns.length === 2, "дальше как обычно");
    c.colleagues = [];
    const rows = b.rows(), key = "channel:training:portal:open:9"; b.put(key, {...rows[key], checked: 0});
    await b.give(c, said("9", "9", "после увольнения")); await until(() => !b.rows()[key], "доступ снят");
    await new Promise(r => setTimeout(r, 200)); assert.equal(b.turns.length, 2);
  } finally { await b.close(); }
});

test("a mention in a chat by a colleague without access opens the chat only after the owner's «Открыть»", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [{...open(c), open: "mention"}], () => "Готово.");
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true}); await b.connect(c); c.colleagues = [colleague(9)]; c.crowd.set("42", [{id: "9", name: "Сотрудник 9"}]);
    const words = said("9", "42", "@Агент, проверь смету", mention(c)) as Message; c.kept.set(words.id, {...words, at: Date.now()});
    await b.give(c, {type: "stranger", place: words.place, id: words.id, at: Date.now(), from: {id: "9"}});
    await until(() => b.telegram.some(t => /Сотрудник 9/.test(t.body.text)), "карточка");
    await until(() => c.sent.length, "строка в чате"); assert.deepEqual([c.sent[0].chat, c.sent[0].replyTo], ["42", words.id]);
    assert.deepEqual((await b.connect(c) as any).opened, []);
    const i = b.telegram.findIndex(t => /Сотрудник 9/.test(t.body.text));
    await b.press(b.telegram[i].body.reply_markup.inline_keyboard.flat()[0].callback_data, i + 1);
    await until(() => c.sent.length === 2, "ответ в чате"); assert.equal(c.sent[1].chat, "42"); assert.deepEqual((await b.connect(c) as any).opened, ["42"]);
    // In a chat that is served already the message was seen when nobody could answer it: it is answered after the press too.
    c.colleagues.push(colleague(10)); c.crowd.set("42", [{id: "9", name: "Сотрудник 9"}, {id: "10", name: "Сотрудник 10"}]);
    const other = said("10", "42", "@Агент, и мне", mention(c)) as Message; c.kept.set(other.id, other); await b.give(c, other);
    await until(() => b.telegram.some(t => /Сотрудник 10/.test(t.body.text)), "вторая карточка"); assert.equal(b.turns.length, 1);
    const j = b.telegram.findIndex(t => t.method === "sendMessage" && /Сотрудник 10/.test(t.body.text));
    await b.press(b.telegram[j].body.reply_markup.inline_keyboard.flat()[0].callback_data, j + 1);
    await until(() => b.turns.length === 2, "ответ второму"); assert.match(b.turns[1].words, /и мне/);
  } finally { await b.close(); }
});

test("called in a task the agent is not in: a colleague hears in private that the answer will be in the task; whom the staff list does not know hears nothing", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [{...open(c), open: "mention"}]);
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true}); await b.connect(c); c.colleagues = [colleague(9), {...colleague(11), external: true}];
    const call = (id: string) => ({type: "stranger" as const, place: {chat: "43", topic: NO_TOPIC}, id: "m" + id, at: Date.now(), from: {id}, outside: true as const});
    await b.give(c, call("11"), call("12")); const row = (id: string, kind: string) => b.rows()["channel:training:portal:" + kind + id];
    await until(() => ["11", "12"].every(id => row("43:m" + id, "taken:") && !row(id, "ask:")), "внешние разобраны");
    await b.give(c, call("9")); await until(() => c.sent.length, "строка в личке");
    assert.deepEqual(c.sent.map(m => [m.chat, m.text]), [["9", ASKED_IN_TASK]]); assert.match(ASKED_IN_TASK, /отвечу в задаче, как только доступ откроют\.$/);
    assert.equal(b.telegram.filter(t => /Сотрудник 9/.test(t.body.text)).length, 1); assert.equal(b.telegram.some(t => /Сотрудник 1[12]/.test(t.body.text)), false);
  } finally { await b.close(); }
});

test("without the setting nothing changes: no card, and nobody opened before gets in", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [{...open(c), strangers: true}]);
  try {
    b.put("channel:training:portal:open:9", {name: "Мира", at: 1, by: "person", checked: Date.now()});
    assert.deepEqual(await b.connect(c), {owner: "7", chats: [], strangers: true}); c.colleagues = [colleague(9)];
    await b.give(c, {type: "stranger", place: direct("9"), id: "1", at: Date.now(), from: {id: "9"}}, said("9", "9", "привет"));
    await until(() => c.sent.length, "прежняя строка"); assert.equal(c.sent[0].text, ACCESS_LINES.unasked[0]); assert.equal(b.telegram.length, 0); assert.equal(b.turns.length, 0);
  } finally { await b.close(); }
});

test("everyone hears an answer: twenty people at once, an hour later a short one, five messages in a row — one", async () => {
  const s = setup(Array.from({length: 20}, (_, i) => colleague(100 + i)));
  for (let i = 0; i < 20; i++) for (let k = 0; k < (i ? 1 : 5); k++) s.write(String(100 + i), "вопрос");
  await s.step(); await s.step(6000);
  assert.deepEqual(s.said.map(x => x.chat).sort(), Array.from({length: 20}, (_, i) => String(100 + i))); assert.ok(s.said.every(x => x.text === ACCESS_LINES.asked[0])); assert.equal(s.cards.length, 1);
  s.clock.now += 3600_000; s.write("105", "ну как?"); s.write("105", "ау"); await s.step();
  assert.deepEqual(s.said.slice(20), [{chat: "105", text: "Запрос ещё ждёт ответа администратора."}]); assert.equal(s.given.length, 0);
});

test("no card — no «отправлен»: Telegram is away, then it is back; the channel does not say for long who it is", async () => {
  const s = setup([colleague(9)]); s.down.telegram = true;
  s.write("9", "привет"); await s.step(); await s.step(61_000); assert.deepEqual(s.said.map(x => x.text), [ACCESS_LINES.unasked[0]]);
  s.down.telegram = false; await s.step(61_000); assert.equal(s.cards.length, 1); assert.deepEqual(s.said.map(x => x.text), [ACCESS_LINES.unasked[0], ACCESS_LINES.asked[0]]);
  s.channel.colleagues = undefined; s.write("10", "привет"); for (let i = 0; i < 8; i++) await s.step(61_000);
  assert.deepEqual(s.said.filter(x => x.chat === "10").map(x => x.text), [ACCESS_LINES.unasked[0]]); assert.equal(s.cards.length, 1);
});

test("a refusal has no term and is stronger than a rule: one closed does not come back with the department, with all staff or by the check", async () => {
  const s = setup([colleague(9), colleague(10)]);
  s.write("9", "привет"); await s.step(); await s.press("Всем сотрудникам"); await s.settle(); await s.press("Да, открыть");
  s.write("10", "привет"); await s.step(3000); assert.deepEqual(s.access.people().map(p => p.id), ["10", "9"]);
  await s.list("✖ Сотрудник 9"); assert.deepEqual(s.access.people().map(p => p.id), ["10"]);
  const given = s.given.length;
  s.write("9", "это снова я"); await s.step(3000); await s.step(3700_000); assert.deepEqual(s.access.people().map(p => p.id), ["10"]);
  s.channel.colleagues!.push(colleague(12, {departments: []})); await s.list("✖ все сотрудники"); s.write("12", "привет"); await s.step(3000);
  await s.press("Всем сотрудникам"); await s.settle(); assert.match(s.cards.at(-1)!.text, /Кому вы отказали, останутся без доступа/); await s.press("Да, открыть");
  await s.step(40 * 86400_000); s.write("9", "а теперь?"); await s.step(3000);
  assert.ok(!s.access.people().some(p => p.id === "9")); assert.equal(s.given.slice(given).filter(e => e.from.id === "9").length, 0); assert.equal(s.said.at(-1)!.text, ACCESS_LINES.denied[0]);
  await s.list("➕ Сотрудник 9"); await s.step(61_000); assert.deepEqual(s.access.people().find(p => p.id === "9"), {id: "9", name: "Сотрудник 9"}, "только поимённо, и тогда как открытый поимённо");
  assert.equal(s.access.people().find(p => p.id === "12")?.limited, true);
});

test("the channel is silent for a day: access is over until it answers, and what waits is told so", async () => {
  const s = setup([colleague(9)]); s.write("9", "привет"); await s.step(); await s.press("Открыть"); s.busy.clear(); await s.step();
  s.channel.colleagues = undefined; await s.step(23 * 3600_000); assert.equal(s.access.people().length, 1);
  await s.step(3600_000 + 1000); assert.equal(s.access.people().length, 0, "сутки без подтверждения");
  s.access.arrive("9", {place: direct("9"), id: "777"}, s.clock.now); await s.step(); await s.step(86400_000 + 61_000);
  assert.match(s.said.at(-1)!.text, /Не получилось ответить/); assert.equal(s.given.length, 1);
  s.channel.colleagues = [colleague(9)]; await s.step(61_000); assert.equal(s.access.people().length, 1, "портал ответил — доступ на месте");
});

test("the list is the owner's: nobody else's press changes it", async () => {
  const s = setup([colleague(9)]); s.write("9", "привет"); await s.step(); await s.press("Открыть"); await s.list("✖ Сотрудник 9", 8); assert.equal(s.access.people().length, 1);
});

const portal = (n: number, by: "person" | "all", checked = Date.now()) => [`channel:training:portal:open:${n}`, {name: "Сотрудник " + n, at: 1, by, checked}] as const;

test("rights: let in by name — answers for others, does not change the rules; let in with all staff — neither; tools serve both", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [{...open(c, ["42"]), people: [{account: "17", person: 101}]}]);
  try {
    b.put(`rights:${5}:access`, [{id: 101, name: "Человек 101"}]);
    await b.harness.behavior.setSettings({channelAccessAsk: true}); await b.connect(c);
    c.colleagues = [colleague(9), colleague(10), colleague(17)]; b.put("channel:training:portal:rule:all", {name: "", at: 1}); b.put(...portal(9, "person")); b.put(...portal(10, "all"));
    c.crowd.set("42", [9, 10, 17].map(n => ({id: String(n), name: "Сотрудник " + n})));
    await b.give(c, said("7", "42", "@агент начни", mention(c))); await until(() => c.sent.length, "разговор чата"); const {thread} = b.turns[0];
    /** Who the guard is told may change the shared rules in the turn of this person. */
    const turnOf = async (who: string) => {
      const n = b.turns.length; b.running.set(thread, "");
      await b.give(c, said(who, "42", "@агент посмотри", mention(c))); await until(() => b.turns.length > n && b.running.get(thread), "ход " + who);
      const r = await b.cli(thread, "check-data-access"), named = JSON.parse(r.stdout || "{}").people;
      b.event(thread, "turn/completed", {status: "completed"}, b.running.get(thread)!); b.running.delete(thread); b.active.delete(thread);
      return {code: r.exitCode, named: named?.map((p: any) => p.id), hidden: b.turns[n].hidden};
    };
    const list = await turnOf("17"), name = await turnOf("9"), all = await turnOf("10");
    assert.deepEqual([list.code, list.named], [0, [17]], "человек из списка Telegram — как прежде"); assert.deepEqual([name.code, name.named], [0, []]); assert.deepEqual([all.code, all.named], [0, []]);
    assert.doesNotMatch(list.hidden, /Доступ ему открыт в этом мессенджере/);
    assert.match(name.hidden, /менять общие правила и навыки/); assert.doesNotMatch(name.hidden, /Подтверждать просьбу другого/);
    assert.match(all.hidden, /Подтверждать просьбу другого человека, разрешать твои действия.*менять общие правила и навыки/);
  } finally { await b.close(); }
});

test("a schedule of one let in stops when the channel has not confirmed them for a day, and goes on when it has", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c)]);
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true}); c.colleagues = [colleague(9)]; b.put(...portal(9, "person")); await b.connect(c);
    await b.give(c, said("9", "9", "напоминай мне")); await until(() => c.sent.length, "ответ"); const root = b.turns[0].thread;
    const fire = async () => { for (;;) { const r = await b.hook({...makeMessageDispatchHookContext({thread: {id: root, parentThreadId: null, title: "Напоминание"}} as any), originPluginId: "automations"}) as any; if (r?.reason !== UNSURE) return r?.action; } };
    assert.notEqual(await fire(), "reject");
    c.colleagues = undefined; b.put(...portal(9, "person", Date.now() - 25 * 3600_000)); assert.equal(await fire(), "reject");
    b.put(...portal(9, "person")); assert.notEqual(await fire(), "reject");
  } finally { await b.close(); }
});

test("in an open chat one whom the channel does not confirm holds nobody: the others are answered", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true}); await b.connect(c); c.crowd.set("42", [{id: "9", name: "Сотрудник 9"}, {id: "7", name: "Хозяйка"}]);
    c.colleagues = undefined; b.put(...portal(9, "person", Date.now() - 2 * 3600_000));
    await b.give(c, said("9", "42", "@агент раз", mention(c)), said("7", "42", "@агент два", mention(c)));
    await until(() => b.turns.length, "ответ владельцу"); await new Promise(r => setTimeout(r, 300));
    assert.equal(b.turns.length, 1); assert.match(b.turns[0].words, /два/);
  } finally { await b.close(); }
});

test("no one let in through a channel sets up its chats, though the messenger calls them an administrator", async () => {
  const people = [{id: 9, name: "Мира", channel: true}, {id: 10, name: "Лев", channel: true, limited: true}, {id: 17, name: "Анна"}], base = memory(); base.put("rights:5:access", people);
  const ctx = {store: base, bot: 5, owner: 7, tg: () => async () => ({status: "administrator"})} as any;
  assert.deepEqual(await Promise.all([9, 10, 17, 7].map(id => canManageGroup(ctx, id, -100))), [false, false, true, true]);
  assert.deepEqual([9, 10, 17, 7].map(id => [hasAccess, hasFullAccess, mayChangeRules].map(f => f(base, 5, 7, id))), [[true, true, false], [true, false, false], [true, true, true], [true, true, true]]);
});

test("a request given to the agent and not read yet is not lost when the channel falls silent: one answer when it speaks again", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [open(c, ["42"])]);
  try {
    await b.harness.behavior.setSettings({channelAccessAsk: true}); await b.connect(c); c.crowd.set("42", [{id: "9", name: "Сотрудник 9"}]);
    c.colleagues = undefined; b.put(...portal(9, "person", Date.now() - 2 * 3600_000));
    const words = said("9", "42", "@агент посчитай", mention(c)) as Message; c.kept.set(words.id, {...words, at: Date.now()});
    b.put(`channel:training:portal:taken:42:${words.id}`, Date.now()); await b.give(c, words);
    const waiting = () => Object.keys(b.rows()).filter(k => k.includes("portal:wait:")); await until(() => waiting().length === 1, "просьба отложена"); assert.equal(b.turns.length, 0);
    c.colleagues = [colleague(9)]; const key = waiting()[0]; b.put(key, {...b.rows()[key], next: 0});
    await until(() => b.turns.length, "ответ", 25_000); await new Promise(r => setTimeout(r, 400)); assert.equal(b.turns.length, 1); assert.match(b.turns[0].words, /посчитай/);
  } finally { await b.close(); }
});
