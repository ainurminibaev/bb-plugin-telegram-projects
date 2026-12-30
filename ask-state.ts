import type {Conversation} from "./archive-access";
import type {Store} from "./model";
import {accessList} from "./rights";
import {askPrefix, askingNow, closedAskPrefix, openUntil, type Ask, type ClosedAsk} from "./send-command";
import {saidAt} from "./today";

// С183: what became of the questions this conversation asked with `send --ask`: whom, when, did it reach them, is there an
// answer and when. Only the conversation that asked sees it; of the person's own chat nothing is told but the answer itself.

export const STATUS_USAGE = "usage: bb telegram-projects ask-outcome --status [--ask ID]";
const SHOWN = 10, SHOWN_DAYS = 30;

/** The thread asked from, then those above it: a subthread works for the conversation it was begun in. */
export async function threadLine(threads: {get: (a: {threadId: string; signal?: AbortSignal}) => Promise<unknown>}, threadId: string, signal?: AbortSignal) {
  const line: string[] = [];
  for (let at: string | undefined = threadId; at && !line.includes(at) && line.length < 200;) {
    line.push(at);
    at = (await threads.get({threadId: at, signal}) as {parentThreadId?: string | null} | undefined)?.parentThreadId ?? undefined;
  }
  return line;
}

/** Was the question asked by this conversation? A group and a person's chat are known by their place, the owner's threads by themselves. */
function ownQuestion(store: Store, owner: number, ask: Ask, caller: Conversation | undefined, line: string[]) {
  if (caller?.kind === "group") return ask.origin.chat === caller.chat && ask.origin.topic === (caller.topic ?? 0);
  if (caller?.kind === "person") return ask.origin.chat === caller.subject;
  const asker = ask.origin.chat === owner ? askingNow(store, ask) : undefined;
  return asker !== undefined && line.includes(asker);
}

export function askStates(d: {store: Store; bot: number; owner: number; caller: Conversation | undefined; line: string[]; arriving: (ask: string) => boolean;
  timeZone?: string; now?: number}, id?: string): {exitCode: number; stdout?: string; stderr?: string} {
  const {store, bot, owner} = d, now = d.now ?? Date.now(), at = (ms: number) => saidAt(ms, now, d.timeZone);
  const open: ClosedAsk[] = store.list<Ask>(askPrefix(bot)).map(r => ({ask: r.value, at: 0}));
  const rows = [...open, ...store.list<ClosedAsk>(closedAskPrefix(bot)).map(r => r.value)]
    .filter(r => (id ? r.ask.id === id : now - Math.max(r.at, r.ask.at) < SHOWN_DAYS * 86400_000) && ownQuestion(store, owner, r.ask, d.caller, d.line))
    .sort((a, b) => b.ask.at - a.ask.at);
  // Another conversation's question and one that never was look the same from here.
  if (id && !rows.length) return {exitCode: 1, stderr: "not_your_question: такого вопроса этот разговор не задавал. Свои вопросы: bb telegram-projects ask-outcome --status"};
  const questions = rows.slice(0, SHOWN).map(({ask, at: closed, answer, withdrawn}) => {
    const to = ask.target === owner ? "владелец" : accessList(store, bot).find(p => p.id === ask.target)?.name ?? "собеседник";
    const reached = closed || ask.delivered === true || ask.message !== undefined ? "yes" : ask.delivered ?? "unknown";
    const state = withdrawn ? "withdrawn" : closed ? "answered" : d.arriving(ask.id) ? "answer_arriving" : reached === "no" ? "not_delivered"
      : now >= openUntil(ask) ? "closed_without_answer" : "waiting";
    const passed = !closed && ask.until !== undefined && now >= ask.until;
    const says = {
      withdrawn: `отозван ${at(closed)}`,
      answered: `ответ получен ${at(closed)}`,
      answer_arriving: "ответ получен и сейчас придёт сюда отдельным ходом",
      not_delivered: "до человека не дошёл, ответа по нему не будет: отправь ещё раз или скажи, что спросить не вышло",
      closed_without_answer: "ответа не было, вопрос закрыт: новый ответ сюда уже не придёт, нужно — спроси заново",
      waiting: "ответа пока нет" + (reached === "unknown" ? ", дошёл ли вопрос — не подтверждено" : ", вопрос доставлен") +
        (ask.until === undefined ? "" : passed ? `, срок прошёл ${at(ask.until)}` : `, ждём до: ${at(ask.until)}`),
    }[state];
    return {ask: ask.id, to, question: ask.question.slice(0, 300), asked: new Date(ask.at).toISOString(), delivered: reached, state,
      ...(!closed && ask.until !== undefined && {until: new Date(ask.until).toISOString()}), ...(passed && {termPassed: true}),
      ...(state === "answered" && {answered: new Date(closed).toISOString(), ...(answer !== undefined && {answer})}),
      ...(withdrawn && {withdrawn: new Date(closed).toISOString()}),
      says: `${to}, спрошено ${at(ask.at)}: ${says}`};
  });
  const waiting = questions.some(q => q.state === "waiting"), answered = questions.some(q => q.state === "answered");
  const note = !questions.length ? "Вопросов через send --ask из этого разговора нет. Ответ на вопрос, отправленный без --ask, сюда не приходит."
    : [waiting && "Решение могли сообщить и не отвечая на вопрос: посмотри рабочие следы (bb personal-assistant trace find). Нет и там — так и пиши: «ответа пока нет», что готово, что сделаешь дальше и новый срок; второй раз с тем же текстом не спрашивай. Ответ придёт сюда сам.",
      answered && "Ответ есть — действуй по нему и не переспрашивай. Людям в чате — рабочая суть своими словами, без цитат и личного."].filter(Boolean).join(" ");
  return {exitCode: 0, stdout: JSON.stringify({questions, ...(rows.length > SHOWN && {more: rows.length - SHOWN}), ...(note && {note})})};
}
