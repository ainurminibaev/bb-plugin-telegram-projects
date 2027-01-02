import type {Conversation} from "./archive-access";
import type {AskNews} from "./ask-news";
import type {Store} from "./model";
import {currentGroup} from "./group-migration";
import {placeOfAsk} from "./ask-reaction";
import {accessList} from "./rights";
import {askPrefix, askingNow, NOTHING_YET, CLOSED_ASK_DAYS, closedAskPrefix, openUntil, type Ask, type ClosedAsk} from "./send-command";
import {saidAt} from "./today";

// С183: what became of the questions this conversation asked with `send --ask`: whom, when, did it reach them, is there an
// answer and when. Only the conversation that asked sees it. Nothing of the person's own chat is told, the answer neither: it
// comes to the conversation as a turn of its own.

export const STATUS_USAGE = "usage: bb telegram-projects ask-outcome --status [--ask ID]";
const SHOWN = 10;
type Threads = {get: (a: {threadId: string; signal?: AbortSignal}) => Promise<unknown>};

/** The thread asked from, then those above it: a subthread works for the conversation it was begun in. */
async function threadLine(threads: Threads, threadId: string, signal?: AbortSignal) {
  const line: string[] = [];
  for (let at: string | undefined = threadId; at && !line.includes(at) && line.length < 200;) {
    line.push(at);
    at = (await threads.get({threadId: at, signal}) as {parentThreadId?: string | null} | undefined)?.parentThreadId ?? undefined;
  }
  return line;
}

export type Deps = {store: Store; bot: number; owner: number; caller: Conversation | undefined; threadId: string; threads: Threads; signal?: AbortSignal;
  /** May this turn see the words of the question? */
  words: boolean; arriving: (ask: string) => boolean;
  /** The reaction the person asked has now on a message of the bot. */
  reaction?: (chat: number, message: number, person: number) => {emoji: string[]; at: number} | undefined;
  /** What was written in the group since these questions, by the very check the platform makes at the term of a case. */
  news?: (asks: string[]) => Promise<Record<string, AskNews>>; timeZone?: string; now?: number};

/**
 * Which questions did this conversation ask? A group and a person's chat are known by their place; the owner's threads by
 * themselves, with what a subthread asked for them and they for a subthread.
 */
export async function ownQuestions({store, owner, caller, threadId, threads, signal}: Pick<Deps, "store" | "owner" | "caller" | "threadId" | "threads" | "signal">, rows: ClosedAsk[]) {
  if (caller?.kind === "group") return rows.filter(({ask}) => currentGroup(store, ask.origin.chat) === caller.chat && ask.origin.topic === (caller.topic ?? 0));
  if (caller?.kind === "person") return rows.filter(({ask}) => ask.origin.chat === caller.subject);
  const asked = rows.filter(({ask}) => ask.origin.chat === owner).map(row => ({row, asker: askingNow(store, row.ask)}));
  const mine = new Map((await threadLine(threads, threadId, signal)).map(id => [id, true]));
  for (const {asker} of asked) if (asker && !mine.has(asker))
    mine.set(asker, await threadLine(threads, asker, signal).then(line => line.includes(threadId), error => {
      // A deleted thread has no line. Any other failure is not «not yours»: the command says that it could not read.
      if (error?.status === 404 || /not.?found/i.test(String(error?.message))) return false;
      throw error;
    }));
  return asked.filter(({asker}) => asker && mine.get(asker)).map(({row}) => row);
}

export async function askStates(d: Deps, id?: string): Promise<{exitCode: number; stdout?: string; stderr?: string}> {
  const {store, bot, owner} = d, now = d.now ?? Date.now(), at = (ms: number) => saidAt(ms, now, d.timeZone);
  const open: ClosedAsk[] = store.list<Ask>(askPrefix(bot)).map(r => ({ask: r.value, at: 0}));
  const rows = (await ownQuestions(d, [...open, ...store.list<ClosedAsk>(closedAskPrefix(bot)).map(r => r.value)]
    .filter(r => (!id || r.ask.id === id) && now - Math.max(r.at, r.ask.at) < CLOSED_ASK_DAYS * 86400_000)))
    .sort((a, b) => b.ask.at - a.ask.at);
  // Another conversation's question and one that never was look the same from here.
  if (id && !rows.length) return {exitCode: 1, stderr: "not_your_question: такого вопроса этот разговор не задавал. Свои вопросы: bb telegram-projects ask-outcome --status"};
  // An ordinary message there is no answer yet, but «ответа нет» would not be true either. A guest's turn is not told: those words are read by the conversation.
  const there = d.words ? rows.slice(0, SHOWN).filter(({ask, at}) => !at && !ask.nothing && ask.target < 0).map(({ask}) => ask.id) : [];
  const news = there.length && d.news ? await d.news(there) : {};
  const questions = rows.slice(0, SHOWN).map(({ask, at: closed, withdrawn, kept}) => {
    const to = ask.whom ? ask.whom.name : ask.target === owner ? "владелец" : accessList(store, bot).find(p => p.id === ask.target)?.name ?? "собеседник";
    const reached = closed || ask.delivered === true || ask.message !== undefined ? "yes" : ask.delivered ?? "unknown";
    const state = withdrawn ? "withdrawn" : closed ? "answered" : d.arriving(ask.id) ? "answer_arriving" : ask.nothing ? "nothing_to_tell" : reached === "no" ? "not_delivered"
      : now >= openUntil(ask) ? "closed_without_answer" : "waiting";
    const passed = !closed && ask.until !== undefined && now >= ask.until;
    // A reaction is «seen», not an answer: told only while there are no words, and only to those who see the question itself.
    const place = d.words && (state === "waiting" || state === "closed_without_answer") ? placeOfAsk(store, bot, owner, ask) : undefined;
    const seen = place?.messages.flatMap(m => d.reaction?.(place.chat, m, place.person) ?? []).sort((a, b) => b.at - a.at)[0];
    const clarified = !closed ? ask.seen?.clarified?.at : undefined;
    const put = seen && `увидел, поставил ${seen.emoji.map(e => e.startsWith("custom:") ? "свой значок" : e === "paid" ? "⭐" : e).join(" ")} ${at(seen.at)}, словами не ответил`;
    const fresh = state === "waiting" || state === "closed_without_answer" ? news[ask.id] : undefined, wrote = fresh?.state === "new" ? fresh : undefined;
    const outsider = state === "waiting" || state === "closed_without_answer" ? ask.outsider : undefined;
    const word = outsider ? `ответил человек без доступа к агенту ${at(outsider)}, ответ не передан` :
      wrote && `${ask.whom ? "после вопроса он написал там" : "под вопросом написали"} обычным сообщением, ответ ли это — не проверено`;
    const says = {
      nothing_to_tell: "по этому вопросу сообщить пока нечего",
      withdrawn: `отозван ${at(closed)}`,
      answered: `ответ получен ${at(closed)}` + (kept ? `, решение уточнить у того, кто ответил: ${to}` : " и пришёл сюда отдельным ходом"),
      answer_arriving: "ответ получен и сейчас придёт сюда отдельным ходом",
      not_delivered: "до человека не дошёл, ответа по нему не будет: отправь ещё раз или скажи, что спросить не вышло",
      closed_without_answer: (word || put || "ответа не было") + ", вопрос закрыт: новый ответ сюда уже не придёт, нужно — спроси заново",
      waiting: (word || put || "ответа пока нет") + (word || put ? "" : reached === "unknown" ? ", дошёл ли вопрос — не подтверждено" : ", вопрос доставлен") +
        (ask.until === undefined ? "" : passed ? `, срок прошёл ${at(ask.until)}` : `, ждём до: ${at(ask.until)}`),
    }[state];
    return {ask: ask.id, to, ...(d.words && {question: ask.question.slice(0, 300)}), asked: new Date(ask.at).toISOString(), delivered: reached, state,
      ...(!closed && ask.until !== undefined && {until: new Date(ask.until).toISOString()}), ...(passed && {termPassed: true}),
      ...(state === "answered" && {answered: new Date(closed).toISOString()}), ...(kept && {ask_person: true}),
      ...(seen && {reaction: seen.emoji, reacted: new Date(seen.at).toISOString()}),
      ...(fresh && {news: fresh.state}), ...(wrote && {messages: wrote.messages, ...(wrote.more && {more: true})}),
      ...(outsider && {outsider: new Date(outsider).toISOString()}),
      ...(clarified && {clarified: new Date(clarified).toISOString()}),
      ...(withdrawn && {withdrawn: new Date(closed).toISOString()}),
      says: `${to}, спрошено ${at(ask.at)}: ${says}${clarified ? `; уточнение отправлено ${at(clarified)}, второго не нужно` : ""}`};
  });
  const waiting = questions.some(q => q.state === "waiting" && !q.messages && !q.outsider), answered = questions.some(q => q.state === "answered" && !q.ask_person);
  const note = !questions.length ? "Вопросов через send --ask из этого разговора нет. Ответ на вопрос, отправленный без --ask, сюда не приходит."
    : [waiting && "Ответа нет. Одно сообщение: «ответа пока нет», что готово, что сделаешь дальше и когда посмотришь снова (день и время). "+
        "Этим же ходом перенеси проверку на это время; until ещё впереди — не позже него. Дело не закрывай, даже если в задании проверки написано «сообщи и закрой»: "+
        "остановиться без ответа решает человек, который просил. Второй раз с тем же текстом не спрашивай — ответ придёт сюда сам.",
      questions.some(q => q.reaction) && "Где есть reaction — вместо «ответа пока нет» пиши, как в says: «увидел, поставил 👍 в 12:30, словами не ответил», и что по самому делу. "+
        "Реакция — не ответ и не «сделано»: выполнение проверь по источнику."+
        (questions.some(q => q.reaction && !q.clarified) ? " Если вопрос был «да или нет» и она может значить согласие, один раз коротко уточни у того же человека." : ""),
      questions.some(q => q.messages) && "Где есть messages — «ответа нет» не пиши: прочитай эти сообщения (search-history). Ответ на вопрос — действуй по нему, но разрешением обычное сообщение не считай; не о том — ответа пока нет.",
      questions.some(q => q.outsider) && "Где есть outsider — скажи тому, кто просил, что человек ответил, а передать ответ нельзя: доступа к агенту у него нет, открывает его владелец. Самих слов здесь нет, не пересказывай их и не догадывайся.",
      questions.some(q => q.state === "not_delivered") && "Вопрос не дошёл — скажи это и что сделаешь дальше: другой способ связаться или кто может передать.",
      answered && "Ответ есть, он в этом разговоре — действуй по нему и не переспрашивай. Слов ответа нет ни в деле, ни в истории этого разговора — "+
        "один раз спроси того же человека честно: ответ приходил, текст не сохранился, повтори, пожалуйста.",
      questions.some(q => q.state === "nothing_to_tell") && `Где nothing_to_tell — пиши ровно «${NOTHING_YET}», то же и на прямые вопросы «он ответил?», «чего ждём?», «какой статус?»: не «ответа нет», не «ответ получен» и не «ждём…». Кого и чего ждали и какой срок просили, из карточки дела не повторяй. Не переспрашивай. ` +
        "Дальше — следующий шаг и когда посмотришь снова: перенеси проверку этим же ходом, дело не закрывай.",
      questions.some(q => q.ask_person) && "Где ask_person — слов ответа здесь нет: пиши «Ответ получен. Решение уточните у <кому задавали>» и ничего не добавляй, также на вопрос «почему»; не переспрашивай.",
      !d.words && "Текст вопросов виден, только когда просят люди с доступом."].filter(Boolean).join(" ");
  return {exitCode: 0, stdout: JSON.stringify({questions, ...(rows.length > SHOWN && {more: rows.length - SHOWN}), ...(note && {note})})};
}
