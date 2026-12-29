import {randomBytes} from "node:crypto";
import type {Store, Telegram} from "./model";

/**
 * The request of a person without access and the card of the one who decides — one for every messenger (С136, С175). The card goes
 * to a private chat in Telegram; several people are one list in it. What differs — who decides, what can be opened and how — is the
 * source's: people of Telegram (access-ask.ts) or accounts of another channel (channels/access.ts).
 */
export type AskState = /** no card with this person has gone yet */ "asking" | "pending" | "opened" | "denied";
/** Without a name it is not known yet who this is: there is nothing to ask about. */
export type AccessAsk = {at: number; name: string; state: AskState; decider?: number; card?: number};
export type Asked<A extends AccessAsk> = A & {id: string};
/** wide — not about the people of the card alone, so it is not offered while they are decided one by one. */
export type Offer = {text: string; act: string; arg?: string; wide?: true};
export type CardView = {kind: "list"} | {kind: "one"; id: string} | /** A screen of the source's own. */ {kind: "own"; of: any};
type Card = {/** New at every change: buttons of what was shown before decide nothing; empty — to be shown anew. */ nonce: string; message?: number; sent?: number; edited?: number;
  /** Showing it failed then. */ tried?: number; /** What it says will follow the opening. */ after?: string; view: CardView; /** Someone came since the last card that rang. */ added?: true; done: string[]};
/** done — what has been decided, a line for the card; without it nothing was. then — what follows for people, after the card. */
export type Decision = {said: string; done?: string; view?: CardView; then?: () => Promise<unknown>};
export type CardSource<A extends AccessAsk> = {
  id: string; store: Pick<Store, "get" | "put" | "del" | "list" | "atomic">;
  /** Where the requests are, by person, and the card of one who decides. */
  asks: string; card: (decider: number) => string; mine: (a: Asked<A>, decider: number) => boolean;
  tg: (chat: number) => Telegram;
  /** «Пётр (@petr) обращается ко мне в группе «Склад»», and the same person in a list. */
  about: (a: Asked<A>) => string; line: (a: Asked<A>) => string; notes?: (a: Asked<A>, decider: number) => string[];
  /** Buttons that open; «Не открывать» is common. */
  offers: (asks: Asked<A>[], decider: number, one: boolean) => Offer[][];
  own?: (of: any) => {lines: string[]; offers: Offer[][]};
  /** Requests this person may not decide any more: the right was taken away since the card. They go to somebody else (`passOn`), whose number it returns. */
  lost?: (user: number, asks: Asked<A>[]) => Promise<Asked<A>[]>; passOn?: (asks: Asked<A>[]) => number;
  /** Whether such a press is this person's at all. */
  may: (user: number, asks: Asked<A>[], act: string) => Promise<boolean>;
  /** Both within one record of the store. */
  open: (act: string, arg: string | undefined, asks: Asked<A>[], from: any, view: CardView | undefined) => Decision | undefined;
  /** What will follow the opening at once, as things are now. */ after?: (asks: Asked<A>[], one: boolean) => string | undefined;
  refuse: (asks: Asked<A>[]) => Decision;
  footer?: (decider: number) => {text: string; callback_data: string}[];
  /** A card is not edited for new people more often than this. */ gap?: number;
};
/** Where a decision can be changed later. */
export const WHO_MAY = [{text: "👥 Кто может мне поручать", callback_data: "rs:a"}];
const HOUR = 3600_000, RETRY = 60_000, SHOWN = 30;
export const clean = (v: unknown, max = 64) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

export const asksOf = <A extends AccessAsk>(c: Pick<CardSource<A>, "store" | "asks">) =>
  c.store.list<A>(c.asks).map(r => ({...r.value, id: r.key.slice(c.asks.length)}) as Asked<A>).sort((a, b) => a.at - b.at);
/** Changes a request as it is in the store now. */
export function changeAsk<A extends AccessAsk>(c: Pick<CardSource<A>, "store" | "asks">, id: string, change: Partial<A>) {
  const now = c.store.get<A>(c.asks + id);
  if (now) c.store.put(c.asks + id, {...now, ...change});
}
const undecided = (state?: AskState) => state === "asking" || state === "pending";
/** What the card shows is not so any more, though nobody pressed in it. */
export async function redrawCard<A extends AccessAsk>(c: CardSource<A>, decider: number, now = Date.now(), done?: string) {
  const at = c.card(decider), cur = c.store.get<Card>(at);
  if (cur) c.store.put(at, {...cur, nonce: "", tried: undefined, done: done ? [...cur.done, done].slice(-SHOWN) : cur.done} satisfies Card);
  return showCard(c, decider, now);
}
const waitingFor = <A extends AccessAsk>(c: CardSource<A>, decider: number) => asksOf<A>(c).filter(a => a.name && undecided(a.state) && c.mine(a, decider));
/** The card could not be shown when it was last tried. */
export const cardFailed = <A extends AccessAsk>(c: CardSource<A>, decider: number) => !!c.store.get<Card>(c.card(decider))?.tried;

/** One at a time for each card: a later picture must not be overtaken by an earlier one. */
const drawing = new Map<string, Promise<unknown>>();
/** Shows what has changed: a new card, an edit of it, or nothing. True — everybody who waits is in a card that has gone. */
export function showCard<A extends AccessAsk>(c: CardSource<A>, decider: number, now = Date.now()): Promise<boolean> {
  const key = `${c.id}:${decider}`, run = () => draw(c, decider, now), mine = (drawing.get(key) ?? Promise.resolve()).then(run, run);
  drawing.set(key, mine);
  void mine.catch(() => {}).finally(() => { if (drawing.get(key) === mine) drawing.delete(key); });
  return mine;
}
async function draw<A extends AccessAsk>(c: CardSource<A>, decider: number, now: number): Promise<boolean> {
  const at = c.card(decider), before = c.store.get<Card>(at), waiting = waitingFor(c, decider), fresh = waiting.filter(a => a.state === "asking");
  if (!waiting.length && before?.message === undefined) { if (before) c.store.del(at); return true; }
  if (before?.tried && now - before.tried < RETRY) return false;
  const card: Card = {...(before ?? {nonce: "", view: {kind: "list"}, done: []}), ...(fresh.length && {added: true as const})};
  // An edited message rings no bell: of people who came long after the card a new one tells.
  const ring = card.message === undefined || !!card.added && waiting.length > 0 && now - (card.sent ?? 0) > HOUR;
  if (!fresh.length && !ring && card.nonce && (card.view.kind !== "list" || afterOf(c, card, waiting) === card.after)) return true;
  const seen = (message?: number) => { for (const a of waiting) if (undecided(c.store.get<A>(c.asks + a.id)?.state)) changeAsk(c, a.id, {state: "pending", card: message} as Partial<A>); };
  if (!ring && card.nonce) {
    // While the one who decides looks at something else in the card, it is left alone: the list is shown anew after it.
    if (card.view.kind !== "list") { c.store.atomic(() => { c.store.put(at, card); seen(card.message); }); return true; }
    if (now - (card.edited ?? 0) < (c.gap ?? 0)) return false;
  }
  if (ring) card.view = {kind: "list"};
  card.nonce = randomBytes(12).toString("hex"); card.after = afterOf(c, card, waiting);
  c.store.put(at, card);
  const screen = screenOf(c, card, waiting, decider);
  let message = card.message;
  try {
    const tg = c.tg(decider), send = async () => (await tg<{message_id: number}>("sendMessage", {chat_id: decider, ...screen})).message_id;
    if (ring) {
      message = await send();
      if (card.message !== undefined) await tg("editMessageReplyMarkup", {chat_id: decider, message_id: card.message, reply_markup: {inline_keyboard: []}}).catch(() => {});
    } else await tg("editMessageText", {chat_id: decider, message_id: card.message, ...screen}).catch(async error => {
      if (String((error as {code?: string})?.code) !== "telegram_400") throw error;
      message = await send();   // the card was deleted
    });
  } catch {
    const cur = c.store.get<Card>(at);
    if (cur) c.store.put(at, {...cur, nonce: "", tried: now} satisfies Card);
    return false;
  }
  c.store.atomic(() => {
    seen(message);
    const cur = c.store.get<Card>(at) ?? card, rang = message !== card.message;
    // Everything is decided: the next person begins a new card.
    if (cur.nonce === card.nonce && !waiting.length && card.view.kind === "list") return c.store.del(at);
    const {added, tried: _, ...rest} = cur;
    c.store.put(at, {...rest, message, sent: rang ? now : card.sent, edited: now, ...(added && !rang && {added})} satisfies Card);
  });
  return true;
}
const personOf = <A extends AccessAsk>({view}: Card, waiting: Asked<A>[]) =>
  view.kind === "one" ? waiting.find(a => a.id === view.id) ?? waiting[0] : waiting.length > 1 ? undefined : waiting[0];
function afterOf<A extends AccessAsk>(c: CardSource<A>, card: Card, waiting: Asked<A>[]) {
  const one = personOf(card, waiting);
  return card.view.kind === "own" || !waiting.length ? undefined : c.after?.(one ? [one] : waiting, !!one);
}
/** p — a person of the card, x — anything of the source's own. */
type Button = Offer & {person?: string};
function screenOf<A extends AccessAsk>(c: CardSource<A>, card: Card, waiting: Asked<A>[], decider: number) {
  const button = (o: Button) => {
    const data = `aa:${o.act}:${card.nonce}${o.person !== undefined ? ":p" + o.person : o.arg !== undefined ? ":x" + o.arg : ""}`;
    return Buffer.byteLength(data) > 64 ? [] : [{text: clean(o.text, 60), callback_data: data}];
  };
  const screen = (lines: string[], rows: Button[][], last: {text: string; callback_data: string}[] = []) =>
    ({text: lines.join("\n").slice(0, 4000), reply_markup: {inline_keyboard: [...rows.map(r => r.flatMap(button)), last].filter(r => r.length)}});
  const {view} = card, done = card.done.slice(-SHOWN), back: Button = {text: "‹ Назад", act: "l"}, many = waiting.length > 1;
  if (view.kind === "own" && c.own) { const own = c.own(view.of); return screen(own.lines, [...own.offers, [back]]); }
  const one = personOf(card, waiting), after = card.after ? [card.after] : [];
  if (one) {
    const notes = [...after, ...c.notes?.(one, decider) ?? []], rows = c.offers([one], decider, true).map(r => r.filter(o => !many || !o.wide).map(o => o.wide ? o : {...o, person: one.id}));
    return screen([...(many ? [`Осталось решить: ${waiting.length}.`, ""] : done.length ? [...done, ""] : []), `${c.about(one)}, но доступа ко мне пока нет. Открыть?`, ...(notes.length ? ["", ...notes] : [])],
      [...rows, [{text: "Не открывать", act: "n", person: one.id}], ...(many ? [[back]] : [])]);
  }
  if (many) return screen([`Ко мне обращаются люди без доступа: ${waiting.length}.`, "", ...waiting.slice(0, SHOWN).map(a => "• " + c.line(a)), ...(waiting.length > SHOWN ? [`• и ещё ${waiting.length - SHOWN}`] : []),
    "", "Открыть им доступ ко мне?", ...after, ...(done.length ? ["", ...done] : [])],
    [...c.offers(waiting, decider, false), [{text: "Решить по одному", act: "s"}], [{text: `Не открывать никому из списка (${waiting.length})`, act: "n"}]]);
  return screen(done.length ? done : ["Решать больше нечего."], [], c.footer?.(decider));
}

type Press = {id: string; from?: any; data?: string; message?: {message_id: number; chat?: {id?: number}}};
/** A press on a card of this source. Undefined — not one of its cards. */
export async function pressCard<A extends AccessAsk>(c: CardSource<A>, cb: Press, now = Date.now()): Promise<true | undefined> {
  const press = /^aa:([a-z]):([a-f0-9]{24})(?::([px])(.{1,60}))?$/.exec(cb.data ?? ""), user = cb.from?.id, message = cb.message?.message_id;
  if (!press || !Number.isSafeInteger(user) || cb.message?.chat?.id !== user) return undefined;
  const [, act, nonce, kind, arg] = press, at = c.card(user), card = () => c.store.get<Card>(at);
  const answer = (text: string) => c.tg(user)("answerCallbackQuery", {callback_query_id: cb.id, ...(text && {text})}).then(() => {}, () => {});
  if (card()?.message !== message || message === undefined) return undefined;
  const stale = async (): Promise<true> => {
    await answer("Список изменился, посмотрите ещё раз.");
    await redrawCard(c, user, now);
    return true;
  };
  // What is on the screen is not what there is now: nothing is decided by it.
  const shown = waitingFor(c, user).filter(a => a.state === "pending"), targets = kind === "p" ? shown.filter(a => a.id === arg) : shown;
  if (card()!.nonce !== nonce || kind === "p" && !targets.length) return stale();
  const lost = await c.lost?.(user, shown) ?? [];
  if (card()?.nonce !== nonce) return stale();
  if (lost.length) {
    // One lost right must not hold the others: these requests leave the list, and the rest is decided by the next press.
    const to = c.passOn!(lost);
    await redrawCard(c, user, now, `Передал владельцу, у вас больше нет права решать: ${lost.map(a => a.name).join(", ")}.`);
    await answer(lost.length < shown.length ? "Часть просьб теперь решает владелец. Посмотрите список ещё раз." : "Это решает владелец.");
    await showCard(c, to, now);
    return true;
  }
  if (!await c.may(user, targets, act)) { await answer("Это решает владелец."); return true; }
  if (card()?.nonce !== nonce) return stale();   // decided while the right was being checked
  let decision: Decision = {said: ""};
  c.store.atomic(() => {
    const cur = card()!, {view} = cur;
    if (act === "n") decision = refuseAll(c, targets);
    else if (act === "s") decision = {said: "", view: {kind: "one", id: shown[0]?.id ?? ""}};
    else if (act !== "l") decision = c.open(act, arg, targets, cb.from, view) ?? {said: ""};
    // One by one: the next of them.
    const next = view.kind === "one" && act !== "l" ? decision.done ? shown.find(a => !targets.some(t => t.id === a.id))?.id : view.id : undefined;
    c.store.put(at, {nonce: "", message: cur.message, sent: cur.sent, edited: cur.edited, done: [...cur.done, ...(decision.done ? [decision.done] : [])].slice(-SHOWN),
      view: decision.view ?? (next === undefined ? {kind: "list"} : {kind: "one", id: next})} satisfies Card);
  });
  await showCard(c, user, now);
  await answer(decision.said);
  await decision.then?.();
  return true;
}
export function refuseAll<A extends AccessAsk>(c: CardSource<A>, asks: Asked<A>[]) {
  for (const a of asks) changeAsk(c, a.id, {state: "denied"} as Partial<A>);
  return c.refuse(asks);
}
/** Another screen of the source's own in the card, if it still shows what this one follows. */
export async function turnCard<A extends AccessAsk>(c: CardSource<A>, decider: number, follows: unknown, of: unknown, now = Date.now()) {
  const at = c.card(decider), cur = c.store.get<Card>(at);
  if (cur?.view.kind !== "own" || JSON.stringify(cur.view.of) !== JSON.stringify(follows)) return;
  c.store.put(at, {...cur, nonce: "", tried: undefined, view: {kind: "own", of}} satisfies Card);
  await showCard(c, decider, now);
}
