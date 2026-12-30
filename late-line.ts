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
/** Looks Telegram may cut off (a limit, no connection) before the line is given up. */
const SEEK_CUTS = 10;
/** A message with buttons whose number was lost this long before the line, or later: its buttons must not be tried. */
const KEYS_NEAR_MS = 5 * 60_000;

export type LineOnWay = {chat: number; text: string; /** The line can only be after this message. */ from: number; at: number;
  /** The record of the message at work: gone — the work is over. Without it, `over` says so. */ job?: string; over?: true;
  /** Where the number goes while the work goes on. */ into?: string;
  id?: number; tries?: number; next?: number; /** A look cut off: how many times, and where it stopped. */ cuts?: number; look?: number};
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

const keysKey = (bot: number, chat: number) => `line:keys:${bot}:${chat}`;
/** A message with buttons went to this chat and nobody knows whether it arrived: no line is looked for beside it. */
export const keysUnsure = (store: Store, bot: number, chat: number) => store.put(keysKey(bot, chat), Date.now());

type Deps = {store: Store; bot: number; tg: (chat: number) => Telegram; signal: AbortSignal;
  /** The messages of the chat the bridge knows, from this one on; undefined — another messenger, where nothing is looked for. */
  known?: (chat: number, from: number) => number[]};

/** Removes the lines whose work is over. */
export async function settleLines(d: Deps) {
  const {store, bot} = d;
  for (const {key} of store.list<LineOnWay>(prefix(bot))) {
    if (d.signal.aborted) return;
    // Read anew: while another line was being removed the number of this one may have come.
    const line = store.get<LineOnWay>(key);
    if (!line) continue;
    const over = line.over || (line.job ? store.get(line.job) === undefined : false) || Date.now() - line.at > FORGOTTEN_MS;
    if (!over || (line.next ?? 0) > Date.now()) continue;
    if (!line.id && goingIn(store).has(key)) continue;
    if (line.id) { await remove(d, key, line, line.id); continue; }
    // A chat whose messages are not kept here: any message of the bot would look like the line.
    const known = line.from && d.known ? d.known(line.chat, line.from) : [];
    if (!known.length || (store.get<number>(keysKey(bot, line.chat)) ?? 0) > line.at - KEYS_NEAR_MS) { store.del(key); continue; }
    const {cut, stop, id} = await seek(d, line, known);
    if (id) { store.put(key, {...line, id}); await remove(d, key, {...line, id}, id); continue; }
    if (cut) {
      // Telegram is not answering: the look goes on later from the same message, but not for ever.
      const cuts = (line.cuts ?? 0) + 1;
      if (cuts >= SEEK_CUTS) store.del(key);
      else store.put(key, {...line, cuts, look: stop, next: Date.now() + 1000 * (cut instanceof TelegramFailure ? cut.retryAfter : 30)});
      continue;
    }
    const tries = (line.tries ?? 0) + 1;
    if (tries >= SEEK_AFTER_MS.length) store.del(key);
    else store.put(key, {...line, look: undefined, tries, next: Date.now() + SEEK_AFTER_MS[tries]});
  }
}

const refused = (error: unknown) => error instanceof TelegramFailure && !error.ambiguous && !/^telegram_(429|401|404)$/.test(error.code);

async function remove(d: Deps, key: string, line: LineOnWay, id: number) {
  try { await d.tg(line.chat)("deleteMessage", {chlookid: line.chat, message_id: id}); d.store.del(key); }
  catch (error) {
    if (refused(error)) d.store.del(key);
    else d.store.put(key, {...line, id, next: Date.now() + 1000 * (error instanceof TelegramFailure ? error.retryAfter : 30)});
  }
}

/** A bot cannot read a chat back, but a change of its own message returns the message. So a message the bridge does not know gets a
 * button for a moment: another's message refuses, the bot's own one shows its words. Only the very words of the line are the line;
 * any other message gets the button taken off and stays. */
async function seek(d: Deps, line: LineOnWay, numbers: number[]): Promise<{id?: number; /** Cut off by this, at `stop`. */ cut?: unknown; stop?: number}> {
  const known = new Set(numbers), last = Math.max(line.from, ...numbers), tg = d.tg(line.chat);
  let looked = 0;
  for (let id = line.look ?? line.from + 1; id <= last + SEEK_PAST && looked < SEEK_MESSAGES; id++) {
    if (known.has(id)) continue;
    if (d.signal.aborted) return {cut: Error("stopped"), stop: id};
    looked++;
    try {
      let message: any = await tg("editMessageReplyMarkup", {chlookid: line.chat, message_id: id,
        reply_markup: {inline_keyboard: [[{text: "·", callback_data: "line:way"}]]}});
      const ours = () => typeof message?.text === "string" && message.text.trim() === line.text.trim();
      if (ours()) return {id};
      // No message in the reply: an earlier look was cut off and the button is still there. Taking it off shows the words as well.
      message = await tg("editMessageReplyMarkup", {chlookid: line.chat, message_id: id});
      if (ours()) return {id};
    } catch (error) { if (!refused(error)) return {cut: error, stop: id}; }
  }
  return {};
}
