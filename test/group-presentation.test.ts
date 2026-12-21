import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store, Telegram } from "../model";
import {
  acceptWhatICanCallback, howToReachLine, maxIntroChars, presentationPdf, presentationText, sendPresentation, WHAT_I_CAN_DATA,
} from "../group-presentation";
import { startAddedIntroduction } from "../group-result";
import { rememberMembership } from "../group-visibility";

function memoryStore(): Store {
  const data = new Map<string, unknown>();
  return {
    get: <T>(k: string) => data.get(k) as T | undefined,
    put: (k: string, v: unknown) => { data.set(k, v); },
    del: (k: string) => { data.delete(k); },
    list: <T>(prefix: string) =>
      [...data.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: value as T })),
    atomic: <T>(fn: () => T) => fn(),
  } as Store;
}

const BOT = 90001, OWNER = 10001, CHAT = -100777, PERSON = 10009;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

function folder(files: Record<string, string | Buffer>) {
  const dir = mkdtempSync(join(tmpdir(), "presentation-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

function recorder() {
  const calls: { method: string; params: Record<string, any> }[] = [];
  const tg = (async (method: string, params?: Record<string, any>) => {
    calls.push({ method, params: params ?? {} });
    if (method === "sendMessage") return { message_id: 500 + calls.length, chat: { id: params!.chat_id }, text: params!.text };
    if (method === "sendDocument") return { message_id: 600 + calls.length, chat: { id: params!.chat_id },
      document: { file_size: PDF.length, file_name: params!.document_filename }, reply_to_message: params!.reply_parameters && { message_id: params!.reply_parameters.message_id } };
    return true;
  }) as Telegram;
  return { calls, tg };
}

test("С113: the employee's text for the chosen mode goes into the group; «Рабочий чат» with the «Что я умею» button when the PDF is there", async () => {
  const dir = folder({ "intro-work.md": "Я **Анна**, помощница компании.\n\n- **Задачи**: контроль поручений", "intro-general.md": "Я помощница компании.", "what-i-can.pdf": PDF });
  try {
    const { calls, tg } = recorder();
    const ids = await sendPresentation(tg, { chatId: CHAT, dir, mode: "work", seesAll: true, reply: "auto", botUsername: "demobot" });
    assert.equal(ids?.length, 1);
    assert.equal(calls[0].method, "sendMessage");
    assert.match(calls[0].params.text, /<b>Анна<\/b>/);
    assert.deepEqual(calls[0].params.reply_markup, { inline_keyboard: [[{ text: "Что я умею", callback_data: WHAT_I_CAN_DATA }]] });
    // «Общий вид» — the other text; a bot that does not see all messages adds how to reach it.
    const general = recorder();
    await sendPresentation(general.tg, { chatId: CHAT, dir, mode: "general", seesAll: false, reply: "auto", botUsername: "demobot" });
    assert.match(general.calls[0].params.text, /^Я помощница компании\.\n\nЧтобы обратиться ко мне здесь, ответьте на это сообщение или напишите \/ask@demobot и вопрос\.$/);
    assert.equal(general.calls[0].params.reply_markup, undefined, "«Общий вид» — without «Что я умею»");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("С113: no text for the mode — nothing is sent (the agent introduces itself); no PDF — no button", async () => {
  const dir = folder({ "intro-work.md": "Я помощница." });
  try {
    const { calls, tg } = recorder();
    assert.equal(await sendPresentation(tg, { chatId: CHAT, dir, mode: "general", seesAll: true, reply: "auto" }), undefined);
    assert.equal(await sendPresentation(tg, { chatId: CHAT, dir: "", mode: "work", seesAll: true, reply: "auto" }), undefined);
    assert.equal(calls.length, 0);
    await sendPresentation(tg, { chatId: CHAT, dir, mode: "work", seesAll: true, reply: "auto" });
    assert.equal(calls[0].params.reply_markup, undefined);
    assert.equal(presentationPdf(dir), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("С113: a text over the limit or a file that is not a PDF is not used", () => {
  const dir = folder({ "intro-work.md": "а".repeat(maxIntroChars + 1), "what-i-can.pdf": "<html>not a pdf</html>" });
  try {
    assert.equal(presentationText(dir, "work"), undefined);
    assert.equal(presentationPdf(dir), undefined);
    assert.equal(presentationText("relative/dir", "work"), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 21.12 (владелец): the line comes from the bridge's own settings — a tag (not «Имя, …») when the bot sees all messages.
test("С136: how to reach me — a mention or a reply; with the privacy mode on, a reply or the command", () => {
  for (const reply of ["auto", "mention"] as const)
    assert.equal(howToReachLine({ seesAll: true, reply, botUsername: "demobot", addressName: "Анна" }), "Чтобы обратиться ко мне здесь, отметьте меня @demobot или ответьте на моё сообщение.");
  assert.equal(howToReachLine({ seesAll: false, reply: "mention", botUsername: "demobot", addressName: "Анна" }),
    "Чтобы обратиться ко мне здесь, ответьте на это сообщение или напишите /ask@demobot и вопрос.");
});

test("С113: «Что я умею» — anyone who taps gets the PDF in the chat, as a reply to the introduction; a repeat within a minute is told it is above", async () => {
  const dir = folder({ "what-i-can.pdf": PDF });
  try {
    const store = memoryStore();
    const { calls, tg } = recorder();
    let now = 1_000_000;
    const ctx = { store, bot: BOT, dir: () => dir, tgFor: () => tg, now: () => now };
    const tap = (id: string) => ({ update_id: 1, callback_query: { id, data: WHAT_I_CAN_DATA, from: { id: PERSON },
      message: { message_id: 42, chat: { id: CHAT, type: "supergroup" } } } });
    assert.equal(await acceptWhatICanCallback(ctx, { update_id: 2, callback_query: { id: "x", data: "rs:l", from: { id: PERSON } } }), false);
    assert.equal(await acceptWhatICanCallback(ctx, tap("a")), true);
    const doc = calls.find((c) => c.method === "sendDocument")!;
    assert.equal(doc.params.chat_id, CHAT);
    assert.equal(doc.params.document_filename, "what-i-can.pdf");
    assert.deepEqual(doc.params.reply_parameters, { message_id: 42, allow_sending_without_reply: false });
    now += 10_000;
    await acceptWhatICanCallback(ctx, tap("b"));
    assert.equal(calls.filter((c) => c.method === "sendDocument").length, 1);
    assert.match(String(calls.at(-1)!.params.text), /описание выше/);
    now += 60_000;
    await acceptWhatICanCallback(ctx, tap("c"));
    assert.equal(calls.filter((c) => c.method === "sendDocument").length, 2);
    // The PDF removed: the tap gets a short answer, nothing in the chat.
    rmSync(join(dir, "what-i-can.pdf"));
    now += 60_000;
    await acceptWhatICanCallback(ctx, tap("d"));
    assert.equal(calls.filter((c) => c.method === "sendDocument").length, 2);
    assert.match(String(calls.at(-1)!.params.text), /недоступно/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("С113: without the employee's text the agent introduces itself — «общий вид» asks for a short one without skills", () => {
  const store = memoryStore();
  assert.equal(startAddedIntroduction(store, { chatId: CHAT, threadId: "thr_demo", bot: BOT, owner: OWNER, title: "Поставщики",
    inviterName: "Владелец", botUsername: "demobot", reply: "mention", seesAll: true, mode: "general" }), true);
  const turn = store.list<any>(`group:in:${BOT}:`)[0].value;
  assert.match(turn.route.text, /одним-двумя предложениями.*Без перечня навыков/s);
});

test("С113: the bot removed from a group and added again introduces itself again", () => {
  const store = memoryStore();
  const args = { chatId: CHAT, threadId: "thr_demo", bot: BOT, owner: OWNER, title: "Склад", inviterName: "Владелец",
    reply: "auto" as const, seesAll: true };
  assert.equal(startAddedIntroduction(store, args), true);
  assert.equal(startAddedIntroduction(store, args), false, "one introduction per joining");
  const change = (id: number, status: string) => ({ update_id: id, my_chat_member: { chat: { id: CHAT, type: "group", title: "Склад" },
    from: { id: OWNER }, new_chat_member: { status, user: { id: BOT } } } });
  rememberMembership(store, BOT, change(10, "member"));
  rememberMembership(store, BOT, change(11, "left"));
  assert.equal(startAddedIntroduction(store, args), true);
});

// 21.12 (владелец): the long text went straight in on adding. Now a short card first, the rest by the button.
test("a card with a short text goes first; «Основные возможности» brings the long text with the PDF", async () => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=", "base64");
  const long = "Я **Анна**.\n\n" + "- **Задачи**: ставлю и закрываю поручения по сроку\n".repeat(40);
  const dir = folder({ "intro-card.png": pixel, "intro-short.md": "Я **Анна**, помощница компании: задачи, сроки и итоги встреч.",
    "intro-work.md": "Я **Анна**: задачи, сроки, итоги.", "what-i-can.pdf": PDF });
  const calls: { method: string; params: Record<string, any> }[] = [];
  const tg = (async (method: string, params: Record<string, any> = {}) => {
    calls.push({ method, params });
    const base = { message_id: 700 + calls.length, chat: { id: params.chat_id },
      ...(params.reply_parameters && { reply_to_message: { message_id: params.reply_parameters.message_id } }) };
    if (method === "sendPhoto") return { ...base, photo: [{ file_id: "card" }], caption: params.caption };
    if (method === "sendDocument") return { ...base, document: { file_size: PDF.length, file_name: params.document_filename }, caption: params.caption };
    if (method === "sendMessage") return { ...base, text: params.text };
    return true;
  }) as Telegram;
  try {
    const ids = await sendPresentation(tg, { chatId: CHAT, dir, mode: "work", seesAll: true, reply: "mention", botUsername: "demobot" });
    assert.equal(ids?.length, 1, "one message");
    assert.equal(calls[0].method, "sendPhoto");
    assert.match(calls[0].params.caption, /^Я <b>Анна<\/b>, помощница компании: задачи, сроки и итоги встреч\.\n\nЧтобы обратиться ко мне здесь, отметьте меня @demobot или ответьте на моё сообщение\.$/);
    assert.deepEqual(calls[0].params.reply_markup, { inline_keyboard: [[{ text: "Основные возможности", callback_data: "wm" }]] });
    const store = memoryStore();
    const tap = (id: string) => acceptWhatICanCallback({ store, bot: BOT, dir: () => dir, tgFor: () => tg },
      { callback_query: { id, data: "wm", from: { id: PERSON }, message: { message_id: 701, chat: { id: CHAT } } } });
    calls.length = 0;
    assert.equal(await tap("cb1"), true);
    const sent = calls.filter((c) => c.method.startsWith("send"));
    assert.deepEqual(sent.map((c) => c.method), ["sendDocument"], "the PDF with the long text as its caption, one message");
    assert.match(sent[0].params.caption, /^Я <b>Анна<\/b>: задачи, сроки, итоги\.$/);
    assert.equal(sent[0].params.reply_parameters.message_id, 701);
    // Longer than a caption: the text, then the PDF as a reply to it.
    writeFileSync(join(dir, "intro-work.md"), long);
    store.del(`presentation:pdf:${BOT}:${CHAT}:0`);
    calls.length = 0;
    await tap("cb2");
    const both = calls.filter((c) => c.method.startsWith("send"));
    assert.deepEqual(both.map((c) => c.method), ["sendMessage", "sendDocument"]);
    assert.equal(both[0].params.reply_parameters.message_id, 701);
    assert.equal(both[1].params.reply_parameters.message_id, 701 + 1, "the PDF answers the text");
    assert.equal(both[1].params.caption, undefined);
    // Without the card's files — as before: the long text with «Что я умею».
    rmSync(join(dir, "intro-card.png"));
    calls.length = 0;
    await sendPresentation(tg, { chatId: CHAT, dir, mode: "work", seesAll: true, reply: "auto", botUsername: "demobot" });
    assert.equal(calls[0].method, "sendMessage");
    assert.deepEqual(calls.at(-1)!.params.reply_markup, { inline_keyboard: [[{ text: "Что я умею", callback_data: WHAT_I_CAN_DATA }]] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// С136 (владелец, 21.12): the introduction = the chat's data access × the agent's capabilities; hand texts are optional.
test("the introduction is assembled from the capabilities for the chat's data access; a hand text overrides it", async () => {
  const caps = { name: "Анна", about: "ИИ-помощница компании", capabilities: [
    { title: "Контроль договорённостей", text: "записываю, кто что пообещал и к какому сроку", example: "«следи за обещаниями»", chats: ["internal", "insiders", "chat"], on_request: true },
    { title: "Подсказать по переписке", text: "найду сообщение или файл в этом чате", chats: ["internal", "insiders", "chat"] },
    { title: "Задачи в трекере", text: "ставлю и закрываю задачи", example: "«поставь задачу Олегу»", chats: ["internal", "insiders"] },
    { title: "Аналитика", text: "цифры по заказам", chats: ["internal"] },
  ] };
  const dir = folder({ "capabilities.json": JSON.stringify(caps) });
  const calls: { method: string; params: Record<string, any> }[] = [];
  const tg = (async (method: string, params: Record<string, any> = {}) => {
    calls.push({ method, params });
    const base = { message_id: 800 + calls.length, chat: { id: params.chat_id },
      ...(params.reply_parameters && { reply_to_message: { message_id: params.reply_parameters.message_id } }) };
    if (method === "sendMessage") return { ...base, text: params.text };
    if (method === "sendDocument") return { ...base, document: { file_size: PDF.length, file_name: params.document_filename } };
    return true;
  }) as Telegram;
  try {
    await sendPresentation(tg, { chatId: CHAT, dir, mode: "general", data: "chat", seesAll: true, reply: "mention", botUsername: "demobot" });
    const chatOnly = calls[0].params.text as string;
    assert.match(chatOnly, /^Здравствуйте! Я <b>Анна<\/b> — ИИ-помощница компании\. В этом чате могу:/);
    assert.match(chatOnly, /Контроль договорённостей<\/b>: записываю, кто что пообещал и к какому сроку \(включается по просьбе\)\./);
    assert.match(chatOnly, /Подсказать по переписке/);
    assert.doesNotMatch(chatOnly, /Задачи в трекере|Аналитика/, "only what is available in this chat");
    assert.match(chatOnly, /отметьте меня @demobot или ответьте на моё сообщение\.$/);
    assert.equal(calls[0].params.reply_markup, undefined, "no button in «только этот чат»");
    calls.length = 0;
    await sendPresentation(tg, { chatId: CHAT, dir, mode: "work", data: "insiders", seesAll: true, reply: "mention", botUsername: "demobot" });
    assert.match(calls[0].params.text, /Основное, с чем помогаю:/);
    assert.match(calls[0].params.text, /Задачи в трекере/);
    assert.doesNotMatch(calls[0].params.text, /Аналитика/, "«своим — всё» lists what is marked for it");
    assert.deepEqual(calls[0].params.reply_markup, { inline_keyboard: [[{ text: "Основные возможности", callback_data: "wm" }]] });
    // The button: the full list with examples; a chat that is now «только этот чат» does not get it.
    const store = memoryStore();
    store.put(`rights:${BOT}:group:${CHAT}`, { version: 1, who: "access", reply: "mention", members: "silent", zones: [], note: "", data: "internal" });
    const tap = (id: string) => acceptWhatICanCallback({ store, bot: BOT, dir: () => dir, tgFor: () => tg },
      { callback_query: { id, data: "wm", from: { id: PERSON }, message: { message_id: 801, chat: { id: CHAT } } } });
    calls.length = 0;
    await tap("c1");
    const full = calls.find((c) => c.method === "sendMessage")!.params.text as string;
    assert.match(full, /Основные возможности/);
    assert.match(full, /Аналитика/);
    assert.match(full, /Задачи в трекере<\/b>: ставлю и закрываю задачи\. Например: «поставь задачу Олегу»/);
    store.put(`rights:${BOT}:group:${CHAT}`, { version: 2, who: "access", reply: "mention", members: "silent", zones: [], note: "", data: "chat" });
    store.del(`presentation:pdf:${BOT}:${CHAT}:0`);
    calls.length = 0;
    await tap("c2");
    assert.deepEqual(calls.map((c) => c.method), ["answerCallbackQuery"]);
    // A hand-written text for «только этот чат» wins over the assembled one.
    writeFileSync(join(dir, "intro-general.md"), "Я помогаю в этом чате с обещаниями.");
    calls.length = 0;
    await sendPresentation(tg, { chatId: CHAT, dir, mode: "general", data: "chat", seesAll: true, reply: "mention", botUsername: "demobot" });
    assert.match(calls[0].params.text, /^Я помогаю в этом чате с обещаниями\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
