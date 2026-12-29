import {acceptGroupUpdate, addressesAgent, canInvokeGroup, messageTopic, type GroupTopicPolicy} from "./ingress";
import {currentGroup} from "./group-migration";
import type {Store} from "./model";
import {accessList, activeGroupSettings, defaultGroupSettings, effectiveGroupPolicy, groupOnModeration, hasAccess, hasToolsIn,
  groupWorkingTools, openGroupLock, saveGroupSettings, setAccess} from "./rights";
import {canManageGroup, type SetupContext} from "./setup-screens";
import {asksOf, changeAsk, clean, pressCard, redrawCard, refuseAll, showCard, WHO_MAY, type AccessAsk, type Asked, type CardSource, type Decision} from "./access-card";
import {answerStranger, type AccessOutcome} from "./strangers";

/**
 * С136: a person without access who addresses the agent in its group is not left in silence. They hear in one line what
 * came of it, and the one who decides gets a card with buttons. What the person wrote is not shown to them; it waits beside the
 * request and goes to the agent once the access is opened, so nobody has to ask twice.
 * Decides: who added the agent, if they may set up this group; otherwise the owner. Who writes in private without access is in the
 * same list; about them the owner decides.
 */
type Ask = AccessAsk & {/** The person's own number when they wrote in private. */ chat: number; topic: number; message: number; person: number; username?: string;
  /** Of a card sent before 0.9.121, one for each person: its buttons go on working. */ nonce?: string};
const DAY = 86400_000, KEEP = 30 * DAY;
const prefix = (bot: number) => `access-ask:${bot}:`;
const cardPrefix = (bot: number) => `access-card:${bot}:`;
/** What was written in private is a request of its own: a group's may be decided by somebody else, and for that group alone. */
const idOf = (a: Pick<Ask, "chat" | "person">) => a.person + (a.chat > 0 ? "-private" : "");
const nameOf = (from: any) => clean([from?.first_name, from?.last_name].filter(Boolean).join(" ")) || clean(from?.username) || "Участник";

/** The message of a person who may not call the agent here, though it is meant for the agent; undefined for anything else. */
export function refusedCall(store: Store, bot: number, owner: number, update: any, now: number) {
  const m = update?.message;
  if (!m || !["group", "supergroup"].includes(m.chat?.type) || !Number.isSafeInteger(m.chat.id) || m.chat.id >= 0) return;
  if (!Number.isSafeInteger(m.from?.id) || m.from.id <= 0 || m.from.is_bot || m.sender_chat || m.via_bot || m.is_automatic_forward) return;
  if (!Number.isSafeInteger(m.message_id) || now - Number(m.date) * 1000 > DAY) return;
  const topic = messageTopic(m);
  const saved = store.get<GroupTopicPolicy>(`group:policy:${m.chat.id}:${topic}`);
  if (!saved?.threadId || saved.botId !== bot || saved.isolated || saved.ownerTopic || saved.ownerSharedProject || saved.privateChat) return;
  if (groupOnModeration(store, bot, m.chat.id)) return;
  const policy = effectiveGroupPolicy(store, saved, owner);
  if (canInvokeGroup(policy, owner, m.from.id) || !addressesAgent(m, policy)) return;
  return {chat: m.chat.id as number, topic, message: m.message_id as number, person: m.from.id as number, name: nameOf(m.from),
    ...(m.from.username && {username: clean(m.from.username)})};
}

/** What a person without access asked in groups, as Telegram sent it: until the decision, a week at most. */
type Said = {updates: {update_id: number; message: any}[]};
const SAID = 5, SAID_KEPT = 7 * DAY;
const saidKey = (bot: number, person: number) => `access-said:${bot}:${person}`;
const fresh = (updates: Said["updates"], now: number) => updates.filter(u => now - Number(u.message.date) * 1000 < SAID_KEPT);
function keepSaid(store: Store, bot: number, {update_id, message}: any, now: number) {
  const key = saidKey(bot, message.from.id), updates = fresh(store.get<Said>(key)?.updates ?? [], now);
  if (Number.isSafeInteger(update_id) && updates.length < SAID && !updates.some(u => u.update_id === update_id)) updates.push({update_id, message});
  store.put(key, {updates} satisfies Said);
}
/** The author has corrected a request that still waits. */
export function correctSaid(store: Store, bot: number, update: any) {
  const m = update?.edited_message, key = saidKey(bot, m?.from?.id), said = m ? store.get<Said>(key) : undefined;
  if (said?.updates.some(u => u.message.message_id === m.message_id && u.message.chat.id === m.chat?.id))
    store.put(key, {updates: said.updates.map(u => u.message.message_id === m.message_id && u.message.chat.id === m.chat.id ? {...u, message: m} : u)} satisfies Said);
}
/** Several messages of one person in one place are one request: the words together, under the last of them or the one with a file. */
function together(updates: Said["updates"]) {
  if (updates.length === 1) return updates[0];
  const own = (m: any) => ({text: String(m.text ?? m.caption ?? ""), entities: m.entities ?? m.caption_entities ?? []});
  const base = updates.filter(u => u.message.text === undefined).at(-1) ?? updates.at(-1)!;
  let text = ""; const entities: any[] = [];
  for (const u of updates) {
    const one = own(u.message);
    if (!one.text) continue;
    if (text) text += "\n";
    entities.push(...one.entities.map((e: any) => ({...e, offset: e.offset + text.length})));
    text += one.text;
  }
  const {text: _t, entities: _e, caption: _c, caption_entities: _ce, ...rest} = base.message;
  const reply = base.message.reply_to_message ?? updates.find(u => u.message.reply_to_message)?.message.reply_to_message;
  return {update_id: base.update_id, message: {...rest, ...(reply && {reply_to_message: reply}),
    ...(base.message.text === undefined ? text && {caption: text, caption_entities: entities} : {text, entities})}};
}
/** Gives the waiting requests of a person let in to the agent by the common intake, which checks the right again. Returns the groups where it took one. */
function giveSaid(ctx: SetupContext, person: number, only: number | undefined, now: number) {
  const {store, bot, owner} = ctx, key = saidKey(bot, person), given = new Set<number>(), places = new Map<string, Said["updates"]>();
  for (const u of fresh(store.get<Said>(key)?.updates ?? [], now)) {
    const chat = currentGroup(store, u.message.chat.id), place = `${chat}:${messageTopic(u.message)}`;
    if (only !== undefined && chat !== only) continue;
    // Of an album only the part with the words came here; the agent finds the others in the archive.
    const {media_group_id: _, ...message} = chat === u.message.chat.id ? u.message : {...u.message, chat: {...u.message.chat, id: chat, type: "supergroup"}};
    places.set(place, [...places.get(place) ?? [], {...u, message}]);
  }
  store.del(key);
  for (const updates of places.values()) {
    const one = together(updates);
    if (!acceptGroupUpdate(store, one, owner, bot, true, true)) continue;
    const job = store.get<{route?: {messageId?: number}}>(`group:in:${bot}:${one.update_id}`);
    if (job?.route?.messageId === one.message.message_id) given.add(one.message.chat.id);
  }
  return given;
}

async function deciderOf(ctx: SetupContext, chat: number) {
  const by = ctx.store.get<{addedBy?: number}>(`visibility:${ctx.bot}:group:${chat}`)?.addedBy;
  return by && by !== ctx.owner && await canManageGroup(ctx, by, chat) ? by : ctx.owner;
}
const titleOf = (ctx: SetupContext, chat: number) =>
  ctx.store.get<{title?: string}>(`visibility:${ctx.bot}:group:${chat}`)?.title || "группа";

/** Answers a refused call. True when a line was said or a card sent. */
export async function askForAccess(ctx: SetupContext, update: any, now = Date.now()): Promise<boolean> {
  const {store, bot, owner} = ctx, call = refusedCall(store, bot, owner, update, now);
  if (!call) return false;
  const before = store.get<Ask>(prefix(bot) + call.person);
  if (before?.state !== "denied" || currentGroup(store, before.chat) !== call.chat) keepSaid(store, bot, update, now);
  return ask(ctx, call, Number(update.message.date) * 1000, now);
}
/** Someone without access wrote to the employee in private; the caller has made sure of both. */
export function askInPrivate(ctx: SetupContext, message: any, now = Date.now()) {
  return ask(ctx, {chat: message.from.id, topic: 0, message: message.message_id, person: message.from.id, name: nameOf(message.from),
    ...(message.from.username && {username: clean(message.from.username)})}, now, now);
}
async function ask(ctx: SetupContext, call: Pick<Ask, "chat" | "topic" | "message" | "person" | "name" | "username">, at: number, now: number): Promise<boolean> {
  const {store, bot, owner} = ctx, id = idOf(call), key = prefix(bot) + id, before = store.get<Ask>(key);
  const line = (outcome: AccessOutcome) => answerStranger(store, {person: String(call.person), place: String(call.chat), at, now, outcome},
    text => reply(ctx, call, text).then(ok => ({ok, unknown: !ok})));
  // Refused here before: the one who refused is not asked again.
  if (before?.state === "denied" && currentGroup(store, before.chat) === call.chat) { store.put(key, {...before, at: now} satisfies Ask); return line("denied"); }
  // Asked already and not decided: the same card. A day later it is asked anew.
  if (before?.state === "pending" && now - before.at < DAY) return line("asked");
  const source = telegramCards(ctx);
  let decider = call.chat > 0 ? owner : await deciderOf(ctx, call.chat);
  store.put(key, {...call, at: now, state: "asking", decider} satisfies Ask);
  let asked = await showCard(source, decider, now);
  if (!asked && decider !== owner) { changeAsk(source, id, {decider: decider = owner}); asked = await showCard(source, owner, now); }
  return await line(asked ? "asked" : "unasked") || asked;
}

const reply = (ctx: SetupContext, a: Pick<Ask, "chat" | "topic" | "message">, text: string) => {
  const chat = currentGroup(ctx.store, a.chat);
  return ctx.tg(chat)("sendMessage", {chat_id: chat, text, ...(a.topic && {message_thread_id: a.topic}),
    ...(a.chat < 0 && {reply_parameters: {message_id: a.message, allow_sending_without_reply: true}})}).then(() => true, () => false);
};

/** Cards about people of Telegram: what they say and what a press on them does. */
function telegramCards(ctx: SetupContext): CardSource<Ask> {
  const {store, bot, owner} = ctx, where = (a: Ask) => currentGroup(store, a.chat);
  const who = (a: Ask) => `${a.name}${a.username ? ` (@${a.username})` : ""}`, names = (asks: Ask[]) => asks.map(a => a.name).join(", ");
  const place = (a: Ask) => a.chat > 0 ? "личка" : `группа «${titleOf(ctx, where(a))}»`, later = (asks: Ask[]) => `Передумаете — ${asks.some(a => a.chat < 0) ? "настройки группы и " : ""}список доступа в «Мои группы».`;
  return {
    id: `telegram:${bot}`, store, asks: prefix(bot), card: decider => cardPrefix(bot) + decider, tg: ctx.tg,
    mine: (a, decider) => a.decider === decider && !a.nonce,
    about: a => a.chat > 0 ? `${who(a)} пишет мне в личку` : `${who(a)} обращается ко мне в группе «${titleOf(ctx, a.chat)}»`,
    line: a => `${who(a)}, ${place(a)}`,
    notes: (a, decider) => {
      if (a.chat > 0) return [`Telegram ID: ${a.person}. Открыть — поручать мне и в личке, и в моих группах.`];
      const here = !openGroupLock(store), s = activeGroupSettings(store, bot, a.chat) ?? defaultGroupSettings();
      return [...(here ? [`В этом чате — поручать мне только здесь, ${s.data === "chat" || !groupWorkingTools(s) ? "без рабочих инструментов: они в этом чате выключены" : "с рабочими инструментами"}.`] : []),
        ...(decider === owner ? [here ? "Везде — ещё и в личке, и в других моих группах." : "Везде — во всех моих группах, с моими рабочими инструментами."] : [])];
    },
    offers: (asks, decider, one) => {
      const n = one ? "" : ` (${asks.length})`, same = new Set(asks.map(where)).size === 1;
      const everywhere = {text: one && asks[0].chat > 0 ? "Открыть" : "Везде" + n, act: "e"};
      return [[...(openGroupLock(store) || asks.some(a => a.chat > 0) ? [] : [{text: (same ? "В этом чате" : "Каждому в своём чате") + n, act: "c"}]), ...(decider === owner ? [everywhere] : [])]];
    },
    // The right to decide is checked at the press, not at the asking: it may have been taken away since.
    async lost(user, asks) {
      if (user === owner) return [];
      const kept = new Map<number, boolean>();
      for (const chat of new Set(asks.map(where))) kept.set(chat, await canManageGroup(ctx, user, chat));
      return asks.filter(a => !kept.get(where(a)));
    },
    passOn(asks) { for (const a of asks) changeAsk<Ask>({store, asks: prefix(bot)}, a.id, {decider: owner, state: "asking"}); return owner; },
    may: async (user, asks, act) => !(act === "e" && user !== owner || act === "c" && (openGroupLock(store) || asks.some(a => a.chat > 0))),
    open(act, _, asks, from): Decision | undefined {
      if (act !== "c" && act !== "e" || !asks.length) return undefined;
      const by = from.id === owner ? "владелец (просьба о доступе)" : `${clean(from.first_name) || from.id} (просьба о доступе)`;
      // «Везде» answers all that these people have asked, wherever it was.
      const all = act === "c" ? asks : asksOf<Ask>({store, asks: prefix(bot)}).filter(a => asks.some(one => one.person === a.person) && (a.state === "pending" || a.state === "asking"));
      const opened = all.filter(a => {
        const chat = where(a);
        if (act === "e") { if (!hasAccess(store, bot, owner, a.person)) setAccess(store, bot, [...accessList(store, bot), {id: a.person, name: a.name}]); }
        else if (!hasToolsIn(store, bot, owner, chat, a.person)) {
          const here = (activeGroupSettings(store, bot, chat) ?? defaultGroupSettings()).toolsFor ?? [];
          if (here.length >= 50) return false;
          saveGroupSettings(store, bot, chat, {toolsFor: [...here, {id: a.person, name: a.name}]}, by);
        }
        changeAsk({store, asks: prefix(bot)}, a.id, {state: "opened"});
        return true;
      });
      // Together with the decision: a restart between them must not lose the request.
      const given = new Map([...new Set(opened.map(a => a.person))].map(person =>
        [person, giveSaid(ctx, person, act === "c" ? where(opened.find(a => a.person === person)!) : undefined, Date.now())]));
      if (!opened.length) return {said: "В этом чате уже 50 своих, больше не добавить."};
      const people = [...new Map(opened.map(a => [a.person, a])).values()], others = new Set(opened.flatMap(a => a.decider !== undefined && a.decider !== from.id ? [a.decider] : []));
      const titles = new Set(opened.map(a => titleOf(ctx, where(a)))), can = people.length > 1 ? "теперь могут" : "теперь может";
      const done = act === "e" ? `${names(people)} ${can} поручать мне везде.` : titles.size === 1 ? `${names(people)} ${can} поручать мне в группе «${[...titles][0]}».` : `${names(people)} ${can} поручать мне, каждый в своей группе.`;
      return {said: opened.length < all.length ? "Открыто не всем: в чате уже 50 своих." : "Открыто", done, then: async () => {
        if ([...given.values()].some(chats => chats.size)) ctx.wakeGroups?.();
        if (from.id !== owner) await ctx.tg(owner)("sendMessage", {chat_id: owner,
          text: `${done} Кто открыл: ${clean([from.first_name, from.last_name].filter(Boolean).join(" ")) || from.id}.`}).catch(() => {});
        for (const other of others) await redrawCard(telegramCards(ctx), other).catch(() => {});
        await Promise.allSettled(opened.map(a => a.chat > 0 ? ctx.letIn?.(a.person, a.name) :
          // The agent's answer to the request is the news. Nothing to answer any more: they are told.
          given.get(a.person)!.has(where(a)) ? undefined : reply(ctx, a, `${a.name}, доступ открыт. Повторите, пожалуйста, просьбу.`)));
      }};
    },
    refuse: asks => (asks.forEach(a => a.chat < 0 && store.del(saidKey(bot, a.person))), {said: "Не открываю", done: `${asks.length === 1 ? `${asks[0].name}, ${place(asks[0])}: доступ не открыт` : `Доступ не открыт: ${names(asks)}`}. ${later(asks)}`,
      // In private they are told at once; in a group — when they call the agent again.
      then: async () => { const now = Date.now(); await Promise.allSettled(asks.filter(a => a.chat > 0).map(a => answerStranger(store, {person: String(a.person), place: String(a.chat), at: now, now, outcome: "denied"},
        text => reply(ctx, a, text).then(ok => ({ok, unknown: !ok}))))); }}),
    footer: decider => decider === owner ? WHO_MAY : [],
  };
}

/** A press on a card of one person, sent before 0.9.121. */
async function pressOldCard(ctx: SetupContext, source: CardSource<Ask>, cb: any): Promise<true | undefined> {
  const press = /^aa:([cen]):([a-f0-9]{24})$/.exec(cb.data ?? ""), user = cb.from?.id;
  const a = press && asksOf<Ask>(source).find(a => a.nonce === press[2]);
  if (!a || a.decider !== user || cb.message?.chat?.id !== user || cb.message.message_id !== a.card) return undefined;
  const answer = (text: string) => ctx.tg(user)("answerCallbackQuery", {callback_query_id: cb.id, text}).then(() => {}, () => {});
  const waits = () => { const now = ctx.store.get<Ask>(source.asks + a.id); return now?.nonce === a.nonce && now?.state === "pending"; };
  if (!waits()) { await answer("Уже решено."); return true; }
  if (!await source.may(user, [a], press[1]) || !await canManageGroup(ctx, user, currentGroup(ctx.store, a.chat))) { await answer("Это решает владелец."); return true; }
  if (!waits()) { await answer("Уже решено."); return true; }
  let decision: Decision | undefined;
  ctx.store.atomic(() => { decision = press[1] === "n" ? refuseAll(source, [a]) : source.open(press[1], undefined, [a], cb.from, undefined); });
  if (decision?.done) await ctx.tg(user)("editMessageText", {chat_id: user, message_id: a.card, text: decision.done}).catch(() => {});
  await answer(decision?.said ?? "");
  await decision?.then?.();
  return true;
}

/** Returns true when the update was a button of a card about access: of Telegram's groups or of another channel. */
export async function handleAccessAnswer(ctx: SetupContext, update: any, others: CardSource<any>[] = []): Promise<boolean> {
  const cb = update?.callback_query;
  if (!/^aa:[a-z]:[a-f0-9]{24}(:|$)/.test(cb?.data ?? "")) return false;
  const source = telegramCards(ctx);
  if (await pressOldCard(ctx, source, cb)) return true;
  for (const one of [source, ...others]) if (await pressCard(one, cb)) return true;
  await ctx.tg(cb.from?.id)("answerCallbackQuery", {callback_query_id: cb.id, text: "Эта просьба уже не действует."}).catch(() => {});
  return true;
}

export function tidyAccessAsks(store: Store, bot: number, now: number) {
  for (const {key, value} of store.list<Ask>(prefix(bot))) if (now - value.at >= KEEP) store.del(key);
  for (const {key, value} of store.list<Said>(`access-said:${bot}:`)) {
    const updates = fresh(value.updates, now);
    if (!updates.length) store.del(key); else if (updates.length < value.updates.length) store.put(key, {updates} satisfies Said);
  }
}
/** Now and then: cards that could not be shown, or whose new people nobody was told of. */
export async function remindAccessCards(ctx: SetupContext, now = Date.now()) {
  const source = telegramCards(ctx), at = cardPrefix(ctx.bot);
  for (const {key} of ctx.store.list(at)) await showCard(source, Number(key.slice(at.length)), now).catch(() => false);
}
