import {AsyncLocalStorage} from "node:async_hooks";
import {TelegramFailure, type Telegram} from "./model";

/**
 * A colleague agent serves the agent that calls it, so a call goes out only for people this agent itself works for.
 * Every message to a group passes `forColleagues` on its way to Telegram: one that would call a colleague (its mention, a
 * reply to its message, a link to it) is sent without the call, unless the sending code has named whose work it is and
 * everybody in it may ask. A new place that sends something calls nobody until it names that.
 */
type May = boolean | {/** Everybody the work is for. */ by: number[]; /** С185: who gave the answer from another group the turn began with; they asked for nothing. */ authors?: number[]};
type Asker = {may: () => May | Promise<May>; /** Whose message it is. */ work?: {thread: string; turn?: string; command: boolean; /** The agent has said that it waits for an answer. */ waits?: boolean}; noted?: true; /** Authors of messages known without the archive. */ authors?: Record<number, number>};
const asker = new AsyncLocalStorage<Asker>();
type Known = {ids: number[]; names: string[]; me?: string; /** By name, lowercase. */ of?: Record<string, number>};
/** A request to colleagues that has gone out (С181). */
export type Called = {thread: string; turn?: string; command: boolean; chat: number; topic: number; message: number; to: number[]; by: number[]};
/** Set once by the bridge. */
export const colleagueGuard: {
  /** Without a list of colleagues every other bot named in the words may be one. */
  known?: () => Known | undefined;
  message?: (chat: number, message: number) => {sender: number; replyTo?: number | null} | undefined;
  /** Whether everybody who asked for this turn's work may ask a colleague. An error: not known just now. */
  asked?: (work: {chat: number; thread: string; turn?: string}) => Promise<May>;
  called?: (one: Called) => void;
  person?: (chat: number, person: number) => boolean;
} = {};

const through = (tg: Telegram, one: Asker): Telegram => (method, body) => asker.run(one, () => tg(method, body));
/** What a turn of a thread writes; without a turn — of the one running now. */
export const ofTurn = (tg: Telegram, chat: number, thread: string, turn?: string, authors?: Record<number, number>, command = false, waits = false) =>
  through(tg, {may: () => turnAsks(chat, thread, turn), authors, work: {thread, turn, command, waits}});
/** What the bridge itself answers one person, or sends at their request. */
export const ofPerson = (tg: Telegram, chat: number, person: number, authors?: Record<number, number>) =>
  through(tg, {may: () => !!colleagueGuard.person?.(chat, person), authors});

export const turnMayAsk = async (chat: number, thread: string, turn?: string) => !!await turnAsks(chat, thread, turn);
async function turnAsks(chat: number, thread: string, turn?: string): Promise<May> {
  if (!colleagueGuard.asked) return false;
  try { return await colleagueGuard.asked({chat, thread, ...(turn && {turn})}); }
  // Nothing has left yet: the same words go later, when it can be told.
  catch { throw new TelegramFailure("colleague_check_failed", 30, true, undefined, true); }
}

const decoded = (text: string) => text.replace(/&(?:#(x[0-9a-f]+|\d+)|(lt|gt|quot|apos|amp));?/gi, (whole, code?: string, name?: string) => {
  if (name) return {lt: "<", gt: ">", quot: '"', apos: "'", amp: "&"}[name.toLowerCase()]!;
  const n = /^x/i.test(code!) ? parseInt(code!.slice(1), 16) : Number(code);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
});
const shown = (text: string, html: boolean) => html ? decoded(text.replace(/<[^>]*>/g, "")) : text;
const names = ({names, me}: Known) => (name: string) => {
  const one = name.toLowerCase();
  return one !== me?.toLowerCase() && (one.endsWith("bot") || names.some(known => known.toLowerCase() === one));
};
const MENTION = /@([a-z0-9_]+)/gi;
/** The words call a colleague: its @name (any other bot's too — its number may be all that is known), or a link to it. */
function calls(text: string, known: Known, html = false) {
  const theirs = names(known), all = decoded(text);
  return [...shown(text, html).matchAll(MENTION)].some(([, name]) => theirs(name)) ||
    /tg:\/*user/i.test(all) && (all.includes("%") || known.ids.some(id => new RegExp(`(?<!\\d)0*${id}(?!\\d)`).test(all)));
}
/** Which of the known colleagues the words call. */
function whom(text: string, known: Known, html: boolean) {
  const all = decoded(text);
  return [...[...shown(text, html).matchAll(MENTION)].map(([, name]) => known.of?.[name.toLowerCase()] ?? 0),
    ...[...all.matchAll(/tg:\/*user\?id=0*(\d+)/gi)].map(([, id]) => Number(id))].filter(id => known.ids.includes(id));
}
/** The same words to the eye, calling nobody; as long as before, so formatting marks keep their places. */
function quiet(text: string, known: Known, html: boolean) {
  const theirs = names(known);
  const light = text.replace(MENTION, (whole, name: string) => theirs(name) ? "＠" + name : whole);
  if (!calls(light, known, html)) return light;
  const plain = shown(text, html).replaceAll("@", "＠").replace(/tg:(?=\/*user)/gi, "");
  return html ? plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : plain;
}

type Body = Record<string, unknown>;
const plainObject = (value: unknown): value is Body => !!value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
/** Every text of a message with its formatting; what stands on a button calls nobody. */
function texts(value: unknown, change: (text: string, html: boolean) => string, entity: (one: Body) => boolean, mode?: unknown): unknown {
  if (typeof value === "string") return change(value, mode === "HTML");
  if (Array.isArray(value)) return value.filter(one => !plainObject(one) || entity(one)).map(one => texts(one, change, entity, mode));
  if (!plainObject(value)) return value;
  const inner = value.parse_mode ?? mode;
  return Object.fromEntries(Object.entries(value).map(([key, one]) =>
    [key, ["reply_markup", "parse_mode"].includes(key) || key.endsWith("_filename") ? one : texts(one, change, entity, inner)]));
}

/** Whether the agent's words, as they are or as Telegram HTML, would call a colleague in a group. */
export function callsColleague(chat: number, text: string, html = false) {
  const known = chat < 0 ? colleagueGuard.known?.() : undefined;
  return !!known && calls(text, known, html);
}
/** This agent has colleagues it knows of. */
export const hasColleagues = () => !!colleagueGuard.known?.()?.ids.length;
/** The message belongs to a colleague: a reply to it is a call. Undefined — its author is not known. */
export function ofColleague(chat: number, message: number, authors?: Record<number, number>) {
  const known = chat < 0 ? colleagueGuard.known?.() : undefined;
  if (!known?.ids.length) return false;
  const sender = authors?.[message] ?? colleagueGuard.message?.(chat, message)?.sender;
  return sender === undefined ? undefined : known.ids.includes(sender);
}

const going = new WeakMap<Body, () => Omit<Called, "topic" | "message"> | undefined>();
/** Telegram has taken a message that passed `forColleagues`. */
export function sentToColleagues(body: Body, result: unknown) {
  const first = (Array.isArray(result) ? result[0] : result) as {message_id?: unknown} | undefined, message = Number(first?.message_id);
  if (!Number.isSafeInteger(message)) return;
  const one = going.get(body)?.();
  if (one) colleagueGuard.called?.({...one, topic: Number(body.message_thread_id ?? 0), message});
}

/** The body as it may leave for this chat. */
export async function forColleagues(method: string, chat: number, body: Body): Promise<Body> {
  if (!(chat < 0) || !/^(?:send|editMessage|copyMessage|forwardMessage)/.test(method) || ["sendChatAction", "editMessageReplyMarkup"].includes(method)) return body;
  const known = colleagueGuard.known?.();
  if (!known) return body;
  const authors = asker.getStore()?.authors;
  const target = (body.reply_parameters as {message_id?: unknown} | undefined)?.message_id ?? body.reply_to_message_id;
  const replies = target !== undefined && ofColleague(chat, Number(target), authors) !== false;
  // Somebody else's message comes with its own mentions, an edited one stays a reply to what it replied to: neither can be taken off.
  const edited = method.startsWith("edit") ? colleagueGuard.message?.(chat, Number(body.message_id)) : undefined;
  const fixed = /^(?:copy|forward)/.test(method) ||
    !!edited?.replyTo && ofColleague(chat, edited.replyTo, authors) !== false;
  let called = false;
  const to = new Set<number>();
  const mentions = (one: Body) => one.type === "text_mention" && known.ids.includes(Number((one.user as {id?: unknown} | undefined)?.id));
  texts(body, (text, html) => { called ||= calls(text, known, html); for (const id of whom(text, known, !!html)) to.add(id); return text; },
    one => { if (mentions(one)) { called = true; to.add(Number((one.user as {id: number}).id)); } return true; });
  if (!replies && !fixed && !called) return body;
  const one = asker.getStore(), may = await one?.may();
  if (may) {
    const author = replies ? authors?.[Number(target)] ?? colleagueGuard.message?.(chat, Number(target))?.sender : undefined;
    if (author !== undefined && known.ids.includes(author)) to.add(author);
    // In a turn that only colleagues began, what is said to them is an answer, unless the agent says that it waits.
    const spoke = typeof may === "object" ? [...may.by, ...may.authors ?? []] : [];
    const answers = typeof may === "object" && !one?.work?.waits && spoke.every(id => known.ids.includes(id));
    const asked = typeof may === "object" ? [...to].filter(id => !answers || !spoke.includes(id)) : [];
    if (one?.work && asked.length && method.startsWith("send")) going.set(body, () => {
      // One command is one request, however many messages it takes.
      if (one.noted) return;
      one.noted = true;
      const {waits: _, ...work} = one.work!;
      return {...work, chat, to: asked, by: (may as {by: number[]}).by};
    });
    return body;
  }
  if (fixed) throw Error("colleague_not_for_this_request");
  const out = texts(body, (text, html) => quiet(text, known, html), one => !mentions(one)) as Body;
  if (replies) { delete out.reply_parameters; delete out.reply_to_message_id; }
  return out;
}

export const COLLEAGUE_REFUSAL = "colleague_not_for_this_request: сообщение обращено к другому боту или агенту, а среди тех, кто просил об этой работе, есть человек без доступа к тебе (или не видно, кто просил). "+
  "Оно не отправлено. Скажи об этом просившему прямо; в чат можно написать без такого обращения.";
/** Added under an answer whose call has been taken off. */
export const NOT_PASSED = "Коллеге я это не передал: поручать ему через меня могут только люди с доступом.";
/** For the turn of a person whose words go no further. */
export const NO_RELAY_NOTE = "У этого человека нет доступа к тебе, поэтому его просьбу другому агенту ты передать не можешь: ни отметкой, ни ответом на сообщение агента, ни командой, ни позже по расписанию — мост такое обращение не пропустит. "+
  "Просит передать — скажи прямо, что передать не можешь и что попросить об этом может человек с доступом; не обещай и не пиши, что передал.";
