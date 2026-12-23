import {TelegramFailure, type Store} from "./model";

/** So many tries of a message that breaks its own handling; then it is put aside, and those after it go on. */
export const INTAKE_TRIES = 6;
/** The messenger is away, busy or cut the call off: the message is fine and waits as long as it takes. */
export const messengerAway = (error: unknown) => error instanceof TelegramFailure &&
  (error.ambiguous || /^telegram_(?:network|429|5\d\d)$/.test(error.code));

type Aside = {at: number; reason: string; update: unknown};
const ASIDE = "intake:aside:", KEPT = 20, KEPT_MS = 7 * 86400_000;
/** The last ones are kept for a week with the reason, so that a person can see what was not handled and why. */
export function putAside(store: Store, id: string | number, update: unknown, reason: string, now = Date.now()) {
  store.put(`${ASIDE}${String(id).padStart(12, "0")}`, {at: now, reason: reason.slice(0, 300), update} satisfies Aside);
  tidyAside(store, now);
}
export function tidyAside(store: Store, now = Date.now()) {
  for (const [i, {key, value}] of store.list<Aside>(ASIDE).sort((a, b) => b.value.at - a.value.at).entries()) if (i >= KEPT || now - value.at > KEPT_MS) store.del(key);
}
/** Oldest first. */
export const asideNow = (store: Store, now = Date.now()) => store.list<Aside>(ASIDE).filter(({value}) => now - value.at <= KEPT_MS)
  .map(({value}) => ({at: value.at, reason: value.reason})).sort((a, b) => a.at - b.at);

/** Telegram's queue goes strictly in order: how often its first message has failed. True — it has had all its tries. */
export function failedForGood(store: Store, id: number, error: unknown) {
  if (messengerAway(error)) return false;
  const last = store.get<{id: number; n: number}>("ingress:tries"), n = last?.id === id ? last.n + 1 : 1;
  store.put("ingress:tries", {id, n});
  return n >= INTAKE_TRIES;
}
