import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import type {Store} from "./model";
import {conversationOfThread} from "./archive-access";
import {channelThreadKey} from "./channels/scope";
import {peopleOfRequest,turnMixedKey,turnParticipantsKey,type TurnRequest} from "./delete-command";
import {agentBots, groupSettings, hasAccess, hasToolsIn} from "./rights";
import {automationIdPattern,automationOfRequest} from "./schedule-requester";
import {scheduleRequesterForEdit,scheduleRequesterKey} from "./send-command";
import {personName,scheduleAddress} from "./schedule-delivery";

/**
 * С152 (owner, 24.12): the agent's working tools serve the people who have access to it, wherever they ask. Who asked
 * for the work of a turn: the author of a message or of an answer; for a schedule, the one who set it; for a subthread
 * and for a word from another conversation, whoever asked in the turn that sent it.
 */
type Threads = Pick<BbPluginApi["sdk"]["threads"], "events" | "get">;
type Events = Threads["events"];
type Row = Awaited<ReturnType<Events["list"]>>[number];
type Turn = {id: string; at: number; afterSeq?: number; /** Set once the turn is over. */ beforeSeq?: number; endedAt?: number};
type Request = TurnRequest & {senderThreadId?: string | null; senderUserId?: string | null; initiator?: string; source?: string;
  systemMessageKind?: string | null; systemMessageSubject?: {threadId?: string; outcomes?: {threadId: string}[]} | null;
  automationId?: unknown; metadata?: {automationId?: unknown}};

export type AskersDeps = {store: Store; bot: number; owner: number; threads: Threads; signal?: AbortSignal};
export type Askers = {
  people: Set<number>;
  /** Schedules whose rights the turn uses: who set each one, or undefined when that is not recorded. */
  schedules: Map<string, number | undefined>;
  /** Something in the turn has no known author. */
  unknown: string[];
};

const MAX_TURNS = 24, PAGE = "100";

/** The turn running in a thread at this moment, or the last one before it. */
async function turnAt({threads, signal}: AskersDeps, threadId: string, at = Infinity): Promise<Turn | undefined> {
  let before: number | undefined, newer: Row | undefined, found: Turn | undefined;
  for (let page = 0; page < 10; page++) {
    const rows: Row[] = await threads.events.list({threadId, order: "desc", limit: PAGE, types: ["turn/started", "turn/completed"], signal,
      ...(before !== undefined && {beforeSeq: String(before)})});
    for (const row of rows) {
      if (found) return {...found, afterSeq: row.seq};
      if (row.type === "turn/started" && row.scope.kind === "turn" && row.createdAt <= at)
        found = {id: row.scope.turnId, at: row.createdAt, ...(newer && {beforeSeq: newer.seq, endedAt: newer.createdAt})};
      newer = row;
    }
    if (rows.length < Number(PAGE)) return found;
    before = rows.at(-1)!.seq;
  }
  return found;
}

/** The requests accepted into a turn, with their time. Empty: it went on by itself. Undefined: BB cannot tell all of them. */
async function requestsOf({threads, signal}: AskersDeps, threadId: string, turn: Turn) {
  const ids = new Set<string>();
  let after = turn.afterSeq, last = 0;
  for (let page = 0; ; page++) {
    if (page === 10) return undefined;
    const rows = await threads.events.list({threadId, order: "asc", limit: PAGE, types: ["turn/input/accepted"], signal,
      ...(after !== undefined && {afterSeq: String(after)}), ...(turn.beforeSeq !== undefined && {beforeSeq: String(turn.beforeSeq)})});
    for (const row of rows) if (row.type === "turn/input/accepted" && row.scope.kind === "turn" && row.scope.turnId === turn.id) {
      if (!row.data.clientRequestId) return undefined;
      ids.add(row.data.clientRequestId); last = row.seq;
    }
    if (rows.length < Number(PAGE)) break;
    after = rows.at(-1)!.seq;
  }
  if (!ids.size) {
    if (turn.beforeSeq !== undefined) return [];
    // A request handed over but not accepted by any turn yet may be the one that began this turn.
    const [request] = await threads.events.list({threadId, order: "desc", limit: "1", types: ["client/turn/requested"], signal});
    if (request?.type !== "client/turn/requested") return [];
    const accepted = await threads.events.list({threadId, order: "asc", limit: PAGE, types: ["turn/input/accepted"], afterSeq: String(request.seq), signal});
    return accepted.some(row => row.type === "turn/input/accepted" && row.data.clientRequestId === request.data.requestId) ? [] : undefined;
  }
  const found = await requestsById({threads, signal}, threadId, ids, last);
  return found.length === ids.size ? found : undefined;
}

async function requestsById({threads, signal}: Pick<AskersDeps, "threads" | "signal">, threadId: string, ids: Set<string>, before: number) {
  const found = new Map<string, {seq: number; at: number; data: Request}>();
  for (let page = 0; page < 6 && found.size < ids.size; page++) {
    const rows = await threads.events.list({threadId, order: "desc", limit: PAGE, beforeSeq: String(before), types: ["client/turn/requested"], signal});
    for (const row of rows) if (row.type === "client/turn/requested" && ids.has(row.data.requestId))
      found.set(row.data.requestId, {seq: row.seq, at: row.createdAt, data: row.data as unknown as Request});
    if (rows.length < Number(PAGE) || rows.at(-1)!.seq >= before) break;
    before = rows.at(-1)!.seq;
  }
  return [...found.values()];
}

const childrenOf = ({systemMessageSubject: said}: Request) => said?.outcomes?.map(one => one.threadId) ?? (said?.threadId ? [said.threadId] : []);
const tellsOfChild = (data: Request) => data.initiator === "system" && !!data.systemMessageKind?.startsWith("child-");

/** When BB last told a thread, before this notice, that the subthread was done. 0: never, or too long ago to look for. */
async function noticeBefore({threads, signal}: AskersDeps, threadId: string, child: string, before: number) {
  for (let page = 0; page < 6; page++) {
    const rows = await threads.events.list({threadId, order: "desc", limit: PAGE, beforeSeq: String(before), types: ["client/turn/requested"], signal});
    for (const row of rows) if (row.type === "client/turn/requested") {
      const data = row.data as unknown as Request;
      if (tellsOfChild(data) && !data.retryOfRequestId && childrenOf(data).includes(child)) return row.createdAt;
    }
    if (rows.length < Number(PAGE)) return 0;
    before = rows.at(-1)!.seq;
  }
  return 0;
}

/** Who set a schedule: the bridge's own record of it, the same person written with its place when that record is lost. */
export const scheduleSetBy = (store: Store, bot: number, automation: string) =>
  scheduleRequesterForEdit(store, bot, automation) ?? scheduleAddress(store, bot, automation)?.by;

/** Whoever asked for the work of this thread's current turn. */
export async function turnAskers(deps: AskersDeps, threadId: string): Promise<Askers> {
  const {store, bot, owner, threads, signal} = deps;
  const out: Askers = {people: new Set(), schedules: new Map(), unknown: []}, seen = new Set<string>();
  const threadOf = async (id: string) => await threads.get({threadId: id, signal}) as {parentThreadId?: string | null; createdAt?: number};
  const parentOf = async (id: string) => (await threadOf(id)).parentThreadId ?? undefined;

  /** A conversation with one person speaks for them; a thread outside every guest conversation is the owner's own work. */
  async function ofThread(id: string, at?: number, sent = false): Promise<void> {
    for (let current: string | undefined = id, depth = 0; current; depth++) {
      if (depth > 50) return void out.unknown.push("thread_origin");
      const place = conversationOfThread(store, current);
      if (place?.kind === "group") break;
      if (place) return void out.people.add(place.kind === "owner" ? owner : place.subject);
      // A chat's former thread, or another channel's conversation: whose words those are is not known here.
      if (store.get("group:thread:" + current)) return void out.unknown.push("former_conversation");
      if (store.get(channelThreadKey(current))) return void out.unknown.push("other_channel");
      current = await parentOf(current);
      // A channel sees only its own conversations: what it does not know there may be a guest of another one.
      if (!current) return void (store.channel ? out.unknown.push("other_channel") : out.people.add(owner));
    }
    const turn = await turnAt(deps, id, at);
    // A message that arrives when its sender's turn is over was left waiting: in which turn is not known.
    if (sent && turn?.endedAt !== undefined && turn.endedAt < at!) return void out.unknown.push("turn");
    return turn ? ofTurn(id, turn) : void out.unknown.push("turn");
  }

  async function ofTurn(id: string, turn: Turn): Promise<void> {
    const key = id + ":" + turn.id;
    if (seen.has(key)) return;
    if (seen.size >= MAX_TURNS) return void out.unknown.push("too_many_turns");
    seen.add(key);
    for (const joined of store.get<number[]>(turnParticipantsKey(id, turn.id)) ?? []) out.people.add(joined);
    const mixed = store.get<number>(turnMixedKey(id, turn.id));
    if (mixed !== undefined) out.people.add(mixed);
    const requests = await requestsOf(deps, id, turn);
    if (!requests) return void out.unknown.push("requests");
    if (!requests.length) {
      // The agent went on by itself, after its own background command: the work is still the previous turn's.
      const earlier = await turnAt(deps, id, turn.at - 1);
      return earlier ? ofTurn(id, earlier) : void out.unknown.push("turn");
    }
    let named = false;
    for (const request of requests) named = await ofRequest(id, request) || named;
    if (!named) out.unknown.push("nobody");
  }

  /** Is the thread a guest conversation or a part of one? */
  async function ofGuests(id: string): Promise<boolean> {
    for (let current: string | undefined = id, depth = 0; current; depth++) {
      const place = conversationOfThread(store, current);
      if (place || depth > 50) return place?.kind !== "owner";
      if (store.get("group:thread:" + current) || store.get(channelThreadKey(current))) return true;
      current = await parentOf(current);
    }
    return !!store.channel;
  }

  /** False: a service note, nobody's words. */
  async function ofRequest(id: string, {seq, at, data}: {seq: number; at: number; data: Request}): Promise<boolean> {
    const from = peopleOfRequest(store, id, data, conversationOfThread(store, id)?.kind === "owner" ? owner : undefined);
    if (typeof from === "number") return !!out.people.add(from);
    if (from === "bridge" && data.input?.[0]?.text?.startsWith("[Мост ")) return false;
    if (from === "unknown" && data.retryOfRequestId && !data.originPluginId?.startsWith("telegram-")) {
      const [first] = await requestsById(deps, id, new Set([data.retryOfRequestId]), seq);
      if (first && !first.data.retryOfRequestId) return ofRequest(id, first);
    }
    if (from !== undefined) return !!out.unknown.push(from);
    if (data.originPluginId === "automations") {
      const automation = automationOfRequest({...data, input: [...data.input ?? []]});
      if (!automation) return !!out.unknown.push("schedule");
      const by = scheduleSetBy(store, bot, automation);
      out.schedules.set(automation, by);
      return by !== undefined ? !!out.people.add(by) : !!out.unknown.push("schedule");
    }
    // An awaited answer has come: the work goes on for whoever asked to wait for it (the platform names them).
    // One that names nobody beside others keeps the turn from being only theirs.
    if (data.originPluginId === "personal-assistant") {
      const waited = (data.input ?? []).filter(one => /^\[подписка w-/.test(one.text ?? ""))
        .map(one => /^\[подписка w-[\w-]+ · по просьбе (\d+(?:, \d+)*)\] /.exec(one.text!)?.[1].split(", "));
      for (const by of waited.flatMap(one => one ?? [])) out.people.add(Number(by));
      if (waited.length) return !!(waited.every(Boolean) || out.unknown.push("subscription"));
    }
    if (data.originPluginId === "personal-assistant" || data.originPluginId === "telegram-projects") return false;
    if (data.senderThreadId) { await ofThread(data.senderThreadId, at, data.initiator !== "system"); return true; }
    // BB itself tells that a subthread is done: the work goes on for whoever that subthread worked for.
    if (tellsOfChild(data)) {
      const children = childrenOf(data);
      for (const child of children) if (await parentOf(child) === id) await ofFinished(id, child, seq, at); else out.unknown.push("subthread");
      return children.length > 0;
    }
    // The first words of a subthread name no sender: they are a part of the work its parent was doing at that moment.
    if (!data.originPluginId && data.source === "spawn") {
      const {parentThreadId: parent, createdAt = at} = await threadOf(id);
      if (parent && await ofGuests(parent)) {
        const turn = await turnAt(deps, parent, createdAt);
        if (conversationOfThread(store, parent)?.kind !== "person" && (!turn || turn.endedAt !== undefined && turn.endedAt < createdAt)) return !!out.unknown.push("turn");
        await ofThread(parent, createdAt); return true;
      }
    }
    // Written in BB itself: only the owner works there. BB signs so too what a conversation sends to itself, at anyone's
    // request: in a guest conversation the signature alone names nobody.
    if (!data.originPluginId && data.initiator === "user" && data.senderUserId && !await ofGuests(id)) return !!out.people.add(owner);
    return !!out.unknown.push(data.originPluginId ?? "bb");
  }

  /** The notice does not say which turn it is about: everything the subthread did since the last notice about it. */
  async function ofFinished(id: string, child: string, seq: number, at: number): Promise<void> {
    const since = await noticeBefore(deps, id, child, seq);
    for (let moment = at, count = 0; ; count++) {
      const turn = await turnAt(deps, child, moment);
      if (count && (!turn || turn.endedAt !== undefined && turn.endedAt <= since)) return;
      if (count >= MAX_TURNS) return void out.unknown.push("too_many_turns");
      await ofThread(child, turn?.at ?? at);
      if (!turn) return;
      moment = turn.at - 1;
    }
  }

  const turn = await turnAt(deps, threadId);
  // Between turns nobody asks for anything.
  if (!turn || turn.beforeSeq !== undefined) out.unknown.push("no_turn"); else await ofTurn(threadId, turn);
  return out;
}

/** С112: what is set up in a turn someone without access joined is that person's, not the one's who began it. */
export const leastTrusted = (store: Store, bot: number, owner: number, people: number[]) =>
  people.find(id => id !== owner && !hasAccess(store, bot, owner, id)) ?? people[0];

/** Whether the working tools serve this turn of a group's conversation (or of its subthread), and if not — why. */
export async function toolsRefusal(deps: AskersDeps, threadId: string, chat: number, asked?: Askers):
  Promise<{code: "person" | "schedule" | "unknown"; schedules: string[]} | undefined> {
  const {store, bot, owner} = deps;
  // «Только свои»: a colleague agent of that chat works like the people there; anywhere else it is an outsider.
  const colleagues = groupSettings(store, bot, chat)?.data === "internal" ? agentBots(store) : [];
  const approved = (id: number) => id === owner || hasToolsIn(store, bot, owner, chat, id) || colleagues.includes(id);
  asked ??= await turnAskers(deps, threadId);
  const strangers = [...asked.people].filter(id => !approved(id));
  const schedules = [...asked.schedules].filter(([, by]) => by === undefined ||
    // A schedule lives on access to the agent itself: «свои в этом чате» ask here and now.
    !(by === owner || hasAccess(store, bot, owner, by) || colleagues.includes(by))).map(([id]) => id);
  if (!strangers.length && !schedules.length && !asked.unknown.length && asked.people.size) return undefined;
  const others = strangers.some(id => ![...asked.schedules.values()].includes(id)) || asked.unknown.some(why => why !== "schedule");
  return {code: schedules.length && !others ? "schedule" : strangers.length ? "person" : "unknown", schedules};
}

const SILENT_MS = 86400_000;
const refusalOf = {
  person: "tools_asked_by_outsider: рабочие инструменты — только когда пишут люди с доступом к тебе. Ответь в общем виде; человеку с доступом предложи спросить в личке.",
  schedule: "tools_schedule_not_allowed: у этого расписания нет того, чьими правами оно работает: не записано, кто его поставил, или у него больше нет доступа. Владельцу об этом уже сказано. Скажи здесь одной строкой, что плановая работа не выполнена и почему; без инструментов её не заменяй.",
  unknown: "tools_asker_unknown: не видно, кто из людей с доступом к тебе это попросил, а рабочие инструменты — только по их просьбе. Скажи здесь одной строкой, что не сделано, и предложи спросить в личке.",
};
type CheckDeps = AskersDeps & {
  conversation: () => Promise<{kind: string; chat?: number; subject?: number} | undefined>;
  scheduleName: (automation: string, thread: string) => Promise<string | undefined>;
  chatTitle: (chat: number) => string | undefined;
  tellOwner: (text: string) => Promise<unknown>;
};

/** `check-data-access`: exit code 0 — the working tools serve this turn. A schedule left without them is not silent (once a day). */
export async function checkTools(deps: CheckDeps, threadId: string): Promise<{exitCode: number; stdout?: string; stderr?: string}> {
  const {store, bot} = deps, place = await deps.conversation();
  const named = (people: Iterable<number>) => JSON.stringify({people: [...people].map(id =>
    ({id, name: id === deps.owner ? "владелец" : personName(store, bot, id), ...(agentBots(store).includes(id) && {agent: true})}))});
  // A private chat speaks for its one person.
  if (place?.kind === "person" && place.subject !== undefined)
    return place.subject === deps.owner || hasAccess(store, bot, deps.owner, place.subject)
      ? {exitCode: 0, stdout: named([place.subject])} : {exitCode: 1, stderr: refusalOf.person};
  if (place?.kind !== "group" || place.chat === undefined) return {exitCode: 1, stderr: refusalOf.unknown};
  const asked = await turnAskers(deps, threadId), refusal = await toolsRefusal(deps, threadId, place.chat, asked);
  // Whose word it is: a change of the rules every conversation works by is written down with the name.
  if (!refusal) return {exitCode: 0, stdout: named(asked.people)};
  for (const id of refusal.code === "schedule" ? refusal.schedules : []) {
    const key = `schedule:no-rights:${bot}:${id}`;
    if (Date.now() - (store.get<number>(key) ?? 0) < SILENT_MS) continue;
    store.put(key, Date.now());
    const name = await deps.scheduleName(id, threadId).catch(() => undefined), title = deps.chatTitle(place.chat);
    const why = scheduleSetBy(store, bot, id) === undefined ? "не записано, кто его поставил" : "у того, кто его поставил, больше нет доступа";
    await deps.tellOwner(`Расписание ${name ? `«${name}»` : id}${title ? ` в «${title}»` : ""} сработало без рабочих инструментов: ${why}. `+
      `Чтобы оно шло с вашими правами, напишите мне: «разреши расписание ${name ? `«${name}» (${id})` : id}».`).catch(() => store.del(key));
  }
  return {exitCode: 1, stderr: refusalOf[refusal.code]};
}

export const allowScheduleUsage = "bb telegram-projects allow-schedule --automation <id> --project <project> [--by <Telegram id of a person with access>]";
const namedSchedule = z.object({id: z.string(), projectId: z.string(), name: z.string().optional(),
  execution: z.object({mode: z.string(), targetThreadId: z.string().nullish()}).passthrough()}).passthrough();

/**
 * The owner's word for one schedule set before the bridge recorded who sets them: it works with the rights of the person named
 * (`--by`, the owner when left out) for as long as they have access, and from then on they or the owner change it.
 * `threadId` undefined — a command given on the server itself, by its administrator.
 */
export async function allowSchedule(argv: string[], deps: AskersDeps & {sdk: Pick<BbPluginApi["sdk"], "plugins">}, threadId: string | undefined) {
  const {store, bot, owner, sdk, signal} = deps, refuse = (stderr: string) => ({exitCode: 1, stderr});
  const flags = new Map<string, string>();
  for (let n = 1; n < argv.length; n += 2) flags.set(argv[n], argv[n + 1] ?? "");
  const id = flags.get("--automation"), projectId = flags.get("--project");
  const by = flags.has("--by") ? Number(flags.get("--by")) : owner;
  if (argv.length !== 1 + 2 * flags.size || flags.size !== (flags.has("--by") ? 3 : 2) || !Number.isSafeInteger(by) || by <= 0 || !id || !projectId || !automationIdPattern.test(id)) return {exitCode: 2, stderr: allowScheduleUsage};
  if (threadId) {
    if (conversationOfThread(store, threadId)?.kind !== "owner") return refuse("allow_schedule_only_by_owner");
    const asked = await turnAskers(deps, threadId);
    if (asked.unknown.length || asked.people.size !== 1 || !asked.people.has(owner)) return refuse("allow_schedule_only_by_owner: нужны слова владельца в этом ходе");
  }
  const found = await sdk.plugins.callRpc({pluginId: "automations", method: "automations_get", input: {projectId, automationId: id},
    outputSchema: namedSchedule, signal}).catch(() => undefined);
  if (found?.id !== id) return refuse("schedule_not_found: проверь номер и проект (bb automation show <id> --project <project>)");
  if (by !== owner && (!hasAccess(store, bot, owner, by) || agentBots(store).includes(by)))
    return refuse("requester_without_access: у этого человека нет доступа к агенту");
  const known = scheduleSetBy(store, bot, id);
  if (known !== undefined && known !== owner && known !== by && hasAccess(store, bot, owner, known)) return refuse("schedule_has_its_requester: у расписания уже записан тот, кто его поставил, и доступ у него есть");
  store.atomic(() => {
    for (const {key} of store.list(`schedule:req:${bot}:`)) if (key.endsWith(":" + id)) store.del(key);
    store.put(scheduleRequesterKey(bot, found.execution.targetThreadId ?? "script", id), by);
    store.del(`schedule:no-rights:${bot}:${id}`);
  });
  return {exitCode: 0, stdout: JSON.stringify({allowed: true, automationId: id, name: found.name, by: by === owner ? "владелец" : personName(store, bot, by)})};
}
