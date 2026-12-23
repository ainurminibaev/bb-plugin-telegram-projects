// The record of how the bridge behaves in Telegram: everyday scenarios through the real intake, worker and questions
// with a fake bot and a scripted agent. Every Bot API call, everything given to the agent and the state left behind are
// compared with test/fixtures/telegram-baseline.json. A change that must not touch Telegram leaves the file as it is;
// a deliberate change of behaviour rewrites it: UPDATE_BASELINE=1 npx tsx --test test/telegram-baseline.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync} from "node:fs";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {acceptGroupUpdate, type GroupTopicPolicy} from "../ingress";
import {bindGroupTopic, groupTyping, processGroupInputs, setSlowWorkGrace} from "../group-worker";
import {deliverGroupResults, queueGroupReminder, queueGroupResult, startAddedIntroduction} from "../group-result";
import {acceptOwnerAskCallback, acceptOwnerAskReply, askButtons, postOutcome, openCardOfThread, queueAnswerTurn, rememberOwnerCard, answerTurnText} from "../owner-ask";
import {saveGroupSettings, setAccess} from "../rights";
import {TelegramFailure, type Store} from "../model";

const GOLDEN = new URL("./fixtures/telegram-baseline.json", import.meta.url);
const OWNER = 7, BOT = 5, GROUP = -1001, PERSON = 9, GUEST = 11;
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=", "base64");
const people: Record<number, string> = {[OWNER]: "Хозяин", [PERSON]: "Мира", [GUEST]: "Гость"};

type Reply = string | {text?: string; status?: string; tool?: Record<string, unknown>; before?: string; open?: true};
class Bench {
  rows = new Map<string, unknown>();
  log: unknown[] = [];
  events: any[] = [];
  agent: (words: string) => Reply = () => "Готово.";
  fail: (method: string, body: any) => TelegramFailure | undefined = () => undefined;
  status = "idle";
  dir = realpathSync(mkdtempSync(join(tmpdir(), "baseline-")));
  private seq = 0; private message = 100; private update = 0;
  store: Store = {
    get: <T>(k: string) => structuredClone(this.rows.get(k)) as T,
    put: (k, v) => { this.rows.set(k, structuredClone(JSON.parse(JSON.stringify(v)))); },
    del: k => { this.rows.delete(k); },
    list: <T>(p: string) => [...this.rows.keys()].sort().filter(k => k.startsWith(p)).map(key => ({key, value: structuredClone(this.rows.get(key)) as T})),
    atomic: fn => fn(),
  };
  tg = (chat: number) => async <T>(method: string, body: any): Promise<T> => {
    const shown = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v instanceof Blob ? `<blob ${v.size}>` : v]));
    const failure = this.fail(method, body);
    this.log.push({tg: method, to: chat, body: shown, ...(failure && {fails: failure.code})});
    if (failure) throw failure;
    const one = (extra = {}) => ({message_id: ++this.message, chat: {id: chat}, ...(body.message_thread_id && {message_thread_id: body.message_thread_id}),
      ...(body.reply_parameters && {reply_to_message: {message_id: body.reply_parameters.message_id}}), ...extra});
    if (method === "sendMediaGroup") return body.media.map((m: any, i: number) => one({media_group_id: "g1",
      ...(m.type === "photo" ? {photo: [{file_id: "p" + i}]} : {document: {file_id: "d" + i, file_name: body[`media${i}_filename`], file_size: body[`media${i}`].size}})})) as T;
    if (method === "sendDocument") return one({document: {file_id: "d", file_name: body.document_filename, file_size: body.document.size}}) as T;
    if (method === "sendPhoto") return one({photo: [{file_id: "p"}]}) as T;
    return (method.startsWith("send") && method !== "sendChatAction" ? one({text: body.text}) : true) as T;
  };
  private event(type: string, data: any, turn?: string) {
    this.events.push({type, data, seq: ++this.seq, createdAt: Date.now(), scope: turn ? {kind: "turn", turnId: turn} : {kind: "thread"}});
  }
  finishTurn(request: string, turn: string, input: any, reply: Reply, busy = false) {
    const r = typeof reply === "string" ? {text: reply} : reply;
    this.event("client/turn/requested", {requestId: request, originPluginId: "telegram-projects", initiator: "agent", input}, busy ? undefined : turn);
    this.event("turn/input/accepted", {clientRequestId: request}, turn);
    if (r.before) this.event("item/completed", {item: {type: "agentMessage", text: r.before}}, turn);
    if (r.tool) this.event("item/started", {item: r.tool}, turn);
    if (r.text !== undefined) this.event("item/completed", {item: {type: "agentMessage", text: r.text}}, turn);
    if (!r.open) this.event("turn/completed", {status: r.status ?? "completed"}, turn);
    else this.finish = text => { this.event("item/completed", {item: {type: "agentMessage", text}}, turn); this.event("turn/completed", {status: "completed"}, turn); };
  }
  finish = (_text: string) => {};
  sdk = {
    threads: {
      get: async ({threadId}: any) => ({id: threadId, projectId: "group-project", visibility: "visible", environmentId: "env", providerId: "claude-code", status: this.status}),
      events: {list: async (q: any) => {
        let rows = this.events.filter(e => (q.afterSeq === undefined || e.seq > Number(q.afterSeq)) && (q.beforeSeq === undefined || e.seq < Number(q.beforeSeq)) && (!q.types || q.types.includes(e.type)));
        if (q.order === "desc") rows = [...rows].reverse();
        return rows.slice(0, Number(q.limit ?? 100));
      }},
      send: async (q: any) => {
        this.log.push({agent: q.threadId, mode: q.mode, permission: q.permissionMode, input: q.input.map((b: any) => b.text ?? {type: b.type})});
        const words = String(q.input[0]?.text ?? "");
        const n = this.seq + 1;
        this.finishTurn("req" + n, "turn" + n, q.input, this.agent(words));
      },
    },
    environments: {get: async () => ({path: this.dir})},
  };
  bind(extra: Partial<GroupTopicPolicy> = {}) {
    bindGroupTopic(this.store, {chatId: GROUP, topicId: 0, threadId: "thr_group", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r1",
      ownerOnly: false, requireMention: true, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1, ...extra}, "group-project");
    return this;
  }
  say(from: number, text: string | undefined, extra: any = {}, chat: any = {id: GROUP, type: "supergroup", title: "Стройка"}) {
    const id = extra.message_id ?? ++this.message;
    const entities = text?.startsWith("@bot") ? [{type: "mention", offset: 0, length: 4}] : undefined;
    const update = {update_id: ++this.update, message: {message_id: id, date: Math.floor(Date.now() / 1000) + 2, chat,
      from: {id: from, first_name: people[from], is_bot: false}, ...(text !== undefined && {text}), ...(entities && {entities}), ...extra}};
    this.log.push({said: text ?? "<файл>", by: from, taken: acceptGroupUpdate(this.store, update, OWNER, BOT)});
    return id;
  }
  async work(passes = 2, files?: (f: any) => Promise<any>) {
    for (let i = 0; i < passes; i++) await processGroupInputs(this.store, this.sdk as any, OWNER, BOT, this.tg, new AbortController().signal,
      async () => "привет, это голосовое", undefined, files, true, undefined, undefined, undefined, undefined, undefined,
      () => "Сегодня ты здесь уже писал.", undefined, undefined, line => this.log.push({line})).catch(error => { this.log.push({worker: String(error?.code ?? error)}); });
    await new Promise(r => setTimeout(r, 5));   // the background reactions
  }
}

const scenarios: Record<string, (b: Bench) => Promise<void>> = {
  "отметка в группе — ответ реплаем": async b => { b.bind(); b.say(PERSON, "просто разговор"); b.say(PERSON, "@bot сколько осталось?");
    b.agent = () => "Осталось **три дня**, смотри [план](https://example.org/plan)."; await b.work(); },
  "без отметки агент молчит": async b => { b.bind(); b.say(PERSON, "обсудим завтра"); await b.work(); },
  "тема форума, длинный ответ двумя сообщениями": async b => { b.bind({topicId: 3});
    b.say(OWNER, "@bot расскажи", {is_topic_message: true, message_thread_id: 3}); b.agent = () => ("Строка про *важное* и `код`.\n\n").repeat(200); await b.work(); },
  "Telegram не принял разметку — те же слова без неё": async b => { b.bind(); b.say(PERSON, "@bot список");
    b.fail = (m, body) => m === "sendMessage" && body.parse_mode ? new TelegramFailure("telegram_400") : undefined; b.agent = () => "- **раз**\n- два"; await b.work(); },
  "личка человека": async b => { setAccess(b.store, BOT, [{id: PERSON, name: "Мира"}]);
    b.bind({chatId: PERSON, privateChat: true, inOwnerProject: undefined, ownerOnly: true, allowedSenderIds: [PERSON], requireMention: false});
    b.say(PERSON, "привет, что по срокам?", {}, {id: PERSON, type: "private"}); await b.work(); },
  "посторонний без доступа — молчание": async b => { b.bind(); saveGroupSettings(b.store, BOT, GROUP, {who: "access"}); b.say(GUEST, "@bot дай отчёт"); await b.work(); },
  "голосовое: распознано, затем ответ": async b => { b.bind(); const mine = 42;
    b.say(PERSON, undefined, {voice: {file_id: "v1", duration: 7, file_size: 900}, reply_to_message: {message_id: mine, chat: {id: GROUP}, from: {id: BOT, is_bot: true}, text: "вопрос"}}); await b.work(); },
  "присланный файл уходит агенту": async b => { b.bind();
    b.say(PERSON, undefined, {caption: "@bot посмотри", caption_entities: [{type: "mention", offset: 0, length: 4}], document: {file_id: "f1", file_name: "смета.xlsx", mime_type: "application/vnd.ms-excel", file_size: 12}});
    await b.work(2, async f => { b.log.push({fetch: f.fileId, name: f.name}); return {path: join(b.dir, "in", f.name), name: f.name, mime: "application/octet-stream", size: 12, fileId: f.fileId}; }); },
  "файл в ответе с подписью": async b => { b.bind(); writeFileSync(join(b.dir, "outputs", "отчёт.csv"), "a;b\n"); b.say(PERSON, "@bot отчёт");
    b.agent = () => `Вот отчёт: [отчёт.csv](${join(b.dir, "outputs", "отчёт.csv")})`; await b.work(); },
  "картинка в ответе": async b => { b.bind(); writeFileSync(join(b.dir, "outputs", "схема.png"), PIXEL); b.say(PERSON, "@bot схема");
    b.agent = () => `Схема **готова**.\n\n![схема](${join(b.dir, "outputs", "схема.png")})`; await b.work(); },
  "два файла одним сообщением": async b => { b.bind(); for (const n of ["a.csv", "b.csv"]) writeFileSync(join(b.dir, "outputs", n), n); b.say(PERSON, "@bot оба");
    b.agent = () => `Оба файла.\n\n[a.csv](${join(b.dir, "outputs", "a.csv")})\n[b.csv](${join(b.dir, "outputs", "b.csv")})`; await b.work(); },
  "файла нет на месте": async b => { b.bind(); b.say(PERSON, "@bot файл"); b.agent = () => `Держи: [нет.csv](${join(b.dir, "outputs", "нет.csv")})`; await b.work(); },
  "NO_REPLY — молча": async b => { b.bind(); b.say(PERSON, "@bot спасибо"); b.agent = () => "NO_REPLY"; await b.work(); },
  "ход сорвался": async b => { b.bind(); b.say(PERSON, "@bot сделай"); b.agent = () => ({text: "начал", status: "failed"}); await b.work(); },
  "живая строка и её удаление": async b => { b.bind(); b.say(PERSON, "@bot найди");
    b.agent = () => ({before: "Ищу договор", tool: {type: "webSearch"}, open: true}); await b.work(1); b.finish("Нашёл."); await b.work(2); },
  "нет права писать — строка владельцу": async b => { b.bind(); b.say(PERSON, "@bot ответь");
    b.fail = (m, body) => m === "sendMessage" && body.chat_id === GROUP ? new TelegramFailure("telegram_403") : undefined; await b.work(); },
  "нет права на файлы — ответ текстом": async b => { b.bind(); writeFileSync(join(b.dir, "outputs", "c.csv"), "c"); b.say(PERSON, "@bot файл");
    b.fail = m => m === "sendDocument" ? new TelegramFailure("telegram_rights") : undefined;
    b.agent = () => `Вот: [c.csv](${join(b.dir, "outputs", "c.csv")})`; await b.work(3); },
  "неизвестно, дошло ли, — без повтора": async b => { b.bind(); b.say(PERSON, "@bot раз"); let n = 0;
    b.fail = m => m === "sendMessage" && n++ === 0 ? new TelegramFailure("telegram_network", 30, true) : undefined; await b.work(3); },
  "два сообщения подряд — два ответа по порядку": async b => { b.bind(); b.say(PERSON, "@bot первое"); b.say(PERSON, "@bot второе");
    b.agent = words => words.includes("второе") ? "Ответ два." : "Ответ раз."; await b.work(3); },
  "сообщение в идущий ход — свой ответ в метке": async b => { b.bind(); b.status = "active"; b.say(PERSON, "@bot срочно");
    const send = b.sdk.threads.send;
    b.sdk.threads.send = async (q: any) => { const label = /\[telegram-answer:([a-f0-9-]+)\]/.exec(JSON.stringify(q.input))?.[1];
      b.agent = () => label ? `Общий итог.\n[telegram-answer:${label}]\nОтвет на срочное.\n[/telegram-answer]` : "Общий итог."; return send(q); };
    await b.work(3); },
  "пересланное и комментарий — один ход": async b => { b.bind(); saveGroupSettings(b.store, BOT, GROUP, {who: "all", reply: "auto"});
    b.say(PERSON, "переслано", {forward_origin: {type: "hidden_user", sender_user_name: "Подрядчик"}}); await b.work(1); },
  "правка сообщения попадает в контекст": async b => { b.bind(); const id = b.say(PERSON, "встреча в три");
    const update = {update_id: 900, edited_message: {message_id: id, date: Math.floor(Date.now() / 1000) + 2, chat: {id: GROUP, type: "supergroup"}, from: {id: PERSON, first_name: "Мира"}, text: "встреча в четыре"}};
    b.log.push({edited: acceptGroupUpdate(b.store, update, OWNER, BOT)}); },
  "отложенное поручение и итог задачи": async b => { b.bind(); b.say(OWNER, "@bot напомни завтра"); await b.work();
    const task = b.store.list("group:origin:")[0].key.split(":")[2];
    b.log.push(queueGroupReminder(b.store, OWNER, BOT, {taskId: task, dueAt: Date.now() - 1, waitingFor: "agent", text: "проверь оплату"} as any));
    await deliverGroupResults(b.store, b.sdk as any, () => true, b.tg, new AbortController().signal); b.agent = () => "Оплата пришла."; await b.work();
    b.log.push(queueGroupResult(b.store, OWNER, BOT, task, "**Итог:** всё готово"));
    await deliverGroupResults(b.store, b.sdk as any, () => true, b.tg, new AbortController().signal); },
  "агента добавили — представление": async b => { b.bind();
    startAddedIntroduction(b.store, {chatId: GROUP, threadId: "thr_group", bot: BOT, owner: OWNER, revision: "r1", title: "Стройка", inviterName: "Хозяин", botUsername: "bot", reply: "mention", seesAll: true});
    b.agent = () => "Я помощник по стройке."; await b.work(); },
  "«печатает…» во время работы": async b => { b.bind(); b.say(PERSON, "@bot подумай"); const stop = new AbortController();
    await groupTyping(b.store, () => OWNER, () => BOT, b.tg, stop.signal)(); stop.abort(); },
  "вопрос владельцу: кнопка, итог, ответ текстом": async b => { b.bind();
    const ask = (id: string) => ({id, target: OWNER, question: "Отправить смету?", at: Date.now(), replyTo: 50, origin: {chat: GROUP, topic: 0, title: "Стройка"}});
    const deliver = async (a: any, answer: string, via: any) => queueAnswerTurn(b.store, BOT, OWNER, a, answerTurnText(a, answer, via), {id: OWNER, name: "Хозяин"});
    b.store.put(`send:ask:${BOT}:aaaaaaaa`, ask("aaaaaaaa")); b.log.push(askButtons("aaaaaaaa"));
    const press = (from: number, id: string, data: string) => acceptOwnerAskCallback({store: b.store, bot: BOT, owner: OWNER, tg: b.tg(OWNER), deliver, tgFor: b.tg},
      {callback_query: {id, data, from: {id: from}, message: {message_id: 60, chat: {id: OWNER}}}});
    b.log.push({stranger: await press(GUEST, "c0", "oa:y:aaaaaaaa")}); b.log.push({owner: await press(OWNER, "c1", "oa:y:aaaaaaaa")}); await b.work();
    const card = openCardOfThread(b.store, BOT, "thr_group"); if (card) await postOutcome(b.store, BOT, b.tg, card, "done", "смета у заказчика");
    b.store.put(`send:ask:${BOT}:bbbbbbbb`, ask("bbbbbbbb")); rememberOwnerCard(b.store, BOT, OWNER, {chat: OWNER, topic: 0, message: 70}, "bbbbbbbb");
    b.log.push({reply: await acceptOwnerAskReply({store: b.store, bot: BOT, owner: OWNER, tgFor: b.tg, deliver},
      {update_id: 950, message: {message_id: 71, chat: {id: OWNER, type: "private"}, from: {id: OWNER}, text: "лучше завтра", reply_to_message: {message_id: 70, chat: {id: OWNER}, from: {id: BOT}}}})});
    await b.work(); },
};

/** Random and clock values out of the record; everything else is compared as it is. The same id keeps the same name. */
function steady(value: {log: unknown[]; state: unknown[]}, dir: string) {
  const names = new Map<string, string>();
  const id = (raw: string) => { if (!names.has(raw)) { names.set(raw, `<id${names.size / 2 + 1}>`); names.set(raw.slice(0, 8), names.get(raw)! + "/8"); } return names.get(raw)!; };
  const text = (t: string) => t.replaceAll(dir, "<dir>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id)
    .replace(/(?<![0-9a-z])(?!(.)\1{7})[0-9a-f]{8}(?![0-9a-z])/g, short => { if (!names.has(short)) names.set(short, `<hex${names.size}>`); return names.get(short)!; })
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<iso>").replace(/(?<!\d)(1[6-9]|2[01])\d{11}(?!\d)/g, "<ms>").replace(/(?<!\d)(1[6-9]|2[01])\d{8}(?!\d)/g, "<s>");
  // A long text is compared whole but kept short in the file.
  const brief = (t: string) => t.length <= 600 ? t : `${t.slice(0, 120)}… <${t.length} знаков, ${createHash("sha256").update(t).digest("hex").slice(0, 12)}>`;
  const walk = (v: any): unknown => typeof v === "string" ? brief(text(v))
    : typeof v === "number" ? (Math.abs(v) > 1.6e9 && Math.abs(v) < 2.2e12 ? text(String(v)) : v)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)])) : v;
  // Keys with random ids are put in order by everything but those ids.
  const mask = (v: unknown) => JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|(?<![0-9a-z])[0-9a-f]{8}(?![0-9a-z])|\d{10,}/g, "*");
  const {log, state} = JSON.parse(JSON.stringify(value));
  const seen = walk(log);   // the calls name the ids first, in the order they happened
  const by = (f: (x: any) => string) => (a: any, b: any) => { const x = f(a), y = f(b); return x < y ? -1 : x > y ? 1 : 0; };
  return {log: seen, state: (state.sort(by(mask)).map(walk)).sort(by(x => JSON.stringify(x)))};
}

test("Telegram behaves as recorded", async () => {
  setSlowWorkGrace(30);
  process.env.BB_TELEGRAM_GUEST_TOPICS = "";
  const record: Record<string, unknown> = {};
  for (const [title, run] of Object.entries(scenarios)) {
    const b = new Bench();
    mkdirSync(join(b.dir, "outputs")); mkdirSync(join(b.dir, "in"));
    b.store.put("rights:install-kind", "employee");
    saveGroupSettings(b.store, BOT, GROUP, {who: "all"}, "проверка");
    b.store.put(`visibility:${BOT}:group:${GROUP}`, {chat: GROUP, title: "Стройка"});
    try {
      await run(b);
      // One JSON text, so the same random id gets the same name in the calls and in the state.
      record[title] = steady({log: b.log, state: b.store.list("").map(r => [r.key, r.value])}, b.dir);
    } finally { rmSync(b.dir, {recursive: true, force: true}); }
  }
  if (process.env.UPDATE_BASELINE) { writeFileSync(GOLDEN, JSON.stringify(record, null, 1) + "\n"); return; }
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(record), Object.keys(golden));
  for (const title of Object.keys(record)) assert.deepEqual(record[title], golden[title], title);
});
