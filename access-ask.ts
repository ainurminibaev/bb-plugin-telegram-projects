import {randomBytes} from "node:crypto";
import {addressesAgent, canInvokeGroup, messageTopic, type GroupTopicPolicy} from "./ingress";
import {currentGroup} from "./group-migration";
import type {Store} from "./model";
import {accessList, activeGroupSettings, defaultGroupSettings, effectiveGroupPolicy, groupOnModeration, hasAccess, hasToolsIn,
  groupWorkingTools, openGroupLock, saveGroupSettings, setAccess} from "./rights";
import {canManageGroup, personOf, type SetupContext} from "./setup-screens";

/**
 * С136: a person without access who addresses the agent in its group is not left in silence. They get one short line a day
 * saying whom to ask, and the one who decides gets a card with buttons. What the person wrote is neither kept nor passed on.
 * Decides: who added the agent, if they may set up this group; otherwise the owner.
 */
type Ask = {nonce: string; at: number; chat: number; topic: number; message: number; person: number; name: string; username?: string;
  state: "asking" | "pending" | "opened" | "denied"; decider?: number; card?: number};
const DAY = 86400_000, KEEP = 30 * DAY;
/** A busy group must not flood the one who decides: people past this number a day still get their line. */
const CARDS_A_DAY = 10;
const prefix = (bot: number) => `access-ask:${bot}:`;
const askKey = (bot: number, person: number) => prefix(bot) + person;
const clean = (v: unknown) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 64);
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
  if (before && now - before.at < DAY) return false;
  const row: Ask = {...call, nonce: randomBytes(12).toString("hex"), at: now, state: "asking"};
  store.put(key, row);   // before any sending: a restart or a second message must not repeat it
  const cardsToday = store.list<Ask>(prefix(bot)).filter(({value: a}) => a.card && a.chat === call.chat && now - a.at < DAY).length;
  let decider = await deciderOf(ctx, call.chat), asked = false;
  // Refused here before: the person hears whom to ask, the one who refused is not asked again.
  const refused = before?.state === "denied" && currentGroup(store, before.chat) === call.chat;
  if (!refused && cardsToday < CARDS_A_DAY) {
    asked = await sendCard(ctx, key, row, decider);
    if (!asked && decider !== owner) { decider = owner; asked = await sendCard(ctx, key, row, owner); }
  }
  if (refused) store.put(key, {...row, state: "denied"} satisfies Ask);
  // Named only when they are in this chat themselves: outsiders are not told who stands behind the agent.
  const here = await ctx.tg(call.chat)<{status?: string}>("getChatMember", {chat_id: call.chat, user_id: decider})
    .then((r) => ["creator", "administrator", "member", "restricted"].includes(r?.status ?? ""), () => false);
  const who = here ? await personOf(ctx, call.chat, decider).catch(() => "") : "";
  const line = `Пока не могу взять: поручать мне здесь могут не все. Доступ открывает ${who || "мой куратор"}` +
    (asked ? ". Просьба уже отправлена." : ".");
  const said = await reply(ctx, row, line);
  return said || asked;
}

const reply = (ctx: SetupContext, a: Ask, text: string) => {
  const chat = currentGroup(ctx.store, a.chat);
  return ctx.tg(chat)("sendMessage", {chat_id: chat, text, ...(a.topic && {message_thread_id: a.topic}),
    reply_parameters: {message_id: a.message, allow_sending_without_reply: true}}).then(() => true, () => false);
};

async function sendCard(ctx: SetupContext, key: string, row: Ask, decider: number) {
  const here = !openGroupLock(ctx.store), all = decider === ctx.owner;
  const s = activeGroupSettings(ctx.store, ctx.bot, row.chat) ?? defaultGroupSettings();
  const lines = [`${row.name}${row.username ? ` (@${row.username})` : ""} обращается ко мне в группе «${titleOf(ctx, row.chat)}», но доступа ко мне пока нет. Открыть?`, "",
    ...(here ? [`В этом чате — поручать мне только здесь, ${s.data === "chat" || !groupWorkingTools(s) ? "без рабочих инструментов: они в этом чате выключены" : "с рабочими инструментами"}.`] : []),
    ...(all ? [here ? "Везде — ещё и в личке, и в других моих группах." : "Везде — во всех моих группах, с моими рабочими инструментами."] : [])];
  try {
    const sent = await ctx.tg(decider)<{message_id: number}>("sendMessage", {chat_id: decider, text: lines.join("\n"), reply_markup: {inline_keyboard: [
      [...(here ? [{text: "В этом чате", callback_data: `aa:c:${row.nonce}`}] : []), ...(all ? [{text: "Везде", callback_data: `aa:e:${row.nonce}`}] : [])],
      [{text: "Не открывать", callback_data: `aa:n:${row.nonce}`}]]}});
    Object.assign(row, {state: "pending", decider, card: sent.message_id});
    ctx.store.put(key, row);
    return true;
  } catch { return false; }
}

/** Returns true when the update was a button of the card. */
export async function handleAccessAnswer(ctx: SetupContext, update: any): Promise<boolean> {
  const cb = update?.callback_query, action = /^aa:([cen]):([a-f0-9]{24})$/.exec(cb?.data ?? "");
  if (!action) return false;
  const {store, bot, owner} = ctx, user = cb.from?.id, [, choice, nonce] = action;
  const answer = (text: string) => ctx.tg(user)("answerCallbackQuery", {callback_query_id: cb.id, text}).catch(() => {});
  const found = store.list<Ask>(prefix(bot)).find(({value: a}) => a.nonce === nonce);
  if (!found || found.value.decider !== user || cb.message?.chat?.id !== user || cb.message.message_id !== found.value.card) {
    await answer("Эта просьба уже не действует."); return true;
  }
  const a = found.value, chat = currentGroup(store, a.chat), title = titleOf(ctx, chat);
  const show = (text: string) => ctx.tg(user)("editMessageText", {chat_id: user, message_id: a.card, text}).catch(() => {});
  if (a.state !== "pending") { await answer("Уже решено."); return true; }
  // The right to decide is checked at the press, not at the asking: it may have been taken away since.
  if (!(await canManageGroup(ctx, user, chat)) || (choice === "e" && user !== owner) || (choice === "c" && openGroupLock(store))) {
    await answer("Это решает владелец."); return true;
  }
  if (choice === "n") {
    store.put(found.key, {...a, state: "denied"} satisfies Ask);
    await show(`${a.name}, группа «${title}»: доступ не открыт. Передумаете — настройки группы и список доступа в «Мои группы».`);
    await answer("Не открываю"); return true;
  }
  const s = activeGroupSettings(store, bot, chat) ?? defaultGroupSettings(), here = s.toolsFor ?? [];
  if (choice === "c" && !hasToolsIn(store, bot, owner, chat, a.person) && here.length >= 50) {
    await answer("В этом чате уже 50 своих, больше не добавить."); return true;
  }
  const by = user === owner ? "владелец (просьба о доступе)" : `${clean(cb.from?.first_name) || user} (просьба о доступе)`;
  store.atomic(() => {
    if (choice === "e") {
      if (!hasAccess(store, bot, owner, a.person)) setAccess(store, bot, [...accessList(store, bot), {id: a.person, name: a.name}]);
    } else if (!hasToolsIn(store, bot, owner, chat, a.person)) saveGroupSettings(store, bot, chat, {toolsFor: [...here, {id: a.person, name: a.name}]}, by);
    store.put(found.key, {...a, state: "opened"} satisfies Ask);
  });
  const done = choice === "e" ? `${a.name} теперь может поручать мне везде.` : `${a.name} теперь может поручать мне в группе «${title}».`;
  await show(done);
  await answer("Открыто");
  if (user !== owner) await ctx.tg(owner)("sendMessage", {chat_id: owner,
    text: `${done} Кто открыл: ${clean([cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(" ")) || user}.`}).catch(() => {});
  await reply(ctx, {...a, chat}, `${a.name}, доступ открыт. Повторите, пожалуйста, просьбу.`);
  return true;
}

export function tidyAccessAsks(store: Store, bot: number, now: number) {
  for (const {key, value} of store.list<Ask>(prefix(bot))) if (now - value.at >= KEEP) store.del(key);
}
