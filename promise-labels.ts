import {rememberOwnSend, saidInShort} from "./own-send";
import { randomUUID } from "node:crypto";
import type { Store } from "./model";
import { splitBusyAnswers, type BusyAnswer } from "./reply-routing";

export const PROMISE_LABEL_TTL_MS = 24 * 3600_000;
export const MAX_RECENT_LABELS = 5;
export const PROMISE_NOTE_MARKER = "[bb-telegram-promise-note]";

export type PromiseLabel = {
  label: string;
  threadId: string;
  chatId: number;
  topicId: number;
  messageId: number;
  updateId: number;
  botId: number;
  ownerId: number;
  revision?: string;
  senderName?: string;
  excerpt: string;
  afterSeq: number;
  createdAt: number;
  expiresAt: number;
  lastDeliveredWords?: string;
  lastDeliveredAt?: number;
  kind: "owner" | "group";
};

export type PromiseWatch = {
  threadId: string;
  chatId: number;
  topicId: number;
  botId: number;
  ownerId: number;
  cursor: number;
  at: number;
};

export const promiseLabelKey = (threadId: string, label: string) => `promise:label:${threadId}:${label}`;
export const promiseLabelPrefix = (threadId: string) => `promise:label:${threadId}:`;
export const promiseWatchKey = (botId: number, threadId: string) => `promise:watch:${botId}:${threadId}`;

export function normalizePromiseWords(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Every promised answer in one agent message: blocks may share the message with other text (see splitBusyAnswers). */
export function extractPromiseAnswers(text: string): BusyAnswer[] {
  return splitBusyAnswers(text).answers;
}

/** The answer of a message that is one block and nothing else. */
export function extractPromiseAnswer(text: string): BusyAnswer | undefined {
  const {answers, rest} = splitBusyAnswers(text);
  return answers.length === 1 && !rest ? answers[0] : undefined;
}

function cleanExcerpt(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function pruneExpiredPromiseLabels(store: Store, threadId: string, now = Date.now()) {
  for (const { key, value } of store.list<PromiseLabel>(promiseLabelPrefix(threadId))) {
    if (!value || value.expiresAt <= now) store.del(key);
  }
}

export function recordPromiseLabel(
  store: Store,
  input: Omit<PromiseLabel, "label" | "createdAt" | "expiresAt" | "excerpt"> & {
    label?: string;
    excerpt: string;
    now?: number;
  },
): string {
  const now = input.now ?? Date.now();
  pruneExpiredPromiseLabels(store, input.threadId, now);
  let label = input.label;
  if (!label) {
    const uuid = randomUUID();
    const short = uuid.slice(0, 8);
    label = store.get(promiseLabelKey(input.threadId, short)) ? uuid : short;
  }
  const entry: PromiseLabel = {
    label,
    threadId: input.threadId,
    chatId: input.chatId,
    topicId: input.topicId,
    messageId: input.messageId,
    updateId: input.updateId,
    botId: input.botId,
    ownerId: input.ownerId,
    ...(input.revision !== undefined && { revision: input.revision }),
    ...(input.senderName && { senderName: input.senderName.replace(/\s+/g, " ").trim().slice(0, 40) }),
    excerpt: cleanExcerpt(input.excerpt),
    afterSeq: input.afterSeq,
    createdAt: now,
    expiresAt: now + PROMISE_LABEL_TTL_MS,
    kind: input.kind,
  };
  store.put(promiseLabelKey(input.threadId, label), entry);
  return label;
}

export function recentPromiseLabels(store: Store, threadId: string, now = Date.now()): PromiseLabel[] {
  const active: PromiseLabel[] = [];
  for (const { key, value } of store.list<PromiseLabel>(promiseLabelPrefix(threadId))) {
    if (!value || value.expiresAt <= now) {
      store.del(key);
      continue;
    }
    active.push(value);
  }
  return active.sort((a, b) => b.createdAt - a.createdAt || b.messageId - a.messageId).slice(0, MAX_RECENT_LABELS);
}

export function resolvePromiseLabel(
  store: Store,
  threadId: string,
  label: string,
  expected: { chatId: number; topicId: number; botId: number; ownerId: number; kind: "owner" | "group" },
  now = Date.now(),
): PromiseLabel | undefined {
  const key = promiseLabelKey(threadId, label);
  const entry = store.get<PromiseLabel>(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    store.del(key);
    return undefined;
  }
  if (
    entry.threadId !== threadId ||
    entry.chatId !== expected.chatId ||
    entry.topicId !== expected.topicId ||
    entry.botId !== expected.botId ||
    entry.ownerId !== expected.ownerId ||
    entry.kind !== expected.kind
  ) {
    return undefined;
  }
  return entry;
}

export function markPromiseDelivered(store: Store, threadId: string, label: string, body: string) {
  const key = promiseLabelKey(threadId, label);
  const entry = store.get<PromiseLabel>(key);
  if (!entry) return;
  store.put(key, { ...entry, lastDeliveredWords: normalizePromiseWords(body), lastDeliveredAt: Date.now() });
  if (entry.chatId > 0) rememberOwnSend(store, threadId, {chat: entry.chatId, topic: entry.topicId}, body, Date.now(), {other: true});
}

/** The words delivered since then as a promised answer to this message, if any. */
export function promisedWords(store: Store, threadId: string, message: { chatId: number; messageId?: number }, since: number | undefined) {
  return store.list<PromiseLabel>(promiseLabelPrefix(threadId)).map(r => r.value)
    .find(l => l?.lastDeliveredWords && since !== undefined && (l.lastDeliveredAt ?? 0) >= since && l.chatId === message.chatId && l.messageId === message.messageId)?.lastDeliveredWords;
}

type Notice = "ended" | "attention" | "about";
const ENDS = ["child-completed", "child-failed", "child-interrupted", "child-outcome-batch"];
/** How a turn begun by this word of BB about a subthread is named; a kind not known yet is named too, never passed over. */
export const noticeGoes = (kind: string | undefined): Notice | undefined =>
  !kind ? undefined : ENDS.includes(kind) ? "ended" : kind === "child-needs-attention" ? "attention" : "about";
/**
 * Where the last message of the turn goes: "chat" — to the person's message, "child" — to the chat, the thread's own
 * subthread began the turn (С142), "kept" — its own subthread began it, but the answer stays in BB, "nowhere" — stays in
 * BB, "ended", "attention", "about" — BB's word about its own subthread began it in the owner's chat, and the answer stays
 * in BB, "…-chat" — the same, and the answer goes to the chat, to the task the subthread was given in, "wrote" — its own subthread wrote into a turn that has no address in the chat, "unsure" — BB did not say who began it.
 */
export type TurnGoes = "chat" | "child" | "kept" | "wrote" | "nowhere" | Notice | `${Notice}-chat` | "unsure";
/** Said in every such turn, recent messages or not: the standing rule alone would let the agent believe something else. */
export const mustHear = (goes: TurnGoes | undefined): goes is "child" | "kept" | "wrote" | Notice | `${Notice}-chat` | "unsure" =>
  goes !== undefined && goes !== "chat" && goes !== "nowhere";
const UNSENT = "Обычный итог этого хода в чат не уйдёт. Что нужно человеку и ещё не сказано — отправь командой{block}; нечего — ответь NO_REPLY. ";
const SENT = "Последнее сообщение этого хода уйдёт в чат — ответом на поручение, ради которого подтред запущен. Весь результат уже отправлен в этом ходе командой, " +
  "в том числе закрытием дела, или человеку сказать нечего — закончи ход ровно NO_REPLY. Не отправлен — напиши его последним сообщением целиком: " +
  "короткая запись полного ответа не заменяет. ";
const GOES: Record<TurnGoes, string> = {
  chat: "Обычный итог этого хода, как всегда, уйдёт в чат ответом на последнее сообщение, без метки. " +
    "Метки ниже — для ответа на другое недавнее обращение. ",
  child: "Этот ход начал твой подтред: последнее сообщение хода уйдёт в чат людям. Промежуточное, что людям не нужно, — ответь ровно NO_REPLY. " +
    "Когда подтред завершится, уже сказанное не повторяй. ",
  kept: "Этот ход начал твой подтред, но его итог в чат не уйдёт. Нужно людям — отправь командой. ",
  wrote: "Твой подтред написал. " + UNSENT,
  ended: "Твой подтред завершился. " + UNSENT,
  attention: "Твой подтред ждёт внимания. Обычный итог этого хода в чат не уйдёт. Сначала разберись, что ему нужно. " +
    "Его вопрос человеку и запрос разрешения мост показывает в чате сам, только если ты передал поручение командой моста: тогда второй раз " +
    "не спрашивай. Запустил его обычной командой BB или не помнишь как — в чате их не видно: чего не решаешь сам, спроси у человека " +
    "командой{block} и передай ответ подтреду. {form}Разрешение на действие сам не давай, его даёт человек. Нужно от человека другое — тоже спроси. " +
    "NO_REPLY — только если людям сказать нечего. ",
  about: "Пришло сообщение BB о твоём подтреде. " + UNSENT,
  "ended-chat": "Твой подтред завершился. " + SENT,
  "attention-chat": "Твой подтред ждёт внимания. Сначала разберись, что ему нужно. Последнее сообщение этого хода уйдёт в чат — ответом на поручение, ради которого " +
    "подтред запущен: чего не решаешь сам, спроси в нём у человека и передай ответ подтреду. {form}Разрешение на действие сам не давай, его даёт человек. " +
    "Уже спросил командой или людям сказать нечего — закончи ход ровно NO_REPLY. ",
  "about-chat": "Пришло сообщение BB о твоём подтреде. " + SENT,
  nowhere: "Этот ход начат не из Telegram, поэтому его обычный итог в чат не уйдёт. Нужно людям — отправь командой. ",
  unsure: "Кто начал этот ход, мост не узнал: уйдёт ли его итог в чат, неизвестно. Нужно людям — проверь чат и, если итога там нет, отправь командой. ",
};
/** A subthread's open question: what its agent asks and the numbers BB knows it by. */
export type ChildQuestion = {threadId: string; interactionId: string; questions: readonly {title: string; options: readonly string[] | null}[]};
/** Asked once about the last message of a turn (or of a schedule's run) that had already written to the chat by command: a plain answer to it goes there. */
export const unsentNote = (text: string, of = "после завершения подтреда") => `Твоё последнее сообщение ${of} в чат не ушло: ${saidInShort(text, 300)}. Людям уже отправлено то, что ты послал командой. ` +
  "Нового для них нет — ответь ровно NO_REPLY, «отправил» и «готово» не пиши: любой другой текст уйдёт в чат. Есть новое — напиши только его.";
const quoted = (text: string) => { const line = text.replace(/[\s«»`]+/g, " ").trim(); return "«" + (line.length > 80 ? line.slice(0, 79) + "…" : line) + "»"; };
/**
 * How the person's answer is passed to the subthread. BB takes an answer of any form and says "answered", the subthread
 * then waits for ever and the question cannot be answered again: the form is given exactly, and the agent looks at what came of it.
 */
function answerForm(asked?: ChildQuestion): string {
  const child = asked?.threadId ?? "<подтред>";
  const all = asked?.questions ?? [], told = all.length > 0 && all.length <= 5 && all.every(q => (q.options?.length ?? 0) <= 10);
  const value = {answers: Object.fromEntries((told ? all : [{options: ["?"]}]).map((q, i) =>
    ["question-" + (told ? i + 1 : "N"), q.options?.length ? {selected: ["option-N"]} : {selected: [], freeText: "ответ"}]))};
  // A person's words are never a part of the command line: an apostrophe or $( ) in them would break it, or be run.
  const command = `\n\`\`\`\nbb thread interactions respond ${asked?.interactionId ?? "<вопрос>"} ${child} --value "$(cat <<'JSON'\n${JSON.stringify(value)}\nJSON\n)"\n\`\`\`\n`;
  return (told
    ? `Вид ответа на его открытый вопрос:${command}Вместо option-N — номер того, что выбрал человек; слова подтреда: ` +
      all.map((q, i) => `question-${i + 1} ${quoted(q.title)}` + (q.options?.length ? ": " + q.options.map((o, k) => `option-${k + 1} ${quoted(o)}`).join(", ") : "")).join("; ") + ". " +
      `Ответил своими словами — "selected":[],"freeText":"его слова"; кавычки и переносы строк в них экранируй по правилам JSON, в строку команды слова не вставляй. ` + (all.length > 1 ? "На все вопросы — одной командой. " : "")
    : `Вид ответа — по навыку провайдера подтреда (codex-provider, claude-code-provider). Вопрос Codex:${command}Номера возьми из самого вопроса; слова человека — в "freeText", по правилам JSON, не в строку команды. `) +
    `BB молча примет и неверный вид, поэтому, передав, проверь, что подтред пошёл дальше (\`bb thread show ${child}\`). Стоит — второй раз на вопрос не отвечай, ` +
    `отправь ответ обычным сообщением (\`bb thread tell ${child} --message-file - <<'ANSWER'\`, слова, последней строкой ANSWER); не помогло — скажи человеку. `;
}
/** turn — not given for a turn whose answer goes by a rule of its own (a schedule, BB's word that a subthread ended). */
export function formatRecentLabelsNote(labels: readonly PromiseLabel[], turn?: TurnGoes, asked?: ChildQuestion): string {
  // Said without recent messages as well; a late "understood" would go to the people.
  const alone = mustHear(turn), last = alone ? "На эту записку не отвечай." : undefined;
  const goes = turn ? GOES[turn].replace("{block}", labels.length ? " или блоком ниже" : "").replace("{form}", () => answerForm(asked)) : "";
  if (!labels.length) return alone ? PROMISE_NOTE_MARKER + "\n" + goes + last : "";
  const lines = labels.slice(0, MAX_RECENT_LABELS).map(l => {
    const who = l.senderName ? ` от ${l.senderName}` : "";
    const text = l.excerpt ? `: «${l.excerpt}»` : "";
    return `• №${l.messageId}${who}${text} — метка: ${l.label}`;
  });
  return [
    PROMISE_NOTE_MARKER,
    goes +
      "Если нужно доставить обещанный ответ человеку по недавнему обращению (действует 24 ч), напиши отдельное сообщение строго в формате:\n" +
      "[telegram-answer:<метка>]\n<текст ответа>\n[/telegram-answer]\n" +
      "Недавние обращения людей в этом чате:",
    ...lines,
    ...(last ? [last] : []),
  ].join("\n");
}
