import type {Store} from "./model";

/** What came of the request of a person without access: a card went to the one who decides; nobody was asked; they were refused. */
export type AccessOutcome = "asked" | "unasked" | "denied";
/** One set of words for every messenger, a private chat and a group; no name and no gender. The second is for the next message after an hour. */
export const ACCESS_LINES: Record<AccessOutcome, [first: string, again: string]> = {
  asked: ["Здравствуйте! У вас пока нет доступа ко мне. Запрос администратору отправлен, отвечу здесь, как только доступ откроют.", "Запрос ещё ждёт ответа администратора."],
  unasked: ["Здравствуйте! У вас нет доступа ко мне. Чтобы его получить, обратитесь к администратору.", "Доступа пока нет, обратитесь к администратору."],
  denied: ["Администратор пока не открыл вам доступ. По этому вопросу обратитесь к нему.", "Доступа пока нет, обратитесь к администратору."],
};
/** Said in private to whoever called the agent in a task it is not in: the answer itself will be there. */
export const ASKED_IN_TASK = ACCESS_LINES.asked[0].replace("отвечу здесь", "отвечу в задаче");
const DAY = 86400_000, HOUR = 3600_000, PREFIX = "stranger:";
type Said = {at: number; outcome: AccessOutcome};

/**
 * A line to a person without access, without the agent's turn: at most one an hour in one place, unless something has changed for them.
 * What they wrote does not come here at all; only who, where and when is kept, and for a day. Programs get no answer.
 */
export async function answerStranger(store: Store, o: {person: string; place: string; bot?: boolean; at: number; now: number; outcome: AccessOutcome; /** Called in a task, answered in private. */ inTask?: boolean},
  send: (line: string) => Promise<{ok: boolean; unknown?: boolean} | undefined>) {
  const key = `${PREFIX}${o.place}:${o.person}`, before = store.get<Said>(key), same = before?.outcome === o.outcome && o.now - before.at < DAY;
  if (o.bot || o.now - o.at > DAY || same && o.now - before!.at < HOUR) return false;
  store.put(key, {at: o.now, outcome: o.outcome} satisfies Said);   // before the sending: two messages at once, or a restart, must not make two lines
  const sent = await send(o.inTask && o.outcome === "asked" && !same ? ASKED_IN_TASK : ACCESS_LINES[o.outcome][same ? 1 : 0]).catch(() => ({ok: false, unknown: true}));
  if (sent && !sent.ok && !sent.unknown) before ? store.put(key, before) : store.del(key);   // certainly not said: the next message is answered
  return !!sent?.ok;
}
export function tidyStrangers(store: Store, now: number) {
  for (const {key, value} of store.list<Said | number>(PREFIX)) if (typeof value === "number" || now - value.at >= DAY) store.del(key);
}
