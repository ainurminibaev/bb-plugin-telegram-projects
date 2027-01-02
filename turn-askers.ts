import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import type {Store} from "./model";
import {conversationOf, conversationOfThread, movedConversationOf, type Conversation} from "./archive-access";
import {channelThreadKey} from "./channels/scope";
import {threadMissing} from "./archived-thread";
import {answerOfRequest, groupAnswerAuthors} from "./owner-ask";
import {peopleOfRequest,turnMixedKey,turnParticipantsKey,type TurnRequest} from "./delete-command";
import {agentBots, groupOnModeration, groupSettings, hasAccess, hasFullAccess, hasToolsIn, mayChangeRules} from "./rights";
import {ReplyRoutes} from "./reply-routing";
import {automationIdPattern,automationOfRequest} from "./schedule-requester";
import type {GroupTopicPolicy} from "./ingress";
import {scheduleRequesterForEdit,scheduleRequesterKey} from "./send-command";
import {addressKey,personName,scheduleAddress} from "./schedule-delivery";
import {typedByOwner,waitedByOwner} from "./owner-window";
import {PROMISE_NOTE_MARKER} from "./promise-labels";
import {recordRepeat,turnUnknown,type RepeatPeople} from "./repeat-people";

/**
 * С152 (owner, 24.12): the agent's working tools serve the people who have access to it, wherever they ask. Who asked
 * for the work of a turn: the author of a message or of an answer; for a schedule, the one who set it; for a subthread
 * and for a word from another conversation, whoever asked in the turn that sent it.
 */
type Threads = Pick<BbPluginApi["sdk"]["threads"], "events" | "get">;
type Events = Threads["events"];
type Row = Awaited<ReturnType<Events["list"]>>[number];
type Asked = {seq: number; at: number; data: Request};
type Turn = {id: string; at: number; afterSeq?: number; /** Set once the turn is over. */ beforeSeq?: number; endedAt?: number;
  /** What it was asked, when BB's history has already been read that far. */ requests?: Asked[]};
/** What has been read of a thread's history, newest first. */
type History = {rows: Row[]; whole: boolean; before?: number};
export type Request = TurnRequest & {senderThreadId?: string | null; senderUserId?: string | null; initiator?: string; source?: string;
  systemMessageKind?: string | null; systemMessageSubject?: {threadId?: string; outcomes?: {threadId: string}[]} | null;
  automationId?: unknown; metadata?: {automationId?: unknown}};

export type AskersDeps = {store: Store; bot: number; owner: number; threads: Threads; signal?: AbortSignal;
  /** One check reads the turns a repeat goes on with once. */ history?: Map<string, History>};
export type Askers = {
  people: Set<number>;
  /** Schedules whose rights the turn uses: who set each one, or undefined when that is not recorded. */
  schedules: Map<string, number | undefined>;
  /** Something in the turn has no known author. */
  unknown: string[];
  /**
   * С185: who gave an answer from another group that is in the turn. Never among `people`, and `unknown` says ELSEWHERE beside it: for
   * whoever does not ask by `withAuthors`, such a turn stays nobody's. It counts for access only and is no word of theirs here.
   */
  authors?: Set<number>;
  /** An awaited answer, a failed schedule or an ended assignment began the work: `people` names who asked for it, not whose words it carries. */
  service?: true;
};

const MAX_TURNS = 24, PAGE = "100";

type Input = readonly {type?: string; text?: string}[];
type Waited = {sender: string; at: number; text: string; left?: number};
const waitedKey = (thread: string, row = "") => `waited:${JSON.stringify([thread]).slice(0, -1)}:${row}`;
const textOf = (input?: Input) => (input ?? []).map(one => one.text ?? "").join("\n").trim();
const KEPT_MS = 7 * 86_400_000;

/** BB's word about a message one thread left waiting for another: since when it waits, when it went out, or that it is taken back. */
export function messageWaits(store: Store, row: {id: string; threadId: string; senderThreadId: string | null; createdAt: number; content: Input},
  state: "waits" | "left" | "gone", now = Date.now()) {
  if (!row.senderThreadId) return;
  for (const {key, value} of store.list<Waited>(waitedKey(row.threadId))) if (value.left !== undefined && now - value.left > KEPT_MS) store.del(key);
  const key = waitedKey(row.threadId, row.id);
  if (state === "gone") return void store.del(key);
  store.put(key, {sender: row.senderThreadId, at: row.createdAt, text: textOf(row.content), ...(state === "left" && {left: now})} satisfies Waited);
}

/** Since when a message that has come from another thread had been waiting; undefined: it was sent at once. */
async function waitedSince(store: Store, thread: string, sender: string, at: number, data: {input?: Input; inputGroups?: Input[]}) {
  const said = (data.inputGroups ?? [data.input]).map(textOf);
  const same = ({text}: Waited) => !!text && said.some(one => one.endsWith(text));
  for (;;) {
    const rows = store.list<Waited>(waitedKey(thread)).map(({value}) => value).filter(one => one.sender === sender);
    // BB tells that a message is out a moment after the message itself.
    const out = rows.filter(one => one.left !== undefined && (Math.abs(one.left - at) < 5000 || same(one) && Math.abs(one.left - at) < 300_000));
    if (out.length) return Math.min(...out.map(one => one.at));
    const waiting = rows.filter(one => one.left === undefined && one.at <= at);
    if (Date.now() - at > (waiting.length ? 3000 : 1500)) return waiting.find(same)?.at;
    await new Promise(done => setTimeout(done, 250));
  }
}

/** The turn running in a thread at this moment, or the last one before it; by its ID — that very turn. */
export async function turnAt({threads, signal}: AskersDeps, threadId: string, at: number | string = Infinity): Promise<Turn | undefined> {
  let before: number | undefined, newer: Row | undefined, found: Turn | undefined;
  for (let page = 0; page < 10; page++) {
    const rows: Row[] = await threads.events.list({threadId, order: "desc", limit: PAGE, types: ["turn/started", "turn/completed"], signal,
      ...(before !== undefined && {beforeSeq: String(before)})});
    for (const row of rows) {
      if (found) return {...found, afterSeq: row.seq};
      if (row.type === "turn/started" && row.scope.kind === "turn" && (typeof at === "string" ? row.scope.turnId === at : row.createdAt <= at))
        found = {id: row.scope.turnId, at: row.createdAt, ...(newer && {beforeSeq: newer.seq, endedAt: newer.createdAt})};
      newer = row;
    }
    if (rows.length < Number(PAGE)) return found;
    before = rows.at(-1)!.seq;
  }
  return found;
}

/** The requests accepted into a turn, with their time. Empty: it went on by itself. Undefined: BB cannot tell all of them. */
export async function requestsOf({threads, signal}: AskersDeps, threadId: string, turn: Turn): Promise<Asked[] | undefined> {
  if (turn.requests) return turn.requests;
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
  const found = new Map<string, Asked>();
  for (let page = 0; page < 6 && found.size < ids.size; page++) {
    const rows = await threads.events.list({threadId, order: "desc", limit: PAGE, beforeSeq: String(before), types: ["client/turn/requested"], signal});
    for (const row of rows) if (row.type === "client/turn/requested" && ids.has(row.data.requestId))
      found.set(row.data.requestId, {seq: row.seq, at: row.createdAt, data: row.data as unknown as Request});
    if (rows.length < Number(PAGE) || rows.at(-1)!.seq >= before) break;
    before = rows.at(-1)!.seq;
  }
  return [...found.values()];
}

/**
 * What a repeat BB sends by itself answers, as seen before `before`: the turns that took the request it repeats or an earlier
 * repeat of it, and every turn cut off in a row up to the last one that ended well (one a person stopped is cut off too).
 * `request`: the repeated request itself, when no turn has taken it. Undefined: BB's history does not tell all of them.
 */
export const repeatedTurns = (deps: AskersDeps, threadId: string, original: string, before?: number) =>
  inHistory(deps, threadId, before, (rows, whole) => readRepeated(rows, original, whole));

/** The turn before this one: the work goes on from it when the agent went on by itself, after its own background command. */
export async function turnBefore(deps: AskersDeps, threadId: string, turn: Turn): Promise<Turn | undefined> {
  if (turn.afterSeq === undefined) return undefined;
  const found = await inHistory(deps, threadId, turn.afterSeq + 1, (rows, whole) => turnsIn(rows, whole)[0]);
  return found?.beforeSeq === undefined ? turnAt(deps, threadId, turn.at - 1) : found;
}

/** Looks through a thread's history, newest first, reading on until `pick` finds its answer. One check reads each page once. */
async function inHistory<T>({threads, signal, history}: AskersDeps, threadId: string, before: number | undefined,
  pick: (rows: Row[], whole: boolean) => T | undefined): Promise<T | undefined> {
  const known = history?.get(threadId);
  const read: History = known && (known.before === undefined || before !== undefined && before <= known.before) ? known : {rows: [], whole: false, before};
  history?.set(threadId, read);
  for (;;) {
    const found = pick(before === undefined ? read.rows : read.rows.filter(row => row.seq < before), read.whole);
    if (found || read.whole || read.rows.length >= 10 * Number(PAGE)) return found;
    const from = read.rows.at(-1)?.seq ?? read.before;
    const part: Row[] = await threads.events.list({threadId, order: "desc", limit: PAGE, signal,
      types: ["turn/started", "turn/completed", "turn/input/accepted", "client/turn/requested"], ...(from !== undefined && {beforeSeq: String(from)})});
    read.rows.push(...part);
    read.whole = part.length < Number(PAGE);
  }
}

/** The turns these rows show from beginning to end, newest first; what each was asked — when that is among the rows too. */
function turnsIn(rows: Row[], whole: boolean): (Turn & {cutOff: boolean})[] {
  const asked = new Map<string, Asked>(), inputs = new Map<string, Set<string | null | undefined>>(), edges: Row[] = [];
  for (const row of rows) if (row.type === "client/turn/requested") asked.set(row.data.requestId, {seq: row.seq, at: row.createdAt, data: row.data as unknown as Request});
    else if (row.type === "turn/started" || row.type === "turn/completed") edges.push(row);
    else if (row.type === "turn/input/accepted" && row.scope.kind === "turn")
      inputs.set(row.scope.turnId, (inputs.get(row.scope.turnId) ?? new Set()).add(row.data.clientRequestId));
  return edges.flatMap((row, i) => {
    const newer = edges[i - 1], older = edges[i + 1];
    if (row.type !== "turn/started" || row.scope.kind !== "turn" || !older && !whole) return [];
    const id = row.scope.turnId, requests = newer && [...inputs.get(id) ?? []].map(one => asked.get(one!));
    return [{id, at: row.createdAt, ...(requests?.every(one => one !== undefined) && {requests: requests as Asked[]}), ...(older && {afterSeq: older.seq}),
      ...(newer && {beforeSeq: newer.seq, endedAt: newer.createdAt}), cutOff: !!newer && !(newer.type === "turn/completed" && newer.data.status === "completed")}];
  });
}

function readRepeated(rows: Row[], original: string, whole: boolean): {turns: Turn[]; request?: Asked} | undefined {
  const same = new Set([original]), took = new Set<string>(), turns: Turn[] = [];
  let request: Asked | undefined, taken = false, inRow = true;
  for (const row of rows) if (row.type === "client/turn/requested") {
    const data = row.data as unknown as Request;
    if (data.requestId === original) request = {seq: row.seq, at: row.createdAt, data};
    else if (data.retryOfRequestId === original) same.add(data.requestId);
  }
  if (!request) return undefined;
  for (const row of rows) if (row.type === "turn/input/accepted" && row.scope.kind === "turn" && same.has(row.data.clientRequestId)) {
    took.add(row.scope.turnId);
    taken ||= row.data.clientRequestId === original;
  }
  for (const {cutOff, ...turn} of turnsIn(rows, whole)) {
    // The turn still running is not cut off: a repeat that joins it is judged with it anyway.
    if (turn.beforeSeq !== undefined && !cutOff) inRow = false;
    if (took.delete(turn.id) || inRow && cutOff) turns.push(turn);
  }
  return took.size || inRow && !whole ? undefined : {turns, ...(!taken && {request})};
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

/**
 * С162: the schedules whose failure the platform tells of in this message; undefined for a mark without a readable number.
 * Only the platform's own message counts, and only its beginning: what the program printed comes after the mark.
 */
/**
 * С181: the people an assignment's end or its check works for, by the mark at the very beginning of the platform's message;
 * undefined for a mark that names nobody.
 */
export const endMarks = (data: Pick<Request, "originPluginId" | "input">): ({id: string; by: number[]} | undefined)[] => data.originPluginId !== "personal-assistant" ? [] :
  (data.input ?? []).filter(one => /^\[(?:окончание поручения|пора проверить) /.test(one.text ?? "")).map(one => {
    const mark = /^\[(?:окончание поручения (auto_[\w-]{1,120})|пора проверить (c-[\w-]{1,120})) · по просьбе ([1-9]\d{0,15}(?:, [1-9]\d{0,15})*)\] /.exec(one.text!);
    return mark ? {id: mark[1] ?? mark[2], by: mark[3].split(", ").map(Number)} : undefined;
  });
export const stalledMarks = (data: Request): (string | undefined)[] => data.originPluginId !== "personal-assistant" ? [] :
  (data.input ?? []).filter(one => one.text?.startsWith("[сбой расписания")).map(one => {
    const id = /^\[сбой расписания (auto_[a-zA-Z0-9_-]{1,120})\] /.exec(one.text!)?.[1];
    return id && automationIdPattern.test(id) ? id : undefined;
  });

/** С187: the bridge's own message about a reaction under a question names the questions; only the bridge can sign so. */
export const REACTION_MARKER = "[bb-telegram-ask-reaction:";
export const REACTION = "reaction";
/** The threads such a turn was given to, for a while. */
export const reactionTurnPrefix = "ask:reaction:turn:";
const reactionAsks = (data: Pick<Request, "originPluginId" | "input">) => data.originPluginId !== "telegram-projects" ? undefined :
  /^\[bb-telegram-ask-reaction:([a-f0-9,]+)\]\n/.exec(data.input?.[0]?.text ?? "")?.[1].split(",");
/** Was the running turn begun by a reaction, about which questions, and has nothing else come into it? */
export async function reactionTurn(deps: AskersDeps, threadId: string): Promise<{asks: string[]; alone: boolean} | undefined> {
  const asks: string[] = [], looked = new Set<string>();
  let alone = true;
  const look = async (turn: Turn | undefined): Promise<void> => {
    if (!turn || looked.has(turn.id)) return;
    looked.add(turn.id);
    const requests = await requestsOf(deps, threadId, turn);
    if (!requests) return void (alone = false);
    // It went on by itself, after its own background command.
    if (!requests.length) return look(await turnBefore(deps, threadId, turn));
    if (deps.store.get(turnMixedKey(threadId, turn.id)) !== undefined) alone = false;
    for (const {seq, data: given} of requests) {
      const goesOn = new ReplyRoutes(deps.store).goesOnWith(threadId, given), chain = goesOn ? await repeatedTurns(deps, threadId, goesOn, seq) : undefined;
      if (goesOn && !chain) alone = false;
      for (const one of chain?.turns ?? []) await look(one);
      const data = chain?.request?.data ?? given, about = reactionAsks(data);
      if (about) asks.push(...about);
      else if (!(goesOn && chain) && !(data.originPluginId === "telegram-projects" && data.input?.[0]?.text?.startsWith(PROMISE_NOTE_MARKER))) alone = false;
    }
  };
  await look(await turnAt(deps, threadId));
  return asks.length ? {asks: [...new Set(asks)], alone} : undefined;
}

const ELSEWHERE = "answer_elsewhere";
/**
 * С185: the same turn with the authors of an answer from another group counted in. Only for judging access: whether the working tools
 * serve the turn, whether it may ask a colleague, whose words it passes on. Never for whose order, consent or name it is.
 */
const withAuthors = (asked: Askers): Askers => !asked.authors ? asked :
  {...asked, people: new Set([...asked.people, ...asked.authors]), unknown: asked.unknown.filter(why => why !== ELSEWHERE)};

/** Whoever asked for the work of this thread's current turn. */
export const turnAskers = async (deps: AskersDeps, threadId: string) => (await askersOf(deps, threadId)).asked;
/** The same with where the words came from; `at` — of the turn that was running at that moment (or the turn of that ID), also when it is over by now. */
export const turnAskersAt = async (deps: AskersDeps, threadId: string, at?: number | string) => { const {asked, forwarded, handed} = await askersOf(deps, threadId, undefined, at); return {...asked, forwarded, handed}; };

/**
 * Before BB repeats a request in a guest conversation (or in its subthread): whose words the repeat carries, read anew each
 * time — somebody may have joined the previous attempt. Not told in full or not in time — nobody's. In the owner's own
 * conversation only this is kept: whether what it repeats holds forwarded words. False: BB did not answer.
 */
export async function noteRepeat(deps: AskersDeps, threadId: string, original: string): Promise<boolean> {
  const {store, bot, owner} = deps;
  let words: Words | undefined, read = true;
  try { words = (await askersOf(deps, threadId, original)).words; } catch { words = {people: new Set(), unknown: true}; read = false; }
  if (words) recordRepeat(store, threadId, original, {people: [...words.people], bot, owner,
    ...(words.unknown && {unknown: true}), ...(words.forwarded && {forwarded: true})} satisfies RepeatPeople);
  return read;
}

/** Those who wrote in the thread itself, without anyone its work came from. */
type Words = {people: Set<number>; unknown?: true; forwarded?: true};

async function askersOf(given: AskersDeps, threadId: string, repeats?: string, moment?: number | string): Promise<{asked: Askers; words?: Words;
  /** Somebody's forwarded words are in the work. */ forwarded?: boolean; /** The owner is named because the work came from their own thread, not by their word here. */ handed?: boolean}> {
  const deps: AskersDeps = {...given, history: new Map()};
  const {store, bot, owner, threads, signal} = deps, words: Words = {people: new Set()};
  const out: Askers = {people: new Set(), schedules: new Map(), unknown: []}, seen = new Set<string>();
  // Turns already read together with the thread's history cost nothing: hours of failed attempts leave the repeat its people.
  let followed = 0, forwarded = false, handed = false;
  const ofElsewhere = (authors: readonly number[]) => {
    out.authors ??= new Set();
    for (const one of authors) out.authors.add(one);
    if (!out.unknown.includes(ELSEWHERE)) out.unknown.push(ELSEWHERE);
    return true;
  };
  const threadOf = async (id: string) => await threads.get({threadId: id, signal}) as {parentThreadId?: string | null; createdAt?: number};
  const parentOf = async (id: string) => (await threadOf(id)).parentThreadId ?? undefined;

  /** A conversation with one person speaks for them; a thread outside every guest conversation is the owner's own work. */
  async function ofThread(id: string, at?: number, sent?: {waitedSince?: number}): Promise<void> {
    for (let current: string | undefined = id, depth = 0; current; depth++) {
      if (depth > 50) return void out.unknown.push("thread_origin");
      const place = conversationOfThread(store, current);
      if (place?.kind === "group") break;
      if (place?.kind === "owner") return ofOwnerWork(id, at, sent?.waitedSince);
      if (place) return void out.people.add(place.subject);
      // A chat's former thread, or another channel's conversation: whose words those are is not known here.
      if (store.get("group:thread:" + current)) return void out.unknown.push("former_conversation");
      if (store.get(channelThreadKey(current))) return void out.unknown.push("other_channel");
      current = await parentOf(current);
      // A channel sees only its own conversations: what it does not know there may be a guest of another one.
      if (!current) return store.channel ? void out.unknown.push("other_channel") : ofOwnerWork(id, at, sent?.waitedSince);
    }
    const turn = await turnAt(deps, id, at);
    // A message that arrives when its sender's turn is over was left waiting: in which turn is not known.
    if (sent && turn?.endedAt !== undefined && turn.endedAt < at!) return void out.unknown.push("turn");
    // It waited, and its sender works on something else by now, maybe for somebody else.
    if (sent?.waitedSince !== undefined && (await turnAt(deps, id, sent.waitedSince))?.id !== turn?.id) return void out.unknown.push("turn");
    if (turn) await ofTurn(id, turn); else out.unknown.push("turn");
  }

  /**
   * Work in the owner's own threads is his. But a turn there may have begun with another person's answer to a question:
   * what it passes on is that person's word too, and does not become the owner's alone by one step.
   */
  async function ofOwnerWork(id: string, ...moments: (number | undefined)[]): Promise<void> {
    out.people.add(owner); handed = true;
    const looked = new Set<string>();
    let searched = 0;
    const look = async (thread: string, turn: Turn | undefined, repeated = false): Promise<void> => {
      if (!turn || looked.has(thread + ":" + turn.id)) return;
      if (!turn.requests && ++searched > MAX_TURNS) return repeated ? void out.unknown.push("too_many_turns") : undefined;
      looked.add(thread + ":" + turn.id);
      const requests = await requestsOf(deps, thread, turn);
      // It went on by itself, after its own background command: still the previous turn's work.
      if (requests && !requests.length) return look(thread, await turnBefore(deps, thread, turn));
      for (const {seq, at, data: given} of requests ?? []) {
        // A repeat goes on with what the turns before it were asked.
        const goesOn = new ReplyRoutes(store).goesOnWith(thread, given), chain = goesOn ? await repeatedTurns(deps, thread, goesOn, seq) : undefined;
        if (goesOn && !chain) out.unknown.push("repeat");
        for (const one of chain?.turns ?? []) await look(thread, one, true);
        const data = chain?.request?.data ?? given, answer = answerOfRequest(store, thread, data);
        if (answer) out.people.add(answer.by);
        if (reactionAsks(data) && !out.unknown.includes(REACTION)) out.unknown.push(REACTION);
        const group = groupAnswerAuthors(store, thread, {request: data});
        if (group) ofElsewhere(group);
        // The same work handed on inside the owner's threads. A guest conversation is not followed: its message here is the owner's to judge.
        if (tellsOfChild(data)) for (const child of childrenOf(data)) await follow(child, at);
        const from = data.senderThreadId ?? (!data.originPluginId && data.source === "spawn" ? await parentOf(thread) : undefined);
        if (from) await follow(from, data.senderThreadId ? at : (await threadOf(thread)).createdAt ?? at);
      }
    };
    /** A thread deleted since has nothing to tell: the work stays the owner's. Any other failure is not an answer. */
    const follow = async (thread: string, at: number) => {
      try { if (!await ofGuests(thread)) await look(thread, await turnAt(deps, thread, at)); }
      catch (error) { if (!threadMissing(error)) throw error; }
    };
    for (const at of new Set(moments.filter((one, i) => i === 0 || one !== undefined))) await look(id, await turnAt(deps, id, at));
  }

  /** `repeated`: a turn a repeat goes on with; the repeat as a whole has to name somebody, not each of them. True: it did. */
  async function ofTurn(id: string, turn: Turn, repeated = false): Promise<boolean> {
    const key = id + ":" + turn.id;
    if (seen.has(key)) return false;
    const blind = (why: string) => { out.unknown.push(why); if (id === threadId) words.unknown = true; return true; };
    if (!turn.requests && ++followed > MAX_TURNS) return blind("too_many_turns");
    seen.add(key);
    const mixed = store.get<number>(turnMixedKey(id, turn.id));
    for (const joined of [...store.get<number[]>(turnParticipantsKey(id, turn.id)) ?? [], ...(mixed === undefined ? [] : [mixed])]) {
      out.people.add(joined);
      if (id === threadId) words.people.add(joined);
    }
    if (new ReplyRoutes(store).hasForwardedInput(id, turn.id)) { forwarded = true; if (id === threadId) words.forwarded = true; }
    const requests = await requestsOf(deps, id, turn);
    if (!requests) return blind("requests");
    // Marked as unknown (repeat-people.ts): nobody vouches for the words in it. A repeat itself is read below, with its whole row.
    if (turnUnknown(store, id, turn.id) && !requests.some(one => new ReplyRoutes(store).goesOnWith(id, one.data))) return blind("repeat");
    if (!requests.length) {
      // The agent went on by itself, after its own background command: the work is still the previous turn's.
      const earlier = await turnBefore(deps, id, turn);
      return earlier ? ofTurn(id, earlier, repeated) : blind("turn");
    }
    let named = false;
    for (const request of requests) named = await ofRequest(id, request) || named;
    if (!named && !repeated) out.unknown.push("nobody");
    return named;
  }

  /** A repeat speaks for everyone whose words it carries once more, each read as in an ordinary turn. */
  async function ofRepeat(id: string, original: string, before?: number): Promise<boolean> {
    const chain = await repeatedTurns(deps, id, original, before);
    if (!chain) {
      if (id === threadId) words.unknown = true;
      return !!out.unknown.push("repeat");
    }
    let named = false;
    for (const turn of chain.turns) named = await ofTurn(id, turn, true) || named;
    if (chain.request) named = await ofRequest(id, chain.request) || named;
    return named;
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
    const goesOn = new ReplyRoutes(store).goesOnWith(id, data);
    if (goesOn) return ofRepeat(id, goesOn, seq);
    // A reaction is nobody's word, whoever put it.
    if (reactionAsks(data)) {
      if (id === threadId) words.unknown = true;
      return out.unknown.includes(REACTION) || !!out.unknown.push(REACTION);
    }
    const route = new ReplyRoutes(store).requestedRoute(id, data);
    const answered = groupAnswerAuthors(store, id, route?.kind === "telegram" ? {update: Number(route.updateId)} : {request: data});
    if (answered) {
      // A repeat reads this request again; its record of people keeps the answer as nobody's word.
      if (id === threadId) words.unknown = true;
      return ofElsewhere(answered);
    }
    const from = peopleOfRequest(store, id, data, conversationOfThread(store, id)?.kind === "owner" ? owner : undefined);
    if (id === threadId) if (typeof from === "number") words.people.add(from); else if (from === "unknown") words.unknown = true;
    if (typeof from === "number") return !!out.people.add(from);
    if (from === "bridge" && data.input?.[0]?.text?.startsWith("[Мост ")) return false;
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
      if (waited.length && !waited.every(Boolean)) out.unknown.push("subscription");
      // A failure of a schedule: the work is that of whoever set it, as in its run.
      const marks = stalledMarks(data);
      for (const automation of marks) {
        const by = automation && scheduleSetBy(store, bot, automation);
        if (automation) out.schedules.set(automation, by || undefined);
        if (by) out.people.add(by); else out.unknown.push("schedule");
      }
      // С181: an assignment has ended, or it is time to look at one — the work of whoever asked for it.
      const ends = endMarks(data);
      for (const by of ends.flatMap(one => one?.by ?? [])) out.people.add(by);
      if (!ends.every(Boolean)) out.unknown.push("assignment");
      if (waited.length || marks.length || ends.length) return out.service = true;
    }
    if (data.originPluginId === "personal-assistant" || data.originPluginId === "telegram-projects") return false;
    if (data.senderThreadId) {
      await ofThread(data.senderThreadId, at, data.initiator === "system" ? undefined : {waitedSince: await waitedSince(store, id, data.senderThreadId, at, data)});
      return true;
    }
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
      // The owner's subthread names nobody; begun in the turn of a reaction, it is nobody's work like that turn.
      if (parent && store.list(reactionTurnPrefix).length && (await askersOf(deps, parent, undefined, createdAt)).asked.unknown.includes(REACTION))
        return !!out.unknown.push(REACTION);
    }
    // Written in BB itself: only the owner works there. BB signs so too what a conversation sends to itself, at anyone's
    // request: in a guest conversation the signature alone names nobody.
    if (!data.originPluginId && data.initiator === "user" && data.senderUserId) {
      if (!await ofGuests(id)) return !!out.people.add(owner);
      // Typed in a window the owner confirmed: its signature comes right after the words themselves.
      for (;;) {
        const typed = typedByOwner(store, id, data.requestId) ?? waitedByOwner(store, bot, id, {...data, at});
        if (typed !== undefined) return !!out.people.add(typed);
        if (Date.now() - at > 1500) break;
        await new Promise(done => setTimeout(done, 250));
      }
    }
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

  if (repeats !== undefined) {
    if (conversationOfThread(store, threadId)?.kind === "owner") {
      const chain = await repeatedTurns(deps, threadId, repeats), routes = new ReplyRoutes(store);
      if (!chain || chain.turns.some(turn => routes.hasForwardedInput(threadId, turn.id))) words.forwarded = true;
      return {asked: out, words};
    }
    if (!await ofGuests(threadId)) return {asked: out};
    if (!await ofRepeat(threadId, repeats)) out.unknown.push("nobody");
    // Nobody wrote and nobody is named: not the same as a run whose author is known.
    if (!words.people.size && !out.people.size) words.unknown = true;
    return {asked: out, words};
  }
  const turn = await turnAt(deps, threadId, moment);
  // Between turns nobody asks for anything.
  if (!turn || (moment === undefined ? turn.beforeSeq !== undefined : typeof moment === "number" && turn.endedAt !== undefined && turn.endedAt < moment)) out.unknown.push("no_turn"); else await ofTurn(threadId, turn);
  return {asked: out, forwarded, handed};
}

/**
 * С173: where this turn's answer is read, and everyone it is for — those who asked, and in a private chat its person too. For a check
 * that needs the people themselves, not only their access. No `people`: somebody is not known, and nobody may be shown anything as theirs.
 */
export async function turnReaders(deps: AskersDeps, threadId: string): Promise<{place: "owner" | "person" | "group" | "unknown"; chat?: number; people?: number[]}> {
  const {store, threads, signal} = deps, found = await conversationOf(store, threads, threadId, signal) as (Conversation & {deleted?: true}) | undefined;
  if (found?.deleted) return {place: "unknown"};
  // An ordinary thread of BB is the owner's; in a channel, or where a conversation has moved away, it is nobody's known.
  const own = !found && !store.channel && !await movedConversationOf(store, threads, threadId) && (await ownerOrGuest(deps, threadId))?.place.kind === "owner";
  const place = found?.kind ?? (own ? "owner" : "unknown");
  if (place === "unknown") return {place};
  const asked = await turnAskers(deps, threadId), people = new Set(asked.people);
  if (found?.kind === "person") people.add(found.subject);
  return {place, ...(found?.kind === "group" && {chat: found.chat}), ...(asked.people.size && !asked.unknown.length && {people: [...people]})};
}

/**
 * Whose words this turn passes on to the conversation that asked: everyone in it, told from the turn itself, never named by the
 * agent. Undefined — somebody is not known, or the words may be another's: a schedule's run, an awaited answer, a forwarded text,
 * work handed over from the owner's own thread.
 */
export async function answerAuthors(deps: AskersDeps, threadId: string): Promise<number[] | undefined> {
  const {forwarded, handed, service, ...asked} = await turnAskersAt(deps, threadId), {people, schedules, unknown} = withAuthors(asked);
  return !people.size || schedules.size || unknown.length || service || forwarded || handed || [...people].some(id => !(id > 0)) ? undefined : [...people];
}

/** С112: what is set up in a turn someone without access joined is that person's, not the one's who began it. */
export const leastTrusted = (store: Store, bot: number, owner: number, people: number[]) =>
  people.find(id => !hasAccess(store, bot, owner, id)) ?? people.find(id => !hasFullAccess(store, bot, owner, id)) ?? people.find(id => !mayChangeRules(store, bot, owner, id)) ?? people[0];

/** Whether the working tools serve this turn of a group's conversation (or of its subthread), and if not — why. */
export async function toolsRefusal(deps: AskersDeps, threadId: string, chat: number, asked?: Askers):
  Promise<{code: "person" | "schedule" | "unknown"; schedules: string[]} | undefined> {
  const {store, bot, owner} = deps;
  // «Только свои»: a colleague agent of that chat works like the people there; anywhere else it is an outsider.
  const colleagues = groupSettings(store, bot, chat)?.data === "internal" ? agentBots(store) : [];
  const approved = (id: number) => id === owner || hasToolsIn(store, bot, owner, chat, id) || colleagues.includes(id);
  asked = withAuthors(asked ?? await turnAskers(deps, threadId));
  const strangers = [...asked.people].filter(id => !approved(id));
  const schedules = [...asked.schedules].filter(([, by]) => by === undefined ||
    // A schedule lives on access to the agent itself: «свои в этом чате» ask here and now.
    !(by === owner || hasAccess(store, bot, owner, by) || colleagues.includes(by))).map(([id]) => id);
  if (!strangers.length && !schedules.length && !asked.unknown.length && asked.people.size) return undefined;
  const others = strangers.some(id => ![...asked.schedules.values()].includes(id)) || asked.unknown.some(why => why !== "schedule");
  return {code: schedules.length && !others ? "schedule" : strangers.length ? "person" : "unknown", schedules};
}

/** A colleague agent works for whoever calls it through this one: only somebody this agent itself works for in the chat may. */
export const mayAskColleague = (store: Store, bot: number, owner: number, chat: number, id: number) =>
  id === owner || agentBots(store).includes(id) || hasToolsIn(store, bot, owner, chat, id);
/** The same for a turn's work: for everyone in it, and with nobody unknown. A schedule lives on access to the agent itself. */
export const askersMayAskColleague = (store: Store, bot: number, owner: number, chat: number, turn: Askers) => {
  const asked = withAuthors(turn);
  return asked.people.size > 0 && !asked.unknown.length && [...asked.people].every(id => mayAskColleague(store, bot, owner, chat, id)) &&
    [...asked.schedules.values()].every(by => by !== undefined && (by === owner || agentBots(store).includes(by) || hasAccess(store, bot, owner, by)));
};

/**
 * The owner asks for something to be sent, and a colleague agent's lines join the turn: in a «Только свои» group with working
 * tools a colleague works like the people there, so beside the owner's own word it does not take his authority to send away.
 * Everything in the turn must be told apart and be only theirs; a schedule or anyone else in it — as before.
 */
export async function ownerAmongColleagues(deps: AskersDeps, threadId: string, chat: number, requests: readonly TurnRequest[] | undefined) {
  const {store, bot, owner} = deps, rights = groupSettings(store, bot, chat);
  if (rights?.data !== "internal" || !rights.workingTools) return false;
  const routes = new ReplyRoutes(store), colleagues = agentBots(store);
  // His own message in this very turn: not a pressed button, an answer the bridge passed on, his schedule or his other thread.
  const said = requests?.some(request => {
    const route = routes.requestedRoute(threadId, request);
    if (route?.kind !== "telegram" || !(Number(route.updateId) > 0)) return false;
    // The message's own record goes when it is answered, maybe in the middle of the turn; its receipt stays.
    type Kept = {senderId?: number; messageId?: number; click?: true};
    const key = `${bot}:${route.updateId}`, receipt = store.get<Kept & {state?: string}>(`group:receipt:${key}`);
    const own = store.get<{route?: Kept}>(`group:in:${key}`)?.route ?? (receipt?.state === "done" ? receipt : undefined);
    return own?.senderId === owner && Number(own.messageId) > 0 && !own.click;
  });
  if (!said) return false;
  const asked = await turnAskers(deps, threadId);
  return !asked.unknown.length && !asked.schedules.size && asked.people.has(owner) &&
    [...asked.people].every(id => id === owner || colleagues.includes(id));
}
/** Where such a turn may write: people the bot may write to, and «Только свои» groups; an external chat takes the owner's turn alone. */
export const colleagueTurnReaches = (store: Store, bot: number, chat: number) =>
  chat > 0 || groupSettings(store, bot, chat)?.data === "internal";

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
  /** С162: the schedules whose failure alone began this turn; undefined — not such a turn. An error — it cannot be told. */
  stalled?: (place: Conversation | undefined) => Promise<string[] | undefined>;
};

/** `check-data-access`: exit code 0 — the working tools serve this turn. A schedule left without them is not silent (once a day). */
export async function checkTools(deps: CheckDeps, threadId: string): Promise<{exitCode: number; stdout?: string; stderr?: string}> {
  const {store, bot} = deps, place = await deps.conversation();
  const stalled = await deps.stalled?.(place as Conversation | undefined);
  const also = stalled && {stdout: JSON.stringify({stalled})};
  // The guard lets those named here change the shared rules. Of a turn with someone who may not, nobody is named: the tools serve it all the same.
  // Only colleague agents speak in the turn: what cannot be undone goes through a person (the guard keeps the list of it). Whoever set
  // a schedule, waited for an answer or gave an assignment is among the people, so work put off by agents stays theirs alone.
  const agentsAlone = (asked: Askers) => { const all = [...asked.people, ...asked.authors ?? []], agents = agentBots(store);
    return all.length > 0 && all.every(id => agents.includes(id)) && asked.unknown.every(why => why === ELSEWHERE); };
  const named = (people: Iterable<number>, onlyAgents = false) => JSON.stringify({...(stalled && {stalled}), ...(onlyAgents && {onlyAgents}), people: ([...people].some(id => hasAccess(store, bot, deps.owner, id) && !mayChangeRules(store, bot, deps.owner, id)) ? [] : [...people]).map(id =>
    ({id, name: id === deps.owner ? "владелец" : personName(store, bot, id), ...(agentBots(store).includes(id) && {agent: true})}))});
  // A private chat speaks for its one person.
  if (place?.kind === "person" && place.subject !== undefined)
    return place.subject === deps.owner || hasAccess(store, bot, deps.owner, place.subject)
      ? {exitCode: 0, stdout: named([place.subject])} : {exitCode: 1, stderr: refusalOf.person, ...also};
  if (place?.kind !== "group" || place.chat === undefined) return {exitCode: 1, stderr: refusalOf.unknown, ...also};
  const asked = await turnAskers(deps, threadId), refusal = await toolsRefusal(deps, threadId, place.chat, asked);
  // Whose word it is: a change of the rules every conversation works by is written down with the name.
  // An answer from another group opens the tools, not the shared rules.
  if (!refusal) return {exitCode: 0, stdout: named(asked.authors ? [] : asked.people, agentsAlone(asked))};
  for (const id of refusal.code === "schedule" ? refusal.schedules : []) {
    const key = `schedule:no-rights:${bot}:${id}`;
    if (Date.now() - (store.get<number>(key) ?? 0) < SILENT_MS) continue;
    store.put(key, Date.now());
    const name = await deps.scheduleName(id, threadId).catch(() => undefined), title = deps.chatTitle(place.chat);
    const why = scheduleSetBy(store, bot, id) === undefined ? "не записано, кто его поставил" : "у того, кто его поставил, больше нет доступа";
    await deps.tellOwner(`Расписание ${name ? `«${name}»` : id}${title ? ` в «${title}»` : ""} сработало без рабочих инструментов: ${why}. `+
      `Чтобы оно шло с вашими правами, напишите мне: «разреши расписание ${name ? `«${name}» (${id})` : id}».`).catch(() => store.del(key));
  }
  return {exitCode: 1, stderr: refusalOf[refusal.code], ...also};
}

/**
 * Whose a thread is: a guest conversation, or the owner's (an ordinary thread too). Undefined: a deleted topic, a group on moderation,
 * another channel. BB keeps the thread a schedule was set in, so one replaced by /new (`former`) is judged by the conversation that goes
 * on in the same chat and topic; nowhere else does a former thread have one (archive-access.ts).
 */
export async function ownerOrGuest({store, bot, threads, signal}: AskersDeps, threadId: string): Promise<{place: Conversation; former?: true} | undefined> {
  for (let current: string | undefined = threadId, depth = 0; current; depth++) {
    if (depth > 50 || store.get(channelThreadKey(current))) return undefined;
    const scope = store.get<string>("group:thread:" + current), policy = scope ? store.get<GroupTopicPolicy>(scope) : undefined;
    let place = conversationOfThread(store, current), former: true | undefined;
    if (!place && scope) {
      if (!policy?.threadId || scope !== `group:policy:${policy.chatId}:${policy.topicId}` || store.get("conversation:closed:" + policy.threadId)) return undefined;
      const now = conversationOfThread(store, policy.threadId);
      if (policy.privateChat ? now?.kind !== "person" || now.subject !== policy.chatId : now?.kind !== "group" || now.chat !== policy.chatId || now.topic !== policy.topicId) return undefined;
      place = now; former = true;
    }
    if (place?.kind === "group") {
      if (groupOnModeration(store, bot, place.chat)) return undefined;
      // The owner's own topics are his conversation, as for the platform's guard.
      if (policy?.ownerTopic || policy?.ownerSharedProject) place = {kind: "owner"};
    }
    if (place) return {place, former};
    current = (await threads.get({threadId: current, signal}) as {parentThreadId?: string | null}).parentThreadId ?? undefined;
  }
  return {place: {kind: "owner"}};
}
/** Something is recorded about who set the schedule, readable or not. */
export const scheduleWritten = (store: Store, bot: number, automation: string) =>
  store.list(`schedule:req:${bot}:`).some(({key}) => key.endsWith(":" + automation)) || !!store.get(addressKey(bot, automation));
type ProgramRights = {ok: true; /** who is written down as having set the schedule */ author: "none" | "owner" | "other"} |
  {ok: false; reason: "author_unknown" | "no_access" | "unknown_conversation"};
/**
 * Whether a program run by a schedule may use what its conversation may, now: it has no turn to be judged by, so the one who set it
 * is, by the rule for a schedule's run with the agent. One set for another person never has the owner's rights: `author` tells.
 */
export async function scheduleRights(deps: AskersDeps, automation: string, threadId: string): Promise<ProgramRights> {
  const {store, bot, owner} = deps, no = (reason: "author_unknown" | "no_access" | "unknown_conversation") => ({ok: false as const, reason});
  const found = await ownerOrGuest(deps, threadId).catch(() => undefined);
  if (!found) return no("unknown_conversation");
  const {place, former} = found;
  const by = scheduleSetBy(store, bot, automation), may = (id: number) => id === owner || hasAccess(store, bot, owner, id);
  // Records that differ or cannot be read are not «no record»: nobody is known then, wherever it was set.
  const written = by !== undefined || scheduleWritten(store, bot, automation);
  // A former thread's topic may have become the owner's after the schedule was set: without a record only a private chat is known.
  if (by === undefined && (written || place.kind === "group" || former && place.kind !== "person")) return no("author_unknown");
  const yes = {ok: true as const, author: by === undefined ? "none" as const : by === owner ? "owner" as const : "other" as const};
  if (by !== undefined && place.kind !== "group" && !may(by)) return no("no_access");
  if (place.kind === "owner") return yes;
  // A private chat speaks for its one person, as in checkTools.
  if (place.kind === "person") return may(place.subject) ? yes : no("no_access");
  // As the platform's guard judges a turn: the chat's data access first, the older switch only where that was never chosen.
  const rights = groupSettings(store, bot, place.chat);
  if (rights?.data ? rights.data === "chat" : !(rights?.workingTools ?? (rights?.who ?? "access") === "access")) return no("no_access");
  return await toolsRefusal(deps, threadId, place.chat, {people: new Set([by!]), schedules: new Map([[automation, by]]), unknown: []}) ? no("no_access") : yes;
}

export const allowScheduleUsage = "bb telegram-projects allow-schedule --automation <id> --project <project> [--by <Telegram id of a person with access>]";
/** Set beside a record the bridge made by itself (schedule-authors.ts), until somebody binds or allows the schedule by a command. */
export const notedAuthorKey = (bot: number, automation: string) => `schedule:noted:${bot}:${automation}`;
/** Stands for the thread in the record of who set a program: a program is aimed at none. */
export const PROGRAM = "script";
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
    store.put(scheduleRequesterKey(bot, found.execution.targetThreadId ?? PROGRAM, id), by);
    store.del(`schedule:no-rights:${bot}:${id}`);
    store.del(notedAuthorKey(bot, id));
  });
  return {exitCode: 0, stdout: JSON.stringify({allowed: true, automationId: id, name: found.name, by: by === owner ? "владелец" : personName(store, bot, by)})};
}
