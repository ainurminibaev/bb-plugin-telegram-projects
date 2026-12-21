import {closeSync,constants,fstatSync,openSync,readSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import type {Store,Telegram} from "./model";
import {prepareOutboundFile,sendFormattedText,sendOutboundMessage,type OutboundFile} from "./outbound-message";

/**
 * С113: how the agent introduces itself when it is added to a group, and its «Что я умею» PDF. The texts and the PDF are
 * the employee's own, in the folder named by the setting presentationDir (the platform puts there
 * «<employee description>/presentation»): intro-work.md — the full introduction for a working chat, intro-general.md — a
 * short one without the list of skills, what-i-can.pdf — what the agent can do. Read at the moment of use: the employee
 * updates them without a restart. A missing text — the agent introduces itself in its own words, as before; a missing
 * PDF or «Общий вид» — no button.
 */
export type IntroMode = "work" | "general";
export const INTRO_FILES: Record<IntroMode, string> = {work: "intro-work.md", general: "intro-general.md"};
export const WHAT_I_CAN_FILE = "what-i-can.pdf";
export const WHAT_I_CAN_DATA = "wi";
export const maxIntroChars = 3500;
const maxPdfBytes = 20 * 1024 * 1024;
const pdfCooldownMs = 60_000;

export const introModeKey = (bot: number, chat: number) => `presentation:mode:${bot}:${chat}`;
const pdfSentKey = (bot: number, chat: number, topic: number) => `presentation:pdf:${bot}:${chat}:${topic}`;

function readRegular(path: string, max: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > max) return undefined;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) return undefined;
      offset += n;
    }
    return bytes;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const usableDir = (dir: string | undefined) => typeof dir === "string" && isAbsolute(dir.trim()) && dir.trim() !== "/" ? dir.trim() : undefined;

/** The employee's introduction text for a mode; undefined when there is none or it does not fit one message. */
export function presentationText(dir: string | undefined, mode: IntroMode): string | undefined {
  const root = usableDir(dir);
  if (!root) return undefined;
  const bytes = readRegular(join(root, INTRO_FILES[mode]), maxIntroChars * 4);
  const text = bytes?.toString("utf8").replace(/^\uFEFF/, "").trim();
  return text && text.length <= maxIntroChars ? text : undefined;
}

/** The «Что я умею» PDF, ready to send; undefined when there is none or it is not a PDF. */
export function presentationPdf(dir: string | undefined): OutboundFile | undefined {
  const root = usableDir(dir);
  if (!root) return undefined;
  const bytes = readRegular(join(root, WHAT_I_CAN_FILE), maxPdfBytes);
  if (!bytes || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return undefined;
  return prepareOutboundFile(bytes, WHAT_I_CAN_FILE, "document");
}

export const whatICanMarkup = () => ({inline_keyboard: [[{text: "Что я умею", callback_data: WHAT_I_CAN_DATA}]]});

/** One line on how to reach the agent here, when people cannot just write: privacy mode, or answers only on a mention
 * (by the name set for the group — «Валя, …» — when there is one). */
export function howToReachLine(a: {seesAll: boolean; reply: "mention" | "auto"; botUsername?: string; addressName?: string}) {
  const bot = a.botUsername ? "@" + a.botUsername : undefined;
  if (!a.seesAll) return `Чтобы обратиться ко мне здесь, ответьте на это сообщение${bot ? ` или напишите /ask${bot} и вопрос` : ""}.`;
  if (a.reply === "mention") return a.addressName
    ? `Чтобы обратиться ко мне здесь, напишите «${a.addressName}, …» или ответьте на моё сообщение.`
    : `Чтобы обратиться ко мне здесь, ${bot ? `отметьте ${bot} или ` : ""}ответьте на моё сообщение.`;
  return undefined;
}

/**
 * Sends the employee's introduction for the chosen mode into the group; «Рабочий чат» gets the «Что я умею» button when
 * the PDF is there. Returns the message ids, or undefined when the employee has no text for this mode (the caller falls back).
 */
export async function sendPresentation(tg: Telegram, a: {chatId: number; dir: string | undefined; mode: IntroMode;
  seesAll: boolean; reply: "mention" | "auto"; botUsername?: string; addressName?: string}) {
  const text = presentationText(a.dir, a.mode);
  if (!text) return undefined;
  const how = howToReachLine(a);
  // «Общий вид» is for chats where the list of skills is not shown (e.g. suppliers): no «Что я умею» there.
  const pdf = a.mode === "work" ? presentationPdf(a.dir) : undefined;
  return sendFormattedText(tg, {chatId: a.chatId, topicId: 0, markdown: how ? `${text}\n\n${how}` : text,
    ...(pdf && {replyMarkup: whatICanMarkup()})});
}

/**
 * The «Что я умею» button under an introduction: whoever taps it in the chat gets the PDF there, as a reply to the
 * introduction. Once a minute per chat at most: a second tap is told the PDF is just above. True when it was this button.
 */
export async function acceptWhatICanCallback(a: {store: Store; bot: number; dir: () => string | undefined;
  tgFor: (chat: number) => Telegram; now?: () => number}, u: any): Promise<boolean> {
  const cb = u?.callback_query;
  if (!cb || cb.data !== WHAT_I_CAN_DATA) return false;
  const msg = cb.message;
  const chat = msg?.chat?.id;
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(msg?.message_id)) return true;
  const tg = a.tgFor(chat);
  const answer = (text?: string) => tg("answerCallbackQuery", {callback_query_id: cb.id, ...(text && {text})}).catch(() => {});
  const pdf = (() => { try { return presentationPdf(a.dir()); } catch { return undefined; } })();
  if (!pdf) { await answer("Описание сейчас недоступно."); return true; }
  const topic = msg.is_topic_message && Number.isSafeInteger(msg.message_thread_id) ? msg.message_thread_id as number : 0;
  const key = pdfSentKey(a.bot, chat, topic), now = (a.now ?? Date.now)();
  const last = a.store.get<number>(key);
  if (typeof last === "number" && now - last < pdfCooldownMs) { await answer("Только что отправил — описание выше."); return true; }
  a.store.put(key, now);
  await answer();
  try {
    await sendOutboundMessage(tg, {chatId: chat, topicId: topic, replyTo: msg.message_id, file: pdf});
  } catch {
    // The introduction may be gone: the PDF still goes to the chat.
    await sendOutboundMessage(tg, {chatId: chat, topicId: topic, file: pdf}).catch(() => { a.store.del(key); });
  }
  return true;
}
