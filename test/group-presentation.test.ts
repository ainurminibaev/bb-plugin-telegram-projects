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

test("С113: how to reach me — only when people cannot just write in the group", () => {
  assert.equal(howToReachLine({ seesAll: true, reply: "auto", botUsername: "demobot" }), undefined);
  assert.equal(howToReachLine({ seesAll: true, reply: "mention", botUsername: "demobot" }), "Чтобы обратиться ко мне здесь, отметьте @demobot или ответьте на моё сообщение.");
  // The group's name for the agent: people address it by the name, as they do in this group.
  assert.equal(howToReachLine({ seesAll: true, reply: "mention", botUsername: "demobot", addressName: "Анна" }), "Чтобы обратиться ко мне здесь, напишите «Анна, …» или ответьте на моё сообщение.");
  assert.match(howToReachLine({ seesAll: false, reply: "mention", botUsername: "demobot", addressName: "Анна" })!, /ответьте на это сообщение/);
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
