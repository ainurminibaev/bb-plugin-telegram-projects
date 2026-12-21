import type {Store, Telegram} from "./model";
import type {Ask} from "./send-command";
import {authorStatus} from "./rights";

/**
 * A question to the owner from another conversation (С43, С67).
 * The owner sees where it comes from, who asks and their status, the original request (a link to the group message,
 * or the person's message forwarded), and answers with a button or by replying; the answer comes back to the asking
 * conversation as a turn, so the agent there carries on with the work.
 */
const askMessageKey = (bot: number, messageId: number) => `send:ask-msg:${bot}:${messageId}`;
export const turnMessageKey = (threadId: string) => `group:turn-message:${threadId}`;
export type TurnMessage = {chat: number; topic: number; message: number; sender: number; senderName?: string; text?: string};

export function askButtons(id: string) {
  return {inline_keyboard: [[{text: "Да", callback_data: `oa:y:${id}`}, {text: "Нет", callback_data: `oa:n:${id}`}]]};
}

/** Service numbers never reach the owner: the link between a question and its answer is the button or the reply. */
export function cleanQuestion(text: string) {
  return text.replace(/\s*\(?\s*(ID|айди|номер|идентификатор)\s+(запроса|вопроса|просьбы)\s*:?\s*[\w-]{6,}\s*\)?\.?/giu, "")
    .replace(/\s*Ответьте мне здесь[^\n]*/g, "").trim();
}

/** t.me link to a message of a group or a forum topic (supergroups only). */
export function messageLink(chat: number, topic: number, message: number) {
  const id = String(chat);
  if (!id.startsWith("-100")) return undefined;
  return `https://t.me/c/${id.slice(4)}/${topic > 0 ? topic + "/" : ""}${message}`;
}

const STATUS = {owner: "владелец", approved: "одобренный собеседник", member: "участник группы", agent: "коллега-агент"} as const;

/** The question text the owner gets: place, who and their status, the original request, then the question. */
export function ownerQuestion(args: {store: Store; bot: number; owner: number; place: string; turn?: TurnMessage; body: string}) {
  const {turn} = args;
  const who = turn ? `${turn.senderName ?? turn.sender} — ${STATUS[authorStatus(args.store, args.bot, args.owner, turn.sender)]}` : undefined;
  const link = turn && turn.chat < 0 ? messageLink(turn.chat, turn.topic, turn.message) : undefined;
  const body = cleanQuestion(args.body);
  return [
    `Вопрос из ${args.place}${who ? `. Просит: ${who}` : ""}.`,
    link ? `Исходная просьба: ${link}` : "",
    body,
    "Ответьте кнопкой или ответом на это сообщение.",
  ].filter(Boolean).join("\n");
}

export function rememberAskMessage(store: Store, bot: number, messageId: number, askId: string) {
  store.put(askMessageKey(bot, messageId), askId);
}
export function askOfMessage(store: Store, bot: number, messageId: number | undefined) {
  return messageId === undefined ? undefined : store.get<string>(askMessageKey(bot, messageId));
}

/** The person's own message goes to the owner as it is; if Telegram does not forward it, a marked quote. */
export async function forwardOriginal(tg: (chat: number) => Telegram, owner: number, turn: TurnMessage, store?: Store) {
  // Once per original message: a second question about the same request does not bring the same message again.
  const key = `send:ask-forwarded:${turn.chat}:${turn.message}`;
  if (store?.get(key)) return "already";
  try {
    await tg(owner)("forwardMessage", {chat_id: owner, from_chat_id: turn.chat, message_id: turn.message});
    store?.put(key, Date.now());   // marked only once it went: a failed forward is tried again next time
    return "forwarded";
  } catch {
    if (!turn.text?.trim()) return "none";
    await tg(owner)("sendMessage", {chat_id: owner, text: `Сообщение ${turn.senderName ?? "человека"} (цитатой — переслать нельзя):\n«${turn.text.slice(0, 1500)}»`}).catch(() => {});
    return "quoted";
  }
}

export type DeliverAnswer = (ask: Ask, answer: string, via: "button" | "text") => Promise<boolean>;

/** The owner pressed «Да» or «Нет» under a question. Returns true when the update was this kind of button. */
/** Lines of the owner's chat the conversation did not take part in (a card of another conversation and its answer). */
const chatLinesKey = (owner: number) => `chat:owner-lines:${owner}`;
export function rememberChatLine(store: Store, owner: number, line: string) {
  store.put(chatLinesKey(owner), [...(store.get<{line: string; at: number}[]>(chatLinesKey(owner)) ?? []), {line, at: Date.now()}].slice(-5));
}
/** Taken once, into the next turn of the owner's chat. */
export function takeChatLines(store: Store, owner: number) {
  const lines = (store.get<{line: string; at: number}[]>(chatLinesKey(owner)) ?? []).filter(l => Date.now() - l.at < 86400_000);
  store.del(chatLinesKey(owner));
  return lines.length ? "Раньше в этом чате (без тебя): " + lines.map(l => l.line).join("; ") + "." : "";
}

export async function acceptOwnerAskCallback(d: {store: Store; bot: number; owner: number; tg: Telegram; deliver: DeliverAnswer;
  tgFor?: (chat: number) => Telegram}, update: any) {
  const cq = update?.callback_query;
  if (cq?.data === "oa:done") { await d.tg("answerCallbackQuery", {callback_query_id: cq.id}).catch(() => {}); return true; }
  const m = /^oa:(y|n):([a-f0-9]{8})$/.exec(cq?.data ?? "");
  if (!cq || !m) return false;
  const ask = d.store.get<Ask & {postedChat?: number}>(`send:ask:${d.bot}:${m[2]}`);
  const chat = cq.message?.chat?.id;
  // С83: a question posted into the topic the work came from is answered there, by the owner himself.
  const here = chat === d.owner || (!!ask?.postedChat && chat === ask.postedChat);
  if (cq.from?.id !== d.owner || !here) {
    await d.tg("answerCallbackQuery", {callback_query_id: cq.id}).catch(() => {});
    return true;
  }
  const tgHere = chat === d.owner || !d.tgFor ? d.tg : d.tgFor(chat);
  const answer = m[1] === "y" ? "да" : "нет";
  if (!ask || ask.target !== d.owner) {
    await d.tg("answerCallbackQuery", {callback_query_id: cq.id, text: "Этот вопрос уже закрыт."}).catch(() => {});
    await tgHere("editMessageReplyMarkup", {chat_id: chat, message_id: cq.message.message_id, reply_markup: {inline_keyboard: []}}).catch(() => {});
    return true;
  }
  const ok = await d.deliver(ask, answer, "button").catch(() => false);
  // С137: no silence after the owner's answer — the bridge says at once under the question that it was taken.
  if (ok) await acknowledgeAnswer(d.store, d.bot, ask, answer, cq.message, tgHere);
  // Case 35 (0.9.77): the card and its button answer stay in this chat's own conversation as ordinary lines — the next
  // turn of the owner's chat sees «there was a question …; the owner answered …», nothing is wiped or substituted.
  if (ok && chat === d.owner) rememberChatLine(d.store, d.owner, `в этом чате был вопрос ${ask.question.slice(0, 300)} — владелец ответил кнопкой: «${answer}»`);
  await d.tg("answerCallbackQuery", {callback_query_id: cq.id, text: ok ? `Передал: ${answer}` : "Не удалось передать ответ, попробуйте ещё раз."}).catch(() => {});
  if (ok) await tgHere("editMessageReplyMarkup", {chat_id: chat, message_id: cq.message.message_id,
    reply_markup: {inline_keyboard: [[{text: `Ответ: ${answer}`, callback_data: "oa:done"}]]}}).catch(() => {});
  return true;
}

/** С137: what the agent does with the outcome of a button answer (none for a text answer). */
export function answerOutcomeLine(answer: string, via: "button" | "text") {
  return via !== "button" ? "" : answer === "да"
    ? "Под вопросом у ответившего мост уже написал «Принято, делаю». Когда сделаешь — итог туда же: `bb telegram-projects ask-outcome --done \"что сделано\"`; не вышло — `--failed \"что не вышло, пробую иначе / что нужно от него\"`. Без итога мост сам напишет там «Не вышло: агент не сообщил итог»."
    : answer === "нет" ? "Под вопросом у ответившего мост уже написал «Понял, не делаю». Скажи там, что дальше: `bb telegram-projects ask-outcome --next \"другой путь или сообщу просившему\"`." : "";
}

/** The answer as a turn of the asking conversation: it continues the work and reports where the request was made. */
export function answerTurnText(ask: Ask, answer: string, via: "button" | "text", who = "Владелец") {
  const outcome = answerOutcomeLine(answer, via);
  return [
    `[Мост Telegram] ${who} ответил на твой вопрос ${via === "button" ? "кнопкой в Telegram" : "в своей личке"}: «${answer}».`,
    `Вопрос был: «${ask.question.slice(0, 400)}».`,
    `Это ответ ${who === "Владелец" ? "самого владельца" : "этого человека"}. Продолжи дело по нему; твой ответ уйдёт сюда сам, под исходной просьбой — одним сообщением человеку: что решено и что сделано.`,
    outcome,
  ].filter(Boolean).join("\n");
}

/**
 * 21.12 (a schedule move the owner approved with «Да» was refused): the answer to a question — a button or a reply to
 * the question's card — is the answerer's own word with a verified author, of the same weight as a reply written in
 * the asking chat. The bridge records who answered for the turn it delivers; the turn is recognised by its negative
 * update (the answer queued under the original message) or by a hidden marker in the bridge's own request to BB.
 * The bridge never reads the answer's text: what was asked and what «да» allows stays the agent's judgement.
 */
export type AnswerAuthor = {by: number; ask: string; at: number};
const ANSWER_DAYS = 2;
const answerKey = (thread: string, id: string) => `ask:answer:${thread}:${id}`;
const answerUpdate = (updateId: number) => `update:${updateId}`;
export const answerMarkerText = (id: string) =>
  `[bb-telegram-answer:${id}]\nTransport metadata only; do not quote this marker in the answer.`;
export function recordAnswer(store: Store, thread: string, by: number, ask: string, id: string) {
  const now = Date.now();
  for (const {key, value} of store.list<AnswerAuthor>("ask:answer:"))
    if (!(now - value.at < ANSWER_DAYS * 86400_000)) store.del(key);
  store.put(answerKey(thread, id), {by, ask, at: now} satisfies AnswerAuthor);
}
export function answerOfUpdate(store: Store, thread: string, updateId: number) {
  return updateId < 0 ? fresh(store.get<AnswerAuthor>(answerKey(thread, answerUpdate(updateId)))) : undefined;
}
/** The answer marker of a request the bridge itself made (never an agent's or a person's text). */
export function answerOfRequest(store: Store, thread: string,
  data: {originPluginId?: unknown; input?: readonly {type?: string; text?: string; visibility?: string}[]}) {
  if (data.originPluginId !== "telegram-projects") return undefined;
  const ids = (data.input ?? []).flatMap(block => {
    if (block.type !== "text" || block.visibility !== "agent-only") return [];
    const id = /^\[bb-telegram-answer:([a-f0-9-]{36})\]/.exec(block.text ?? "")?.[1];
    return id && block.text === answerMarkerText(id) ? [id] : [];
  });
  return ids.length === 1 ? fresh(store.get<AnswerAuthor>(answerKey(thread, ids[0]))) : undefined;
}
function fresh(a: AnswerAuthor | undefined) {
  return a && Number.isSafeInteger(a.by) && a.by > 0 && Date.now() - a.at < ANSWER_DAYS * 86400_000 ? a : undefined;
}

/**
 * The answer enters the asking conversation as an ordinary request of its queue, under the original message:
 * the bridge then delivers the agent's reply itself, as for any message there. Returns false when that place is gone.
 */
export function queueAnswerTurn(store: Store, bot: number, owner: number, ask: Ask, text: string, sender: {id: number; name: string}) {
  const key = `group:policy:${ask.origin.chat}:${ask.origin.topic}`;
  const policy = store.get<{threadId?: string; revision?: string; botId?: number}>(key);
  if (!policy?.threadId || policy.botId !== bot || !ask.replyTo) return false;
  const updateId = -Date.now();
  recordAnswer(store, policy.threadId, sender.id, ask.id, answerUpdate(updateId));
  store.put(`group:in:${bot}:${updateId}`, {ownerId: owner, revision: policy.revision, state: "pending", route: {
    kind: "group", chatId: ask.origin.chat, topicId: ask.origin.topic, senderId: sender.id, senderName: sender.name,
    threadId: policy.threadId, messageId: ask.replyTo, updateId, text}});
  return true;
}

/**
 * С137: the owner's button answer to an agent's question gets a line under the question at once — «Принято, делаю» or
 * «Понял, не делаю» — and later, there too, the agent's outcome (`bb telegram-projects ask-outcome`): «Готово: …»,
 * «Не вышло: …» or, after «нет», what comes next. A «да» whose turn ended without an outcome gets the bridge's own line.
 */
export type AnswerCard = {ask: string; chat: number; message: number; topic?: number; answer: "да" | "нет"; thread?: string;
  at: number; outcome?: number};
const CARD_DAYS = 2;
const cardKey = (bot: number, ask: string) => `ask:card:${bot}:${ask}`;
export const ACKNOWLEDGED = {да: "Принято, делаю.", нет: "Понял, не делаю."} as const;
export const OUTCOME = {done: "Готово", failed: "Не вышло", next: "Дальше"} as const;
export const NO_OUTCOME = "Не вышло: агент не сообщил итог. Спросите его там, где просили.";

/** The conversation that asked and gets the answer as a turn. */
export function askingThread(store: Store, ask: Ask) {
  return ask.originThread ?? store.get<{threadId?: string}>(`group:policy:${ask.origin.chat}:${ask.origin.topic}`)?.threadId;
}

async function acknowledgeAnswer(store: Store, bot: number, ask: Ask, answer: string, message: any, tg: Telegram) {
  if (answer !== "да" && answer !== "нет") return;
  const chat = Number(message?.chat?.id), id = Number(message?.message_id);
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(id)) return;
  const topic = message.is_topic_message && Number.isSafeInteger(message.message_thread_id) ? message.message_thread_id as number : undefined;
  const now = Date.now();
  for (const {key, value} of store.list<AnswerCard>(`ask:card:${bot}:`))
    if (!(now - value.at < CARD_DAYS * 86400_000)) store.del(key);
  store.put(cardKey(bot, ask.id), {ask: ask.id, chat, message: id, ...(topic && {topic}), answer, thread: askingThread(store, ask), at: now} satisfies AnswerCard);
  await replyUnder(tg, {chat, message: id, topic}, ACKNOWLEDGED[answer]).catch(() => {});
}

function replyUnder(tg: Telegram, card: {chat: number; message: number; topic?: number}, text: string) {
  return tg("sendMessage", {chat_id: card.chat, ...(card.topic && {message_thread_id: card.topic}),
    reply_parameters: {message_id: card.message, allow_sending_without_reply: true}, text});
}

/** The latest answered question of this conversation still without an outcome. */
export function openCardOfThread(store: Store, bot: number, thread: string) {
  const now = Date.now();
  return store.list<AnswerCard>(`ask:card:${bot}:`).map(r => r.value)
    .filter(c => c.thread === thread && c.outcome === undefined && now - c.at < CARD_DAYS * 86400_000)
    .sort((a, b) => b.at - a.at || b.message - a.message)[0];
}

/** The agent's outcome under the owner's question; the card is closed for further outcomes. */
export async function postOutcome(store: Store, bot: number, tg: (chat: number) => Telegram, card: AnswerCard,
  kind: keyof typeof OUTCOME, text: string) {
  const body = text.trim().replace(/^(готово|не вышло|дальше)\s*[:—-]\s*/iu, "");
  const line = `${OUTCOME[kind]}: ${body}`.slice(0, 1000);
  await replyUnder(tg(card.chat), card, line);
  store.put(cardKey(bot, card.ask), {...card, outcome: Date.now()} satisfies AnswerCard);
  return line;
}

/**
 * A «да» whose conversation has finished its turn after the answer, with nothing in its queue, and no outcome: the
 * bridge says so under the question, once. `idleAfter` tells whether the thread finished a turn after a moment and
 * is idle now.
 */
export async function sweepOutcomes(store: Store, bot: number, tg: (chat: number) => Telegram,
  idleAfter: (thread: string, since: number) => Promise<boolean>, now = Date.now()) {
  for (const {key, value: card} of store.list<AnswerCard>(`ask:card:${bot}:`)) {
    if (!(now - card.at < CARD_DAYS * 86400_000)) { store.del(key); continue; }
    if (card.outcome !== undefined || card.answer !== "да" || !card.thread || now - card.at < 60_000) continue;
    if (!await idleAfter(card.thread, card.at).catch(() => false)) continue;
    store.put(key, {...card, outcome: now} satisfies AnswerCard);
    await replyUnder(tg(card.chat), card, NO_OUTCOME).catch(() => {});
  }
}
