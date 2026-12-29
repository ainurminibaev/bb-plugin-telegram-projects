import {currentGroup} from "./group-migration";
import type {Store} from "./model";

/** What a person without access asked in groups, as Telegram sent it: until the decision, a week at most. */
export type Said = {updates: {update_id: number; message: any}[]};
/** …five messages in one chat. */
const SAID = 5, SAID_KEPT = 7 * 86400_000;
const saidPrefix = (bot: number) => `access-said:${bot}:`, saidKey = (bot: number, person: number) => saidPrefix(bot) + person;
const fresh = (updates: Said["updates"], now: number) => updates.filter(u => now - Number(u.message.date) * 1000 < SAID_KEPT);

export function keepSaid(store: Store, bot: number, {update_id, message}: any, now: number) {
  const key = saidKey(bot, message.from.id), updates = fresh(store.get<Said>(key)?.updates ?? [], now);
  if (Number.isSafeInteger(update_id) && updates.filter(u => u.message.chat.id === message.chat.id).length < SAID && !updates.some(u => u.update_id === update_id)) updates.push({update_id, message});
  store.put(key, {updates} satisfies Said);
}
/** The author has corrected a request that still waits. */
export function correctSaid(store: Store, bot: number, update: any) {
  const m = update?.edited_message, key = saidKey(bot, m?.from?.id), said = m ? store.get<Said>(key) : undefined;
  if (said?.updates.some(u => u.message.message_id === m.message_id && u.message.chat.id === m.chat?.id))
    store.put(key, {updates: said.updates.map(u => u.message.message_id === m.message_id && u.message.chat.id === m.chat.id ? {...u, message: m} : u)} satisfies Said);
}
/** All that waits, or only what was asked in one chat: the person has addressed the agent there with access already, and what waited would be done twice. */
export function forgetSaid(store: Store, bot: number, person: number, chat?: number) {
  const key = saidKey(bot, person), said = store.get<Said>(key);
  if (!said) return;
  const updates = chat === undefined ? [] : said.updates.filter(u => currentGroup(store, u.message.chat.id) !== currentGroup(store, chat));
  if (!updates.length) store.del(key); else if (updates.length < said.updates.length) store.put(key, {updates} satisfies Said);
}
/** Whether anything of this person waits. */
export const waitsSaid = (store: Store, bot: number, person: number, now: number) => fresh(store.get<Said>(saidKey(bot, person))?.updates ?? [], now).length > 0;
/** Takes what waits, in the order it was written. */
export function takeSaid(store: Store, bot: number, person: number, now: number) {
  const key = saidKey(bot, person), updates = fresh(store.get<Said>(key)?.updates ?? [], now);
  store.del(key);
  return updates.sort((a, b) => a.update_id - b.update_id);
}
export function tidySaid(store: Store, bot: number, now: number) {
  for (const {key, value} of store.list<Said>(saidPrefix(bot))) {
    const updates = fresh(value.updates, now);
    if (!updates.length) store.del(key); else if (updates.length < value.updates.length) store.put(key, {updates} satisfies Said);
  }
}
/**
 * Messages of one person in one place are one request, under the last of them or the one with a file – when nothing is lost
 * by it: all are the person's own words, with one file and one reply among them at most. Otherwise each is a request of its own.
 */
export function together(updates: Said["updates"]): Said["updates"] {
  const forwarded = (m: any) => m.forward_origin || m.forward_date, answers = (m: any) => m.reply_to_message || m.external_reply || m.quote;
  const files = updates.filter(u => u.message.text === undefined), replies = updates.filter(u => answers(u.message));
  if (updates.length < 2 || files.length > 1 || replies.length > 1 || updates.some(u => forwarded(u.message))) return updates;
  const base = files[0] ?? updates.at(-1)!;
  let text = ""; const entities: any[] = [];
  for (const {message: m} of updates) {
    const words = String(m.text ?? m.caption ?? "");
    if (!words) continue;
    if (text) text += "\n";
    entities.push(...(m.entities ?? m.caption_entities ?? []).map((e: any) => ({...e, offset: e.offset + text.length})));
    text += words;
  }
  const {text: _t, entities: _e, caption: _c, caption_entities: _ce, ...rest} = base.message, reply = replies[0]?.message;
  const answered = Object.fromEntries(["reply_to_message", "external_reply", "quote"].flatMap(name => reply?.[name] ? [[name, reply[name]]] : []));
  return [{update_id: base.update_id, message: {...rest, ...answered,
    ...(base.message.text === undefined ? text && {caption: text, caption_entities: entities} : {text, entities})}}];
}
