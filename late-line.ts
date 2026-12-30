// The «⏳» line of a message at work. Telegram may take it for longer than the bridge waits for a send (30.12: 40 seconds): then the
// line comes after the answer, and with its number unknown it stays in the chat for good. So nobody waits for it, its number is written
// down whenever it comes, and a line whose number was lost with the bridge itself is looked for.
import {unhurried} from "./adapters";
import {TelegramFailure, type Store, type Telegram} from "./model";
import {sendOutcome} from "./send-outcome";

/** How long an answer may be held by the line. */
export const LINE_HOLD_MS = 700;
/** How long the line itself is waited for. */
export const LINE_WAIT_MS = 120_000;
/** A line whose number was lost is looked for at these times after its work is over: Telegram may still be bringing it. */
export const SEEK_AFTER_MS = [0, 30_000, 120_000, 600_000];
/** Work nobody closed (the conversation went to another thread): its line is looked for all the same. */
const FORGOTTEN_MS = 60 * 60_000;
/** Messages looked at in one go, and how far past the last known one. */
const SEEK_MESSAGES = 30, SEEK_PAST = 5;

export type LineOnWay = {chat: number; text: string; /** The line can only be after this message. */ from: number; at: number;
  /** The record of the message at work: gone — the work is over. Without it, `over` says so. */ job?: string; over?: true;
  /** Where the number goes while the work goes on. */ into?: string;
  id?: number; tries?: number; next?: number};
const prefix = (bot: number) => `line:way:${bot}:`;
export const lineKey = (bot: number, slot: string | number) => prefix(bot) + slot;

/** Sends going on in this process: a record without one was left by a bridge that stopped, or was given up. */
const going = new WeakMap<Store, Set<string>>();
const goingIn = (store: Store) => { let set = going.get(store); if (!set) going.set(store, set = new Set()); return set; };

/** Waits for `work`, but not longer than the answer may be held. */
export async function notHeld<T>(work: Promise<T>, ms = LINE_HOLD_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), ms); })]); }
  finally { clearTimeout(timer); }
}

/** Sends the line; resolves when its fate is known, never rejects: a certain refusal is what it resolves to. The number is in the
 * record before anyone can see the message. */
export function startLine(store: Store, key: string, line: Omit<LineOnWay, "at" | "id" | "tries" | "next">, send: () => Promise<any>): Promise<unknown> {
  const live = goingIn(store);
  store.put(key, {...line, at: Date.now()} satisfies LineOnWay); live.add(key);
  const came = (id: unknown) => {
    const now = store.get<LineOnWay>(key);
    if (!now || now.id || !Number.isSafeInteger(id) || !(Number(id) > 0)) return;
    if (now.into && !now.over) store.atomic(() => { store.put(now.into!, id); store.del(key); });
    else store.put(key, {...now, id: Number(id)});
  };
  return (async () => {
    try {
      const sent = await unhurried(LINE_WAIT_MS, came, send);
      came(sent?.message_id);
      // Another messenger may answer without a number: there is nothing to remove by.
      if (!store.get<LineOnWay>(key)?.id) store.del(key);
    } catch (error) {
      // Refused for certain: there is no line. Otherwise it may still come, and settleLines looks for it.
      if (sendOutcome(error) !== "unknown") { store.del(key); return error; }
    } finally { live.delete(key); }
  })().catch(() => { /* the store is closed: the bridge is stopping, the record says the rest */ });
}

export const lineOf = (store: Store, key: string) => store.get<LineOnWay>(key);
/** The number of a line that has come, once: from here on the caller removes it. */
export function takeLine(store: Store, key: string): number | undefined {
  const id = store.get<LineOnWay>(key)?.id;
  if (id) store.del(key);
  return id;
}

const linesInto = (store: Store, bot: number, into: string) => store.list<LineOnWay>(prefix(bot)).filter(({value}) => value.into === into && !value.over);
/** A line of the work going on is on its way or was lost: a second one is not sent. */
export const lineAwaited = (store: Store, bot: number, into: string) => linesInto(store, bot, into).length > 0;
/** The work is over: whatever comes now is removed. */
export function endLines(store: Store, bot: number, into: string) {
  for (const {key, value} of linesInto(store, bot, into)) store.put(key, {...value, over: true});
}

type Deps = {store: Store; bot: number; tg: (chat: number) => Telegram; signal: AbortSignal;
  /** The messages of the chat the bridge knows, from this one on; undefined — another messenger, where nothing is looked for. */
  known?: (chat: number, from: number) => number[]};

/** Removes the lines whose work is over. */
export async function settleLines(d: Deps) {
  const {store, bot} = d;
  for (const {key, value: line} of store.list<LineOnWay>(prefix(bot))) {
    if (d.signal.aborted) return;
    const over = line.over || (line.job ? store.get(line.job) === undefined : false) || Date.now() - line.at > FORGOTTEN_MS;
    if (!over || (line.next ?? 0) > Date.now()) continue;
    if (!line.id && goingIn(store).has(key)) continue;
    if (line.id) { await remove(d, key, line, line.id); continue; }
    if (!d.known || !line.from) { store.del(key); continue; }
    try {
      const id = await seek(d, line);
      if (id) { store.put(key, {...line, id}); await remove(d, key, {...line, id}, id); continue; }
    } catch (error) {
      // Telegram is not answering: this look does not count.
      store.put(key, {...line, next: Date.now() + 1000 * (error instanceof TelegramFailure ? error.retryAfter : 30)}); continue;
    }
    const tries = (line.tries ?? 0) + 1;
    if (tries >= SEEK_AFTER_MS.length) store.del(key);
    else store.put(key, {...line, tries, next: Date.now() + SEEK_AFTER_MS[tries]});
  }
}

const refused = (error: unknown) => error instanceof TelegramFailure && !error.ambiguous && !/^telegram_(429|401|404)$/.test(error.code);

async function remove(d: Deps, key: string, line: LineOnWay, id: number) {
  try { await d.tg(line.chat)("deleteMessage", {chat_id: line.chat, message_id: id}); d.store.del(key); }
  catch (error) {
    if (refused(error)) d.store.del(key);
    else d.store.put(key, {...line, id, next: Date.now() + 1000 * (error instanceof TelegramFailure ? error.retryAfter : 30)});
  }
}

/** A bot cannot read a chat back, but a change of its own message returns the message. So a message the bridge does not know gets a
 * button for a moment: another's message refuses, the bot's own one shows its words. Only the very words of the line are the line;
 * any other message gets the button taken off and stays. */
async function seek(d: Deps, line: LineOnWay): Promise<number | undefined> {
  const known = new Set(d.known!(line.chat, line.from)), last = Math.max(line.from, ...known), tg = d.tg(line.chat);
  let looked = 0;
  for (let id = line.from + 1; id <= last + SEEK_PAST && looked < SEEK_MESSAGES; id++) {
    if (known.has(id)) continue;
    if (d.signal.aborted) return;
    looked++;
    let message: any;
    try {
      message = await tg("editMessageReplyMarkup", {chat_id: line.chat, message_id: id,
        reply_markup: {inline_keyboard: [[{text: "·", callback_data: "line:way"}]]}});
    } catch (error) { if (refused(error)) continue; throw error; }
    const ours = () => typeof message?.text === "string" && message.text.trim() === line.text.trim();
    if (ours()) return id;
    // No message in the reply: an earlier look was cut off and the button is still there. Taking it off shows the words as well.
    message = await tg("editMessageReplyMarkup", {chat_id: line.chat, message_id: id});
    if (ours()) return id;
  }
}
