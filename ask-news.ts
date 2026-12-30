import type {Archive} from "./archive";
import type {Conversation} from "./archive-access";
import {ownQuestions, type Deps} from "./ask-state";
import {currentGroup} from "./group-migration";
import {accessList} from "./rights";
import {askPrefix, CLOSED_ASK_DAYS, closedAskPrefix, matchPeople, type Ask, type ClosedAsk} from "./send-command";
import type {Store} from "./model";
import {topicGone} from "./topic-gone";

// С183: a person asked in a group may answer there with an ordinary message: not a reply to the question and without the bot's
// name, so no turn begins. The platform asks, at the term of an assignment, whether something was written since the question.
// Numbers only: the words are read by the conversation itself with search-history. An ordinary message is never a consent.
// Two limits. «none» means «nothing new in the bridge's records», not «the person has not answered»: what was written while the
// group was closed or the bot did not get ordinary messages is not there; on «none» nobody is woken and nobody is told anything.
// A question to the owner in a topic of a group is «not_visible», though its place is known.

export const NEWS_LIMIT = 20;
export type AskNews =
  | {state: "new"; /** All there are after the boundary. */ count: number; messages: number[]; /** The last of `messages`: the next boundary. */ last: number; more?: true}
  | {state: "none" | "not_visible" | "closed" | "unknown" | "not_yours"};

/** `--whom`: one person by number or name, among those with access and those who wrote in the group when the conversation reads it. */
export function whomAsked(known: readonly {id: number; name: string}[], who: string): {id: number; name: string} | {refusal: string} {
  const number = /^\d+$/.test(who.trim()) ? Number(who.trim()) : undefined;
  const people = [...new Map([...known].reverse().map(p => [p.id, p])).values()];   // the first name of a person is the one kept
  const hits = number === undefined ? matchPeople(people, who, true) : people.filter(p => p.id === number);
  if (hits.length === 1) return {id: hits[0].id, name: hits[0].name};
  // Whom else the bot knows is not told.
  return {refusal: hits.length
    ? "whom_ambiguous: под это имя подходит несколько человек, вопрос не отправлен. Назови имя и фамилию, как в Telegram, или номер"
    : "whom_not_found: такого человека не нашлось, вопрос не отправлен. Проверь имя или назови номер в Telegram; не знаешь — отправь без --whom, тогда ответом считается только ответ на само сообщение с вопросом"};
}

type NewsDeps = Omit<Deps, "words" | "reaction" | "timeZone"> & {
  archive: Pick<Archive, "writtenAfter">;
  /** May this conversation itself read the chat now, by the rule of search-history? */
  readable: (caller: Conversation, chat: number) => Promise<boolean>;
  /** Does the bot get the ordinary messages of this group? */
  seesAll: (chat: number) => boolean;
};
export async function askNews(d: NewsDeps, asks: readonly {id: string; after?: number}[]): Promise<Record<string, AskNews>> {
  const {store, bot} = d, now = d.now ?? Date.now(), wanted = new Set(asks.map(a => a.id));
  const rows = [...store.list<Ask>(askPrefix(bot)).map(r => ({ask: r.value, at: 0}) as ClosedAsk), ...store.list<ClosedAsk>(closedAskPrefix(bot)).map(r => r.value)]
    .filter(r => wanted.has(r.ask.id) && now - Math.max(r.at, r.ask.at) < CLOSED_ASK_DAYS * 86400_000);
  const own = new Map((d.caller && rows.length ? await ownQuestions(d, rows) : []).map(r => [r.ask.id, r]));
  const one = async ({id, after}: {id: string; after?: number}): Promise<AskNews> => {
    const row = own.get(id);
    // Another conversation's question and one that never was look the same from here.
    if (!row) return {state: "not_yours"};
    const {ask} = row, place = ask.posted;
    if (row.at || ask.nothing || d.arriving(id)) return {state: "closed"};
    // What a person writes in their own chat with the bot is theirs, for the owner's conversation too.
    if (ask.target > 0) return {state: "not_visible"};
    if (!await d.readable(d.caller!, currentGroup(store, ask.target))) return {state: "not_visible"};
    if (place?.topic === undefined || !place.messages.length || currentGroup(store, place.chat) !== place.chat || topicGone(store, bot, place.chat, place.topic)) return {state: "unknown"};
    if (place.blind || !d.seesAll(place.chat)) return {state: "not_visible"};
    const from = Math.max(after ?? 0, ...place.messages);
    const {count, messages} = d.archive.writtenAfter(bot, place.chat, place.topic, from, ask.whom ? {sender: ask.whom.id} : {repliesTo: place.messages}, NEWS_LIMIT);
    return messages.length ? {state: "new", count, messages, last: messages.at(-1)!, ...(count > messages.length && {more: true as const})}
      // Nobody named: an ordinary message of whoever was meant would not be noticed, so silence is not claimed.
      : {state: ask.whom ? "none" : "unknown"};
  };
  const said: Record<string, AskNews> = {};
  for (const ask of asks) said[ask.id] = await one(ask);
  return said;
}

/** Whom `--whom` may name from this conversation. */
export const knownPeople = (store: Store, bot: number, writers: readonly {id: number; name: string}[]) => [...accessList(store, bot), ...writers].filter(p => p.id !== bot);
