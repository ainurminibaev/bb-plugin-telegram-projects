import {closeSync,constants,fstatSync,openSync,readSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import type {Store,Telegram} from "./model";
import {groupSettings} from "./rights";
import {formattedCaption,plainFromHtml,prepareOutboundFile,sendFormattedFile,sendFormattedText,sendOutboundMessage,type OutboundFile} from "./outbound-message";
import {TelegramFailure} from "./model";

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
/**
 * 21.12 (владелец): a short card first — intro-card.png with intro-short.md as its caption and the button «Основные
 * возможности»; the long intro-work.md and the PDF come by the button. Optional: without both files, as before.
 */
export const INTRO_CARD_FILE = "intro-card.png";
export const INTRO_SHORT_FILE = "intro-short.md";
export const MAIN_ABILITIES_DATA = "wm";
const maxCardBytes = 10_000_000;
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

/** The «Что я умею» PDF, ready to send: the employee's own, else the one the platform made; undefined when there is none. */
export function presentationPdf(dir: string | undefined): OutboundFile | undefined {
  const root = usableDir(dir);
  if (!root) return undefined;
  for (const name of [WHAT_I_CAN_FILE, WHAT_I_CAN_AUTO_FILE]) {
    const bytes = readRegular(join(root, name), maxPdfBytes);
    if (bytes && bytes.subarray(0, 5).toString("latin1") === "%PDF-") return prepareOutboundFile(bytes, WHAT_I_CAN_FILE, "document");
  }
  return undefined;
}

/**
 * С136 (владелец, 21.12): the introduction is assembled from the agent's capabilities and the chat's data access, not
 * written by hand for each agent. The platform's installer writes capabilities.json (and what-i-can-auto.pdf) into the
 * presentation folder from its module registry and the employee's capabilities.yml. A hand-written text stays an
 * optional override: intro-short.md (the card), intro-work.md (the full list), intro-general.md («только этот чат»).
 */
export const CAPABILITIES_FILE = "capabilities.json";
export const WHAT_I_CAN_AUTO_FILE = "what-i-can-auto.pdf";
export type ChatData = "internal" | "insiders" | "chat";
type Capability = {title: string; text?: string; example?: string; chats: ChatData[]; onRequest: boolean};
export type Capabilities = {name?: string; about?: string; capabilities: Capability[]};

const str = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
/** The capabilities the platform wrote; undefined when there are none or the file is not readable. */
export function presentationCapabilities(dir: string | undefined): Capabilities | undefined {
  const root = usableDir(dir);
  const bytes = root ? readRegular(join(root, CAPABILITIES_FILE), 256 * 1024) : undefined;
  if (!bytes) return undefined;
  try {
    const raw = JSON.parse(bytes.toString("utf8"));
    const list = Array.isArray(raw?.capabilities) ? raw.capabilities : [];
    const capabilities = list.slice(0, 40).flatMap((c: any): Capability[] => {
      const title = str(c?.title, 80);
      if (!title) return [];
      const chats = Array.isArray(c.chats) ? c.chats.filter((x: unknown): x is ChatData => x === "internal" || x === "insiders" || x === "chat") : [];
      return [{title, text: str(c.text, 400), example: str(c.example, 200), chats: chats.length ? chats : ["internal", "insiders", "chat"],
        onRequest: c.on_request === true || c.onRequest === true}];
    });
    return capabilities.length ? {name: str(raw.name, 60), about: str(raw.about, 200), capabilities} : undefined;
  } catch { return undefined; }
}

const sentence = (text: string) => text.replace(/[.\s]+$/, "");
const hello = (c: Capabilities) => `Здравствуйте! Я ${c.name ? `**${c.name}**` : "ИИ-помощник"}${c.about ? ` — ${sentence(c.about)}` : ""}.`;
const available = (c: Capabilities, data: ChatData) => c.capabilities.filter((x) => x.chats.includes(data));

/** The card's text: in «только этот чат» what is available here, with a few words each; otherwise the list of titles. */
export function assembledShort(c: Capabilities, data: ChatData): string {
  const items = available(c, data);
  if (!items.length) return hello(c);
  const lines = data === "chat"
    ? items.map((x) => `- **${x.title}**${x.text ? `: ${sentence(x.text)}` : ""}${x.onRequest ? " (включается по просьбе)" : ""}.`)
    : items.map((x) => `- **${x.title}**${x.onRequest ? " (включается по просьбе)" : ""}`);
  return `${hello(c)} ${data === "chat" ? "В этом чате могу:" : "Основное, с чем помогаю:"}\n\n${lines.join("\n")}`;
}

/** The full list by «Основные возможности»: what it is, and an example of how to ask. */
export function assembledLong(c: Capabilities, data: ChatData): string | undefined {
  const items = available(c, data);
  if (!items.length) return undefined;
  return `**Основные возможности**\n\n` + items.map((x) => `- **${x.title}**${x.text ? `: ${sentence(x.text)}` : ""}` +
    `${x.onRequest ? " (включается по просьбе)" : ""}.${x.example ? ` Например: ${x.example}` : ""}`).join("\n");
}

function manualFile(dir: string | undefined, name: string) {
  const root = usableDir(dir);
  const text = root ? readRegular(join(root, name), maxIntroChars * 4)?.toString("utf8").replace(/^\uFEFF/, "").trim() : undefined;
  return text && text.length <= maxIntroChars ? text : undefined;
}
function cardPicture(dir: string | undefined) {
  const root = usableDir(dir);
  const bytes = root ? readRegular(join(root, INTRO_CARD_FILE), maxCardBytes) : undefined;
  try { return bytes ? prepareOutboundFile(bytes, INTRO_CARD_FILE, "photo") : undefined; } catch { return undefined; }
}
/** The full text by the button for a chat: the employee's intro-work.md, else the assembled list. */
export function fullText(dir: string | undefined, data: ChatData = "internal") {
  const caps = presentationCapabilities(dir);
  return presentationText(dir, "work") ?? (caps ? assembledLong(caps, data) : undefined);
}

export const whatICanMarkup = () => ({inline_keyboard: [[{text: "Что я умею", callback_data: WHAT_I_CAN_DATA}]]});
export const mainAbilitiesMarkup = () => ({inline_keyboard: [[{text: "Основные возможности", callback_data: MAIN_ABILITIES_DATA}]]});

/** The short card: a picture (optional with assembled capabilities) and its text; undefined when there is no card. */
export function presentationCard(dir: string | undefined, data: ChatData = "internal"): {photo?: OutboundFile; text: string} | undefined {
  const caps = presentationCapabilities(dir);
  const photo = cardPicture(dir);
  // Hand-written: intro-short.md with the picture, as in 0.9.101. Assembled: the platform's capabilities, a picture if any.
  const text = manualFile(dir, INTRO_SHORT_FILE);
  if (text && (photo || caps)) return {photo, text};
  return caps ? {photo, text: assembledShort(caps, data)} : undefined;
}

/** One line on how to reach the agent here, from the bridge's own settings (владелец, 21.12: tag, not «Имя, …»): the bot
 * sees all messages — a mention or a reply; privacy mode on — only a reply or the command. */
export function howToReachLine(a: {seesAll: boolean; reply: "mention" | "auto"; botUsername?: string; addressName?: string}) {
  const bot = a.botUsername ? "@" + a.botUsername : undefined;
  if (!a.seesAll) return `Чтобы обратиться ко мне здесь, ответьте на это сообщение${bot ? ` или напишите /ask${bot} и вопрос` : ""}.`;
  return `Чтобы обратиться ко мне здесь, ${bot ? `отметьте меня ${bot} или ` : ""}ответьте на моё сообщение.`;
}

/**
 * Sends the employee's introduction for the chosen mode into the group; «Рабочий чат» gets the «Что я умею» button when
 * the PDF is there. Returns the message ids, or undefined when the employee has no text for this mode (the caller falls back).
 */
export async function sendPresentation(tg: Telegram, a: {chatId: number; topicId?: number; dir: string | undefined; mode: IntroMode;
  data?: ChatData; seesAll: boolean; reply: "mention" | "auto"; botUsername?: string; addressName?: string}) {
  const how = howToReachLine(a);
  const topicId = a.topicId ?? 0;
  const data: ChatData = a.data ?? (a.mode === "work" ? "internal" : "chat");
  const card = data !== "chat" ? presentationCard(a.dir, data) : undefined;
  if (card) {
    // The card in one message (the picture, its text and how to reach me); the long text and the PDF by the button.
    const more = fullText(a.dir, data) !== undefined || presentationPdf(a.dir) !== undefined;
    const markdown = how ? `${card.text}\n\n${how}` : card.text, replyMarkup = more ? mainAbilitiesMarkup() : undefined;
    if (!card.photo) return sendFormattedText(tg, {chatId: a.chatId, topicId, markdown, ...(replyMarkup && {replyMarkup})});
    const ids: number[] = [];
    await sendFormattedFile(tg, {chatId: a.chatId, topicId, markdown, file: card.photo, ...(replyMarkup && {replyMarkup})}, ids);
    return ids;
  }
  // «только этот чат»: what is available here — the employee's intro-general.md, else assembled; no button.
  const caps = data === "chat" ? presentationCapabilities(a.dir) : undefined;
  const text = presentationText(a.dir, a.mode === "work" && data !== "chat" ? "work" : "general") ?? (caps ? assembledShort(caps, "chat") : undefined);
  if (!text) return undefined;
  if (caps || data === "chat") {
    const photo = cardPicture(a.dir);
    if (photo) { const ids: number[] = []; await sendFormattedFile(tg, {chatId: a.chatId, topicId, markdown: how ? `${text}\n\n${how}` : text, file: photo}, ids); return ids; }
    return sendFormattedText(tg, {chatId: a.chatId, topicId, markdown: how ? `${text}\n\n${how}` : text});
  }
  // «Общий вид» is for chats where the list of skills is not shown (e.g. suppliers): no «Что я умею» there.
  const pdf = a.mode === "work" ? presentationPdf(a.dir) : undefined;
  return sendFormattedText(tg, {chatId: a.chatId, topicId, markdown: how ? `${text}\n\n${how}` : text,
    ...(pdf && {replyMarkup: whatICanMarkup()})});
}

/**
 * The «Что я умею» button under an introduction: whoever taps it in the chat gets the PDF there, as a reply to the
 * introduction. Once a minute per chat at most: a second tap is told the PDF is just above. True when it was this button.
 */
export async function acceptWhatICanCallback(a: {store: Store; bot: number; dir: () => string | undefined;
  tgFor: (chat: number) => Telegram; now?: () => number}, u: any): Promise<boolean> {
  const cb = u?.callback_query;
  if (!cb || (cb.data !== WHAT_I_CAN_DATA && cb.data !== MAIN_ABILITIES_DATA)) return false;
  const main = cb.data === MAIN_ABILITIES_DATA;
  const msg = cb.message;
  const chat = msg?.chat?.id;
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(msg?.message_id)) return true;
  const tg = a.tgFor(chat);
  const answer = (text?: string) => tg("answerCallbackQuery", {callback_query_id: cb.id, ...(text && {text})}).catch(() => {});
  const pdf = (() => { try { return presentationPdf(a.dir()); } catch { return undefined; } })();
  // «Основные возможности»: the long text with the PDF; «Что я умею» under an earlier introduction: the PDF.
  const data = groupSettings(a.store, a.bot, chat)?.data;
  // A button left under an earlier introduction of a chat that is now «только этот чат»: the full list is not shown here.
  if (data === "chat") { await answer("В этом чате — только то, что в представлении выше."); return true; }
  const text = main ? (() => { try { return fullText(a.dir(), data === "insiders" ? "insiders" : "internal"); } catch { return undefined; } })() : undefined;
  if (!pdf && !text) { await answer("Описание сейчас недоступно."); return true; }
  const topic = msg.is_topic_message && Number.isSafeInteger(msg.message_thread_id) ? msg.message_thread_id as number : 0;
  const key = pdfSentKey(a.bot, chat, topic), now = (a.now ?? Date.now)();
  const last = a.store.get<number>(key);
  if (typeof last === "number" && now - last < pdfCooldownMs) { await answer("Только что отправил — описание выше."); return true; }
  a.store.put(key, now);
  await answer();
  const send = async (replyTo: number | undefined) => {
    if (!text) return void await sendOutboundMessage(tg, {chatId: chat, topicId: topic, replyTo, file: pdf!});
    const caption = pdf ? formattedCaption(text) : undefined;
    if (pdf && caption !== undefined) {
      // One message: the PDF with the text as its caption (plain words if Telegram refuses the formatting).
      return void await sendOutboundMessage(tg, {chatId: chat, topicId: topic, replyTo, file: pdf, text: caption, html: true}).catch(error => {
        if (error instanceof TelegramFailure && error.code === "telegram_400")
          return sendOutboundMessage(tg, {chatId: chat, topicId: topic, replyTo, file: pdf, text: plainFromHtml(caption)});
        throw error;
      });
    }
    // Longer than a caption: the text first, the PDF right after it as a reply to it.
    const ids = await sendFormattedText(tg, {chatId: chat, topicId: topic, replyTo, markdown: text});
    if (pdf) await sendOutboundMessage(tg, {chatId: chat, topicId: topic, replyTo: ids.at(-1), file: pdf});
  };
  try {
    await send(msg.message_id);
  } catch {
    // The introduction may be gone: the answer still goes to the chat.
    await send(undefined).catch(() => { a.store.del(key); });
  }
  return true;
}
