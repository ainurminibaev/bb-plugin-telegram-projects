import {addressesAgent, canInvokeGroup, messageTopic, type GroupTopicPolicy} from "./ingress";
import {currentGroup} from "./group-migration";
import type {Store} from "./model";
import {accessList, activeGroupSettings, defaultGroupSettings, effectiveGroupPolicy, groupOnModeration, hasAccess, hasToolsIn,
  groupWorkingTools, openGroupLock, saveGroupSettings, setAccess} from "./rights";
import {canManageGroup, type SetupContext} from "./setup-screens";
import {asksOf, changeAsk, clean, pressCard, refuseAll, showCard, type AccessAsk, type Asked, type CardSource, type Decision} from "./access-card";
import {answerStranger, type AccessOutcome} from "./strangers";

/**
 * С136: a person without access who addresses the agent in its group is not left in silence. They hear in one line what
 * came of it, and the one who decides gets a card with buttons. What the person wrote is neither kept nor passed on.
 * Decides: who added the agent, if they may set up this group; otherwise the owner.
 */
type Ask = AccessAsk & {chat: number; topic: number; message: number; person: number; username?: string;
  /** Of a card sent before 0.9.121, one for each person: its buttons go on working. */ nonce?: string};
const DAY = 86400_000, KEEP = 30 * DAY;
const prefix = (bot: number) => `access-ask:${bot}:`;
const cardPrefix = (bot: number) => `access-card:${bot}:`;
const askKey = (bot: number, person: number) => prefix(bot) + person;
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

async function deciderOf(ctx: SetupContext, chat: number) {
  const by = ctx.store.get<{addedBy?: number}>(`visibility:${ctx.bot}:group:${chat}`)?.addedBy;
  return by && by !== ctx.owner && await canManageGroup(ctx, by, chat) ? by : ctx.owner;
}
const titleOf = (ctx: SetupContext, chat: number) =>
  ctx.store.get<{title?: string}>(`visibility:${ctx.bot}:group:${chat}`)?.title || "группа";

/** Answers a refused call. True when a line was said or a card sent. */
export async function askForAccess(ctx: SetupContext, update: any, now = Date.now()): Promise<boolean> {
  const {store, bot, owner} = ctx;
  const call = refusedCall(store, bot, owner, update, now);
  if (!call) return false;
  const key = askKey(bot, call.person), before = store.get<Ask>(key);
  const line = (outcome: AccessOutcome) => answerStranger(store, {person: String(call.person), place: String(call.chat), at: Number(update.message.date) * 1000, now, outcome},
    text => reply(ctx, call, text).then(ok => ({ok, unknown: !ok})));
  // Refused here before: the one who refused is not asked again.
  if (before?.state === "denied" && currentGroup(store, before.chat) === call.chat) { store.put(key, {...before, at: now} satisfies Ask); return line("denied"); }
  // Asked already and not decided: the same card. A day later it is asked anew.
  if (before?.state === "pending" && now - before.at < DAY) return line("asked");
  const source = telegramCards(ctx);
  let decider = await deciderOf(ctx, call.chat);
  store.put(key, {...call, at: now, state: "asking", decider} satisfies Ask);
  let asked = await showCard(source, decider, now);
  if (!asked && decider !== owner) { changeAsk(source, String(call.person), {decider: decider = owner}); asked = await showCard(source, owner, now); }
  return await line(asked ? "asked" : "unasked") || asked;
}

const reply = (ctx: SetupContext, a: Pick<Ask, "chat" | "topic" | "message">, text: string) => {
  const chat = currentGroup(ctx.store, a.chat);
  return ctx.tg(chat)("sendMessage", {chat_id: chat, text, ...(a.topic && {message_thread_id: a.topic}),
    reply_parameters: {message_id: a.message, allow_sending_without_reply: true}}).then(() => true, () => false);
};

/** Cards about people of Telegram's groups: what they say and what a press on them does. */
function telegramCards(ctx: SetupContext): CardSource<Ask> {
  const {store, bot, owner} = ctx, where = (a: Ask) => currentGroup(store, a.chat);
  const who = (a: Ask) => `${a.name}${a.username ? ` (@${a.username})` : ""}`, names = (asks: Ask[]) => asks.map(a => a.name).join(", ");
  return {
    id: `telegram:${bot}`, store, asks: prefix(bot), card: decider => cardPrefix(bot) + decider, tg: ctx.tg,
    mine: (a, decider) => a.decider === decider && !a.nonce,
    about: a => `${who(a)} обращается ко мне в группе «${titleOf(ctx, a.chat)}»`,
    line: a => `${who(a)}, группа «${titleOf(ctx, a.chat)}»`,
    notes: (a, decider) => {
      const here = !openGroupLock(store), s = activeGroupSettings(store, bot, a.chat) ?? defaultGroupSettings();
      return [...(here ? [`В этом чате — поручать мне только здесь, ${s.data === "chat" || !groupWorkingTools(s) ? "без рабочих инструментов: они в этом чате выключены" : "с рабочими инструментами"}.`] : []),
        ...(decider === owner ? [here ? "Везде — ещё и в личке, и в других моих группах." : "Везде — во всех моих группах, с моими рабочими инструментами."] : [])];
    },
    offers: (asks, decider, one) => {
      const n = one ? "" : ` (${asks.length})`, same = new Set(asks.map(where)).size === 1;
      return [[...(openGroupLock(store) ? [] : [{text: (same ? "В этом чате" : "Каждому в своём чате") + n, act: "c"}]), ...(decider === owner ? [{text: "Везде" + n, act: "e"}] : [])]];
    },
    // The right to decide is checked at the press, not at the asking: it may have been taken away since.
    async may(user, asks, act) {
      if (act === "e" && user !== owner || act === "c" && openGroupLock(store)) return false;
      for (const chat of new Set(asks.map(where))) if (!await canManageGroup(ctx, user, chat)) return false;
      return true;
    },
    open(act, _, asks, from): Decision | undefined {
      if (act !== "c" && act !== "e" || !asks.length) return undefined;
      const by = from.id === owner ? "владелец (просьба о доступе)" : `${clean(from.first_name) || from.id} (просьба о доступе)`;
      const opened = asks.filter(a => {
        const chat = where(a);
        if (act === "e") { if (!hasAccess(store, bot, owner, a.person)) setAccess(store, bot, [...accessList(store, bot), {id: a.person, name: a.name}]); }
        else if (!hasToolsIn(store, bot, owner, chat, a.person)) {
          const here = (activeGroupSettings(store, bot, chat) ?? defaultGroupSettings()).toolsFor ?? [];
          if (here.length >= 50) return false;
          saveGroupSettings(store, bot, chat, {toolsFor: [...here, {id: a.person, name: a.name}]}, by);
        }
        changeAsk({store, asks: prefix(bot)}, String(a.person), {state: "opened"});
        return true;
      });
      if (!opened.length) return {said: "В этом чате уже 50 своих, больше не добавить."};
      const titles = new Set(opened.map(a => titleOf(ctx, where(a)))), can = opened.length > 1 ? "теперь могут" : "теперь может";
      const done = act === "e" ? `${names(opened)} ${can} поручать мне везде.` : titles.size === 1 ? `${names(opened)} ${can} поручать мне в группе «${[...titles][0]}».` : `${names(opened)} ${can} поручать мне, каждый в своей группе.`;
      return {said: opened.length < asks.length ? "Открыто не всем: в чате уже 50 своих." : "Открыто", done, then: async () => {
        if (from.id !== owner) await ctx.tg(owner)("sendMessage", {chat_id: owner,
          text: `${done} Кто открыл: ${clean([from.first_name, from.last_name].filter(Boolean).join(" ")) || from.id}.`}).catch(() => {});
        await Promise.allSettled(opened.map(a => reply(ctx, a, `${a.name}, доступ открыт. Повторите, пожалуйста, просьбу.`)));
      }};
    },
    refuse: asks => ({said: "Не открываю", done: asks.length === 1 ? `${asks[0].name}, группа «${titleOf(ctx, where(asks[0]))}»: доступ не открыт. Передумаете — настройки группы и список доступа в «Мои группы».`
      : `Доступ не открыт: ${names(asks)}. Передумаете — настройки группы и список доступа в «Мои группы».`}),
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
  if (!await source.may(user, [a], press[1])) { await answer("Это решает владелец."); return true; }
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
}
/** Now and then: cards that could not be shown, or whose new people nobody was told of. */
export async function remindAccessCards(ctx: SetupContext, now = Date.now()) {
  const source = telegramCards(ctx), at = cardPrefix(ctx.bot);
  for (const {key} of ctx.store.list(at)) await showCard(source, Number(key.slice(at.length)), now).catch(() => false);
}
