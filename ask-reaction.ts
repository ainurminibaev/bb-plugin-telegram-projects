import {clean} from "./access-card";
import type {Archive} from "./archive";
import type {Conversation} from "./archive-access";
import {currentGroup} from "./group-migration";
import {nightAt} from "./limit-wait";
import {saidNo} from "./lost-session";
import type {Store, Telegram} from "./model";
import {agentText, sendFormattedText, TextPartFailure} from "./outbound-message";
import {ownerCardOf, rememberOwnerCard} from "./owner-ask";
import {accessList, agentBots, groupOnModeration} from "./rights";
import {askPrefix, openUntil, reachable, type Ask} from "./send-command";
import {sendOutcome} from "./send-outcome";
import {topicGone} from "./topic-gone";
import {isTopicPaused} from "./topic-lifecycle";
import {REACTION, REACTION_MARKER, reactionTurn, reactionTurnPrefix, turnAskers, type AskersDeps} from "./turn-askers";

// С187: a person answered a question with a reaction alone. After two minutes without words the conversation that asked is woken
// once and asks, once and briefly, what the reaction means. A reaction is «seen»: nobody's word, no consent, not «done». The turn
// it begins works for nobody: `send --clarify` and `ask-outcome --status` are all it may run, and its last message goes nowhere.

/** A person who means to write does so within this time. */
export const REACTION_WAIT_MS = 2 * 60_000;
/** An older one says nothing about now: the night and a pause fit in, the days before an update do not. */
const REACTION_FRESH_MS = 24 * 3600_000;
const RETRY_MINUTES = [1, 10, 60, 360], CLARIFY_MAX = 300, TURN_KEPT_MS = 7 * 86400_000;
export const CLARIFY_USAGE = "usage: bb telegram-projects send --clarify <номер вопроса> --text '<одна-две фразы, до 300 знаков>'";

type Place = {chat: number; topic: number; messages: number[]; person: number};
/** Where the question stands and who was asked. Undefined: that person's words or reactions there cannot be told from others'. */
export function placeOfAsk(store: Store, bot: number, owner: number, ask: Ask): Place | undefined {
  if (ask.target === owner) {
    const card = ownerCardOf(store, bot, owner, ask.id);
    return card && {chat: card.chat, topic: card.topic, messages: [card.message], person: owner};
  }
  if (ask.target > 0) return ask.message === undefined ? undefined : {chat: ask.target, topic: 0, messages: [ask.message], person: ask.target};
  const at = ask.posted;
  if (!at || at.blind || at.topic === undefined || !at.messages.length || !ask.whom || currentGroup(store, at.chat) !== at.chat) return undefined;
  return {chat: at.chat, topic: at.topic, messages: at.messages, person: ask.whom.id};
}

type Look = {store: Store; bot: number; owner: number; archive: Pick<Archive, "reactionOf" | "writtenAfter">;
  /** Does the bot get the ordinary messages of this group? */ sees: (chat: number) => boolean};
/** The reaction that stands in place of an answer now, or why there is none. */
function standing(d: Look, ask: Ask, now: number): {place: Place; emoji: string[]; at: number} | "wrote" | "none" {
  const place = placeOfAsk(d.store, d.bot, d.owner, ask);
  if (!place || agentBots(d.store).includes(place.person) || place.chat < 0 && !d.sees(place.chat)) return "none";
  if (ask.nothing || d.archive.writtenAfter(d.bot, place.chat, place.topic, Math.min(...place.messages), {sender: place.person}, 1).count) return "wrote";
  const found = place.messages.flatMap(m => d.archive.reactionOf(d.bot, place.chat, m, place.person) ?? []).sort((a, b) => b.at - a.at)[0];
  return found && now - found.at < REACTION_FRESH_MS ? {place, ...found} : "none";
}

export type Reacted = {ask: Ask; emoji: string[]};
/** The questions a reaction has stood under long enough. At night nobody is written to; in the morning all is looked at anew. */
export function dueReactions(d: Look & {zone: string}, now = Date.now()): Reacted[] {
  if (nightAt(now, d.zone)) return [];
  return d.store.list<Ask>(askPrefix(d.bot)).flatMap(({value: ask}) => {
    if (ask.seen?.at !== undefined || now < (ask.seen?.next ?? 0) || now >= openUntil(ask)) return [];
    const held = standing(d, ask, now);
    return typeof held === "string" || now - held.at < REACTION_WAIT_MS ? [] : [{ask, emoji: held.emoji}];
  }).sort((a, b) => a.ask.at - b.ask.at);
}

/** Only an ordinary emoji is named: a picture of somebody's own has no words the agent could rely on. */
const named = (emoji: string[]) => emoji.find(e => e.length <= 12 && /^(\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f)+$/u.test(e)) ?? "реакция";
export function reactionText(store: Store, bot: number, owner: number, list: Reacted[]) {
  // People choose their names themselves: a name is one short line and never a line of the bridge.
  const who = (ask: Ask) => clean(ask.whom?.name ?? (ask.target === owner ? "владелец" : accessList(store, bot).find(p => p.id === ask.target)?.name)) || "собеседник";
  return `${REACTION_MARKER}${list.map(r => r.ask.id).join(",")}]\n[мост] Вместо ответа на вопрос поставили реакцию, слов нет. Об этом сообщается один раз.\n` +
    list.map(({ask, emoji}) => `Вопрос ${ask.id}. Спрашивали: ${who(ask)}. Поставлено: ${named(emoji)}. Вопрос: «${clean(ask.question, 600)}».`).join("\n") +
    "\nЭто «увидел», не согласие и не «сделано»; вопрос остаётся открытым. Обычно сам ты повторно не пишешь, здесь исключение: уточни один раз, коротко, по смыслу. " +
    "Просьба — спроси, когда ждать; вопрос «да или нет» — попроси ответить словами; 👎 — спроси, что не подходит. " +
    `Команда: bb telegram-projects send --clarify ${list.length === 1 ? list[0].ask.id : "<номер вопроса>"} --text '…' — одна-две фразы до ${CLARIFY_MAX} знаков, без ссылок и упоминаний; уйдёт ответом на сам вопрос.\n` +
    "Другие команды моста и рабочие инструменты в этом ходе закрыты, а его последний текст никому не уйдёт: заверши ход ровно NO_REPLY. " +
    "Ответ придёт сюда отдельным ходом. Назовёт срок — запиши его в дело и смотри к этому сроку; срок — ещё не «сделано», дело открыто до результата.";
}

/** Marked before the turn is sent: a stop in between leaves it untold rather than told twice. */
function markSeen(store: Store, bot: number, id: string, thread: string, now: number) {
  const ask = store.get<Ask>(askPrefix(bot) + id);
  if (!ask || ask.seen?.at !== undefined) return false;
  store.put(askPrefix(bot) + id, {...ask, seen: {...ask.seen, at: now, thread}} satisfies Ask);
  return true;
}
/** BB said no: again after a while, a few times. */
function seenRefused(store: Store, bot: number, id: string, now: number) {
  const ask = store.get<Ask>(askPrefix(bot) + id), tries = ask?.seen?.tries ?? 0;
  if (ask?.seen?.at !== undefined && !ask.seen.clarified && tries < RETRY_MINUTES.length)
    store.put(askPrefix(bot) + id, {...ask, seen: {tries: tries + 1, next: now + RETRY_MINUTES[tries] * 60_000}} satisfies Ask);
}

/** The turn came to its question at night: in the morning the question is looked at anew, as if it had not been told. */
function reopen(store: Store, bot: number, asks: readonly string[], thread: string) {
  for (const id of asks) {
    const ask = store.get<Ask>(askPrefix(bot) + id);
    if (ask?.seen?.thread === thread && !ask.seen.clarified) store.put(askPrefix(bot) + id, {...ask, seen: undefined} satisfies Ask);
  }
}

/** One turn for each conversation with such questions, whatever their number. */
export async function tellReactions(d: Look & {zone: string; arriving: (id: string) => boolean; paused: () => Promise<boolean>;
  asker: (ask: Ask) => Promise<string | undefined>; send: (thread: string, text: string) => Promise<unknown>}, now = Date.now()) {
  const {store, bot, owner} = d;
  for (const {key, value} of store.list<{at: number}>(reactionTurnPrefix)) if (now - value.at >= TURN_KEPT_MS) store.del(key);
  const due = dueReactions(d, now).filter(r => !d.arriving(r.ask.id));
  if (!due.length || await d.paused()) return;
  const byThread = new Map<string, Reacted[]>();
  for (const one of due) {
    const {origin} = one.ask, thread = await d.asker(one.ask).catch(() => undefined);
    if (thread && !(origin.chat < 0 && (groupOnModeration(store, bot, origin.chat) || isTopicPaused(store, bot, origin.chat, origin.topic))))
      byThread.set(thread, [...byThread.get(thread) ?? [], one]);
  }
  for (const [thread, all] of byThread) {
    // The answer may have come while the others were told.
    const list = all.filter(({ask}) => {
      const kept = store.get<Ask>(askPrefix(bot) + ask.id);
      return kept && !d.arriving(ask.id) && typeof standing(d, kept, now) !== "string" && markSeen(store, bot, ask.id, thread, now);
    });
    if (!list.length) continue;
    store.put(reactionTurnPrefix + thread, {at: now});
    // An unknown outcome is not repeated: the turn may be there.
    try { await d.send(thread, reactionText(store, bot, owner, list)); }
    catch (error) { if (saidNo(error)) for (const {ask} of list) seenRefused(store, bot, ask.id, now); }
  }
}

/** Does this thread work in the turn of a reaction now, itself or for a conversation that does? What cannot be read counts as yes. */
export async function worksForReaction(d: AskersDeps, threadId: string, now = Date.now()): Promise<boolean> {
  const near = new Set(d.store.list<{at: number}>(reactionTurnPrefix).filter(r => now - r.value.at < TURN_KEPT_MS).map(r => r.key.slice(reactionTurnPrefix.length)));
  if (!near.size) return false;
  try {
    for (let id: string | undefined = threadId, depth = 0; id; depth++) {
      if (depth > 50) return true;
      if (near.has(id)) return (await turnAskers(d, threadId)).unknown.includes(REACTION);
      id = (await d.threads.get({threadId: id, signal: d.signal}) as {parentThreadId?: string | null}).parentThreadId ?? undefined;
    }
    return false;
  } catch { return true; }
}
export const REACTION_ONLY = "reaction_turn_only_clarifies: этот ход начала реакция на вопрос, её никто не поручал. Здесь можно только уточнить (send --clarify) и посмотреть ask-outcome --status";
/** What that turn may still run. */
export const allowedForReaction = (argv: readonly string[]) => argv[0] === "send" && argv.includes("--clarify") || argv[0] === "ask-outcome" && argv[1] === "--status";

const LINK = /\]\(|https?:|tg:|www\.|t\.me|@[\p{L}\d_]|\p{L}[\p{L}\d-]*\.(?:[a-z]{2,}|рф)(?![\p{L}\d])|\[telegram/iu;
export function parseClarify(argv: readonly string[]): {id: string; text: string} | {refusal: string} {
  const [, ...rest] = argv, given = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    if (!["--clarify", "--text"].includes(rest[i]) || rest[i + 1] === undefined || given.has(rest[i])) return {refusal: "clarify_takes_only_text: ни адресата, ни файлов, ни кнопок. " + CLARIFY_USAGE};
    given.set(rest[i], rest[i + 1]);
  }
  const id = given.get("--clarify") ?? "", text = (given.get("--text") ?? "").trim();
  if (!/^[a-f0-9]{8}$/.test(id) || !text) return {refusal: CLARIFY_USAGE};
  if (text.length > CLARIFY_MAX) return {refusal: `clarify_too_long: до ${CLARIFY_MAX} знаков, сейчас ${text.length}`};
  // Left empty by the cleaning every text of the agent goes through: there would be nothing to send.
  if (!agentText(text).plain.trim()) return {refusal: CLARIFY_USAGE};
  if (LINK.test(text)) return {refusal: "clarify_plain_words_only: без ссылок, упоминаний и блоков, только слова"};
  return {id, text};
}

type Result = {exitCode: number; stdout?: string; stderr?: string};
/** `send --clarify`: the bridge takes the address, the person and the place from the question; the agent gives the words. */
export async function clarify(d: Look & {zone: string; askers: AskersDeps; threadId: string; caller: Conversation | undefined; arriving: (id: string) => boolean;
  paused: () => Promise<boolean>; tg: (chat: number) => Telegram}, argv: readonly string[], clock: () => number = Date.now): Promise<Result> {
  const no = (stderr: string): Result => ({exitCode: 1, stderr}), {store, bot, owner} = d;
  const asked = parseClarify(argv);
  if ("refusal" in asked) return {exitCode: 2, stderr: asked.refusal};
  const {id, text} = asked, key = askPrefix(bot) + id;
  const turn = await reactionTurn(d.askers, d.threadId);
  if (!turn?.asks.includes(id)) return no("clarify_only_after_a_reaction: уточнить можно только в ходе, который начала реакция на этот вопрос");
  if (!turn.alone) return no("clarify_turn_not_alone: в этот ход вошло ещё чьё-то сообщение, уточнение из него не уходит");
  if (await d.paused()) return no("paused: агент на паузе, людям сейчас не пишет");
  // From here to the mark nothing waits: what is checked is what is sent.
  const now = clock(), ask = store.get<Ask>(key);
  if (!ask || d.arriving(id) || now >= openUntil(ask)) return no("already_answered: уже ответил, уточнять не нужно");
  if (ask.seen?.thread !== d.threadId) return no("clarify_only_after_a_reaction: этот вопрос задавал другой разговор");
  if (ask.seen.clarified) return no("already_clarified: уточнение по этому вопросу уже отправлялось, второго не будет");
  const held = standing(d, ask, now);
  if (held === "wrote") return no("already_answered: уже ответил, уточнять не нужно");
  if (held === "none") return no("no_reaction: реакции под вопросом больше нет, уточнять не нужно");
  const {place} = held, stopped = (chat: number, topic: number) => chat < 0 && (groupOnModeration(store, bot, chat) || isTopicPaused(store, bot, chat, topic) || topicGone(store, bot, chat, topic));
  if (stopped(place.chat, place.topic) || d.caller?.kind === "group" && stopped(d.caller.chat, d.caller.topic ?? 0) ||
      (place.chat < 0 ? !store.get(`visibility:${bot}:group:${place.chat}`) : place.person !== owner && !reachable(store, bot, owner, place.person)))
    return no("clarify_place_closed: писать туда сейчас нельзя");
  if (nightAt(now, d.zone)) {
    reopen(store, bot, turn.asks, d.threadId);
    return no("night: сейчас ночь, человеку не пишем. Утром мост посмотрит заново и, если слов так и не будет, даст ход ещё раз. Этот заверши ровно NO_REPLY");
  }
  store.put(key, {...ask, seen: {...ask.seen, clarified: {at: now}}} satisfies Ask);
  try {
    // Under the question itself or not at all: without it the words would hang in the chat alone.
    const tg = d.tg(place.chat), under: Telegram = (method, body) => tg(method, {...body, link_preview_options: {is_disabled: true},
      reply_parameters: {message_id: place.messages.at(-1), allow_sending_without_reply: false}});
    // No number: Telegram has taken it, but its answer was not the expected one.
    const [message] = await sendFormattedText(under, {chatId: place.chat, topicId: place.topic, replyTo: place.messages.at(-1), markdown: text});
    if (message) {
      const kept = store.get<Ask>(key);
      // An answer to the clarification is an answer to the question.
      if (kept?.seen) store.put(key, {...kept, seen: {...kept.seen, clarified: {at: now, message}},
        ...(kept.posted && {posted: {...kept.posted, messages: [...kept.posted.messages, message]}})} satisfies Ask);
      if (place.person === owner) rememberOwnerCard(store, bot, owner, {chat: place.chat, topic: place.topic, message}, id);
    }
    return {exitCode: 0, stdout: JSON.stringify({sent: true, ...(message && {messageId: message}), note: "Уточнение ушло. Ответ придёт сюда отдельным ходом; этот заверши ровно NO_REPLY."})};
  } catch (error) {
    if ((error instanceof TextPartFailure ? error.outcome : sendOutcome(error)) !== "rejected") return no("clarify_outcome_unknown: дошло ли уточнение, неизвестно; повторять нельзя");
    const kept = store.get<Ask>(key);
    if (kept?.seen) store.put(key, {...kept, seen: {...kept.seen, clarified: undefined}} satisfies Ask);
    return no("clarify_refused: Telegram не принял уточнение, вопрос остаётся как был");
  }
}
