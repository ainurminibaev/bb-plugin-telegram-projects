import type {Store} from "./model";

/** The agent's words to a person it does not serve. Who the curator is, a stranger is not told. */
export const STRANGER_LINE = "Здравствуйте! Я пока отвечаю не всем. Доступ открывает мой куратор.";
/** In a group, as С136 says it in Telegram. Who opens access is named only to colleagues, and only when that person is there too. */
export const refusalLine = (who?: string) => `Пока не могу взять: поручать мне могут не все. Доступ открывает ${who || "мой куратор"}.`;
const DAY = 86400_000, PREFIX = "stranger:";

/**
 * One line a day to each stranger who writes to the agent's private chat or calls it in a group, without the agent's turn.
 * What they wrote does not come here at all; only the number of the account and the time are kept, and for a day. Programs get no answer.
 */
export async function answerStranger(store: Store, o: {person: string; bot?: boolean; at: number; now: number; /** Other words, found out only when they are needed; none — nothing is said. */ line?: () => Promise<string | undefined>},
  send: (line: string) => Promise<{ok: boolean; unknown?: boolean}>) {
  const key = PREFIX + o.person;
  if (o.bot || o.now - o.at > DAY || o.now - (store.get<number>(key) ?? 0) < DAY) return false;
  store.put(key, o.now);   // before the sending: two messages at once, or a restart, must not make two lines
  const line = o.line ? await o.line().catch(() => undefined) : STRANGER_LINE;
  if (!line) { store.del(key); return false; }
  const sent = await send(line);
  if (!sent.ok && !sent.unknown) store.del(key);   // certainly not said: the next message is answered
  return sent.ok;
}
export function tidyStrangers(store: Store, now: number) {
  for (const {key, value} of store.list<number>(PREFIX)) if (now - value >= DAY) store.del(key);
}
