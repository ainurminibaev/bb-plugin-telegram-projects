// The «⏳» line that Telegram takes for longer than the bridge waits: the answer is not held, the line is removed when it comes,
// nothing is answered twice; the same when the bridge was restarted in between and the number of the line was lost.
import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {telegram, sentMessages, unhurried} from "../adapters";
import {acceptGroupUpdate} from "../ingress";
import {processGroupInputs} from "../group-worker";
import {LINE_HOLD_MS, endLines, lineAwaited, lineKey, keysUnsure, settleLines, startLine, takeLine, type LineOnWay} from "../late-line";
import {TelegramFailure} from "../model";

const memory = (rows = new Map<string, any>()) => ({rows, store: {get: <T>(k: string) => structuredClone(rows.get(k)) as T,
  put: (k: string, v: unknown) => { rows.set(k, structuredClone(v)); }, del: (k: string) => { rows.delete(k); },
  list: <T>(p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value: structuredClone(value) as T})),
  atomic: (fn: () => void) => fn()} as any});
const shifted = async <T>(run: (shift: (ms: number) => void) => Promise<T>) => {
  const real = Date.now; let by = 0; Date.now = () => real() + by;
  try { return await run(ms => { by += ms; }); } finally { Date.now = real; }
};
const soon = () => new Promise(done => setTimeout(done, 5));
const signal = new AbortController().signal, CHAT = -1001, BOT = 5;

/** A chat of Telegram: what is in it, whose it is, and a line it can keep back. */
function chat(people: number[] = []) {
  const messages = new Map<number, {text: string; own: boolean; keys?: unknown}>(people.map(id => [id, {text: "человек", own: false}]));
  const calls: string[] = [], known = new Set<number>(people);
  let next = 11, release: (() => void) | undefined, cut: ((e: Error) => void) | undefined;
  const refuse = (words: string) => { throw new TelegramFailure("telegram_400", 30, false, undefined, false, words); };
  const tg = async (method: string, p: any): Promise<any> => {
    if (method === "setMessageReaction" || method === "sendChatAction") return true;
    if (p.chat_id !== CHAT) throw Error(`${method}: another chat, ${JSON.stringify(Object.keys(p))}`);
    calls.push(method + ":" + (p.message_id ?? p.text));
    const old = messages.get(p.message_id);
    if (method === "deleteMessage") { if (!old) refuse("message to delete not found"); messages.delete(p.message_id); return true; }
    if (method.startsWith("edit")) {
      if (!old) refuse("message to edit not found");
      if (!old!.own) refuse("message can't be edited");
      if (method === "editMessageReplyMarkup") {
        if (JSON.stringify(old!.keys) === JSON.stringify(p.reply_markup)) return true;   // «message is not modified»
        old!.keys = p.reply_markup;
      } else old!.text = p.text;
      return {message_id: p.message_id, text: old!.text};
    }
    if (String(p.text).startsWith("⏳") && slow.on) await new Promise<void>((yes, no) => { release = yes; cut = no; });
    const id = next++;
    messages.set(id, {text: p.text, own: true}); known.add(id);
    return {message_id: id};
  };
  const slow = {on: false};
  return {messages, calls, tg, slow, known, release: () => release!(), cut: () => cut!(new TelegramFailure("telegram_network", 30, true)),
    /** Telegram brings a message whose number nobody was told. */
    lands: (text: string) => { const id = next++; messages.set(id, {text, own: true}); return id; },
    numbers: (_: number, from: number) => [...known].filter(id => id >= from).sort((a, b) => a - b),
    texts: () => [...messages.values()].filter(m => m.own).map(m => m.text)};
}

/** One message in a group, its turn and its answer; the bridge can be started anew with the same records. */
function group(c: ReturnType<typeof chat>) {
  const {rows, store: first} = memory(); let store = first;
  store.put("group:project:p", true); store.put("group:thread:t", "group:policy:-1001:3");
  store.put("group:policy:-1001:3", {chatId: CHAT, topicId: 3, threadId: "t", botId: BOT, botUsername: "bot", requireMention: false, ownerOnly: true});
  const events: any[] = [], given: any[] = []; let status = "idle";
  const event = (type: string, data: any) => events.push({type, data, seq: events.length + 1, createdAt: Date.now(), scope: {kind: "turn", turnId: "T"}});
  const sdk = {threads: {get: async ({threadId}: any) => ({id: threadId, projectId: "p", visibility: "visible", status}),
    events: {list: async (q: any) => events.filter(e => e.seq > Number(q.afterSeq ?? 0) && e.seq < Number(q.beforeSeq ?? Infinity) && (!q.types || q.types.includes(e.type)))
      .sort((a, b) => q.order === "desc" ? b.seq - a.seq : a.seq - b.seq).slice(0, Number(q.limit ?? 100))},
    send: async (q: any) => { given.push(q); event("client/turn/requested", {requestId: "r", originPluginId: "telegram-projects", input: q.input});
      event("turn/input/accepted", {clientRequestId: "r"}); event("turn/started", {}); }}};
  const wrote = (_: number, __: number, after: number) => [...c.known].filter(id => id > after && c.messages.get(id)?.own).map(message => ({message, replyTo: 10}));
  assert.ok(acceptGroupUpdate(store, {update_id: 8, message: {message_id: 10, chat: {type: "supergroup", id: CHAT}, from: {id: 7},
    is_topic_message: true, message_thread_id: 3, text: "Что на картинке?"}} as any, 7, BOT));
  return {rows, given, get store() { return store; },
    pass: () => processGroupInputs(store, sdk as any, 7, BOT, () => c.tg as any, signal, undefined, undefined, undefined, true,
      undefined, undefined, undefined, undefined, undefined, undefined, wrote as any),
    settle: () => settleLines({store, bot: BOT, tg: () => c.tg as any, signal, known: c.numbers}),
    restart: () => { store = memory(rows).store; },
    works: () => { status = "active"; event("item/completed", {item: {type: "agentMessage", text: "Смотрю картинку."}}); },
    ends: () => { status = "idle"; event("item/completed", {item: {type: "agentMessage", text: "Красный квадрат."}}); event("turn/completed", {status: "completed"}); }};
}
const left = (rows: Map<string, any>) => [...rows.keys()].filter(k => k.startsWith("line:way:"));

test("the line comes after the answer: the answer was not held, the line is removed, no second answer", () => shifted(async shift => {
  const c = chat([10]), g = group(c); c.slow.on = true;
  await g.pass(); g.works(); shift(5_000);
  const began = performance.now(); await g.pass();
  assert.ok(performance.now() - began < LINE_HOLD_MS + 800, "a pass does not wait for Telegram to take the line");
  assert.ok(c.calls.some(x => x.startsWith("sendMessage:⏳")), "the line was sent");
  g.ends(); await g.pass(); await g.pass();
  assert.deepEqual(c.texts(), ["Красный квадрат."]);
  await g.settle();
  assert.equal(left(g.rows).length, 1, "it is still on its way: nothing is looked for");
  assert.ok(!c.calls.some(x => x.startsWith("editMessageReplyMarkup")));
  c.release(); await soon();
  assert.equal(c.texts().length, 2, "Telegram brought it");
  await g.settle();
  assert.deepEqual(c.texts(), ["Красный квадрат."]); assert.deepEqual(left(g.rows), []);
  await g.pass();
  assert.deepEqual(c.texts(), ["Красный квадрат."]); assert.equal(g.given.length, 1);
}));

test("the line comes while the work goes on: it is the line of this work, not an answer, and goes with the answer", () => shifted(async shift => {
  const c = chat([10]), g = group(c); c.slow.on = true;
  await g.pass(); g.works(); shift(5_000); await g.pass();
  c.release(); await soon(); c.slow.on = false;
  g.ends(); await g.pass(); await g.pass(); await g.pass(); await g.settle();
  assert.deepEqual(c.texts(), ["Красный квадрат."]); assert.deepEqual(left(g.rows), []);
  assert.equal(c.calls.filter(x => x.startsWith("sendMessage:⏳")).length, 1);
}));

test("the bridge is restarted before Telegram brings the line: the answer comes once, the line is found and removed", () => shifted(async shift => {
  const c = chat([10]), g = group(c); c.slow.on = true;
  await g.pass(); g.works(); shift(5_000); await g.pass();
  g.restart(); c.slow.on = false;
  g.ends(); await g.pass(); await g.pass();
  assert.deepEqual(c.texts(), ["Красный квадрат."]);
  c.messages.set(12, {text: "ещё вопрос", own: false});   // a person wrote, and the bridge does not see it
  await g.settle(); assert.equal(left(g.rows).length, 1, "not there yet: looked for again later");
  c.lands("x"); c.messages.delete(12); c.messages.set(12, {text: "ещё вопрос", own: false});
  const late = c.lands("⏳ Смотрю картинку.");
  shift(31_000); await g.settle();
  assert.ok(!c.messages.has(late)); assert.deepEqual(left(g.rows), []);
  assert.ok(c.messages.has(10) && c.messages.has(12), "the people's messages are untouched");
  await g.pass(); assert.equal(c.texts().filter(x => x === "Красный квадрат.").length, 1); assert.equal(g.given.length, 1);
}));

const lost = (over: Partial<LineOnWay> = {}): LineOnWay => ({chat: CHAT, text: "⏳ Думаю над ответом…", from: 10, at: Date.now(), over: true, ...over});

test("another message of the bot with an unknown number stays, without the button; a look cut off in the middle is finished", async () => {
  const c = chat([10]), {store, rows} = memory(), key = lineKey(BOT, 1); store.put(key, lost());
  const answer = c.lands("Ответ, о котором мост не узнал"), line = c.lands("⏳ Думаю над ответом…");
  c.messages.get(line)!.keys = {inline_keyboard: [[{text: "·", callback_data: "line:way"}]]};
  await settleLines({store, bot: BOT, tg: () => c.tg as any, signal, known: c.numbers});
  assert.equal(c.messages.get(answer)?.keys, undefined); assert.ok(c.messages.has(answer)); assert.ok(!c.messages.has(line)); assert.deepEqual(left(rows), []);
});

test("a line that never came is looked for a few times and forgotten; another messenger is not asked", () => shifted(async shift => {
  const c = chat([10]), {store, rows} = memory(), key = lineKey(BOT, 1); store.put(key, lost());
  const look = (known = true) => settleLines({store, bot: BOT, tg: () => c.tg as any, signal, ...(known && {known: c.numbers})});
  for (let i = 0; i < 4; i++) { assert.equal(left(rows).length, 1); await look(); await look(); shift(700_000); }
  assert.deepEqual(left(rows), []); assert.equal(c.calls.length, 4 * 5, "five numbers past the last known one, four times");
  store.put(key, lost()); await look(false); assert.deepEqual(left(rows), []); assert.equal(c.calls.length, 20);
}));

test("Telegram does not answer the look: it does not count, and a refusal to remove is final", () => shifted(async shift => {
  const {store, rows} = memory(), key = lineKey(BOT, 1); store.put(key, lost());
  let say = "telegram_network", ambiguous = true;
  const d = {store, bot: BOT, tg: () => (async () => { throw new TelegramFailure(say, 30, ambiguous); }) as any, signal, known: () => [10]};
  await settleLines(d); assert.equal(store.get(key).tries, undefined); assert.ok(store.get(key).next > Date.now());
  shift(31_000); say = "telegram_429"; ambiguous = false; await settleLines(d); assert.equal(store.get(key).tries, undefined);
  store.put(key, lost({id: 12})); say = "telegram_400"; await settleLines(d); assert.deepEqual(left(rows), []);
}));

test("the number of one line comes while another is being removed: it is not lost", async () => {
  const c = chat([10]), {store, rows} = memory(), a = lineKey(BOT, "a"), b = lineKey(BOT, "b");
  const first = c.lands("⏳ а"); store.put(a, lost({id: first, text: "⏳ а"}));
  let bring!: (v: unknown) => void;
  const going = startLine(store, b, {chat: CHAT, text: "⏳ б", from: 10, over: true}, () => new Promise(done => { bring = done; }));
  const tg = async (method: string, p: any) => {
    if (p.message_id === first) { const id = c.lands("⏳ б"); c.known.add(id); bring({message_id: id}); await going; }
    return c.tg(method, p);
  };
  const d = {store, bot: BOT, tg: () => tg as any, signal, known: c.numbers};
  await settleLines(d); await settleLines(d);
  assert.deepEqual(c.texts(), []); assert.deepEqual(left(rows), []);
});

test("Telegram limits the look again and again: it goes on from where it stopped and ends", () => shifted(async shift => {
  const {store, rows} = memory(), key = lineKey(BOT, 1), asked: number[] = []; store.put(key, lost());
  const d = {store, bot: BOT, signal, known: () => [10, 60], tg: () => (async (_: string, p: any) => {
    asked.push(p.message_id);
    throw new TelegramFailure(asked.length % 20 ? "telegram_400" : "telegram_429", 30);
  }) as any};
  await settleLines(d); assert.equal(asked.at(-1), 30);
  shift(31_000); await settleLines(d); assert.equal(asked[20], 30, "from the message it stopped at");
  for (let i = 0; i < 500; i++) { shift(31_000); await settleLines(d); }
  assert.deepEqual(left(rows), []); assert.ok(asked.length <= 14 * 30, String(asked.length));
}));

test("no buttons are tried in a chat whose messages are not kept, nor beside a card whose own number was lost", async () => {
  const c = chat(), {store, rows} = memory(), key = lineKey(BOT, 1);
  const card = c.lands("Открыть доступ?"); c.messages.get(card)!.keys = {inline_keyboard: [[{text: "Открыть"}]]};
  const look = (known: number[]) => settleLines({store, bot: BOT, tg: () => c.tg as any, signal, known: () => known});
  store.put(key, lost()); await look([]); assert.deepEqual(left(rows), []);
  keysUnsure(store, BOT, CHAT); store.put(key, lost()); await look([10]); assert.deepEqual(left(rows), []);
  assert.deepEqual(c.calls, []); assert.deepEqual(c.messages.get(card)!.keys, {inline_keyboard: [[{text: "Открыть"}]]});
});

test("a refused line leaves no record; a line of ended work does not become the line of the next one", async () => {
  const {store, rows} = memory(), key = lineKey(BOT, "a");
  const said = await startLine(store, key, {chat: 7, text: "⏳", from: 1, into: "at"}, async () => { throw new TelegramFailure("telegram_429", 9, false); });
  assert.ok(said instanceof TelegramFailure); assert.deepEqual(left(rows), []);
  let bring!: (v: unknown) => void;
  const going = startLine(store, key, {chat: 7, text: "⏳", from: 1, into: "at"}, () => new Promise(done => { bring = done; }));
  assert.ok(lineAwaited(store, BOT, "at")); endLines(store, BOT, "at"); assert.ok(!lineAwaited(store, BOT, "at"));
  bring({message_id: 44}); await going;
  assert.equal(store.get("at"), undefined); assert.equal(takeLine(store, key), 44); assert.equal(takeLine(store, key), undefined);
});

test("the call itself: the line is waited for longer than other sends, and its number is told before the archive sees it", async () => {
  const server = createServer((_, res) => { setTimeout(() => res.end(JSON.stringify({ok: true, result: {message_id: 9}})), 250); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const tg = telegram(async () => "x", signal, 80, () => 7, async () => `http://127.0.0.1:${(server.address() as any).port}`);
  const order: string[] = [], cards: number[] = [], before = sentMessages.observe, keys = sentMessages.keysUnsure;
  sentMessages.observe = () => { order.push("archive"); }; sentMessages.keysUnsure = chat => { cards.push(chat); };
  try {
    await assert.rejects(tg("sendMessage", {chat_id: 7, text: "a"}), (e: any) => e.ambiguous === true);
    assert.deepEqual(cards, []);
    await assert.rejects(tg("sendMessage", {chat_id: 7, text: "a", reply_markup: {inline_keyboard: []}}));
    assert.deepEqual(cards, [7], "a card nobody knows the fate of is noted");
    await unhurried(5_000, id => order.push("number " + id), () => tg("sendMessage", {chat_id: 7, text: "a"}));
    assert.deepEqual(order, ["number 9", "archive"]);
  } finally { sentMessages.observe = before; sentMessages.keysUnsure = keys; server.closeAllConnections(); server.close(); }
});
