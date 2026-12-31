import { ADD_REFUSED, peopleClosed } from "./people-gate";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { GroupTopicPolicy } from "./ingress";
import { groupMemory } from "./archive-access";
import { privacyKey } from "./group-visibility";
import { currentGroup } from "./group-migration";
import { checkBotGroupRights } from "./bot-rights";
import type { Store, Telegram } from "./model";
import { changeChannelAccess, channelAccessRows } from "./channels/access";
import { introModeKey, type IntroMode } from "./group-presentation";
import {
  accessList, activeGroupSettings, groupOnModeration, installKind, defaultGroupSettings, groupSettings, hasAccess, mayChangeRules, openGroupLock, saveGroupSettings, markOwnerMemoryChoice, setSettingsActor, setAccess, saveDataAccess, DATA_ACCESS_LABEL, DATA_ACCESS_HINT, workingToolsLine,
  pendingGroupKey, type GroupSettings, type MembersMode, type DataAccess,
} from "./rights";

/**
 * Setup screens in the administrator's private chat: who may give the bot tasks, the groups
 * it is in, and one screen per group. No IDs, versions or internal names. Every tap saves.
 */
type Membership = { chat: number; title: string; administrator: boolean; inviter?: number; event: number; joined?: number; addedBy?: number };
type Button = { text: string; callback_data?: string; url?: string };
export type PendingGroupApproval = {
  chat: number;
  title: string;
  inviterId: number;
  inviterName: string;
  date: number;
  seesAll: boolean;
  status: "pending" | "configuring" | "denied";
};

export {pendingGroupKey} from "./rights";

export type SetupContext = {
  store: Store;
  sdk?: Pick<BbPluginApi["sdk"], "threads">;
  bot: number;
  botUsername: string;
  owner: number;
  tg: (chat: number) => Telegram;
  /** Topic names the employee repository lets a group hear about. */
  zones: string[];
  /** One line of the employee's role; empty for a personal assistant. */
  role: string;
  /** Д1: invoked when the owner approves a group where an approved user added the bot; mode — how to introduce myself. */
  onApproveGroup?: (pending: PendingGroupApproval, mode?: IntroMode) => Promise<void>;
  /** С136: this agent's working tools in people's words, from the platform; undefined — it did not say. */
  workingTools?: () => Promise<string[] | undefined>;
  /** The owner let in a person who wrote in private: their conversation is made and the agent writes first. */
  letIn?: (person: number, name: string) => Promise<unknown>;
  /** The owner has changed the access of people of other channels: requests that waited for it go on at once. */
  wakeChannels?: () => void;
  /** A request that waited for the access has been given to the agent. */
  wakeGroups?: () => void;
  /** When somebody last wrote in the group, ms (0 — never); undefined — the archive cannot be read. */
  lastMessage?: (chat: number) => number | undefined;
};

const memberships = (store: Store, bot: number) =>
  store.list<Membership>(`visibility:${bot}:group:`).map((r) => r.value).sort((a, b) => a.title.localeCompare(b.title));
const membership = (store: Store, bot: number, chat: number) => store.get<Membership>(`visibility:${bot}:group:${chat}`);
const addToGroupUrl = (username: string) => `https://t.me/${username}?startgroup=setup`;

const WHO_LINE = { access: "только те, кто может мне поручать", all: "все участники" } as const;
const WHO_BUTTON = { access: "Обращаются: только кто может поручать", all: "Обращаются: все участники" } as const;
const REPLY_LINE = { mention: "когда меня отметили или ответили мне", auto: "сам, когда это уместно" } as const;
const REPLY_BUTTON = { mention: "Отвечаю: когда отметили", auto: "Отвечаю: сам, когда уместно" } as const;
const ownerNoMentionButton = (s: GroupSettings) => `Владельцу без отметки: ${s.ownerNoMention === true ? "вкл" : "выкл"}`;
const MEMBERS_LINE: Record<MembersMode, string> = { silent: "не отвечаю", read: "отвечаю и смотрю данные", propose: "отвечаю, смотрю данные и предлагаю действия" };
const MEMBERS_BUTTON: Record<MembersMode, string> = { silent: "Остальным: не отвечаю", read: "Остальным: отвечаю и смотрю данные", propose: "Остальным: ещё предлагаю действия" };
const MEMBERS_HINT: Record<MembersMode, string> = {
  silent: "Тем, кто не может мне поручать, я здесь не отвечаю.",
  read: "Отвечаю на вопросы и сам смотрю задачи и документы. Ничего не меняю без согласия того, кто может мне поручать.",
  propose: "Отвечаю, смотрю задачи и документы и предлагаю, что сделать. Делаю только с согласия того, кто может мне поручать.",
};
const NEXT_MEMBERS: Record<MembersMode, MembersMode> = { silent: "read", read: "propose", propose: "silent" };
export const ASSISTANT_LOCK =
  "Я личный помощник и работаю с личными файлами владельца. Пока для групп нет отдельного исполнителя под другим пользователем, обращаться ко мне здесь могут только те, кто может мне поручать.";
const lockText = (lock?: "codex" | "assistant") => lock === "codex" ? CODEX_LOCK : lock === "assistant" ? ASSISTANT_LOCK : undefined;
export const CODEX_LOCK =
  "Я работаю на Codex. Пока не проверено, что посторонний у меня ничего не изменит, обращаться ко мне здесь могут только те, кто может мне поручать.";

export function shortState(s: GroupSettings, locked = false) {
  return !locked && s.who === "all" && s.members !== "silent" ? "отвечаю всем" : "отвечаю только своим";
}

/** «Ковальский подключён к организации „…“» — from the install's settings; without them a neutral line (С102). */
export function connectedLine(name?: string, organization?: string) {
  const who = name ? name + " подключён" : "Я подключён";
  return organization ? `${who} к организации «${organization}».` : (name ? who + "." : "Готово, я подключён.");
}

export function welcomeScreen(ctx: Pick<SetupContext, "role" | "botUsername"> & { privacy?: boolean; employee?: boolean;
  organization?: string; name?: string }) {
  return {
    text: [(ctx.employee ? connectedLine(ctx.name, ctx.organization) : "Готово, я подключён.") + (ctx.role ? " " + ctx.role : ""),
      "Сейчас поручения мне можете давать только вы.",
      ctx.employee ? "Напишите, чем помочь, — или добавьте меня в рабочую группу." :
        "Дальше: добавьте меня в рабочую группу — я сразу пришлю, как её настроить.",
      // An employee's privacy mode is the installer's business, not the owner's (С102).
      ...(ctx.employee ? [] : ["",
      ctx.privacy === false
        ? "Режим приватности у меня выключен: в группах я вижу всю переписку, а что из неё обрабатывать, решают настройки группы."
        : "Режим приватности у меня включён: в группах я вижу только ответы на мои сообщения и команды. Выключите его в @BotFather → /setprivacy → Disable, затем добавьте меня в группы заново — тогда меня можно отмечать и я вижу переписку, а что обрабатывать, решают настройки группы."]),
    ].join("\n"),
    reply_markup: { inline_keyboard: [
      [{ text: "➕ Добавить в группу", url: addToGroupUrl(ctx.botUsername) }],
      [{ text: "👥 Кто может мне поручать", callback_data: "rs:a" }],
      [{ text: "Мои группы", callback_data: "rs:l" }],
    ] },
  };
}

export function accessScreen(store: Store, bot: number) {
  const people = accessList(store, bot), channels = channelAccessRows(store);
  return {
    text: ["Поручать мне могут:", "• вы", ...people.map((p) => "• " + p.name), ...channels.lines,
      "Они могут давать мне поручения в группах и решают, разрешить ли действие по просьбе остальных участников. Остальным я в личке не отвечаю.", ...channels.notes].join("\n"),
    reply_markup: { inline_keyboard: [
      [{ text: "➕ Добавить человека", callback_data: "rs:aa" }],
      ...people.map((p) => [{ text: "✖ " + p.name, callback_data: "rs:ar:" + p.id }]),
      ...channels.buttons,
      [{ text: "Готово", callback_data: "rs:ad" }],
    ] as Button[][] },
  };
}

export function groupsScreen(store: Store, bot: number, botUsername: string, visible: (m: Membership) => boolean = () => true) {
  const groups = memberships(store, bot).filter(visible);
  if (!groups.length)
    return { text: "Меня пока нет ни в одной группе.",
      reply_markup: { inline_keyboard: [[{ text: "➕ Добавить в группу", url: addToGroupUrl(botUsername) }]] } };
  return {
    text: "Группы, где я есть:",
    reply_markup: { inline_keyboard: groups.map((g) => [{
      text: `${g.title} — ${shortState(activeGroupSettings(store, bot, g.chat) ?? defaultGroupSettings(), openGroupLock(store) === "assistant")}`,
      callback_data: "rs:g:" + g.chat,
    }]) },
  };
}

export function groupScreen(title: string, chat: number, s: GroupSettings, lock?: "codex" | "assistant", employee = false) {
  const who = lock ? "access" : s.who;
  // An employee answers every member of an open group as someone who may give tasks.
  const membersAreAccess = employee && who === "all";
  const lines = [
    `Группа «${title}»`,
    "Ко мне обращаются: " + WHO_LINE[who],
    "Отвечаю: " + REPLY_LINE[s.reply],
    ...(s.reply === "mention" ? ["Владельцу: " + (s.ownerNoMention === true ? "отвечаю и без отметки, когда реплика мне" : "по отметке или ответу на моё сообщение, как всем")] : []),
    membersAreAccess ? "Все участники группы могут мне поручать." : "Остальным участникам: " + (who === "access" ? "не отвечаю, пока ко мне обращаются только те, кто может поручать" : MEMBERS_LINE[s.members]),
    ...(who === "all" && !membersAreAccess ? [MEMBERS_HINT[s.members]] : []),
    "Можно рассказывать: " + (s.zones.length ? s.zones.join(", ") : "всё, что относится к работе группы"),
    "Заметка: " + (s.note || "—"),
    "Доступ к данным: " + (s.data ? `${DATA_ACCESS_LABEL[s.data]} — ${DATA_ACCESS_HINT[s.data]}` : "не выбран"),
    "Кто может мне поручать, всегда может попросить сделать что-то и ответить сюда.",
    ...(lock ? ["", lockText(lock)!] : []),
  ];
  const rows: Button[][] = [
    [{ text: lock ? WHO_BUTTON.access + " 🔒" : WHO_BUTTON[s.who], callback_data: `rs:w:${chat}` }],
    [{ text: REPLY_BUTTON[s.reply], callback_data: `rs:r:${chat}` }],
    ...(s.reply === "mention" ? [[{ text: ownerNoMentionButton(s), callback_data: `rs:o:${chat}` }]] : []),
    ...(who === "all" && !membersAreAccess ? [[{ text: MEMBERS_BUTTON[s.members], callback_data: `rs:m:${chat}` }]] : []),
    [{ text: "Что можно рассказывать ›", callback_data: `rs:z:${chat}` }],
    [{ text: "✏️ Заметка", callback_data: `rs:n:${chat}` }],
    [{ text: "Доступ к данным ›", callback_data: `rs:cx:${chat}` }],
    [{ text: "Готово", callback_data: `rs:d:${chat}` }],
  ];
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
}

export function zonesScreen(title: string, chat: number, s: GroupSettings, zones: string[]) {
  if (!zones.length)
    return { text: `Для «${title}» темы не заданы: в настройках сотрудника нет списка тем. Я рассказываю всё, что относится к работе группы.`,
      reply_markup: { inline_keyboard: [[{ text: "← Назад", callback_data: `rs:g:${chat}` }]] } };
  return {
    text: `Что можно рассказывать в «${title}»?\nОтметьте темы. Остальное здесь не обсуждаю.`,
    reply_markup: { inline_keyboard: [
      ...zones.map((z, i) => [{ text: (s.zones.includes(z) ? "✅ " : "▫️ ") + z, callback_data: `rs:zt:${chat}:${i}` }]),
      [{ text: "← Назад", callback_data: `rs:g:${chat}` }],
    ] },
  };
}

export function noteScreen(chat: number) {
  return {
    text: "Напишите заметку одним сообщением, например «здесь кладовщики, отвечай проще». Это пояснение для меня, а не разрешение: кто и что может, заметка не меняет.",
    reply_markup: { inline_keyboard: [[{ text: "Удалить заметку", callback_data: `rs:nd:${chat}` }, { text: "Отмена", callback_data: `rs:g:${chat}` }]] },
  };
}

/** Short plain-Russian group choice line used on Step 2 and the final summary card. */
export function shortGroupChoice(s: GroupSettings, locked?: "assistant") {
  const who = s.who === "all" && !locked ? "отвечаю всем" : "отвечаю допущенным";
  const reply = s.reply === "mention" ? "по отметке" : "по смыслу";
  return `${who}, ${reply}${s.reply === "mention" && s.ownerNoMention === true ? "; владельцу можно без отметки" : ""}` +
    (s.data ? `; данные: «${DATA_ACCESS_LABEL[s.data]}»` : "");
}

const DATA_CODE: Record<DataAccess, string> = { internal: "i", insiders: "s", chat: "c" };
/** The pressed button: «i», «s», «c»; a card sent before С136 — «w» (work chat) or «g» (general view, the stricter one). */
export const dataAccessOfCode = (code?: string): DataAccess | undefined =>
  code === "i" || code === "w" ? "internal" : code === "s" ? "insiders" : code === "c" || code === "g" ? "chat" : undefined;
/** С152: people named for this chat only. */
const ownHere = (s: GroupSettings) => s.toolsFor?.length && s.data !== "chat" ? [`Свои в этом чате: ${s.toolsFor.map((p) => p.name).join(", ")}.`] : [];
const dataAccessLines = () => (Object.keys(DATA_ACCESS_LABEL) as DataAccess[]).map((d) => `• ${DATA_ACCESS_LABEL[d]} — ${DATA_ACCESS_HINT[d]}.`);

/** Step 2 card: the chat's data access, which also decides how I introduce myself there (С113, С136). */
export function groupConfirmScreen(title: string, chat: number, s: GroupSettings, locked?: "assistant", tools?: string[]) {
  return {
    text: [`Настройки группы «${title}»: ${shortGroupChoice(s, locked)}.`, "",
      "Кто в этом чате и какие данные мне здесь можно?",
      ...dataAccessLines(), workingToolsLine(tools),
      "В «только этот чат» я представлюсь коротко, тем, что доступно в этом чате; иначе — полностью, с кнопкой о своих возможностях.",
      "Поменять можно позже: «Поменять настройки»."].join("\n"),
    reply_markup: {
      inline_keyboard: [
        ...(Object.keys(DATA_ACCESS_LABEL) as DataAccess[]).map((d) => [{ text: DATA_ACCESS_LABEL[d], callback_data: `rs:cf:${chat}:${DATA_CODE[d]}` }]),
        [{ text: "Поменять настройки", callback_data: `rs:ce:${chat}` }],
      ],
    },
  };
}

/** С136: the chat's data access, changed later from the settings. */
export function dataAccessScreen(title: string, chat: number, s: GroupSettings, tools?: string[]) {
  return {
    text: [`Доступ к данным в «${title}»`, ...dataAccessLines(), workingToolsLine(tools),
      ...ownHere(s)].join("\n"),
    reply_markup: { inline_keyboard: [
      ...(Object.keys(DATA_ACCESS_LABEL) as DataAccess[]).map((d) => [{ text: (s.data === d ? "✅ " : "") + DATA_ACCESS_LABEL[d], callback_data: `rs:cy:${chat}:${DATA_CODE[d]}` }]),
      [{ text: "← Назад", callback_data: `rs:ce:${chat}` }],
    ] },
  };
}

/** Final summary line after confirmation/reconfiguration; «Поменять» returns to the toggles later. */
export function groupDoneScreen(title: string, chat: number, s: GroupSettings, locked?: "assistant") {
  return {
    text: `Группа «${title}»: ${shortGroupChoice(s, locked)}.`,
    reply_markup: { inline_keyboard: [[{ text: "Поменять", callback_data: `rs:ce:${chat}` }]] },
  };
}

/** Compact single-screen group toggles, reusable later from «Поменять». */
export function compactGroupScreen(
  _ctx: Pick<SetupContext, "store" | "bot">,
  title: string,
  chat: number,
  s: GroupSettings,
  opts: { locked?: "assistant" } = {},
) {
  const whoOpen = s.who === "all" && !opts.locked;
  const whoLabel = whoOpen ? "все участники" : "только допущенные";
  const replyLabel = s.reply === "mention" ? "по отметке или ответу на моё сообщение" : "по смыслу";
  const rows: Button[][] = [];
  if (!opts.locked) {
    rows.push([{ text: whoOpen ? "Кто: все → допущенные" : "Кто: допущенные → все", callback_data: `rs:cw:${chat}` }]);
  }
  rows.push([{ text: s.reply === "mention" ? "Когда: по отметке → по смыслу" : "Когда: по смыслу → по отметке", callback_data: `rs:cr:${chat}` }]);
  if (s.reply === "mention") rows.push([{ text: ownerNoMentionButton(s), callback_data: `rs:co:${chat}` }]);
  // С136: one data access setting instead of the working tools and memory switches.
  const dataLabel = s.data ? DATA_ACCESS_LABEL[s.data] : "не выбран";
  rows.push([{ text: `Доступ к данным: ${dataLabel} ›`, callback_data: `rs:cx:${chat}` }]);
  rows.push([{ text: "Готово", callback_data: `rs:cd:${chat}` }]);
  return {
    text: [`Группа «${title}»`, `• Кто обращается: ${whoLabel}`, `• Когда отвечаю: ${replyLabel}`,
      `• Доступ к данным: ${s.data ? `${dataLabel} — ${DATA_ACCESS_HINT[s.data]}` : (s.dataAsBefore ? "как было до этой настройки (рабочие инструменты и память — по своим выключателям)" : "не выбран — сужу по составу чата, при сомнении данных не выношу")}`,
      ...ownHere(s).map((line) => "• " + line)].join("\n"),
    reply_markup: { inline_keyboard: rows },
  };
}

function initNewGroupSettings(ctx: Pick<SetupContext, "store" | "bot">, chat: number): GroupSettings {
  const existing = groupSettings(ctx.store, ctx.bot, chat);
  if (existing) return existing;
  const d = activeGroupSettings(ctx.store, ctx.bot, chat) ?? defaultGroupSettings();
  if (installKind(ctx.store) === "employee") {
    return saveGroupSettings(ctx.store, ctx.bot, chat, { who: d.who, reply: d.reply, members: d.members }, "мост при добавлении в группу");
  }
  return d;
}

/** Д1 Step 1: someone else (a person with access or, 21.12, without it) added the bot — ask owner [Одобрить] [Отклонить]. */
export async function requestGroupApproval(
  ctx: SetupContext,
  pending: Omit<PendingGroupApproval, "status">,
): Promise<boolean> {
  const key = pendingGroupKey(ctx.bot, pending.chat);
  const existing = ctx.store.get<PendingGroupApproval>(key);
  if (existing && existing.status !== "denied" && existing.inviterId === pending.inviterId && existing.date === pending.date) {
    return false;
  }
  initNewGroupSettings(ctx, pending.chat);
  const record: PendingGroupApproval = { ...pending, status: "pending" };
  ctx.store.put(key, record);
  await ctx.tg(ctx.owner)("sendMessage", {
    chat_id: ctx.owner,
    text: `${pending.inviterName} добавил меня в группу «${pending.title}»` +
      (hasAccess(ctx.store, ctx.bot, ctx.owner, pending.inviterId) ? "" : ". Доступа ко мне у него нет: без вашего одобрения я там не работаю."),
    reply_markup: {
      inline_keyboard: [[
        { text: "Одобрить", callback_data: `rs:ga:${pending.chat}` },
        { text: "Отклонить", callback_data: `rs:gd:${pending.chat}` },
      ]],
    },
  });
  // Only someone who may talk to me gets a private note; a stranger is not written to.
  if (pending.inviterId !== ctx.owner && hasAccess(ctx.store, ctx.bot, ctx.owner, pending.inviterId)) {
    await ctx.tg(pending.inviterId)("sendMessage", {
      chat_id: pending.inviterId,
      text: "Я на модерации у владельца, подключусь после одобрения. Если что — пишите.",
    }).catch(() => {});
  }
  return true;
}

/** Step 2 directly when the owner themselves adds the bot: confirm settings or change toggles before group intro. */
export async function requestGroupSetup(
  ctx: SetupContext,
  pending: Omit<PendingGroupApproval, "status">,
): Promise<boolean> {
  const key = pendingGroupKey(ctx.bot, pending.chat);
  const existing = ctx.store.get<PendingGroupApproval>(key);
  if (existing?.status === "configuring" && existing.date === pending.date) {
    return false;
  }
  const s = initNewGroupSettings(ctx, pending.chat);
  const record: PendingGroupApproval = { ...pending, status: "configuring" };
  ctx.store.put(key, record);
  const lock = openGroupLock(ctx.store);
  await ctx.tg(ctx.owner)("sendMessage", {
    chat_id: ctx.owner,
    ...groupConfirmScreen(pending.title, pending.chat, s, lock, await toolsOf(ctx)),
  });
  return true;
}

const ownerKnowsKey = (bot: number, chat: number) => `rights:${bot}:owner-knows:${chat}`;

function markGroupAddedNotified(ctx: Pick<SetupContext, "store" | "bot">, chat: number) {
  const g = membership(ctx.store, ctx.bot, chat);
  if (!g) return;
  const privacy = ctx.store.get<boolean>(privacyKey(ctx.bot));
  const visible = g.administrator || privacy === false;
  ctx.store.put(`rights:${ctx.bot}:added:${chat}`, JSON.stringify([g.event, visible]));
  if (g.joined !== undefined) ctx.store.put(ownerKnowsKey(ctx.bot, chat), g.joined);   // the owner approved it himself
}

/** Screen 3: compact card when the bot joins a group (pending-approval groups are skipped until owner approves). */
export async function notifyGroupsAdded(ctx: SetupContext) {
  const privacy = ctx.store.get<boolean>(privacyKey(ctx.bot));
  for (const g of memberships(ctx.store, ctx.bot)) {
    if (ctx.store.get<PendingGroupApproval>(pendingGroupKey(ctx.bot, g.chat))) continue;
    // 21.12: an employee's group added before by someone without access was never bound: the owner gets the card now.
    if (installKind(ctx.store) === "employee" && g.inviter && g.inviter !== ctx.owner && !hasAccess(ctx.store, ctx.bot, ctx.owner, g.inviter) &&
        !ctx.store.list(`group:policy:${g.chat}:`).length) {
      const who = await ctx.tg(g.chat)<{ user?: { first_name?: string; last_name?: string; username?: string } }>("getChatMember", { chat_id: g.chat, user_id: g.inviter }).catch(() => undefined);
      const inviterName = [who?.user?.first_name, who?.user?.last_name].filter(Boolean).join(" ") || (who?.user?.username ? "@" + who.user.username : "Участник группы");
      await requestGroupApproval(ctx, { chat: g.chat, title: g.title, inviterId: g.inviter, inviterName,
        date: g.event ?? 0, seesAll: g.administrator || ctx.store.get<boolean>(privacyKey(ctx.bot)) === false }).catch(() => {});
      continue;
    }
    // Once per joining, whatever changes in the bot's rights there; a failed message is sent on the next pass.
    if (g.joined !== undefined && g.addedBy && g.addedBy !== ctx.owner && hasAccess(ctx.store, ctx.bot, ctx.owner, g.addedBy)) {
      const known = ownerKnowsKey(ctx.bot, g.chat), knows = ctx.store.get<number | string>(known);
      if (knows !== g.joined && knows !== "moved" && await tellOwnerOfGroup(ctx, g.chat, g.title, initNewGroupSettings(ctx, g.chat),
        { added: await personOf(ctx, g.chat, g.addedBy) })) ctx.store.put(known, g.joined);
    }
    const key = `rights:${ctx.bot}:added:${g.chat}`;
    const visible = g.administrator || privacy === false;
    const signature = JSON.stringify([g.event, visible]);
    if (ctx.store.get(key) === signature) continue;
    // The same group under its new number: nothing new to tell.
    if (ctx.store.get(key) === "moved") { ctx.store.put(key, signature); continue; }
    const rights = await checkBotGroupRights(ctx.tg(g.chat), ctx.bot, ctx.botUsername, g.chat, { title: g.title });
    const recipient = g.inviter && hasAccess(ctx.store, ctx.bot, ctx.owner, g.inviter) ? g.inviter : ctx.owner;
    let s = initNewGroupSettings(ctx, g.chat);
    if (!s.memory) {
      // Only the owner and the bot: one memory with everything else. Other people: this group's own memory.
      const count = await ctx.tg(g.chat)<number>("getChatMemberCount", { chat_id: g.chat }).catch(() => undefined);
      s = saveGroupSettings(ctx.store, ctx.bot, g.chat, { memory: typeof count === "number" && count <= 2 ? "shared" : "separate" }, "мост при добавлении в группу");
    }
    const lines = [`Подключился к «${g.title}»: ${summaryLine(ctx, s)}.`];
    if (g.addedBy && g.addedBy !== ctx.owner && recipient === ctx.owner) lines.push(`Кто добавил: ${await personOf(ctx, g.chat, g.addedBy)}.`);
    if (!visible)
      lines.push("Чтобы я видел обсуждение, а не только обращения ко мне, сделайте меня администратором группы.");
    if (!rights.ok && !rights.error && rights.hint) lines.push(rights.hint);
    // С136: no data access value yet — the three values on this same notice, so the owner is not asked twice.
    const choose = s.data ? [] : dataAccessScreen(g.title, g.chat, s).reply_markup.inline_keyboard.slice(0, 3);
    if (choose.length) lines.push("Доступ к данным в этом чате:", ...dataAccessLines(), workingToolsLine(await toolsOf(ctx)));
    try {
      await ctx.tg(recipient)("sendMessage", { chat_id: recipient, text: lines.join("\n"), reply_markup: { inline_keyboard: [...choose, [
        { text: "Поменять", callback_data: "rs:ce:" + g.chat },
      ]] } });
      ctx.store.put(key, signature);
      if (choose.length) ctx.store.put(dataAskedKey(ctx.bot, g.chat), Date.now());
    } catch { continue; /* retried on the next pass */ }
    // Only a group the bot has just joined: an update never posts into an existing group.
    if (visible) await announceInGroup(ctx, g.chat, s);
  }
  await askMissingDataAccess(ctx);
}

/** Asked about the working tools too (0.9.114): the earlier card and «как было» said nothing about them. */
const dataAskedKey = (bot: number, chat: number) => `rights:${bot}:data-asked-tools:${chat}`;
const toolsOf = async (ctx: Pick<SetupContext, "workingTools">) => ctx.workingTools?.().catch(() => undefined);
const QUIET_MS = 30 * 86400_000;

/**
 * С136: a group with no data access value — never chosen, or kept «как было» — gets one card in the owner's private
 * chat with the three values and what the working tools are. The platform gives them only where the value is chosen, so
 * the question comes before the work there stops. Asked once per group; a group silent for a month waits until someone
 * writes there.
 */
export async function askMissingDataAccess(ctx: SetupContext) {
  for (const g of memberships(ctx.store, ctx.bot)) {
    const asked = dataAskedKey(ctx.bot, g.chat);
    if (ctx.store.get(asked) || ctx.store.get(pendingGroupKey(ctx.bot, g.chat)) || groupOnModeration(ctx.store, ctx.bot, g.chat)) continue;
    const s = activeGroupSettings(ctx.store, ctx.bot, g.chat) ?? defaultGroupSettings();
    const bound = ctx.store.list<GroupTopicPolicy>(`group:policy:${g.chat}:`).some((p) => p.value.botId === ctx.bot);
    if (s.data || !bound || Date.now() - (ctx.lastMessage?.(g.chat) ?? Date.now()) > QUIET_MS) continue;
    const screen = dataAccessScreen(g.title, g.chat, s);
    try {
      await ctx.tg(ctx.owner)("sendMessage", { chat_id: ctx.owner, reply_markup: screen.reply_markup,
        text: [`В группе «${g.title}» не выбран доступ к данным. Кто в этом чате и что мне здесь можно?`,
          ...dataAccessLines(), workingToolsLine(await toolsOf(ctx)),
          (s.workingTools ?? s.who === "access") ? "Пока не выбрано, действует прежняя настройка: рабочие инструменты там включены."
            : "Пока не выбрано, рабочие инструменты там выключены или выключатся с ближайшим обновлением."].join("\n") });
      ctx.store.put(asked, Date.now());
    } catch { /* retried on the next pass */ }
  }
}

export async function personOf(ctx: SetupContext, chat: number, id: number) {
  const known = accessList(ctx.store, ctx.bot).find((p) => p.id === id)?.name;
  if (known) return known;
  const m = await ctx.tg(chat)<{ user?: { first_name?: string; last_name?: string } }>("getChatMember", { chat_id: chat, user_id: id }).catch(() => undefined);
  return [m?.user?.first_name, m?.user?.last_name].filter(Boolean).join(" ") || "Участник группы";
}

/**
 * С136 (владелец, 24.12): the owner always learns about a new group, also when someone else added me or chose the data
 * access: who did it, what access is set, who may talk to me. The first choice completes the same message.
 */
async function tellOwnerOfGroup(ctx: SetupContext, chat: number, title: string, s: GroupSettings, by: { added?: string; chose?: string }): Promise<boolean> {
  const key = `rights:${ctx.bot}:owner-told:${chat}`, told = by.chose ? ctx.store.get<{ message: number; added: string }>(key) : undefined;
  const added = by.added ?? told?.added;
  const text = [added ? `Меня добавили в группу «${title}».` : `В группе «${title}» поменяли доступ к данным.`,
    ...(added ? [`• Кто добавил: ${added}`] : []),
    `• Доступ к данным: ${s.data ? `${DATA_ACCESS_LABEL[s.data]} — ${DATA_ACCESS_HINT[s.data]}` : "ещё не выбран"}`,
    ...(by.chose ? [`• Кто выбрал: ${by.chose}`] : []),
    `• Обращаться ко мне могут: ${WHO_LINE[s.who === "all" && !openGroupLock(ctx.store) ? "all" : "access"]}`].join("\n");
  const reply_markup = { inline_keyboard: [[{ text: "Поменять", callback_data: `rs:ce:${chat}` }]] };
  const tg = ctx.tg(ctx.owner);
  try {
    if (told) {
      ctx.store.del(key);
      if (await tg("editMessageText", { chat_id: ctx.owner, message_id: told.message, text, reply_markup }).then(() => true, () => false)) return true;
    }
    const sent = await tg<{ message_id: number }>("sendMessage", { chat_id: ctx.owner, text, reply_markup });
    if (by.added && !s.data) ctx.store.put(key, { message: sent.message_id, added: by.added });
    return true;
  } catch { return false; }
}

function memoryOf(ctx: Pick<SetupContext, "store" | "bot">, chat: number, s: GroupSettings) {
  return s.memory ?? groupMemory(ctx.store, ctx.bot, chat);
}

/** One line: who may talk to me here, when I answer, and the group memory. */
export function summaryLine(ctx: Pick<SetupContext, "store" | "bot">, s: GroupSettings, chat?: number) {
  const locked = openGroupLock(ctx.store) === "assistant";
  const who = s.who === "all" && !locked ? "отвечаю всем участникам" : "отвечаю только вам" + (accessList(ctx.store, ctx.bot).length ? " и людям с доступом" : "");
  const when = s.reply === "mention" ? "когда меня отметят или ответят мне" : "на всё, что ко мне по делу";
  const memory = (chat === undefined ? s.memory : memoryOf(ctx, chat, s)) === "shared" ? "память общая с другими разговорами" : "память только этой группы";
  return `${who}, ${when}; ${memory}`;
}

/** The three-step setup: who may talk to me, when I answer, the group memory. */
export function setupStep(ctx: Pick<SetupContext, "store" | "bot" | "botUsername">, step: 1 | 2 | 3, title: string, chat: number) {
  const assistant = installKind(ctx.store) === "assistant";
  const others = accessList(ctx.store, ctx.bot).length ? " и люди с доступом" : "";
  if (step === 1) return {
    text: [`Шаг 1 из 3. Кто может обращаться ко мне в «${title}»?`,
      "• Все участники — например, любой попросит сводку или поручит задачу.",
      `• Только вы${others} — остальным я не отвечаю.`,
      ...(openGroupLock(ctx.store) === "assistant" ? ["Личный помощник работает с вашими файлами, поэтому в группах отвечает только вам."] : [])].join("\n"),
    reply_markup: { inline_keyboard: [[
      ...(openGroupLock(ctx.store) === "assistant" ? [] : [{ text: "Все участники", callback_data: `rs:a1:${chat}:all` }]),
      { text: `Только вы${others}`, callback_data: `rs:a1:${chat}:access` }]] },
  };
  if (step === 2) return {
    text: [`Шаг 2 из 3. Когда мне отвечать в «${title}»?`,
      `• Когда отметили или ответили мне — например: «@${ctx.botUsername || "бот"}, какой срок у задачи?»`,
      "• На всё по делу — сам вступаю, когда вопрос ко мне."].join("\n"),
    reply_markup: { inline_keyboard: [[{ text: "Когда отметили", callback_data: `rs:a2:${chat}:mention` },
      { text: "На всё по делу", callback_data: `rs:a2:${chat}:auto` }]] },
  };
  return {
    text: [`Шаг 3 из 3. Память в «${title}».`,
      `• Общая — здесь я помню и то, что знаю из других групп${assistant ? " и вашей лички" : ""}. Подходит, если в группе только вы.`,
      "• Только этой группы — здесь я знаю только её переписку. Подходит, если в группе есть другие люди."].join("\n"),
    reply_markup: { inline_keyboard: [[{ text: "Общая", callback_data: `rs:a3:${chat}:shared` },
      { text: "Только этой группы", callback_data: `rs:a3:${chat}:separate` }]] },
  };
}

/** An employee open to all members says once in the group how to reach it. */
export async function announceInGroup(ctx: SetupContext, chat: number, s: GroupSettings) {
  const key = `rights:${ctx.bot}:announced:${chat}`;
  if (ctx.store.get(key) || installKind(ctx.store) !== "employee" || s.who !== "all" || openGroupLock(ctx.store)) return;
  const name = ctx.botUsername ? "@" + ctx.botUsername : "мне";
  // With Telegram's privacy mode on and no admin rights the bot sees only replies to its messages and commands to it —
  // a mention in plain text never reaches it (С113): then the greeting says so instead of «отметьте».
  const admin = ctx.store.get<{administrator?: boolean}>(`visibility:${ctx.bot}:group:${chat}`)?.administrator === true;
  const seesAll = admin || ctx.store.get<boolean>(privacyKey(ctx.bot)) !== true;   // privacy unknown — as before
  const how = !seesAll ? `ответьте на это моё сообщение или напишите /ask@${ctx.botUsername ?? "бот"} и вопрос — простую отметку я здесь не вижу`
    : s.reply === "mention" ? `отметьте ${name} или ответьте на моё сообщение` : "напишите в группу";
  try {
    await ctx.tg(chat)("sendMessage", { chat_id: chat,
      text: `Здравствуйте! Я отвечаю здесь всем участникам: ${how}. Можно просить и поручать. Написать мне лично: откройте чат со мной и нажмите «Старт» — доступ одобрит владелец.` });
    ctx.store.put(key, Date.now());
  } catch { /* retried on the next pass */ }
}

async function providerOf(ctx: SetupContext, chat: number) {
  const binding = ctx.store.list<GroupTopicPolicy>(`group:policy:${chat}:`).map((r) => r.value).find((p) => p.botId === ctx.bot);
  if (!binding?.threadId || !ctx.sdk) return undefined;
  try {
    return ((await ctx.sdk.threads.get({ threadId: binding.threadId })) as { providerId?: string }).providerId;
  } catch { return undefined; }
}

export async function canManageGroup(ctx: SetupContext, user: number, chat: number) {
  if (user === ctx.owner) return true;
  if (!mayChangeRules(ctx.store, ctx.bot, ctx.owner, user)) return false;
  try {
    const m = await ctx.tg(chat)<{ status: string }>("getChatMember", { chat_id: chat, user_id: user });
    return ["creator", "administrator"].includes(m.status);
  } catch { return false; }
}

const MENU = new Set(["/groups", "Мои группы", "/access", "Кто может мне поручать"]);

/** Returns true when the update belonged to the setup screens. */
export async function handleSetupUpdate(ctx: SetupContext, u: any): Promise<boolean> {
  const cb = u?.callback_query;
  const m = cb ? cb.message : u?.message;
  const user: number | undefined = cb ? cb.from?.id : m?.from?.id;
  if (!user || m?.chat?.type !== "private" || m.chat.id !== user) return false;
  const from = cb ? cb.from : m?.from;
  setSettingsActor(`${[from?.first_name, from?.last_name].filter(Boolean).join(" ") || user} (меню)`);
  const allowed = hasAccess(ctx.store, ctx.bot, ctx.owner, user);
  const tg = ctx.tg(user);
  const send = (screen: object) => tg("sendMessage", { chat_id: user, ...screen });
  const show = (screen: object) => cb
    ? tg("editMessageText", { chat_id: user, message_id: m.message_id, ...screen }).catch(() => send(screen))
    : send(screen);
  const answer = (text?: string, alert = false) => cb
    ? tg("answerCallbackQuery", { callback_query_id: cb.id, ...(text && { text, show_alert: alert }) }).catch(() => {})
    : Promise.resolve();
  const awaitKey = `rights:${ctx.bot}:await:${user}`;

  if (!cb) {
    const text = typeof m.text === "string" ? m.text.trim() : "";
    const waiting = ctx.store.get<{ kind: "note"; chat: number } | { kind: "people" }>(awaitKey);
    if (m.users_shared && user === ctx.owner) {
      const people = [...accessList(ctx.store, ctx.bot), ...(m.users_shared.users ?? []).map((p: any) => ({
        id: p.user_id, name: [p.first_name, p.last_name].filter(Boolean).join(" ") || (p.username ? "@" + p.username : String(p.user_id)),
      }))].filter((p) => p.id !== ctx.owner);
      if (peopleClosed(ctx.store)) {
        ctx.store.del(awaitKey);
        await send({ text: ADD_REFUSED, reply_markup: { remove_keyboard: true } });
        return true;
      }
      setAccess(ctx.store, ctx.bot, people);
      ctx.store.del(awaitKey);
      await send({ text: "Добавил.", reply_markup: { remove_keyboard: true } });
      await send(accessScreen(ctx.store, ctx.bot));
      return true;
    }
    if (waiting?.kind === "people" && text === "Отмена") {
      ctx.store.del(awaitKey);
      await send({ text: "Хорошо, никого не добавляю.", reply_markup: { remove_keyboard: true } });
      return true;
    }
    if (waiting?.kind === "note" && text && !text.startsWith("/") && !MENU.has(text)) {
      if (!(await canManageGroup(ctx, user, waiting.chat))) return false;
      const s = saveGroupSettings(ctx.store, ctx.bot, waiting.chat, { note: text });
      ctx.store.del(awaitKey);
      await send(groupScreen(membership(ctx.store, ctx.bot, waiting.chat)?.title ?? "группа", waiting.chat, s,
        openGroupLock(ctx.store, await providerOf(ctx, waiting.chat)), installKind(ctx.store) === "employee"));
      return true;
    }
    if (!allowed || !MENU.has(text)) return false;
    if (text === "/access" || text === "Кто может мне поручать") {
      if (user !== ctx.owner) await send({ text: "Список тех, кто может мне поручать, ведёт владелец." });
      else await send(accessScreen(ctx.store, ctx.bot));
      return true;
    }
    await send(groupsScreen(ctx.store, ctx.bot, ctx.botUsername));
    return true;
  }

  const data: string = cb.data ?? "";
  if (!data.startsWith("rs:")) return false;
  if (!allowed) {
    await answer("Эти настройки доступны тем, кто может мне поручать.");
    return true;
  }
  const [, action, arg, extra] = data.split(":");
  if (action === "a" || action === "aa" || action === "ar" || action === "ad") {
    if (user !== ctx.owner) {
      await answer("Список ведёт владелец.");
      return true;
    }
    if (action === "aa") {
      ctx.store.put(awaitKey, { kind: "people" });
      await answer();
      await send({ text: "Выберите человека кнопкой ниже.", reply_markup: { resize_keyboard: true, one_time_keyboard: true, keyboard: [
        [{ text: "Выбрать человека", request_users: { request_id: 1, user_is_bot: false, max_quantity: 10, request_name: true, request_username: true } }],
        [{ text: "Отмена" }],
      ] } });
      return true;
    }
    if (action === "ar" && !/^\d+$/.test(arg ?? "")) { changeChannelAccess(ctx.store, data.slice("rs:ar:".length)); ctx.wakeChannels?.(); }
    else if (action === "ar") setAccess(ctx.store, ctx.bot, accessList(ctx.store, ctx.bot).filter((p) => p.id !== Number(arg)));
    if (action === "ad") {
      const n = accessList(ctx.store, ctx.bot).length;
      await show({ text: n ? `Поручать мне могут вы и ещё ${n}.` : "Поручать мне можете только вы." });
    } else await show(accessScreen(ctx.store, ctx.bot));
    await answer();
    return true;
  }
  if (action === "l") {
    await show(groupsScreen(ctx.store, ctx.bot, ctx.botUsername));
    await answer();
    return true;
  }
  if (action === "k") {
    await show({ text: "Хорошо. Настроить можно позже: «Мои группы»." });
    await answer();
    return true;
  }
  // Д1 Step 1: owner approves (moves to Step 2 settings confirmation) or denies a pending group.
  if (action === "ga" || action === "gd") {
    if (user !== ctx.owner) {
      await answer("Это решает только владелец.", true);
      return true;
    }
    const targetChat = currentGroup(ctx.store, Number(arg));
    const key = pendingGroupKey(ctx.bot, targetChat);
    const pending = ctx.store.get<PendingGroupApproval>(key);
    if (!Number.isSafeInteger(targetChat) || !pending || pending.status !== "pending") {
      await answer("Запрос уже обработан.");
      return true;
    }
    if (action === "ga") {
      ctx.store.put(key, { ...pending, status: "configuring" } satisfies PendingGroupApproval);
      const saved = activeGroupSettings(ctx.store, ctx.bot, targetChat) ?? defaultGroupSettings();
      const lock = openGroupLock(ctx.store);
      await show(groupConfirmScreen(pending.title, targetChat, saved, lock, await toolsOf(ctx)));
      await answer("Одобрено");
      return true;
    }
    ctx.store.put(key, { ...pending, status: "denied" } satisfies PendingGroupApproval);
    await show({ text: `Отклонено: в группе «${pending.title}» не работаю.` });
    if (pending.inviterId > 0 && pending.inviterId !== ctx.owner) {
      await ctx.tg(pending.inviterId)("sendMessage", {
        chat_id: pending.inviterId,
        text: `Владелец отклонил подключение к группе «${pending.title}».`,
      }).catch(() => {});
    }
    await answer("Отклонено");
    return true;
  }
  const chat = currentGroup(ctx.store, Number(arg));
  const pendingRec = Number.isSafeInteger(chat) ? ctx.store.get<PendingGroupApproval>(pendingGroupKey(ctx.bot, chat)) : undefined;
  const isConfiguringOwner = Boolean(pendingRec?.status === "configuring" && user === ctx.owner);
  if (!Number.isSafeInteger(chat) || (!isConfiguringOwner && !(await canManageGroup(ctx, user, chat)))) {
    await answer("Эту группу настраивают её администраторы из тех, кто может мне поручать.", true);
    return true;
  }
  const title = membership(ctx.store, ctx.bot, chat)?.title ?? pendingRec?.title ?? "группа";
  const lock = openGroupLock(ctx.store, await providerOf(ctx, chat));
  let s = activeGroupSettings(ctx.store, ctx.bot, chat) ?? defaultGroupSettings();
  if (action === "cx") {
    ctx.store.del(awaitKey);
    await show(dataAccessScreen(title, chat, s, await toolsOf(ctx)));
    await answer();
    return true;
  }
  if (action === "cy") {
    const data = dataAccessOfCode(extra);
    const before = s.data;
    if (data) s = saveDataAccess(ctx.store, ctx.bot, chat, data);
    if (data && user === ctx.owner) ctx.store.del(`rights:${ctx.bot}:owner-told:${chat}`);   // chosen: a later change is news again
    if (data && data !== before && user !== ctx.owner)
      await tellOwnerOfGroup(ctx, chat, title, s, { chose: await personOf(ctx, chat, user) });
    await show(isConfiguringOwner ? groupConfirmScreen(title, chat, s, lock, await toolsOf(ctx)) : compactGroupScreen(ctx, title, chat, s, { locked: lock }));
    await answer(data ? "Сохранено" : undefined);
    return true;
  }
  if (action === "cf" || action === "ce" || action === "cw" || action === "cr" || action === "co" || action === "ct" || action === "cd") {
    ctx.store.del(awaitKey);
    if (action === "cd" && isConfiguringOwner) {
      // The settings are set; the group is approved by the choice of how I introduce myself there.
      await show(groupConfirmScreen(title, chat, s, lock, await toolsOf(ctx)));
      await answer("Сохранено");
      return true;
    }
    if (action === "cf" || action === "cd") {
      if (isConfiguringOwner && pendingRec) {
        const data = action === "cf" ? dataAccessOfCode(extra) : undefined;
        // С136: the data access decides the introduction: only this chat — short, otherwise full with «Что я умею».
        const mode: IntroMode | undefined = data ? (data === "chat" ? "general" : "work") : undefined;
        ctx.store.del(pendingGroupKey(ctx.bot, chat));
        if (data) s = saveDataAccess(ctx.store, ctx.bot, chat, data, "владелец (карточка при добавлении)");
        if (mode) ctx.store.put(introModeKey(ctx.bot, chat), mode);
        markGroupAddedNotified(ctx, chat);
        await ctx.onApproveGroup?.(pendingRec, mode);
      }
      await show(groupDoneScreen(title, chat, s, lock));
      await answer(action === "cf" ? "Утверждено" : "Сохранено");
      return true;
    }
    if (action === "cw") {
      if (lock) { await answer(lockText(lock), true); return true; }
      s = saveGroupSettings(ctx.store, ctx.bot, chat, { who: s.who === "access" ? "all" : "access" });
    } else if (action === "cr") {
      s = saveGroupSettings(ctx.store, ctx.bot, chat, { reply: s.reply === "mention" ? "auto" : "mention" });
    } else if (action === "co" && s.reply === "mention") {
      s = saveGroupSettings(ctx.store, ctx.bot, chat, { ownerNoMention: s.ownerNoMention !== true });
    }   // «ct» on a card sent before С136: the working tools now follow from the data access, so it only shows the settings.
    await show(compactGroupScreen(ctx, title, chat, s, { locked: lock }));
    await answer();
    return true;
  }
  if (action === "s1") {
    ctx.store.del(awaitKey);
    await show(setupStep(ctx, 1, title, chat));
    await answer();
    return true;
  }
  if (action === "a1" || action === "a2" || action === "a3") {
    if (action === "a1" && (extra === "all" || extra === "access")) {
      if (extra === "all" && lock) { await answer(lockText(lock), true); return true; }
      saveGroupSettings(ctx.store, ctx.bot, chat, { who: extra });
    } else if (action === "a2" && (extra === "mention" || extra === "auto")) saveGroupSettings(ctx.store, ctx.bot, chat, { reply: extra });
    else if (action === "a3" && (extra === "shared" || extra === "separate")) {
      if (extra === "shared") {
        // Shared memory makes the group the owner's own conversation: only when nobody else is there.
        const count = await ctx.tg(chat)<number>("getChatMemberCount", { chat_id: chat }).catch(() => undefined);
        if (typeof count !== "number" || count > 2) {
          await answer("В группе есть другие люди: общая память недоступна.", true);
          return true;
        }
      }
      saveGroupSettings(ctx.store, ctx.bot, chat, { memory: extra });
      markOwnerMemoryChoice(ctx.store, ctx.bot, chat, extra);
    }
    else { await answer(); return true; }
    const saved = activeGroupSettings(ctx.store, ctx.bot, chat) ?? defaultGroupSettings();
    if (action === "a3") await show({ text: `Готово. «${title}»: ${summaryLine(ctx, saved, chat)}.`,
      reply_markup: { inline_keyboard: [[{ text: "Изменить", callback_data: `rs:s1:${chat}` }]] } });
    else await show(setupStep(ctx, action === "a1" ? 2 : 3, title, chat));
    await answer();
    return true;
  }
  if (action === "w") {
    if (lock) {
      await answer(lockText(lock), true);
      return true;
    }
    s = saveGroupSettings(ctx.store, ctx.bot, chat, { who: s.who === "access" ? "all" : "access" });
  } else if (action === "r") s = saveGroupSettings(ctx.store, ctx.bot, chat, { reply: s.reply === "mention" ? "auto" : "mention" });
  else if (action === "o" && s.reply === "mention") s = saveGroupSettings(ctx.store, ctx.bot, chat, { ownerNoMention: s.ownerNoMention !== true });
  else if (action === "m") s = saveGroupSettings(ctx.store, ctx.bot, chat, { members: NEXT_MEMBERS[s.members] });
  else if (action === "zt") {
    const zone = ctx.zones[Number(extra)];
    if (zone) s = saveGroupSettings(ctx.store, ctx.bot, chat, { zones: s.zones.includes(zone) ? s.zones.filter((z) => z !== zone) : [...s.zones, zone] });
    await show(zonesScreen(title, chat, s, ctx.zones));
    await answer();
    return true;
  } else if (action === "z") {
    await show(zonesScreen(title, chat, s, ctx.zones));
    await answer();
    return true;
  } else if (action === "n") {
    ctx.store.put(awaitKey, { kind: "note", chat });
    await show(noteScreen(chat));
    await answer();
    return true;
  } else if (action === "nd") {
    ctx.store.del(awaitKey);
    s = saveGroupSettings(ctx.store, ctx.bot, chat, { note: "" });
  } else if (action === "d") {
    ctx.store.del(awaitKey);
    await show({ text: `«${title}»: ${shortState(s)}. Изменить можно в «Мои группы».` });
    await answer();
    return true;
  } else if (action === "g") ctx.store.del(awaitKey);
  await show(groupScreen(title, chat, s, lock, installKind(ctx.store) === "employee"));
  await answer();
  return true;
}
