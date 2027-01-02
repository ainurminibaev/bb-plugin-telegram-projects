import {channelScope, messengerName} from "./channels/scope";
import {TelegramFailure, type Store, type Telegram} from "./model";
import {askingNow as askerNow, askingThread, closeAsk, LATE_ANSWER_DAYS, NOTHING_YET, ownerForumPolicy, type Ask, type AskLabels, type ClosedAsk} from "./send-command";
import {accessList, authorStatus} from "./rights";
import {cleanAssistantText, renderTelegramParts} from "./telegram-ux";
import {saidAt} from "./today";
import type {ReplyRoute} from "./reply-routing";

/**
 * A question to the owner from another conversation (С43, С67).
 * The owner sees who asks, where and when (a link to the group message, or the person's message forwarded), and answers
 * with a button or by replying; the answer comes back to the asking conversation as a turn, so the agent there carries
 * on with the work.
 */
const askMessageKey = (bot: number, messageId: number) => `send:ask-msg:${bot}:${messageId}`;
export type TurnMessage = {chat: number; topic: number; message: number; sender: number; senderName?: string; text?: string;
  /** When it was written, in ms. */
  at?: number};

/** С178: the agent names the two buttons by what they do; inside, the answer stays «да» or «нет». */
export function askLabels(yes: string | undefined, no: string | undefined): {labels?: AskLabels} | {error: string} {
  if (yes === undefined && no === undefined) return {};
  const [y, n] = [yes, no].map(label => (label ?? "").replace(/[\s\p{C}]+/gu, " ").trim());
  if (!y || !n) return {error: "button_labels_go_together: назови обе кнопки — --yes \"Выдал, проверь\" --no \"Не давать\""};
  const long = [y, n].find(label => [...label].length > 30);
  if (long) return {error: `button_label_too_long: подпись кнопки — до 30 знаков: «${long.slice(0, 60)}»`};
  if (y.toLowerCase() === n.toLowerCase()) return {error: "button_labels_are_the_same: подписи кнопок должны различаться"};
  return {labels: {yes: y, no: n}};
}
export function askButtons(id: string, labels?: AskLabels) {
  return {inline_keyboard: [[{text: labels?.yes ?? "Да", callback_data: `oa:y:${id}`}, {text: labels?.no ?? "Нет", callback_data: `oa:n:${id}`}]]};
}
/** The words on the button the owner pressed. */
const pressed = (ask: Ask, answer: string) => (answer === "да" ? ask.labels?.yes : answer === "нет" ? ask.labels?.no : undefined) ?? answer;

/** Service numbers never reach the owner: the link between a question and its answer is the button or the reply. */
export function cleanQuestion(text: string) {
  return text.replace(/\s*\(?\s*(ID|айди|номер|идентификатор)\s+(запроса|вопроса|просьбы)\s*:?\s*[\w-]{6,}\s*\)?\.?/giu, "")
    .replace(/\s*Ответьте мне здесь[^\n]*/g, "").trim();
}

/** t.me link to a message of a group or a forum topic (supergroups only). */
export function messageLink(chat: number, topic: number, message: number) {
  const id = String(chat);
  if (channelScope() || !id.startsWith("-100")) return undefined;   // a number of another messenger's chat only looks like one
  return `https://t.me/c/${id.slice(4)}/${topic > 0 ? topic + "/" : ""}${message}`;
}

/**
 * С137: whose request a question is about is named by the agent, never guessed from the last message here: a message
 * number of this chat (its author and link are taken from the bridge's own record) or words, when the request did not
 * come from the chat. Neither changes any rights. Nothing named — the card has no such lines.
 */
export type AskedFor = {turn?: TurnMessage; by?: string};
export function askedFor(named: {request?: string; askedBy?: string}, bot: number, chat: number,
  find: (chat: number, message: number) => {topic: number; authorId: number; author: string; text: string; transcript?: string; date?: string} | undefined): AskedFor | {error: string} {
  if (named.request !== undefined && named.askedBy !== undefined) return {error: "request_or_asked_by: назови что-то одно — номер сообщения или словами, от кого просьба"};
  if (named.askedBy !== undefined) {
    const by = named.askedBy.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "").slice(0, 120);
    return by ? {by} : {error: "asked_by_empty: напиши, от кого просьба, или убери --asked-by"};
  }
  if (named.request === undefined) return {};
  const message = /^\d+$/.test(named.request) ? Number(named.request) : 0;
  const row = message > 0 ? find(chat, message) : undefined;
  if (!row) return {error: "request_message_not_in_this_chat: такого сообщения в этом чате нет; номер — из `bb telegram-projects search-history`, просьба не из чата — --asked-by \"<от кого>\", не знаешь — без обоих"};
  if (row.authorId === bot) return {error: "request_message_is_your_own: это твоё сообщение, назови сообщение того, кто просит"};
  const at = Date.parse(row.date ?? "");
  return {turn: {chat, topic: row.topic, message, sender: row.authorId, ...(at > 0 && {at}), ...(row.author && {senderName: row.author}), text: (row.text || row.transcript || "").slice(0, 1500)}};
}

/** Where the question comes from: a person's own chat with the agent, or a group. */
export type AskPlace = {person: string} | {group: string};
/** A name or a title inside the bridge's line: one line, and nothing in it becomes a link or formatting. */
const plainName = (text: string) => text.replace(/[\s\p{C}]+/gu, " ").replace(/\[/g, "(").replace(/\]/g, ")").replace(/[*`]/g, "").replace(/_{2,}/g, "_").trim().slice(0, 120);
/** People outside choose their names themselves: no quotes to play a place with, and no «вы», which is the owner. */
const personsName = (text: string) => plainName(text).replace(/[«»„“”"]/g, "").trim().slice(0, 60).trim().replace(/^вы$/iu, "«$&»");

/**
 * С178: the bridge's one line about the request: «Кто просит: Анна, в группе «Пилот», сегодня в 22:18». The person, the
 * place and the time are the bridge's own record; the agent's words (`by`) stand apart from the place, which is known.
 */
export function askerLine(args: {store: Store; bot: number; owner: number; place: AskPlace; turn?: TurnMessage; by?: string; now?: number; timeZone?: string}) {
  const {turn, place} = args;
  const from = "group" in place ? `Вопрос из группы «${plainName(place.group)}»` : `Вопрос из лички «${plainName(place.person)}»`;
  if (!turn) return args.by ? `Кто просит: ${plainName(args.by)}. ${from}` : from;
  const status = authorStatus(args.store, args.bot, args.owner, turn.sender);
  const name = status === "owner" ? "вы" : personsName(accessList(args.store, args.bot).find(p => p.id === turn.sender)?.name ?? turn.senderName ?? "") || "участник чата";
  const link = turn.chat < 0 ? messageLink(turn.chat, turn.topic, turn.message) : undefined;
  const title = "group" in place ? `«${plainName(place.group)}»` : "";
  return `Кто просит: ${name}${status === "member" ? " (без доступа к агенту)" : status === "agent" ? " (агент)" : ""}, ` +
    (title ? `в группе ${link ? `[${title}](${link})` : title}` : "в личке со мной") +
    (turn.at ? `, ${saidAt(turn.at, args.now ?? Date.now(), args.timeZone)}` : "");
}
/** The line about the request is the bridge's: a like one in the agent's text, as the owner would see it, could not be told from it. */
export function namesAsker(body: string) {
  const seen = renderTelegramParts(cleanAssistantText(body)).join("\n").replace(/<[^>]+>/g, "").replace(/&(?:lt|gt|amp|quot);/g, " ")
    .replace(/[\r\v\f\u0085\u2028\u2029]/g, "\n").replace(/(?!\n)[\p{C}\p{M}\p{DI}]/gu, "");
  return /^[^\p{L}\p{N}\n]*(?:кто[^\p{L}\p{N}\n]+просит[^\p{L}\p{N}\n]*[:—–-]|вопрос[^\p{L}\p{N}\n]+из[^\p{L}\p{N}\n]+(?:группы|лички)(?!\p{L}))/imu.test(seen);
}
/** A longer first line is no headline: the bridge's line goes before it, so it is always in sight. */
const HEADLINE = 200;
/** How much of a question its trace in the owner's chat keeps: the headline and the bridge's whole line are always in it. */
const TRACE = 600;

/** The question text the owner gets: the agent's headline, the line about the request, then the rest of the agent's text. */
export function ownerQuestion(args: Parameters<typeof askerLine>[0] & {body: string}) {
  const line = askerLine(args), body = cleanQuestion(args.body), end = body.indexOf("\n");
  const first = end < 0 ? body : body.slice(0, end), rest = end < 0 ? "" : body.slice(end).replace(/^\s*\n/, "");
  // A text that begins with a list, a table, a quotation or code has no headline to stand under.
  if (!first || first.length > HEADLINE || /^\s*(?:```|~~~|[|>]|[-*+•]\s|\d+[.)]\s)/.test(first)) return [line, body].filter(Boolean).join("\n\n");
  // «Задача: …» goes on with the same block; anything else is a paragraph of its own.
  const same = /^[*_]{0,2}\p{L}[\p{L} ]{1,30}:[*_]{0,2}[ \t]+\S/u.test(rest);
  return `${first.trimEnd()}\n\n${line}${rest && (same ? "\n" : "\n\n")}${rest}`;
}

export function rememberAskMessage(store: Store, bot: number, messageId: number, askId: string) {
  store.put(askMessageKey(bot, messageId), askId);
}
export function askOfMessage(store: Store, bot: number, messageId: number | undefined) {
  return messageId === undefined ? undefined : store.get<string>(askMessageKey(bot, messageId));
}

type OwnerRelay = {turn: string; message?: number};
type OwnerCard = {owner: number; ask: string; message: number; at: number; acceptedUpdate?: number; tryingUpdate?: number; said?: string;
  /** The conversation that asked. */
  thread?: string;
  /** С168: it took the question back; `shown` — the buttons are gone from the card. */
  withdrawn?: number; shown?: true};
const OWNER_CARD_MS = 7 * 86400_000;
const ownerRelayKey = (bot: number, thread: string) => `ask:owner-relay:${bot}:${thread}`;
const ownerCardKey = (bot: number, chat: number, topic: number, message: number) => `ask:owner-card:${bot}:${chat}:${topic}:${message}`;
export function questionToOwnerForum(store: Store, bot: number, owner: number, chat: number, topic: number) {
  return ownerForumPolicy(store, bot, chat, topic)?.ownerId === owner;
}

/** A confirmed delivery back to the owner via --answer, with provenance from the current guest turn. */
export function rememberOwnerRelay(store: Store, bot: number, thread: string, turn: string, message: number) {
  const key = ownerRelayKey(bot, thread);
  const previous = store.get<OwnerRelay>(key);
  // If two answers went out in one turn, there is no unambiguous message to attach the question to.
  if (previous?.turn === turn && previous.message !== message) store.put(key, {turn});
  else store.put(key, {turn, message} satisfies OwnerRelay);
}

export function ownerRelayForTurn(store: Store, bot: number, thread: string, turn: string | undefined) {
  if (!turn) return undefined;
  const relay = store.get<OwnerRelay>(ownerRelayKey(bot, thread));
  return relay?.turn === turn ? relay.message : undefined;
}

/** Index the actual card and, where applicable, the notice it replies to. Telegram numbers are scoped to a chat. */
export function rememberOwnerCard(store: Store, bot: number, owner: number, card: {chat: number; topic: number; message: number},
  ask: string, relay?: {thread: string; turn: string; message: number}, now = Date.now()) {
  store.atomic(() => {
    for (const {key, value} of store.list<OwnerCard>(`ask:owner-card:${bot}:`))
      if (now - value.at >= OWNER_CARD_MS) store.del(key);
    const asked = store.get<Ask>(`send:ask:${bot}:${ask}`), thread = asked && askerNow(store, asked);
    const ref: OwnerCard = {owner, ask, message: card.message, at: now, ...(thread && {thread})};
    store.put(ownerCardKey(bot, card.chat, card.topic, card.message), ref);
    if (relay && ownerRelayForTurn(store, bot, relay.thread, relay.turn) === relay.message) {
      store.put(ownerCardKey(bot, card.chat, card.topic, relay.message), ref);
      store.put(ownerRelayKey(bot, relay.thread), {turn: relay.turn} satisfies OwnerRelay);
    }
  });
}

/** The card a question to the owner stands on: where, and under which number. */
export function ownerCardOf(store: Store, bot: number, owner: number, ask: string) {
  const prefix = `ask:owner-card:${bot}:`;
  const found = store.list<OwnerCard>(prefix).filter(r => r.value.ask === ask && r.value.owner === owner && r.key.endsWith(":" + r.value.message)).sort((a, b) => b.value.at - a.value.at)[0];
  if (!found) return undefined;
  const [chat, topic] = found.key.slice(prefix.length).split(":").map(Number);
  return {chat, topic, message: found.value.message};
}

const plainWord = (text: string) => text.trim().toLowerCase().replace(/[.!\s]+$/, "");

/** Consume an owner's literal reply before the receiving chat can queue an ordinary turn. */
export async function acceptOwnerAskReply(d: {store: Store; bot: number; owner: number; tgFor: (chat: number) => Telegram;
  deliver: DeliverAnswer}, update: any, now = Date.now()) {
  const m = update?.message, parent = m?.reply_to_message;
  const text = typeof m?.text === "string" ? m.text.trim() : "";
  if (m?.from?.id !== d.owner || m.sender_chat || m.via_bot || m.forward_origin || m.forward_date ||
      m.is_automatic_forward || !text || text.startsWith("/") || parent?.from?.id !== d.bot) return false;
  const chat = m.chat?.id, topic = m.message_thread_id ?? 0;
  if (!Number.isSafeInteger(chat) || parent.chat?.id !== chat || (parent.message_thread_id ?? 0) !== topic ||
      !Number.isSafeInteger(parent.message_id)) return false;
  const key = ownerCardKey(d.bot, chat, topic, parent.message_id);
  const stored = d.store.get<OwnerCard>(key);
  const card = stored?.owner === d.owner && now - stored.at < OWNER_CARD_MS ? stored : undefined;
  if (card?.acceptedUpdate !== undefined && card.acceptedUpdate === update.update_id) return true;
  if (card?.tryingUpdate !== undefined && card.tryingUpdate === update.update_id && !d.store.get<Ask>(`send:ask:${d.bot}:${card.ask}`)) return true;
  // Cards sent to the owner's DM before this index existed can still be answered by their original message.
  const legacy = !stored && chat === d.owner && topic === 0 ? askOfMessage(d.store, d.bot, parent.message_id) : undefined;
  const id = card?.ask ?? legacy;
  if (!id) return false;
  const ask = d.store.get<Ask>(`send:ask:${d.bot}:${id}`);
  if (!card && (!ask || now - ask.at >= OWNER_CARD_MS)) return false;
  // Already answered (by the button or by an earlier reply): the owner's further words are a message of this chat, and
  // go to its conversation as an ordinary turn (closedCardNote tells it that the earlier answer went).
  // Only the same word again («да» after the button «Да») is nothing new: it starts no second turn.
  const tg = d.tgFor(chat);
  if (!ask || ask.target !== d.owner || now - ask.at >= OWNER_CARD_MS) {
    const answered = d.store.get<AnswerCard>(cardKey(d.bot, id))?.answer ?? card?.said;
    // С168: a bare word under a question taken back is an answer to nothing; as an ordinary turn it would read as a permission.
    if (card?.withdrawn && ["да", "нет"].includes(plainWord(text))) {
      d.store.put(key, {...card, acceptedUpdate: update.update_id} satisfies OwnerCard);
      await replyUnder(tg, {chat, topic, message: m.message_id}, "Вопрос отозван, ответ больше не нужен.").catch(() => {});
      return true;
    }
    if (!answered || plainWord(text) !== answered) return false;
    await replyUnder(tg, {chat, topic, message: m.message_id}, `Ответ «${answered}» уже принят.`).catch(() => {});
    return true;
  }
  // Marked before the delivery: the same update repeated after a stop in between is this answer, not a new message.
  d.store.put(key, {owner:d.owner, ask:id, message:parent.message_id, at:now, ...card, tryingUpdate:update.update_id} satisfies OwnerCard);
  const ok = await d.deliver(ask, text, "text").catch(() => false);
  if (ok) {
    d.store.put(key, {owner:d.owner, ask:id, message:parent.message_id, at:now, ...card,
      acceptedUpdate:update.update_id, said:plainWord(text).slice(0, 300)} satisfies OwnerCard);
    if (chat === d.owner) rememberChatLine(d.store, d.owner, `в этом чате был вопрос ${ask.question.slice(0, TRACE)} — владелец ответил: «${text.slice(0, 300)}»`);
    await tg("editMessageReplyMarkup", {chat_id: chat, message_id: card?.message ?? parent.message_id,
      reply_markup: {inline_keyboard: []}}).catch(() => {});
  } else {
    await replyUnder(tg, {chat, topic, message: m.message_id}, "Ответ сохранён в чате. Передать его в исходный разговор пока не удалось. Попробуйте ещё раз.").catch(() => {});
  }
  return true;
}

/** The owner's own turn: the message is a reply under another conversation's question that is already answered. */
export function closedCardNote(store: Store, owner: number, replyTo: number | undefined) {
  if (replyTo === undefined) return "";
  const row = store.list<OwnerCard>("ask:owner-card:").find(r => r.key.endsWith(`:${owner}:0:${replyTo}`) && r.value.owner === owner);
  if (!row) return "";
  const bot = Number(row.key.split(":")[2]);
  if (store.get<Ask>(`send:ask:${bot}:${row.value.ask}`)) return "";
  if (row.value.withdrawn) return "Владелец пишет под вопросом другого разговора, который тот отозвал: ответ там больше не нужен и никуда не передан. " +
    `Согласием на то, о чём был вопрос, это не считай. Если в сообщении есть своя просьба — выполни её один раз${row.value.thread ? `; если слова нужны той работе, передай их дословно в её разговор ${row.value.thread}` : ""}.`;
  const answered = store.get<AnswerCard>(cardKey(bot, row.value.ask));
  // Closed without his answer under it: another conversation gave it (`send --answer`). His words are not an answer given twice.
  const own = answered || row.value.acceptedUpdate !== undefined;
  return (own ? `Владелец пишет под вопросом другого разговора, на который он уже ответил${answered ? `: «${answered.answer}»` : ""}. Тот ответ уже передан`
    : "Владелец пишет под вопросом другого разговора, который уже закрыт без его ответа здесь. То решение уже передано") +
    ": прежнее действие не повторяй. Это новое сообщение — выполни его один раз; если он меняет решение, действует новое слово" +
    (answered?.thread ? `. Если оно о той же работе, сразу передай слова владельца дословно в её разговор ${answered.thread}.` : ".");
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
export const answerIntro = (ask: Ask, answer: string, via: "button" | "text", who: string) => [
  `[Мост ${messengerName()}] ${who} ответил на твой вопрос ${via === "button" ? "кнопкой" : "текстом"} в ${messengerName()}: «${answer}»${via === "button" && ask.labels ? ` — кнопка «${pressed(ask, answer)}»` : ""}.`,
  `Вопрос был: «${ask.question.slice(0, 4000)}».`,
];

/** The owner pressed «Да» or «Нет» under a question. Returns true when the update was this kind of button. */
/** Lines of the owner's chat the conversation did not take part in (a card of another conversation and its answer). */
const chatLinesKey = (owner: number) => `chat:owner-lines:${owner}`;
/** `with` — the message they go with: until it is known whether BB took it, they go with no other. */
const chatLines = (store: Store, owner: number) => store.get<{line: string; at: number; with?: number}[]>(chatLinesKey(owner)) ?? [];
/** The message they went with was taken, or it was not and they go with the next one. */
export function settleChatLines(store: Store, owner: number, updateId: number, taken: boolean) {
  const all = chatLines(store, owner);
  if (!all.some(l => l.with === updateId)) return;
  const left = taken ? all.filter(l => l.with !== updateId) : all.map(l => l.with === updateId ? {line: l.line, at: l.at} : l);
  if (left.length) store.put(chatLinesKey(owner), left); else store.del(chatLinesKey(owner));
}
export function rememberChatLine(store: Store, owner: number, line: string) {
  store.put(chatLinesKey(owner), [...chatLines(store, owner), {line, at: Date.now()}].slice(-5));
}
/** Taken once, into the next turn of the owner's chat. */
export function takeChatLines(store: Store, owner: number, updateId: number) {
  const all = chatLines(store, owner).filter(l => Date.now() - l.at < 86400_000);
  const lines = all.filter(l => l.with === undefined || l.with === updateId);
  if (lines.length) store.put(chatLinesKey(owner), all.map(l => lines.includes(l) ? {...l, with: updateId} : l));
  return lines.length ? "Раньше в этом чате (без тебя): " + lines.map(l => l.line).join("; ") + "." : "";
}

export async function acceptOwnerAskCallback(d: {store: Store; bot: number; owner: number; tg: Telegram; deliver: DeliverAnswer;
  tgFor?: (chat: number) => Telegram}, update: any) {
  const cq = update?.callback_query;
  if (cq?.data === "oa:done") { await d.tg("answerCallbackQuery", {callback_query_id: cq.id}).catch(() => {}); return true; }
  const m = /^oa:(y|n):([a-f0-9]{8})$/.exec(cq?.data ?? "");
  if (!cq || !m) return false;
  const ask = d.store.get<Ask>(`send:ask:${d.bot}:${m[2]}`);
  const chat = cq.message?.chat?.id;
  if (!ask && cq.from?.id === d.owner && cardsOf(d.store, d.bot, m[2]).some(({value}) => value.withdrawn)) {
    await d.tg("answerCallbackQuery", {callback_query_id: cq.id, text: `${NOT_NEEDED}: вопрос отозван.`}).catch(() => {});
    await showWithdrawn(d.store, d.bot, m[2], d.tgFor ?? (() => d.tg));
    return true;
  }
  // С83: a question posted into the topic the work came from is answered there, by the owner himself.
  const here = ask?.postedChat !== undefined
    ? chat === ask.postedChat && (ask.postedTopic === undefined || (cq.message?.message_thread_id ?? 0) === ask.postedTopic)
    : chat === d.owner;
  if (cq.from?.id !== d.owner || !here) {
    await d.tg("answerCallbackQuery", {callback_query_id: cq.id}).catch(() => {});
    return true;
  }
  const tgHere = chat === d.owner || !d.tgFor ? d.tg : d.tgFor(chat);
  const answer = m[1] === "y" ? "да" : "нет";
  if (!ask || ask.target !== d.owner || Date.now() - ask.at >= OWNER_CARD_MS) {
    await d.tg("answerCallbackQuery", {callback_query_id: cq.id, text: "Этот вопрос уже закрыт."}).catch(() => {});
    await tgHere("editMessageReplyMarkup", {chat_id: chat, message_id: cq.message.message_id, reply_markup: {inline_keyboard: []}}).catch(() => {});
    return true;
  }
  const ok = await d.deliver(ask, answer, "button").catch(() => false);
  // С137: no silence after the owner's answer — the bridge says at once under the question that it was taken.
  if (ok) await acknowledgeAnswer(d.store, d.bot, ask, answer, cq.message, tgHere);
  // Case 35 (0.9.77): the card and its button answer stay in this chat's own conversation as ordinary lines — the next
  // turn of the owner's chat sees «there was a question …; the owner answered …», nothing is wiped or substituted.
  if (ok && chat === d.owner) rememberChatLine(d.store, d.owner, `в этом чате был вопрос ${ask.question.slice(0, TRACE)} — владелец ответил кнопкой: «${pressed(ask, answer)}»`);
  await d.tg("answerCallbackQuery", {callback_query_id: cq.id, text: ok ? `Передал: ${pressed(ask, answer)}` : "Не удалось передать ответ, попробуйте ещё раз."}).catch(() => {});
  if (ok) await tgHere("editMessageReplyMarkup", {chat_id: chat, message_id: cq.message.message_id,
    reply_markup: {inline_keyboard: [[{text: `Ответ: ${pressed(ask, answer)}`, callback_data: "oa:done"}]]}}).catch(() => {});
  return true;
}

const NOT_NEEDED = "Ответ больше не нужен";
const cardsOf = (store: Store, bot: number, ask: string) => store.list<OwnerCard>(`ask:owner-card:${bot}:`).filter(({value}) => value.ask === ask);
/** The question's buttons give way to one line that starts nothing. False — Telegram did not take it now; undefined — no record of the card. */
async function showWithdrawn(store: Store, bot: number, ask: string, tgFor: (chat: number) => Telegram) {
  const cards = cardsOf(store, bot, ask);
  let all = cards.length ? true : undefined;
  for (const {key, value} of cards) {
    if (value.shown) continue;
    const [chat, , message] = key.split(":").slice(-3).map(Number);
    // The notice the question replies to points to the same card.
    const done = message !== value.message || await tgFor(chat)("editMessageReplyMarkup", {chat_id: chat, message_id: message,
      reply_markup: {inline_keyboard: [[{text: NOT_NEEDED, callback_data: "oa:done"}]]}}).then(() => true,
      error => error instanceof TelegramFailure && error.code === "telegram_400");   // deleted, or shown already
    if (done) store.put(key, {...store.get<OwnerCard>(key) ?? value, shown: true} satisfies OwnerCard); else all = false;
  }
  return all;
}

/**
 * С168: the conversation takes its own question to the owner back. It is closed before anything is sent, so a button pressed
 * meanwhile starts nothing. A question that has its answer is not taken back: the answer is named instead.
 */
export async function withdrawAsk(d: {store: Store; bot: number; owner: number; tgFor: (chat: number) => Telegram; arriving: (ask: string) => boolean},
  thread: string, id?: string, now = Date.now()): Promise<{ask: string; already?: true; shown: boolean | undefined} | {error: string}> {
  const {store, bot} = d;
  const own = store.list<Ask>(`send:ask:${bot}:`).map(r => r.value).filter(a => a.target === d.owner && askerNow(store, a) === thread);
  if (!id && own.length > 1) return {error: "which_question: открытых вопросов владельцу несколько, назови один через --ask — " +
    own.map(a => `${a.id}: «${a.question.slice(0, 120)}»`).join("; ")};
  const ask = id ? own.find(a => a.id === id) : own[0];
  if (ask) {
    if (d.arriving(ask.id)) return {error: "answer_arriving: владелец уже ответил, ответ сейчас придёт сюда — действуй по нему"};
    store.atomic(() => {
      closeAsk(store, bot, ask.id, true, now);
      for (const {key, value} of cardsOf(store, bot, ask.id)) store.put(key, {...value, thread, withdrawn: now} satisfies OwnerCard);
    });
    if (!own.some(a => a.id !== ask.id && a.origin.chat === ask.origin.chat && a.origin.topic === ask.origin.topic)) store.waiting?.clear(ask.origin.chat, ask.origin.topic);
    return {ask: ask.id, shown: await showWithdrawn(store, bot, ask.id, d.tgFor)};
  }
  if (id && store.get<Ask>(`send:ask:${bot}:${id}`)) return {error: "not_your_question: отозвать можно только вопрос владельцу, который задал этот разговор"};
  const closed = [...store.list<OwnerCard>(`ask:owner-card:${bot}:`), ...store.list<AnswerCard>(`ask:card:${bot}:`)].map(r => r.value as OwnerCard & AnswerCard)
    .filter(c => c.thread === thread && (!id || c.ask === id)).sort((a, b) => b.at - a.at)[0];
  if (!closed) return {error: "no_open_question: у этого разговора нет такого открытого вопроса владельцу"};
  if (cardsOf(store, bot, closed.ask).some(({value}) => value.withdrawn)) return {ask: closed.ask, already: true, shown: await showWithdrawn(store, bot, closed.ask, d.tgFor)};
  const answer = store.get<AnswerCard>(cardKey(bot, closed.ask))?.answer ?? cardsOf(store, bot, closed.ask).find(({value}) => value.said)?.value.said;
  return {error: answer ? `already_answered: владелец уже ответил: «${answer}» — отзывать нечего, действуй по ответу` : "question_closed: вопрос уже закрыт: ответ владельца передан из другого разговора"};
}

/** С137: what the agent does with the outcome of a button answer (none for a text answer). */
export function answerOutcomeLine(answer: string, via: "button" | "text", ask?: string) {
  const which = ask ? ` --ask ${ask}` : "";
  return via !== "button" ? "" : answer === "да"
    ? `Под вопросом у ответившего мост уже написал «Принято, делаю». Когда сделаешь — итог туда же: \`bb telegram-projects ask-outcome --done "что сделано"${which}\`; не вышло — \`--failed "что не вышло, пробую иначе / что нужно от него"\`; дальше дело за другим человеком — \`--waiting "ответа Петра"\`, а итог потом. Без итога мост сам напишет там «Не вышло: агент не сообщил итог».`
    : answer === "нет" ? `Под вопросом у ответившего мост уже написал «Понял, не делаю». Скажи там, что дальше: \`bb telegram-projects ask-outcome --next "другой путь или сообщу просившему"${which}\`.` : "";
}

/** For a turn of the owner's thread that has no way out to a chat. */
const STAYS = "Обычный итог этого хода в чат не уйдёт";
const FINAL_STAYS = STAYS + ": что нужно владельцу, отправь командой (bb telegram-projects send --person owner --text …).";

/**
 * The answer as a turn of the very thread that asked. Another person's words may come into the owner's thread this way (a
 * schedule's run asked them): they are named as that person's, never as the owner's permission.
 */
export function threadAnswerText(ask: Ask, answer: string, via: "button" | "text", who: string | undefined, byOwner: boolean, where = "", goes = false) {
  const outcome = answerOutcomeLine(answer, via, ask.id);
  return [
    ...answerIntro(ask, answer, via, who ?? (byOwner ? "Владелец" : "Собеседник")),
    // The way out is named once: the topic the answer came from, or the command under a pressed button, or the owner's chat.
    byOwner ? "Это ответ самого владельца. Продолжи дело по нему. " +
        (where ? STAYS + "." : outcome ? STAYS + ": что нужно владельцу, отправь командой ниже." : FINAL_STAYS)
      : ask.tellOwner ? "Это слова этого человека, а не владельца: разрешением владельца они не считаются, и в группы по ним писать нельзя — для этого нужно слово владельца. " +
        "Владелец этого ответа ещё не видел: напиши ему одним сообщением, что ответил человек и что ты делаешь дальше, и продолжи дело. Отдельно ответ не пересылай. " +
        (goes ? "Обычный итог этого хода уйдёт владельцу сам, туда, где он просил: командой его не повторяй." : FINAL_STAYS)
      : "Это слова этого человека, а не владельца: разрешением владельца они не считаются, и в группы по ним писать нельзя — для этого нужно слово владельца. Продолжи дело по ним. Сам ответ в личке владельца не показан; "+
        "пиши туда, только если владельцу нужно что-то решить или узнать, иначе заверши ход ровно NO_REPLY. " + FINAL_STAYS,
    where, outcome,
  ].filter(Boolean).join("\n");
}

/** No answer by the term: said once to the conversation that asked. The bridge's words, not the person's. */
export function lateAskText(ask: Ask, who: string, toOwner: boolean) {
  if (ask.nothing) return `[мост] Срок вопроса прошёл; об этом сообщается один раз. Спрашивали: ${who}. Вопрос: «${ask.question.slice(0, 600)}». ` +
    `Напиши ровно «${NOTHING_YET}» — не «ответа нет» и не «ответ получен» — и что сделаешь дальше. Не переспрашивай. ` +
    (toOwner ? "Владельцу — одна строка, если для него это что-то меняет; иначе заверши ход ровно NO_REPLY. " + FINAL_STAYS : "Тому, кто просил, — явной отправкой (bb telegram-projects send …), если для него это что-то меняет; иначе NO_REPLY.");
  return `[мост] ${ask.outsider ? "Человек ответил, но доступа к агенту у него нет, и ответ не передан" : "Ответа пока нет"}. Спрашивали: ${who}. Вопрос: «${ask.question.slice(0, 600)}». Срок, до которого ждали, прошёл; об этом сообщается один раз. Прежде чем писать, посмотри \`bb telegram-projects ask-outcome --status --ask ${ask.id}\`: там видно и реакцию на вопрос.\n` +
    `Реши по делу, что дальше: подождать, один раз напомнить или обойтись без ответа. Ответит в ближайшие ${LATE_ANSWER_DAYS} дня — его слова всё равно придут сюда, второй раз не спрашивай с тем же текстом. ` +
    (toOwner ? "Владельцу — одна строка, если для него это что-то меняет; иначе заверши ход ровно NO_REPLY. " + FINAL_STAYS
      : "Напиши тому, кто просил, одной строкой явной отправкой (bb telegram-projects send …), если для него это что-то меняет; иначе NO_REPLY.");
}

/** The answer as a turn of the asking conversation: it continues the work and reports where the request was made. */
export function answerTurnText(ask: Ask, answer: string, via: "button" | "text", who = "Владелец") {
  const outcome = answerOutcomeLine(answer, via, ask.id);
  return [
    ...answerIntro(ask, answer, via, who),
    `Это ответ ${who === "Владелец" ? "самого владельца" : "этого человека"}. Продолжи дело по нему; твой ответ уйдёт сюда сам${ask.replyTo ? ", под исходной просьбой" : ""} — одним сообщением человеку: что решено и что сделано.`,
    outcome,
    who === "Владелец" && ask.origin.chat > 0 && ask.origin.chat !== ask.target && via === "button"
      ? "Если мост отклонит действие из этой переписки, объясни причину под вопросом и попроси отдельное поручение прямо в чате с карточкой. Владелец уже ответил тебе из своей лички."
      : "",
  ].filter(Boolean).join("\n");
}

/**
 * 21.12 (a schedule move the owner approved with «Да» was refused): the answer to a question — a button or a reply to
 * the question's card — is the answerer's own word with a verified author, of the same weight as a reply written in
 * the asking chat. The bridge records who answered for the turn it delivers; the turn is recognised by its negative
 * update (the answer queued under the original message) or by a hidden marker in the bridge's own request to BB.
 * The bridge never reads the answer's text: what was asked and what «да» allows stays the agent's judgement.
 */
export type AnswerAuthor = {by: number; ask: string; at: number;
  /** `by` is a group, the place the question went to. These are the people whose words our own conversation there passed on, told by the bridge itself; none — not known. */
  authors?: number[];
  /** The owner's request the question was asked in: where the final of this answer's turn goes. The rights of the turn do not come from it. */
  goes?: Extract<ReplyRoute, {kind: "telegram"}>};
const ANSWER_DAYS = 2;
const answerKey = (thread: string, id: string) => `ask:answer:${thread}:${id}`;
const answerUpdate = (updateId: number) => `update:${updateId}`;
export const answerMarkerText = (id: string) =>
  `[bb-telegram-answer:${id}]\nTransport metadata only; do not quote this marker in the answer.`;
export function recordAnswer(store: Store, thread: string, by: number, ask: string, id: string, authors: readonly number[] = [],
  goes?: AnswerAuthor["goes"]) {
  const now = Date.now();
  for (const {key, value} of store.list<AnswerAuthor>("ask:answer:"))
    if (!(now - value.at < ANSWER_DAYS * 86400_000)) store.del(key);
  store.put(answerKey(thread, id), {by, ask, at: now, ...(by < 0 && authors.length && {authors: [...authors]}), ...(goes && {goes})} satisfies AnswerAuthor);
}
/** The record of the answer a turn was begun with, whoever gave it; undefined — the turn was begun otherwise. */
export function answerRecord(store: Store, thread: string, from: {update?: number; request?: AnswerRequest}): AnswerAuthor | undefined {
  const id = from.update !== undefined ? from.update < 0 ? answerUpdate(from.update) : undefined : from.request && markedAnswer(from.request);
  const kept = id ? store.get<AnswerAuthor>(answerKey(thread, id)) : undefined;
  return kept && Date.now() - kept.at < ANSWER_DAYS * 86400_000 ? kept : undefined;
}
/** Another thread goes on with this one's conversation: whose word an answer carries is known there too. */
export function moveAnswers(store: Store, previous: string, current: string) {
  const prefix = answerKey(previous, "");
  for (const {key, value} of store.list<AnswerAuthor>(prefix)) store.put(answerKey(current, key.slice(prefix.length)), value);
}
export function answerOfUpdate(store: Store, thread: string, updateId: number) {
  return updateId < 0 ? fresh(store.get<AnswerAuthor>(answerKey(thread, answerUpdate(updateId)))) : undefined;
}
/** The answer marker of a request the bridge itself made (never an agent's or a person's text). */
export function answerOfRequest(store: Store, thread: string, data: AnswerRequest) {
  const id = markedAnswer(data);
  return id ? fresh(store.get<AnswerAuthor>(answerKey(thread, id))) : undefined;
}
type AnswerRequest = {originPluginId?: unknown; input?: readonly {type?: string; text?: string; visibility?: string}[]};
/**
 * An answer to a question asked in another group: those who gave it. Only their access to the working tools is judged by this, in
 * the chat the work goes on in; for everything else such a turn stays without one verified author and never carries the owner's
 * own «да». Undefined — not such an answer, or its authors are not known.
 */
export function groupAnswerAuthors(store: Store, thread: string, from: {update?: number; request?: AnswerRequest}) {
  const id = from.update !== undefined ? from.update < 0 ? answerUpdate(from.update) : undefined : from.request && markedAnswer(from.request);
  const kept = id ? store.get<AnswerAuthor>(answerKey(thread, id)) : undefined;
  return kept && kept.by < 0 && Date.now() - kept.at < ANSWER_DAYS * 86400_000 && kept.authors?.length &&
    kept.authors.every(one => Number.isSafeInteger(one) && one > 0) ? kept.authors : undefined;
}
function markedAnswer(data: AnswerRequest) {
  if (data.originPluginId !== "telegram-projects") return undefined;
  const ids = (data.input ?? []).flatMap(block => {
    if (block.type !== "text" || block.visibility !== "agent-only") return [];
    const id = /^\[bb-telegram-answer:([a-f0-9-]{36})\]/.exec(block.text ?? "")?.[1];
    return id && block.text === answerMarkerText(id) ? [id] : [];
  });
  return ids.length === 1 ? ids[0] : undefined;
}
function fresh(a: AnswerAuthor | undefined) {
  return a && Number.isSafeInteger(a.by) && a.by > 0 && Date.now() - a.at < ANSWER_DAYS * 86400_000 ? a : undefined;
}

/**
 * The answer enters the asking conversation as an ordinary request of its queue, under the original message:
 * the bridge then delivers the agent's reply itself, as for any message there. Returns false when that place is gone.
 */
export function queueAnswerTurn(store: Store, bot: number, owner: number, ask: Ask, text: string, sender: {id: number; name: string},
  authors?: readonly number[]) {
  const key = `group:policy:${ask.origin.chat}:${ask.origin.topic}`;
  const policy = store.get<{threadId?: string; revision?: string; botId?: number}>(key);
  if (!policy?.threadId || policy.botId !== bot) return false;
  const updateId = -Date.now();
  recordAnswer(store, policy.threadId, sender.id, ask.id, answerUpdate(updateId), authors);
  store.put(`group:in:${bot}:${updateId}`, {ownerId: owner, revision: policy.revision, state: "pending", route: {
    kind: "group", chatId: ask.origin.chat, topicId: ask.origin.topic, senderId: sender.id, senderName: sender.name,
    threadId: policy.threadId, messageId: ask.replyTo ?? 0, updateId, text}});   // 0: no request was named, a plain message (С137)
  return true;
}

/**
 * An answer to a question of Codex that the agent did not get goes on with the request the question was asked for: the turn
 * has the rights of everyone who was in that one (`of` — its first request, `by` — who made it), not of whoever answered.
 * `kept`, the row of the answer looked after, goes in the same write: a break between the two never gives the answer twice.
 */
export function queueLostAnswer(store: Store, bot: number, owner: number, at: {threadId: string; chat: number; topic: number; message?: number}, text: string,
  task: {of: string; by: number}, kept: string) {
  const policy = store.get<{threadId?: string; revision?: string; botId?: number}>(`group:policy:${at.chat}:${at.topic}`);
  if (policy?.threadId !== at.threadId || policy.botId !== bot) return false;
  const updateId = -Date.now();
  store.atomic(() => {
    store.put(`group:in:${bot}:${updateId}`, {ownerId: owner, revision: policy.revision, state: "pending", goesOn: task.of, route: {
      kind: "group", chatId: at.chat, topicId: at.topic, senderId: task.by, threadId: at.threadId, messageId: at.message ?? 0, updateId, text}});
    store.del(kept);
  });
  return true;
}

/**
 * С137: the owner's button answer to an agent's question gets a line under the question at once — «Принято, делаю» or
 * «Понял, не делаю» — and later, there too, the agent's outcome (`bb telegram-projects ask-outcome`): «Готово: …»,
 * «Не вышло: …» or, after «нет», what comes next. A «да» whose turn ended without an outcome gets the bridge's own line.
 */
export type AnswerCard = {ask: string; chat: number; message: number; topic?: number; answer: "да" | "нет"; thread?: string;
  at: number; outcome?: number;
  /** The work waits for a person or an event: said once under the question; the card stays open for the outcome. */
  waiting?: {who: string; at: number; message?: number; unsent?: true}};
const CARD_DAYS = 2, WAITING_DAYS = 14;
const cardAlive = (card: AnswerCard, now: number) =>
  now - (card.waiting?.at ?? card.at) < (card.waiting && card.outcome === undefined ? WAITING_DAYS : CARD_DAYS) * 86400_000;
const cardKey = (bot: number, ask: string) => `ask:card:${bot}:${ask}`;
export const ACKNOWLEDGED = {да: "Принято, делаю.", нет: "Понял, не делаю."} as const;
export const OUTCOME = {done: "Готово", failed: "Не вышло", next: "Дальше"} as const;
export const NO_OUTCOME = "Не вышло: агент не сообщил итог. Спросите его там, где просили.";
export const WAITED_OUT = "Прошло две недели, итога нет. Спросите агента там, где просили.";

/**
 * The owner's chat or topic got another thread: the questions asked there until then are that conversation's still, and the new
 * thread may take them back. Where the answer goes does not change. For the owner's own places only: elsewhere the thread
 * may have asked while it led his chat, and other people read its place now.
 */
export function moveAsks(store: Store, previous: string, current: string, since: number) {
  for (const {key, value} of store.list<Ask>("send:ask:"))
    if (value.originThread && (value.asker ?? value.originThread) === previous && value.at <= since) store.put(key, {...value, asker: current} satisfies Ask);
  for (const {key, value} of store.list<ClosedAsk>("ask:closed:"))
    if (value.ask.originThread && (value.ask.asker ?? value.ask.originThread) === previous && value.ask.at <= since)
      store.put(key, {...value, ask: {...value.ask, asker: current}} satisfies ClosedAsk);
  for (const {key, value} of store.list<OwnerCard>("ask:owner-card:"))
    if (value.thread === previous && value.at <= since) store.put(key, {...value, thread: current} satisfies OwnerCard);
}
async function acknowledgeAnswer(store: Store, bot: number, ask: Ask, answer: string, message: any, tg: Telegram) {
  if (answer !== "да" && answer !== "нет") return;
  const chat = Number(message?.chat?.id), id = Number(message?.message_id);
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(id)) return;
  const topic = message.is_topic_message && Number.isSafeInteger(message.message_thread_id) ? message.message_thread_id as number : undefined;
  const now = Date.now();
  for (const {key, value} of store.list<AnswerCard>(`ask:card:${bot}:`))
    if (!cardAlive(value, now) && !(value.waiting && value.outcome === undefined)) store.del(key);   // a waited-out one is told by the sweep
  store.put(cardKey(bot, ask.id), {ask: ask.id, chat, message: id, ...(topic && {topic}), answer, thread: askingThread(store, ask), at: now} satisfies AnswerCard);
  await replyUnder(tg, {chat, message: id, topic}, ACKNOWLEDGED[answer]).catch(() => {});
}

function replyUnder(tg: Telegram, card: {chat: number; message: number; topic?: number}, text: string) {
  return tg("sendMessage", {chat_id: card.chat, ...(card.topic && {message_thread_id: card.topic}),
    reply_parameters: {message_id: card.message, allow_sending_without_reply: true}, text});
}

export type OutcomeKind = keyof typeof OUTCOME | "waiting";
export const OUTCOME_USAGE = "usage: bb telegram-projects ask-outcome (--done TEXT | --failed TEXT | --next TEXT | --waiting WHOM | --withdraw | --status) [--ask ID]";
/** `ask-outcome --withdraw [--ask ID]`, `--status [--ask ID]`; undefined — not these words. */
export function parseWithdraw(words: string[], key = "--withdraw"): {ask?: string} | undefined {
  const [first, flag, id, more] = words.flatMap(word => word.startsWith("--ask=") ? ["--ask", word.slice(6)] : [word]);
  return first !== key || more !== undefined ? undefined : flag === undefined ? {} : flag === "--ask" && id && !id.startsWith("--") ? {ask: id} : undefined;
}
/** The words of `ask-outcome`: one outcome with its text and the question's id; anything else is not guessed at. */
export function parseOutcome(words: string[]): {kind: OutcomeKind; text: string; ask?: string} | undefined {
  const kinds: Record<string, OutcomeKind> = {"--done": "done", "--failed": "failed", "--next": "next", "--waiting": "waiting"};
  let kind: OutcomeKind | undefined, ask: string | undefined;
  const text: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--ask" || word.startsWith("--ask=")) {
      const id = word === "--ask" ? words[++i] : word.slice(6);
      if (ask || !id || id.startsWith("--")) return undefined;
      ask = id;
    } else if (Object.hasOwn(kinds, word)) {
      if (kind) return undefined;
      kind = kinds[word];
    } else if (!kind) return undefined;
    else text.push(word);
  }
  const said = text.join(" ").trim();
  return kind && said ? {kind, text: said, ...(ask && {ask})} : undefined;
}

/**
 * The answered question of this conversation an outcome belongs to: the named one, else the latest without an outcome —
 * first the ones whose answer suits the outcome («нет» for «дальше», «да» for the rest), then those not waiting.
 */
export function openCardOfThread(store: Store, bot: number, thread: string, ask?: string, kind?: OutcomeKind) {
  const now = Date.now(), suits = (c: AnswerCard) => !kind || c.answer === (kind === "next" ? "нет" : "да");
  return store.list<AnswerCard>(`ask:card:${bot}:`).map(r => r.value)
    .filter(c => c.thread === thread && c.outcome === undefined && cardAlive(c, now) && (!ask || c.ask === ask))
    .sort((a, b) => Number(suits(b)) - Number(suits(a)) || Number(Boolean(a.waiting)) - Number(Boolean(b.waiting))
      || b.at - a.at || b.message - a.message)[0];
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
 * «Жду …» under the question: one line; waiting for someone else changes that line, waiting for the same one does
 * nothing. The waiting is written down before the line is sent: whatever becomes of the line, the bridge must not say
 * «Не вышло» about work that waits. A line certainly not posted is posted by the same command again; an unknown one is not.
 */
export async function postWaiting(store: Store, bot: number, tg: (chat: number) => Telegram, card: AnswerCard, text: string) {
  const who = waitedFor(text), line = `Жду ${who}.`, before = card.waiting, key = cardKey(bot, card.ask);
  if (before?.who === who && !before.unsent) return {line, posted: false};
  const waiting: NonNullable<AnswerCard["waiting"]> = {who, at: Date.now(), ...(before?.message && {message: before.message})};
  // Only the waiting is ours to write: meanwhile the card may have moved to another thread or got its outcome.
  const keep = () => store.put(key, {...(store.get<AnswerCard>(key) ?? card), waiting: {...waiting}} satisfies AnswerCard);
  const notPosted = (error: unknown) => error instanceof TelegramFailure && (error.notSent || !error.ambiguous);
  keep();
  try {
    if (waiting.message) try {
      await tg(card.chat)("editMessageText", {chat_id: card.chat, message_id: waiting.message, text: line});
      return {line, posted: true};
    } catch (error) {
      // The former line was deleted or cannot be edited any more: a new one instead of it.
      if (!(error instanceof TelegramFailure && error.code === "telegram_400")) throw error;
      delete waiting.message;
      keep();
    }
    const sent = await replyUnder(tg(card.chat), card, line) as {message_id?: number} | undefined;
    if (Number.isSafeInteger(sent?.message_id)) { waiting.message = sent!.message_id; keep(); }
    return {line, posted: true};
  } catch (error) {
    // Changing a line may be repeated without harm; a second new line may not.
    if (waiting.message || notPosted(error)) { waiting.unsent = true; keep(); }
    throw error;
  }
}
/** Whom the work waits for, without the agent's own «жду» and the final full stop. */
export const waitedFor = (text: string) => text.trim().replace(/^жду(?=[\s:—-]|$)[\s:—-]*/iu, "").replace(/[.\s]+$/u, "").slice(0, 300);

/**
 * The conversation is led by another thread since `since`: whoever the work waits for answers there, so the outcome comes
 * from that thread. Work still going on stays with the thread that does it; a later card of a thread that has since
 * taken another conversation is not of this one.
 */
export function moveAnswerCards(store: Store, previous: string, current: string, since: number) {
  for (const {key, value} of store.list<AnswerCard>("ask:card:"))
    if (value.thread === previous && value.waiting && value.outcome === undefined && value.at <= since) store.put(key, {...value, thread: current} satisfies AnswerCard);
}

/**
 * A «да» whose conversation has finished its turn after the answer, with nothing in its queue, and no outcome: the
 * bridge says so under the question, once. `idleAfter` tells whether the thread finished a turn after a moment and
 * is idle now.
 */
export async function sweepOutcomes(store: Store, bot: number, tg: (chat: number) => Telegram,
  idleAfter: (thread: string, since: number) => Promise<boolean>, now = Date.now()) {
  for (const {key, value: card} of store.list<AnswerCard>(`ask:card:${bot}:`)) {
    if (!cardAlive(card, now)) {
      store.del(key);
      if (card.waiting && card.outcome === undefined) await replyUnder(tg(card.chat), card, WAITED_OUT).catch(() => {});
      continue;
    }
    if (card.waiting || card.outcome !== undefined || card.answer !== "да" || !card.thread || now - card.at < 60_000) continue;
    if (!await idleAfter(card.thread, card.at).catch(() => false)) continue;
    store.put(key, {...card, outcome: now} satisfies AnswerCard);
    await replyUnder(tg(card.chat), card, NO_OUTCOME).catch(() => {});
  }
}
