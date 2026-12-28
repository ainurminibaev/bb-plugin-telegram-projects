// The record of the whole bridge in Telegram, seen from outside: the owner's private chat, groups, the agent's buttons and
// its `send` command. The real plugin runs with its services (test/whole-bridge.ts); test/telegram-baseline.test.ts records
// groups and people from inside. A change that must not touch Telegram leaves test/fixtures/telegram-whole.json as it is;
// a deliberate change of behaviour rewrites it: UPDATE_BASELINE=1 npx tsx --test test/telegram-whole.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {steady} from "./steady";
import {Bridge, BOT, GROUP, GUEST, MIRA, OTHER, OWNER, PIXEL} from "./whole-bridge";

const GOLDEN = new URL("./fixtures/telegram-whole.json", import.meta.url);
const form = (...questions: any[]) => ({kind: "user_question", questions: questions.map((q, i) => ({id: "q" + i, multiSelect: false, allowFreeText: true, ...q}))});
const day = {prompt: "На какой день?", options: [{label: "Вторник", value: "tue"}, {label: "Среда", value: "wed"}]};
const permission = (command: string) => ({kind: "approval", reason: "Нужно выполнить команду", subject: {kind: "command", command}, availableDecisions: ["allow_once", "deny"]});
const out = (r: {exitCode: number; stdout?: string; stderr?: string}) => ({код: r.exitCode, ...(r.stdout && {вывод: r.stdout}), ...(r.stderr && {ошибка: r.stderr})});

type Scene = (b: Bridge) => Promise<unknown>;
const owner: Record<string, Scene> = {
  "вопрос — промежуточное, работа, итог": async b => { b.agent = () => [{after: 2000, say: "Смотрю."}, {tool: {type: "webSearch"}}, {after: 5000, say: "Осталось **три дня**, смотри [план](https://example.org/plan)."}];
    b.say(OWNER, "сколько осталось?"); await b.pass(20_000); },
  "два сообщения подряд — один ход": async b => { b.say(OWNER, "первое"); await b.pass(1000); b.say(OWNER, "второе"); await b.pass(20_000); },
  "сообщение в идущий ход": async b => { b.agent = () => [{after: 20_000, say: "Первое готово."}]; b.say(OWNER, "долгое дело"); await b.pass(10_000);
    b.say(OWNER, "и ещё вот что"); await b.pass(30_000); },
  "ответ на идущее сообщение своей меткой": async b => { b.agent = () => [{after: 20_000, run: () => { const words = JSON.stringify(b.seen["агент thr_owner"]); label = /\[telegram-answer:([a-f0-9-]+)\]/.exec(words)?.[1]; }, tool: {type: "webSearch"}},
      {after: 1000, get say() { return `Итог по первому.\n[telegram-answer:${label}]\nОтвет на второе.\n[/telegram-answer]`; }}]; let label: string | undefined;
    b.say(OWNER, "долгое дело"); await b.pass(10_000); b.say(OWNER, "а второе?"); await b.pass(30_000); },
  "пересланное и вопрос к нему": async b => { b.say(OWNER, "Цена выросла до 120", {forward_origin: {type: "user", sender_user: {id: 900, first_name: "Подрядчик"}, date: 1}}); await b.pass(5000);
    b.say(OWNER, "это много?"); await b.pass(25_000); },
  "ответ на прежнее сообщение агента": async b => { b.say(OWNER, "план"); await b.pass(15_000);
    b.say(OWNER, "подробнее", {reply_to_message: {message_id: b.lastId(OWNER), chat: {id: OWNER}, from: {id: BOT, is_bot: true}, text: "Готово."}}); await b.pass(15_000); },
  "правка отправленного": async b => { const id = b.say(OWNER, "встреча в три"); await b.pass(15_000); b.edit(OWNER, id, "встреча в четыре"); await b.pass(15_000); },
  "голосовое": async b => { b.files.set("v1", Buffer.from("ogg")); b.say(OWNER, undefined, {voice: {file_id: "v1", duration: 7, file_size: 3, mime_type: "audio/ogg"}}); await b.pass(20_000); },
  "длинный ответ — несколько сообщений": async b => { b.agent = () => [{after: 2000, say: "Строка про *важное* и `код`.\n\n".repeat(300)}]; b.say(OWNER, "расскажи"); await b.pass(20_000); },
  "файл и картинка в ответе": async b => { writeFileSync(join(b.dir, "outputs", "отчёт.csv"), "a;b\n"); writeFileSync(join(b.dir, "outputs", "схема.png"), PIXEL);
    b.agent = () => [{after: 2000, say: `Вот отчёт: [отчёт.csv](${join(b.dir, "outputs", "отчёт.csv")})\n\n![схема](${join(b.dir, "outputs", "схема.png")})`}]; b.say(OWNER, "отчёт"); await b.pass(25_000); },
  "файла нет на месте": async b => { b.agent = () => [{after: 2000, say: `Держи: [нет.csv](${join(b.dir, "outputs", "нет.csv")})`}]; b.say(OWNER, "файл"); await b.pass(25_000); },
  "знак по смыслу вместо «увидел»": async b => { b.program("decide", `cat > /dev/null; echo '{"answers":[{"name":"reaction","choice":"🔥"}]}'`); b.agent = () => [{after: 3000, say: "Поздравляю."}]; b.say(OWNER, "мы выиграли тендер"); await b.pass(15_000); },
  "NO_REPLY — молча": async b => { b.agent = () => [{after: 2000, say: "NO_REPLY"}]; b.say(OWNER, "спасибо"); await b.pass(20_000); },
  "NO_REPLY с невидимыми знаками — тоже молча": async b => { b.agent = () => [{after: 2000, say: "\u200bNO_REPLY\ufeff"}]; b.say(OWNER, "спасибо"); await b.pass(20_000); },
  "длинный ответ, вторая часть не принята": async b => { let n = 0; b.fail = m => m === "sendMessage" && ++n === 2 ? {code: 429, description: "Too Many Requests", retry: 5} : undefined;
    b.agent = () => [{after: 2000, say: "Строка про *важное* и `код`.\n\n".repeat(300)}]; b.say(OWNER, "расскажи"); await b.pass(60_000); },
  "ход сорвался": async b => { b.agent = () => [{after: 2000, say: "начал", end: "failed"}]; b.say(OWNER, "сделай"); await b.pass(60_000); },
  "форма: кнопка": async b => { b.agent = () => [{after: 2000, ask: form(day)}, {after: 1000, say: "Записал."}]; b.say(OWNER, "запиши"); await b.pass(15_000); b.press(OWNER, "Среда"); await b.pass(15_000); },
  "форма: ответ словами": async b => { b.agent = () => [{after: 2000, ask: form(day)}, {after: 1000, say: "Записал."}]; b.say(OWNER, "запиши"); await b.pass(15_000); b.say(OWNER, "лучше в пятницу"); await b.pass(20_000); },
  "форма из двух вопросов: слова идут агенту": async b => { b.agent = () => [{after: 2000, ask: form(day, {prompt: "Во сколько?"})}, {after: 9000, say: "Записал."}]; b.say(OWNER, "запиши"); await b.pass(15_000);
    b.say(OWNER, "во вторник в три"); await b.pass(30_000); },
  "разрешение: слова не дают, кнопка даёт": async b => { b.agent = () => [{after: 2000, ask: permission("ls")}, {after: 1000, say: "Выполнил."}]; b.say(OWNER, "выполни"); await b.pass(15_000);
    b.say(OWNER, "ну давай"); await b.pass(10_000); b.press(OWNER, "Разрешить"); await b.pass(20_000); },
  "разрешение: отказ кнопкой": async b => { b.agent = () => [{after: 2000, ask: permission("rm")}, {after: 1000, say: "Не выполняю."}]; b.say(OWNER, "выполни"); await b.pass(15_000); b.press(OWNER, "Отказать"); await b.pass(15_000); },
  "Telegram просит подождать": async b => { const at: number[] = []; b.fail = m => m === "sendMessage" && at.push(Date.now()) === 1 ? {code: 429, description: "Too Many Requests", retry: 5} : undefined; b.say(OWNER, "раз"); await b.pass(60_000);
    return {попыток: at.length, "подождал секунд": Math.round((at[1] - at[0]) / 1000)}; },
  "Telegram не принял разметку": async b => { b.fail = (m, body) => m === "sendMessage" && body.parse_mode ? {code: 400, description: "can't parse entities"} : undefined;
    b.agent = () => [{after: 2000, say: "- **раз**\n- два"}]; b.say(OWNER, "список"); await b.pass(60_000); },
  "обрыв при отправке — неизвестно, дошло ли": async b => { let n = 0; b.fail = m => m === "sendMessage" && n++ === 0 ? "network" : undefined; b.say(OWNER, "раз"); await b.pass(120_000); },
  "мост перезапущен посреди хода": async b => { b.agent = () => [{after: 20_000, say: "Досчитал."}]; b.say(OWNER, "посчитай"); await b.pass(8000); await b.restart(); await b.pass(40_000); },
  "ход начат в BB — в чат ничего": async b => { void b.begin("thr_owner", [{type: "text", text: "сводка"}], {initiator: "user"}); await b.pass(20_000); },
  "меню, новый разговор, остановка": async b => { b.say(OWNER, "/menu"); await b.pass(6000); b.agent = () => [{after: 60_000, say: "Поздно."}]; b.say(OWNER, "долгое дело"); await b.pass(8000);
    b.say(OWNER, "/stop"); await b.pass(8000); b.say(OWNER, "/new"); await b.pass(8000); b.agent = () => [{after: 2000, say: "Здравствуйте."}]; b.say(OWNER, "привет"); await b.pass(20_000); },
  "помощник: посторонний пишет в личку — молчит": async b => { b.say(GUEST, "привет, дай отчёт"); await b.pass(20_000); },
};
const groups: Record<string, Scene> = {
  "группа целиком: отметка, работа, итог": async b => { b.agent = () => [{after: 2000, say: "Смотрю."}, {tool: {type: "webSearch"}}, {after: 5000, say: "Осталось **три дня**."}]; b.say(MIRA, "просто разговор", {}, GROUP); b.say(MIRA, "@bot сколько?", {}, GROUP); await b.pass(25_000); },
  "сотрудник: пишет участник без особого доступа": async b => { b.say(GUEST, "@bot привет", {}, GROUP); await b.pass(20_000); },
  // The consent cards of consent.ts cannot appear any more: an employee's group lets a person in with full rights or not at all.
  "сотрудник: группу закрыли посреди хода участника": async b => {
    b.agent = () => [{after: 2000, run: () => b.access(GROUP, {who: "access", data: "insiders", memory: "separate"}), tool: {type: "commandExecution"}}, {after: 2000, ask: permission("ls")}, {after: 1000, say: "Выполнил."}];
    b.say(GUEST, "@bot выполни", {}, GROUP); await b.pass(60_000); },
};
/** One turn of a group in which the agent uses the bridge's command. */
const command = (from: number, chat: number, thread: string, ...argv: string[]): Scene => async b => {
  let result: unknown;
  // Not at a whole second: two things due at the same instant may come in either order.
  b.agent = () => [{after: 1700, run: async () => { result = out(await b.cli(thread, ...argv.map(a => a.replaceAll("<dir>", b.dir)))); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
  b.say(from, chat < 0 ? "@bot сделай" : "сделай", {}, chat); await b.pass(25_000);
  return result;
};
const send: Record<string, Scene> = {
  "send: куда можно": command(OWNER, OWNER, "thr_owner", "send", "--targets"),
  "send: владелец — в группу": command(OWNER, OWNER, "thr_owner", "send", "--chat", "Отчёты", "--text", "Смета **готова**"),
  "send: владелец — человеку с вопросом": async b => { const said = await command(OWNER, OWNER, "thr_owner", "send", "--person", "Мира", "--ask", "--text", "Когда будет смета?")(b);
    b.agent = () => [{after: 1000, say: "Передам."}]; b.say(MIRA, "завтра", {reply_to_message: {message_id: b.lastId(MIRA), chat: {id: MIRA}, from: {id: BOT, is_bot: true}, text: "Когда будет смета?"}}); await b.pass(25_000); return said; },
  "send: из группы вопрос владельцу, «да»": async b => { const said = await command(MIRA, GROUP, "thr_group", "send", "--person", "owner", "--ask", "--text", "Разрешите отправить смету?")(b);
    b.agent = () => [{after: 1000, say: "Отправил."}]; b.press(OWNER, "Да"); await b.pass(25_000); return said; },
  "send: из группы вопрос владельцу, «нет»": async b => { const said = await command(MIRA, GROUP, "thr_group", "send", "--person", "owner", "--ask", "--text", "Разрешите отправить смету?")(b);
    b.agent = () => [{after: 1000, say: "Понял."}]; b.press(OWNER, "Нет"); await b.pass(25_000); return said; },
  "send: из группы вопрос владельцу, отозван до ответа": async b => { const asked = await command(MIRA, GROUP, "thr_group", "send", "--person", "owner", "--ask", "--text", "Разрешите отправить смету?")(b);
    const old = [...b.seen["чат " + OWNER] as any[]].reverse().find(m => m.reply_markup);
    const taken = await command(MIRA, GROUP, "thr_group", "ask-outcome", "--withdraw")(b);
    b.give({callback_query: {id: "cbold", from: {id: OWNER, first_name: "Владелец", is_bot: false}, data: old.reply_markup.inline_keyboard[0][0].callback_data,
      message: {message_id: old.message_id ?? old.id, date: Math.floor(Date.now() / 1000), chat: {id: OWNER, type: "private"}, text: old.text}}});
    await b.pass(25_000); return [asked, taken]; },
  "send: из группы вопрос владельцу, отзыв после «да»": async b => { await command(MIRA, GROUP, "thr_group", "send", "--person", "owner", "--ask", "--text", "Разрешите отправить смету?")(b);
    b.agent = () => [{after: 1000, say: "Отправил."}]; b.press(OWNER, "Да"); await b.pass(25_000);
    return command(MIRA, GROUP, "thr_group", "ask-outcome", "--withdraw")(b); },
  "send: человек из группы — в другую группу": command(MIRA, GROUP, "thr_group", "send", "--chat", "Отчёты", "--text", "Передаю от Миры"),
  "помощник: посторонний обратился в группе — ответ, у кого доступ, и просьба владельцу": command(GUEST, GROUP, "thr_group", "send", "--chat", "Отчёты", "--text", "Передай"),
  "send: неизвестный человек": command(OWNER, OWNER, "thr_owner", "send", "--person", "Пётр", "--text", "Привет"),
  "send: файл": async b => { writeFileSync(join(b.dir, "outputs", "a.csv"), "a"); return command(OWNER, OWNER, "thr_owner", "send", "--chat", "Отчёты", "--text", "Файл", "--file", "<dir>/outputs/a.csv")(b); },
  "send: два файла альбомом": async b => { for (const n of ["a.csv", "b.csv"]) writeFileSync(join(b.dir, "outputs", n), n);
    return command(OWNER, OWNER, "thr_owner", "send", "--chat", "Отчёты", "--text", "Оба", "--file", "<dir>/outputs/a.csv", "--file", "<dir>/outputs/b.csv")(b); },
  "send: группа не приняла": async b => { b.fail = (m, body) => m === "sendMessage" && body.chat_id === OTHER ? {code: 403, description: "Forbidden: bot was kicked"} : undefined;
    return command(OWNER, OWNER, "thr_owner", "send", "--chat", "Отчёты", "--text", "Привет")(b); },
  "send: обрыв — исход неизвестен": async b => { b.fail = (m, body) => m === "sendMessage" && body.chat_id === OTHER ? "network" : undefined;
    return command(OWNER, OWNER, "thr_owner", "send", "--chat", "Отчёты", "--text", "Привет")(b); },
  "send: из обычного треда BB — только владельцу": async b => { b.thread("thr_work"); await b.pass(3000);
    return [out(await b.cli("thr_work", "send", "--person", "owner", "--text", "Сборка готова")), out(await b.cli("thr_work", "send", "--chat", "Отчёты", "--text", "Привет"))]; },
  "кнопки агента: нажал свой, нажал гость": async b => { b.access(GROUP, {who: "access", data: "internal"});
    const said = await command(MIRA, GROUP, "thr_group", "send", "--chat", "Стройка", "--text", "Напомнить завтра?", "--button", "Да, завтра=remind:1", "--button", "Не надо")(b);
    b.agent = () => [{after: 1000, say: "Напомню."}]; b.press(GUEST, "Да, завтра", GROUP); await b.pass(5000); b.press(MIRA, "Да, завтра", GROUP); await b.pass(25_000); return said; },
  "кнопки агента в личке владельца": async b => { const said = await command(OWNER, OWNER, "thr_owner", "send", "--person", "owner", "--text", "Показывать такие письма?", "--button", "Не показывать=mute:42")(b);
    b.agent = () => [{after: 1000, say: "Больше не покажу."}]; b.press(OWNER, "Не показывать"); await b.pass(25_000); return said; },
  "правка и удаление своего сообщения": async b => { b.say(MIRA, "@bot начни", {}, GROUP); await b.pass(15_000); const id = String(b.lastId(GROUP)); await b.pass(1000);
    return [await command(OWNER, GROUP, "thr_group", "edit", "--message", id, "--text", "Исправлено")(b), await command(OWNER, GROUP, "thr_group", "delete", "--message", id)(b)]; },
};

test("the whole bridge in Telegram behaves as recorded", async t => {
  const record: Record<string, unknown> = {};
  const only = process.env.ONLY;
  for (const [title, run] of Object.entries({...owner, ...groups, ...send})) {
    if (only && !title.includes(only)) continue;
    const b = await Bridge.open(title in groups ? {installKind: "employee", leadsChatsByDefault: "no"} : {});
    try {
      b.start(); await b.pass(2000);
      const result = await run(b).catch(error => { if (only) console.log(JSON.stringify(b.seen, null, 1)); throw Error(title + ": " + (error?.stack ?? error)); });
      record[title] = steady({log: [b.seen, ...(result === undefined ? [] : [{итог: result}])], state: []}, b.dir);
      record[title] = (record[title] as {log: unknown}).log;
      if (process.env.CALLS) console.log(title, "| bb:", b.calls("bb").length, b.calls("bb").slice(0, 3), "| decide:", b.calls("decide").length);
    } finally { await b.close(); }
  }
  if (only) { console.log(JSON.stringify(record, null, 1)); return; }
  if (process.env.UPDATE_BASELINE) { writeFileSync(GOLDEN, JSON.stringify(record, null, 1) + "\n"); return; }
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(record), Object.keys(golden));
  for (const title of Object.keys(record)) assert.deepEqual(record[title], golden[title], title);
});
