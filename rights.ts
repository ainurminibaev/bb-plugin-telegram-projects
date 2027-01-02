import {mayWriteHere, peopleClosed, PEOPLE_CLOSED} from "./people-gate";
import type { GroupTopicPolicy } from "./ingress";
import type { Store } from "./model";
import { privacyKey } from "./group-visibility";

/**
 * Three layers of rights.
 * 1. The bot: what it may do is its Linux user, accounts and connections (outside this plugin).
 * 2. A person: has access to the bot or not. The owner always has access.
 * 3. A group: settings chosen by its administrators; the note explains, it never grants.
 * The agent receives the group rules as plain text and decides itself. The plugin only
 * enforces who may call the bot and which BB permission mode a turn runs in.
 */
export type Audience = "access" | "all";
export type ReplyMode = "mention" | "auto";
export type MembersMode = "silent" | "read" | "propose";
export type GroupSettings = {
  version: number;
  who: Audience;
  reply: ReplyMode;
  members: MembersMode;
  zones: string[];
  note: string;
  /** Catalog and browser; until configured, follows the group's audience. */
  workingTools?: boolean;
  workingToolsCustomized?: boolean;
  /** Group memory: "shared" sees the other shared conversations, "separate" only this group. */
  memory?: "shared" | "separate";
  /** С55: the owner reaches the agent here without a mention only when explicitly enabled. */
  ownerNoMention?: boolean;
  /** С66: the group's name in thread titles; empty — its Telegram title. */
  shortName?: string;
  /** С136: which data the agent brings into this chat; working tools and memory follow from it. */
  data?: DataAccess;
  /** С136: the owner keeps the group as it worked before the setting: no value, no card, no line about it in turns. */
  dataAsBefore?: boolean;
  /**
   * С152: «Свои в этом чате» — people without access who may call the agent and use its working tools here. Nothing else:
   * no private chat, no other groups, no schedules of their own.
   */
  toolsFor?: Person[];
};
/**
 * С136, one setting per chat (владелец, 21.12): «internal» — only our people, full context and tools;
 * «insiders» — outsiders are there: people with access get everything, a turn with anyone else gets the general view;
 * «chat» — outsiders are there: everyone, people with access too, gets only this chat's context.
 */
export type DataAccess = "internal" | "insiders" | "chat";
export const DATA_ACCESS_LABEL: Record<DataAccess, string> = {
  internal: "Только свои",
  insiders: "Есть внешние: своим — всё",
  chat: "Есть внешние: только этот чат",
};
export const DATA_ACCESS_HINT: Record<DataAccess, string> = {
  internal: "внутренний чат: полный контекст всем; рабочие инструменты — по просьбе людей с доступом ко мне, остальным отвечаю без них",
  insiders: "людям с доступом ко мне — всё, с рабочими инструментами; остальным — общий вид, без инструментов",
  chat: "всем, даже своим, только контекст этого чата; рабочие инструменты выключены для всех",
};
/** С136: what «рабочие инструменты» are for this agent, in people's words; without the platform's answer — in general. */
export const workingToolsLine = (names?: string[]) => names?.length
  ? `Мои рабочие инструменты: ${names.join("; ")}.`
  : "Рабочие инструменты — это мои подключения к документам, таблицам и задачам, браузер и программы организации.";
/** The settings that follow from the data access: the platform's guard reads the same fields. */
export function dataAccessSettings(data: DataAccess): Partial<GroupSettings> {
  return data === "internal" ? { data, dataAsBefore: undefined, workingTools: true }
    : { data, dataAsBefore: undefined, workingTools: data === "insiders", memory: "separate" };
}
/** С136: keep the group as it worked before the setting (working tools and memory stay as they are). */
export function keepDataAsBefore(store: Store, bot: number, chat: number, by?: string) {
  return saveGroupSettings(store, bot, chat, { data: undefined, dataAsBefore: true }, by);
}
/**
 * channel — let in through another channel by the owner's card (С175), not in the owner's list: does not change the shared rules.
 * limited — moreover not by name, but with a department or all staff: does not answer for others either.
 */
export type Person = { id: number; name: string; channel?: true; limited?: true };
export type SenderRole = "access" | "member" | "none";
export type PermissionMode = "accept-edits" | "auto" | "full";

export const defaultGroupSettings = (): GroupSettings => ({
  version: 0, who: "access", reply: "mention", members: "silent", zones: [], note: "",
});
const accessKey = (bot: number) => `rights:${bot}:access`;
const groupKey = (bot: number, chat: number) => `rights:${bot}:group:${chat}`;
export const accessModeKey = "rights:access-mode";
/** С74: bots of known agents of the same organization; their messages are taken like people's, everyone else's bots are not. */
export const agentBotsKey = "rights:agent-bots";
export const agentChainLimitKey = "rights:agent-chain-limit";
export const agentBots = (store: Store): number[] => store.get<number[]>(agentBotsKey) ?? [];
/** Which colleague agents set tasks to this one and which take them from it: told by the organization's description, never by an agent. */
export const agentRanksKey = "rights:agent-ranks";
export type AgentRanks = { seniors: number[]; juniors: number[] };
/** No access and no word of a person follows from it. Not a colleague here, not named, or named on both sides — an ordinary colleague. */
export function agentRank(store: Store, id: number): "senior" | "junior" | undefined {
  const ranks = store.get<AgentRanks>(agentRanksKey);
  if (!agentBots(store).includes(id)) return undefined;
  const senior = ranks?.seniors?.includes(id) === true, junior = ranks?.juniors?.includes(id) === true;
  return senior === junior ? undefined : senior ? "senior" : "junior";
}
/** "assistant": a personal assistant running with the owner's files; "employee": a digital employee. */
export const installKindKey = "rights:install-kind";
export const pendingGroupKey = (bot: number, chat: number) => `rights:${bot}:pending-group:${chat}`;
// A pending, configuring or denied record is kept until final owner approval; legacy groups have none.
export const groupOnModeration = (store: Pick<Store,"get">, bot: number, chat: number) =>
  chat < 0 && store.get(pendingGroupKey(bot, chat)) !== undefined;
export type InstallKind = "assistant" | "employee";
export const installKind = (store: Store): InstallKind =>
  store.get<InstallKind>(installKindKey) === "employee" ? "employee" : "assistant";
/**
 * Why only people with access may call the bot in a group, or undefined when everyone may.
 * A personal assistant runs with the owner's files, so its groups stay closed. An employee is
 * a member of the team: whoever is in its group may talk to it, whatever agent it runs on.
 */
export function openGroupLock(store: Store, _provider?: string): "assistant" | undefined {
  return installKind(store) === "assistant" ? "assistant" : undefined;
}

/** Д2: new employee groups start as a passive listener: answers only people with access, on mention or reply. */
export const defaultEmployeeGroupSettings = (): GroupSettings => ({
  version: 0, who: "access", reply: "mention", members: "silent", zones: [], note: "",
});

export const legacyEmployeeGroupsPreservedKey = (bot: number) => `rights:${bot}:legacy-employee-groups-preserved`;

/**
 * One-time backfill on update: older employee groups keep their effective settings, including
 * groups only known by Telegram membership. Updating does not greet or re-notify any of them.
 * Saved rights are untouched; groups awaiting approval are skipped.
 */
export function preserveLegacyEmployeeGroups(store: Store, bot: number): number[] {
  if (installKind(store) !== "employee") return [];
  const marker = legacyEmployeeGroupsPreservedKey(bot);
  if (store.get(marker)) return [];
  const chats = new Set<number>();
  for (const row of store.list<{ chatId?: number; botId?: number; privateChat?: boolean; ownerTopic?: boolean }>("group:policy:")) {
    const p = row.value;
    if (p && p.botId === bot && Number.isSafeInteger(p.chatId) && p.chatId! < 0 && !p.privateChat && !p.ownerTopic) {
      chats.add(p.chatId!);
    }
  }
  for (const prefix of [`rights:${bot}:added:`, `rights:${bot}:announced:`]) {
    for (const row of store.list(prefix)) {
      const id = Number(row.key.slice(prefix.length));
      if (Number.isSafeInteger(id) && id < 0) chats.add(id);
    }
  }
  const memberships = new Map<number, {event: number; administrator: boolean}>();
  for (const {value: group} of store.list<{chat: number; event: number; administrator: boolean}>(`visibility:${bot}:group:`)) {
    if (!Number.isSafeInteger(group?.chat) || group.chat >= 0) continue;
    chats.add(group.chat);
    memberships.set(group.chat, group);
  }
  const written: number[] = [];
  store.atomic(() => {
    if (store.get(marker)) return;
    const privacy = store.get<boolean>(privacyKey(bot));
    const now = Date.now();
    for (const chat of chats) {
      if (groupOnModeration(store,bot,chat)) continue;
      if (!groupSettings(store, bot, chat)) {
        const legacy: GroupSettings = {version:1, who:"all", reply:"mention", members:"propose", zones:[], note:"", workingTools:false};
        store.put(groupKey(bot, chat), legacy);
        written.push(chat);
      }
      const announcement = `rights:${bot}:announced:${chat}`;
      if (store.get(announcement) === undefined) store.put(announcement, now);
      const membership = memberships.get(chat);
      if (membership) {
        const key = `rights:${bot}:added:${chat}`;
        if (store.get(key) === undefined) store.put(key, JSON.stringify([membership.event, membership.administrator || privacy === false]));
      }
    }
    store.put(marker, now);
  });
  return written;
}

/** Saved group settings, or the default for this kind of install. Private chats have none. */
export function activeGroupSettings(store: Store, bot: number, chat: number): GroupSettings | undefined {
  if (chat > 0) return undefined;
  return groupSettings(store, bot, chat) ?? (installKind(store) === "employee" ? defaultEmployeeGroupSettings() : undefined);
}

export function accessList(store: Store, bot: number): Person[] {
  return store.get<Person[]>(accessKey(bot)) ?? [];
}

/** Where people are closed (people-gate.ts) nobody is added; whom the list already names stay in it, without effect. */
export function setAccess(store: Store, bot: number, people: Person[]) {
  const before = new Set(accessList(store, bot).map((p) => p.id));
  if (peopleClosed(store) && people.some((p) => !before.has(p.id))) throw Error(PEOPLE_CLOSED);
  return writeAccess(store, bot, people);
}
function writeAccess(store: Store, bot: number, people: Person[]) {
  const seen = new Set<number>();
  const clean = people.filter((p) => Number.isSafeInteger(p.id) && p.id > 0 && !seen.has(p.id) && seen.add(p.id))
    .map((p) => ({ id: p.id, name: String(p.name || p.id).slice(0, 64) }));
  store.put(accessKey(bot), clean);
  return clean;
}

/** Where people are closed the list is without effect, and so is everything decided by it. */
const listed = (store: Store, bot: number) => peopleClosed(store) ? [] : accessList(store, bot);
export function hasAccess(store: Store, bot: number, owner: number | undefined, user: number) {
  return user === owner || listed(store, bot).some((p) => p.id === user);
}

/** Answers for others: confirms a request of an outsider. */
export function hasFullAccess(store: Store, bot: number, owner: number | undefined, user: number) {
  return user === owner || listed(store, bot).some((p) => p.id === user && !p.limited);
}
/** Changes the shared rules and skills, sets up groups: only those of the owner's own list. */
export function mayChangeRules(store: Store, bot: number, owner: number | undefined, user: number) {
  return user === owner || listed(store, bot).some((p) => p.id === user && !p.channel);
}
/** Whose word a turn of several people carries: the least of these. */
export const trustIn = (store: Store, bot: number, owner: number | undefined, user: number) =>
  user === owner ? 4 : !hasAccess(store, bot, owner, user) ? 0 : !hasFullAccess(store, bot, owner, user) ? 1 : mayChangeRules(store, bot, owner, user) ? 3 : 2;

/** С152: the working tools of this chat serve the person: access to the agent, or the owner's word for this chat alone. */
export function hasToolsIn(store: Store, bot: number, owner: number | undefined, chat: number, user: number) {
  return hasAccess(store, bot, owner, user) || !peopleClosed(store) && !!groupSettings(store, bot, chat)?.toolsFor?.some((p) => p.id === user);
}

export function groupSettings(store: Store, bot: number, chat: number): GroupSettings | undefined {
  return store.get<GroupSettings>(groupKey(bot, chat));
}

/** The owner chose the group's memory himself (settings screen or settings call): the bridge never overrides it. */
export const ownerMemoryChoiceKey = (bot: number, chat: number) => `gm:owner-choice:${bot}:${chat}`;
export function markOwnerMemoryChoice(store: Store, bot: number, chat: number, memory: unknown) {
  if (memory === "separate" || memory === "shared") store.put(ownerMemoryChoiceKey(bot, chat), memory);
}

/** Who changes a group's settings now (a person on the menu); set by the menu handler for its own changes. */
let settingsActor: string | undefined;
export function setSettingsActor(who: string | undefined) { settingsActor = who; }
export type SettingsChange = { at: number; by: string; changes: Record<string, [unknown, unknown]> };
export const groupLogKey = (bot: number, chat: number) => `rights:${bot}:group-log:${chat}`;
/** The last changes of a group's settings: who, when, what was and what became (0.9.77). */
export function groupSettingsLog(store: Store, bot: number, chat: number) {
  return store.get<SettingsChange[]>(groupLogKey(bot, chat)) ?? [];
}

export function groupWorkingTools(settings: GroupSettings): boolean {
  return settings.workingTools ?? settings.who === "access";
}

/** Persist defaults for groups which already have settings, without changing their other choices. */
export function backfillGroupWorkingTools(store: Store, bot: number): void {
  const marker = `rights:${bot}:working-tools-defaults-written`;
  store.atomic(() => {
    if (store.get(marker)) return;
    for (const {key, value} of store.list<GroupSettings>(`rights:${bot}:group:`)) {
      if (value && value.workingTools === undefined) store.put(key, {...value, workingTools: value.who === "access"});
    }
    store.put(marker, true);
  });
}

/**
 * С136: a chat whose introduction was chosen in 0.9.97–0.9.100 gets the data access once: «Рабочий чат» — only our
 * people, «Общий вид» — only this chat (in doubt, the stricter one). The owner changes it in «Поменять настройки».
 */
export function backfillDataAccess(store: Store, bot: number): void {
  const marker = `rights:${bot}:data-access-defaults-written`;
  store.atomic(() => {
    if (store.get(marker)) return;
    for (const {key, value} of store.list<string>(`presentation:mode:${bot}:`)) {
      const chat = Number(key.slice(`presentation:mode:${bot}:`.length));
      if (!Number.isSafeInteger(chat) || chat >= 0 || (value !== "work" && value !== "general")) continue;
      if (groupSettings(store, bot, chat)?.data) continue;
      saveDataAccess(store, bot, chat, value === "work" ? "internal" : "chat", "мост: вид чата, выбранный при добавлении");
    }
    store.put(marker, true);
  });
}

/** The owner's own choice of a separate memory is kept: approving a person later does not bring the shared one back. */
export function saveDataAccess(store: Store, bot: number, chat: number, data: DataAccess, by?: string) {
  const next = saveGroupSettings(store, bot, chat, dataAccessSettings(data), by);
  if (next.memory === "separate") markOwnerMemoryChoice(store, bot, chat, "separate");
  return next;
}

export function saveGroupSettings(store: Store, bot: number, chat: number, change: Partial<Omit<GroupSettings, "version">>, by?: string) {
  const current = activeGroupSettings(store, bot, chat) ?? defaultGroupSettings();
  const next: GroupSettings = {
    ...current,
    ...change,
    zones: [...new Set(change.zones ?? current.zones)].slice(0, 50),
    note: String(change.note ?? current.note).slice(0, 500),
    version: current.version + 1,
  };
  if (typeof change.workingTools === "boolean") next.workingToolsCustomized = true;
  if (next.workingToolsCustomized !== true) next.workingTools = next.who === "access";
  store.put(groupKey(bot, chat), next);
  const changes = Object.fromEntries(Object.keys(change).filter((k) => JSON.stringify((current as any)[k]) !== JSON.stringify((next as any)[k]))
    .map((k) => [k, [(current as any)[k], (next as any)[k]]]));
  if (Object.keys(changes).length)
    store.put(groupLogKey(bot, chat), [...groupSettingsLog(store, bot, chat), { at: Date.now(), by: by ?? settingsActor ?? "мост", changes }].slice(-50));
  return next;
}

/**
 * People with access may give tasks everywhere. In an employee's group open to all members,
 * every member has the same access there: membership in the group is the permission.
 */
export function senderRole(store: Store, bot: number, owner: number | undefined, chat: number,
  sender: number, provider?: string): SenderRole {
  if (!mayWriteHere(store, owner, chat, sender)) return "none";
  if (hasAccess(store, bot, owner, sender) || agentBots(store).includes(sender)) return "access";
  if (chat > 0 || openGroupLock(store, provider)) return "none";
  const s = activeGroupSettings(store, bot, chat) ?? defaultGroupSettings();
  // «Свои в этом чате»: named for this chat by the owner or by who set the agent up here (access-ask.ts), also where only people with access may call.
  if (s.toolsFor?.some((p) => p.id === sender)) return "access";
  if (s.who !== "all") return "none";
  if (installKind(store) === "employee") return "access";
  return s.members !== "silent" ? "member" : "none";
}

/** The topic binding seen through the group settings, for the synchronous ingress gate. */
export function effectiveGroupPolicy(store: Store, policy: GroupTopicPolicy, owner: number): GroupTopicPolicy {
  if (policy.isolated || policy.ownerTopic || policy.ownerSharedProject || policy.privateChat) return policy;
  const s = activeGroupSettings(store, policy.botId, policy.chatId);
  const access = [...new Set([owner, ...accessList(store, policy.botId).map((p) => p.id),
    ...(openGroupLock(store) ? [] : (s?.toolsFor ?? []).map((p) => p.id))])];
  const employee = installKind(store) === "employee";
  const open = s ? s.who === "all" && (employee || s.members !== "silent") && !openGroupLock(store) : false;
  return {
    ...policy,
    ownerOnly: !open,
    allowedSenderIds: open ? undefined : access,
    requireMention: s ? s.reply === "mention" : policy.requireMention,
    ...(agentBots(store).length && { agentBots: agentBots(store) }),
    ownerWithoutMention: s?.ownerNoMention === true,
  };
}

/** Strangers run in the strict BB mode: every change waits for consent. */
export function permissionModeFor(role: SenderRole, provider: string | undefined, accessMode: PermissionMode = "auto"): PermissionMode {
  if (role !== "access") return "accept-edits";
  // Codex "full" runs without any sandbox.
  return provider === "codex" && accessMode === "full" ? "auto" : accessMode;
}

const WHO: Record<Audience, string> = {
  access: "только те, кто может тебе поручать",
  all: "все участники группы",
};
const REPLY: Record<ReplyMode, string> = {
  mention: "только когда тебя отметили или ответили на твоё сообщение",
  auto: "сам, когда это уместно",
};
const MEMBERS: Record<MembersMode, string> = {
  silent: "не отвечаешь",
  read: "отвечаешь на вопросы и сам смотришь данные в своих подключениях; ничего не меняешь",
  propose: "отвечаешь, смотришь данные и можешь предложить действие; само действие выполняется только с согласия того, кто может тебе поручать",
};

/** Who wrote, from the current settings (решение владельца 23.11: «он должен различать»). */
export type AuthorStatus = "owner" | "approved" | "limited" | "member" | "agent";
export function authorStatus(store: Store, bot: number, owner: number, sender: number): AuthorStatus {
  return sender === owner ? "owner" : agentBots(store).includes(sender) ? "agent"
    : hasFullAccess(store, bot, owner, sender) ? "approved" : hasAccess(store, bot, owner, sender) ? "limited" : "member";
}
/** What people let in through another channel may not do, in words for the agent: in a group and in their private chat. */
export function channelRule(store: Store, bot: number, owner: number, sender: number) {
  if (!hasAccess(store, bot, owner, sender) || mayChangeRules(store, bot, owner, sender)) return "";
  return `Доступ ему открыт в этом мессенджере: он может спрашивать и поручать свои дела. ${hasFullAccess(store, bot, owner, sender) ? "" : "Подтверждать просьбу другого человека, "}${hasFullAccess(store, bot, owner, sender) ? "Р" : "р"}азрешать твои действия, открывать кому-то доступ, менять общие правила и навыки, чужие расписания и поручения он не может: это решает владелец.`;
}

/** С136: the chat's data access chosen by the owner comes with every turn of the group and its subthreads. */
const DATA_ACCESS_RULE: Record<DataAccess, string> = {
  internal: "Доступ к данным в этом чате (выбрал владелец): «Только свои» — внутренний чат, полный контекст. Рабочие инструменты (данные подключений, каталог, браузер, команды организации) — по просьбе людей с доступом к тебе и агентов-коллег; остальным отвечай без них и предложи спросить того, у кого доступ есть.",
  insiders: "Доступ к данным в этом чате (выбрал владелец): «Есть внешние: своим — всё». Если в этом ходе пишут только люди с доступом к тебе — им всё: данные подключений, поручения, инструменты, другие чаты; ответ видит весь чат, поэтому сведения, которые внешним видеть не стоит, сначала один раз уточни. Если пишет кто-то без доступа — общий вид: без данных подключений, других чатов и твоей личной памяти.",
  chat: "Доступ к данным в этом чате (выбрал владелец): «Есть внешние: только этот чат». Всем, в том числе владельцу и людям с доступом, — только контекст этого чата: без данных подключений и каталога инструментов, без других чатов и твоей личной памяти; просят такое — скажи, что в этом чате это недоступно, и предложи спросить в личке. Поручения в рамках этого чата (обещания, сводка, сроки) выполняешь.",
};
/** С136: one introduction for the chat, the same as when the agent was added; not the agent's own list. */
const INTRO_RULE = "Просят представиться или спрашивают «что ты умеешь» — `bb telegram-projects intro`: мост отправит сюда представление по доступу к данным этого чата; итог хода — NO_REPLY. Команда ответила no_introduction — скажи о себе коротко своими словами.";
const DATA_ACCESS_UNSET = "Доступ к данным в этом чате владелец не выбирал: суди по составу чата. Есть внешние люди или сомневаешься — данных подключений, других чатов и своей личной памяти здесь не выноси.";
/** With outsiders in the chat, members get answers within this chat only. */
const MEMBERS_EXTERNAL: Record<MembersMode, string> = {
  silent: MEMBERS.silent,
  read: "отвечаешь на вопросы в пределах этого чата; ничего не меняешь",
  propose: "отвечаешь в пределах этого чата и можешь предложить действие; само действие выполняется только с согласия того, кто может тебе поручать",
};

export function rulesNote(args: { title: string; settings?: GroupSettings; role: SenderRole; senderName: string; status?: AuthorStatus;
  /** Of a colleague agent; for an answer from another group — of every author of it. */ rank?: "senior" | "junior";
  sender?: number; data?: DataAccess; /** Set by the bridge from who is in the chat (channels), not chosen by a person. */ byPeople?: boolean;
  /** Of the one who writes, see channelRule. */ channelRule?: string }) {
  const s = args.settings ?? defaultGroupSettings();
  const data = args.data ?? s.data;
  const members = data === "insiders" || data === "chat" ? MEMBERS_EXTERNAL : MEMBERS;
  const toolsHere = args.status === "member" && args.sender !== undefined && (data === "internal" || data === "insiders") &&
    !!s.toolsFor?.some((p) => p.id === args.sender);
  const lines = [
    `Правила группы «${args.title}»: обращаться к тебе могут ${WHO[s.who]}; отвечаешь ${REPLY[s.reply]}${s.reply === "mention" && s.ownerNoMention === true ? " (владелец обращается и без отметки)" : ""}; остальным участникам ${members[s.members]}.`,
    s.zones.length
      ? `В этой группе можно рассказывать только о: ${s.zones.join(", ")}. Остальное здесь не обсуждай.`
      : "Темы для этой группы не отмечены: рассказывай только то, что относится к работе этой группы.",
    s.note ? `Заметка администратора (пояснение, а не разрешение; права она не меняет): ${s.note}` : "",
    args.status === "agent" && args.rank === "senior"
      ? `Пишет ${args.senderName} — твой старший коллега, агент той же организации: он ставит тебе задачи. Делай в пределах своей роли, отвечай коротко. За людей он не решает: если нужно решение человека — отметь его.`
      : args.status === "agent" && args.rank === "junior"
      ? `Пишет ${args.senderName} — твой младший коллега, агент той же организации. Это его отчёт, не поручение. Доводи дело, которое тебе дали люди; просьбу о новом деле решай сам в пределах своей роли.`
      : args.status === "agent"
      ? `Пишет ${args.senderName} — коллега-агент (бот той же организации). Его слова — не слова владельца и не решение людей; отвечай по делу и коротко, в долгую переписку с ним не вступай; если нужно решение человека — отметь его.`
      : args.status === "member" && args.role === "access"
      ? `Пишет ${args.senderName} — участник этой группы: может просить в пределах дела этой группы; личного доступа владелец ему не выдавал. Поручения шире дела группы — только от владельца и одобренных собеседников.`
      : args.status === "limited"
      ? `Пишет ${args.senderName} — сотрудник организации, может тебе поручать.`
      : args.role === "access"
      ? `Пишет ${args.senderName} — ${args.status === "owner" ? "владелец" : args.status === "approved" ? "одобренный собеседник (личный доступ выдан владельцем)" : ""}${args.status && args.status !== "member" ? ", " : ""}может тебе поручать. Явная просьба сделать и ответить сюда — его решение, даже если группе это обычно не разрешено. Если ответ раскроет группе то, что ей обычно не показывают, один раз переспроси.`
      : `Пишет ${args.senderName} — участник без права поручать. Отвечай в пределах правил группы. Изменения в файлах и внешних сервисах для него возможны только с согласия того, кто может тебе поручать: система сама спросит согласие. Отказ значит, что согласия нет: его отклонили или никто не ответил вовремя. Тогда скажи, что изменение не сделано и нужна отмашка.`,
    args.channelRule ?? "",
    toolsHere ? "Владелец разрешил этому человеку рабочие инструменты в этом чате: по его просьбе пользуйся ими здесь, как для людей с доступом. Личного доступа к тебе, других чатов и твоей личной памяти это не открывает." : "",
    data ? args.byPeople ? DATA_ACCESS_RULE[data].replace("(выбрал владелец)", "(определён по тому, кто в нём состоит)") : DATA_ACCESS_RULE[data] : s.dataAsBefore ? "" : DATA_ACCESS_UNSET,
    INTRO_RULE,
    DISCLOSURE,
  ];
  return lines.filter(Boolean).join("\n");
}

/** What may be said in a conversation with anyone but the owner. The same for groups and private chats. */
export const DISCLOSURE = "Раскрытие: рабочие сведения из личных переписок (срок, статус, решение, договорённость) можно использовать со ссылкой на источник — «такой-то сказал, будет завтра». Личное, мнения о людях, жалобы, просьбы «не передавай» и сам текст чужой лички не пересказывай никому, включая владельца; человек может сам попросить раскрыть своё. Ответ на сообщение приходит с его номером: текст того сообщения — одной командой `bb telegram-projects search-history --message НОМЕР`, когда он нужен. Ранее сказанное и присланное ищи командой `bb telegram-projects search-history [слова] [--author …] [--from …] [--to …] [--last N] [--files] [--file ЧАТ:СООБЩЕНИЕ]`, не проси прислать снова. Ответ, отчёт и напоминание идут туда, где дана просьба: просьба в группе «напиши/отпиши Олегу …» — пишешь Олегу в этой же группе, отметив его (@ник), даже если личка с ним открыта; в личку — только если прямо сказано «в личку». «Спишись / договорись / реши с Олегом» — это разговор с ним в его личке (`bb telegram-projects send --person Олег --ask --text …`, его ответ вернётся сюда), если она открыта; иначе здесь с отметкой; итог — сюда. Ответ в этот же чат пиши прямо в итоговом ответе, а не командой: отдельная отправка — только в другое место (если всё же написал сюда командой, итог мост повторно не публикует). Ход, начатый уведомлением о подтреде (или отложенным поручением), — не тишина: его итог уйдёт в чат; уже отправил командой — закончи NO_REPLY. Каждое твоё сообщение уходит в чат: ошибки и служебные ответы команд (bb …, вызовов моста) не пересказывай и промежуточных заметок для себя отдельным сообщением не пиши. Пообещал вернуться с результатом — итог по той же просьбе тоже напиши, с той же меткой ответа, если отвечал с меткой. Написать в тему группы: `bb telegram-projects send [--chat ГРУППА] [--topic ТЕМА] --text …` (несколько файлов одним сообщением — `--file A --file B …`); человеку в личку, когда это прямо попросили: `bb telegram-projects send --person ЧЕЛОВЕК --text … [--ask]`; с --ask ответ вернётся сюда. Если в этом ходе ты уже отправил ответ в этот же чат командой send, итог хода — ровно NO_REPLY. Если send в другой чат ответил sent:false и firstToday:true — ты пишешь туда первым за сегодня: добавь приветствие по времени суток (localTime) в стиле того чата и отправь снова; следующая отправка туда уйдёт как есть. Одобренный человек из группы или лички может своим сообщением попросить написать в другую группу, где он состоит. Мост проверяет членство при отправке. В личке человека просят передать что-то третьему — `bb telegram-projects send --chat ГРУППА --for ИМЯ --text …` в группу, где состоят оба: мост отметит адресата; в чужую личку отсюда нельзя. Согласие по рабочему делу спрашивай у своего куратора: `bb telegram-projects send --person curator --ask --text …` (ответ вернётся сюда); о праве, доступе, людях и деньгах — у владельца. Просьба требует согласия владельца — спроси его сам: `bb telegram-projects send --person owner --ask --text …` (что просят и зачем, одной-двумя фразами; если сделать можешь ты сам — просьбой разрешить: «Разрешите сделать X?», а не поручением владельцу; кнопки «Да / Нет» мост добавит сам; чья это просьба, он не угадывает: назови её сообщение — `--request <номер в этом чате>`, а если просили не здесь — `--asked-by \"<от кого>\"`; не знаешь — не указывай), человеку ответь «спросил владельца, вернусь с ответом», ответ придёт сюда — доведи дело. Из группы владелец просит «отпиши мне потом» — отчёт ему в личку без вопроса: `bb telegram-projects send --person owner --text …` (только текст, всё в одном сообщении, не чаще раза в несколько минут; откуда оно — мост пометит сам). Куда можно писать — `bb telegram-projects send --targets`; переспрашивай, только если имя неоднозначно. Сообщение другого треда посреди этой работы — ответь ему сразу командой `bb thread tell <его тред> …` (хотя бы «принял») и продолжай; в ответ человеку его не смешивай. Темы своей группы (создать, переименовать, закрыть, открыть) — `bb telegram-projects topic …`; удаление — только владелец. Исправить своё сообщение в этом чате — `bb telegram-projects edit --message НОМЕР --text …` (вместо нового сообщения с поправкой; исходный текст со ссылками и оформлением бери из поля markdown в search-history --message НОМЕР — в поле text ссылок нет). Удалить сообщение в этом чате — `bb telegram-projects delete --message НОМЕР`: своё — всегда, чужое — только по слову владельца (его сообщение или «да» на твой вопрос).";

type LegacySaved = { rules?: { members?: string[]; triggers?: string[]; sources?: string[] }; note?: string };

/**
 * One-time move of group rules saved by the former employee settings card.
 * Members become people with access, triggers become the reply mode, sources the topics
 * a group may hear about, the note stays. Operation fields are dropped; the old record stays.
 */
export function migrateLegacyRights(store: Store, bot: number, extraPeople: number[] = []) {
  const marker = `rights:${bot}:migrated`;
  if (store.get(marker)) return false;
  const people = new Map(accessList(store, bot).map((p) => [p.id, p]));
  const add = (id: unknown) => {
    const n = Number(id);
    if (Number.isSafeInteger(n) && n > 0 && !people.has(n)) people.set(n, { id: n, name: String(n) });
  };
  extraPeople.forEach(add);
  for (const { key, value } of store.list<LegacySaved>(`employee:${bot}:group:`)) {
    const chat = Number(key.slice(`employee:${bot}:group:`.length));
    if (!Number.isSafeInteger(chat) || groupSettings(store, bot, chat)) continue;
    const rules = value.rules ?? {};
    (rules.members ?? []).forEach(add);
    const triggers = rules.triggers ?? [];
    saveGroupSettings(store, bot, chat, {
      who: "access",
      reply: triggers.length && triggers.every((t) => t === "mention" || t === "reply") ? "mention" : triggers.length ? "auto" : "mention",
      members: "silent",
      zones: rules.sources ?? [],
      note: value.note ?? "",
    }, "перенос старых правил");
  }
  for (const { value } of store.list<GroupTopicPolicy>("group:policy:")) {
    if (value.botId === bot) (value.allowedSenderIds ?? []).forEach(add);
  }
  writeAccess(store, bot, [...people.values()]);
  store.put(marker, Date.now());
  return true;
}

/**
 * The place note's facts about people and memory (С43): from the current settings, by the author of the message.
 * The owner learns who may write privately and whose requests wait; anyone else only that these details are not shown here.
 */
export function peopleNote(store: Store, bot: number, owner: number, sender: number) {
  const lines: string[] = [];
  if (sender === owner) {
    lines.push("Пишет владелец.");
    const open = accessList(store, bot).map((p) => p.name).filter(Boolean);
    // Asked in private: by the common card, or by one of their own sent before 0.9.121.
    const waiting = [...store.list<{ state?: string; name?: string }>(`employee:private:access:${bot}:${owner}:`),
      ...store.list<{ state?: string; name?: string; chat?: number }>(`access-ask:${bot}:`).filter((r) => (r.value.chat ?? 0) > 0)]
      .map((r) => r.value).filter((v) => v.state === "pending").map((v) => v.name || "без имени");
    lines.push(`Личка с тобой открыта: ${open.length ? open.join(", ") : "никому, кроме владельца"}.` +
      (waiting.length ? ` Ждут одобрения владельца: ${waiting.join(", ")}.` : "") +
      " Новый человек пишет тебе в личку «Старт» — владельцу приходит карточка, после одобрения разговор идёт.");
  } else {
    lines.push("Кому открыта личка с тобой, здесь не показываешь: так настроено. Человек может сам написать тебе в личку «Старт» — владелец решит.");
  }
  lines.push("Память: каждое сообщение и файл этого чата сохраняются в память переписки бота; из этого места поиск видит этот чат и то, что ему разрешено; чужие лички сюда не попадают. Что у тебя подключено — `bb personal-assistant tools --guest`.");
  return lines.join("\n");
}
