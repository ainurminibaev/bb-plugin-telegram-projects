import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {conversationOf, conversationOfThread, type Conversation} from "./archive-access";
import type {Store} from "./model";
import {groupOnModeration, groupSettings, hasAccess} from "./rights";
import {turnAskers, type AskersDeps} from "./turn-askers";

/**
 * The reading turn («Мицелий»): a subthread the platform starts to read a topic through again in every place the agent works.
 * This record alone gives it wider reading, for its first turn; it opens nothing else, and without it the subthread reads
 * like any part of its conversation. The guard closes the log of a thread that has a record to the group.
 */
type Reader = {conversation: string; chat: number; /** The owner's private conversation with the agent asked. */ owner: boolean; at: number; until: number};
export const readerKey = (thread: string) => "reader:thread:" + thread;
const givenKey = (thread: string) => "reader:given:" + thread;
const MAX_MS = 10 * 60_000, KEEP_MS = 30 * 86400_000, GIVEN = 3000;
export type ReaderRefusal = "not_a_subthread" | "asker_without_access" | "asker_unknown" | "chat_only" | "outsiders_in_chat" | "unknown_conversation" | "not_enabled";
type Deps = AskersDeps & {/** Reading for people and groups, and of private chats: off until the owner decides. */ everywhere: boolean; now?: () => number};

export async function readerStart(d: Deps, thread: string, conversation: string):
  Promise<{ok: true; until: string} | {ok: false; reason: ReaderRefusal}> {
  const {store, bot, owner, threads, signal} = d, no = (reason: ReaderRefusal) => ({ok: false as const, reason});
  const sub = await threads.get({threadId: thread, signal}).catch(() => undefined) as {parentThreadId?: string | null; archivedAt?: unknown} | undefined;
  if (!sub || sub.parentThreadId !== conversation || sub.archivedAt || conversationOfThread(store, thread)) return no("not_a_subthread");
  const place = conversationOfThread(store, conversation);
  if (!place) return no("unknown_conversation");
  if (place.kind !== "owner" && !d.everywhere) return no("not_enabled");
  if (place.kind === "person" && !hasAccess(store, bot, owner, place.subject)) return no("asker_without_access");
  if (place.kind === "group") {
    if (groupOnModeration(store, bot, place.chat)) return no("unknown_conversation");
    const data = groupSettings(store, bot, place.chat)?.data;
    if (data !== "internal") return no(data === "chat" ? "chat_only" : "outsiders_in_chat");
    const asked = await turnAskers(d, conversation).catch(() => undefined);
    const people = asked && [...asked.people, ...asked.schedules.values()];
    if (!asked || asked.unknown.length || !people?.length || people.includes(undefined)) return no("asker_unknown");
    // «Свои в этом чате» have this chat alone: the other places are not theirs to ask about.
    if (!people.every(id => hasAccess(store, bot, owner, id!))) return no("asker_without_access");
  }
  const at = (d.now ?? Date.now)();
  // One reading for one thread: a second start would give its later turns, which anybody may begin, the same reach.
  if (store.get(readerKey(thread))) return no("not_a_subthread");
  store.put(readerKey(thread), {conversation, at, until: at + MAX_MS, owner: place.kind === "owner",
    chat: place.kind === "group" ? place.chat : place.kind === "person" ? place.subject : owner} satisfies Reader);
  return {ok: true, until: new Date(at + MAX_MS).toISOString()};
}

type Threads = BbPluginApi["sdk"]["threads"];
/** The record while it gives reading: the first turn, begun by the platform's one message, still runs. */
export async function activeReader(store: Store, threads: Pick<Threads, "events">, thread: string, now = Date.now(), signal?: AbortSignal) {
  const r = store.get<Reader>(readerKey(thread));
  if (!r || now >= r.until) return undefined;
  const rows = await threads.events.list({threadId: thread, order: "asc", limit: "100", types: ["client/turn/requested", "turn/completed"], signal});
  // Someone else's message in the turn would read with its reach.
  return rows.some(row => row.type === "turn/completed") || rows.filter(row => row.type === "client/turn/requested").length > 1 ? undefined : r;
}

/** The record of this thread or of the reading turn it is a part of, whether it still gives reading or not. */
export async function readerAbove(store: Store, threads: Pick<Threads, "get">, thread: string, signal?: AbortSignal): Promise<Reader | undefined> {
  if (!store.list(readerKey("")).length) return undefined;
  for (let at: string | undefined = thread, depth = 0; at && depth < 50; depth++) {
    const r = store.get<Reader>(readerKey(at));
    if (r) return r;
    if (conversationOfThread(store, at)) return undefined;
    at = ((await threads.get({threadId: at, signal})) as {parentThreadId?: string | null}).parentThreadId ?? undefined;
  }
  return undefined;
}

/** The first search may come before the platform has named the thread: wait for that a little, only for a thread just made. */
export async function awaitReader(store: Store, threads: Pick<Threads, "get">, thread: string, o: {everywhere: boolean; now?: () => number; sleep?: (ms: number) => Promise<unknown>; signal?: AbortSignal}) {
  const now = o.now ?? Date.now, sleep = o.sleep ?? (ms => new Promise(done => setTimeout(done, ms)));
  if (store.get(readerKey(thread)) || conversationOfThread(store, thread)) return;
  const made = (await threads.get({threadId: thread, signal: o.signal}) as {parentThreadId?: string | null; createdAt?: number});
  const place = made.parentThreadId ? conversationOfThread(store, made.parentThreadId) : undefined;
  if (!place || place.kind !== "owner" && !o.everywhere || now() - (made.createdAt ?? 0) > 20_000) return;
  for (let i = 0; i < 20 && !store.get(readerKey(thread)); i++) await sleep(250);
}

/** Where the reading turn reads: every group the agent works in and the private chat that asked; other people's private chats once allowed. */
export const readerChats = (store: Store, bot: number, owner: number, r: Reader, everywhere: boolean) => (chat: number) =>
  !groupOnModeration(store, bot, chat) && (chat < 0 || chat === r.chat || everywhere && (chat !== owner || r.owner));

/** Notes which messages closed to the conversation itself were given, by number: readerVerdict compares the answer with them. */
export function noteGiven(store: Store, thread: string, rows: {chat: number; message: number}[], closed: (chat: number) => boolean) {
  const known = new Set(store.get<string[]>(givenKey(thread)) ?? []), before = known.size;
  for (const r of rows) if (closed(r.chat)) known.add(`${r.chat}:${r.message}`);
  if (known.size !== before) store.put(givenKey(thread), [...known].slice(-GIVEN));
}

const RUN = 6;
const wordsOf = (text: string) => text.normalize("NFKC").toLowerCase().replaceAll("ё", "е").match(/[\p{L}\p{N}]+/gu) ?? [];
const runsOf = (words: string[]) => words.length < RUN ? [] : words.slice(RUN - 1).map((_, i) => words.slice(i, i + RUN).join(" "));
/** How many of the messages the text quotes: six words in a row, or a whole message of four or five. */
export function quoted(text: string, messages: string[]) {
  const words = wordsOf(text), runs = new Set(runsOf(words)), all = ` ${words.join(" ")} `;
  return messages.filter(m => {
    const own = wordsOf(m);
    return own.length < RUN ? own.length >= 4 && all.includes(` ${own.join(" ")} `) : runsOf(own).some(run => runs.has(run));
  }).length;
}

/** Whether what the reading turn wrote may go to the conversation: other people's words from closed places do not. */
export function readerVerdict(store: Store, thread: string, text: string, textOf: (chat: number, message: number) => string | undefined, now = Date.now()):
  {ok: true} | {ok: false; reason: "verbatim" | "not_a_reader"; count?: number} {
  const r = store.get<Reader>(readerKey(thread));
  // Past that time what it was given is no longer known: nothing to compare with.
  if (!r || now - r.at > KEEP_MS) return {ok: false, reason: "not_a_reader"};
  if (r.owner) return {ok: true};
  const count = quoted(text, (store.get<string[]>(givenKey(thread)) ?? []).flatMap(id => {
    const [chat, message] = id.split(":").map(Number), said = textOf(chat, message);
    return said ? [said] : [];
  }));
  return count ? {ok: false, reason: "verbatim", count} : {ok: true};
}

/** `bb telegram-projects reader`: what the thread it is called from may do; any doubt is a «no». */
export async function readerStatus(store: Store, threads: Pick<Threads, "get" | "events">, thread: string | undefined, signal?: AbortSignal) {
  const no = {reader: false, owner: false, until: null as string | null};
  if (!thread) return no;
  try {
    const r = await activeReader(store, threads, thread, Date.now(), signal);
    if (r) return {reader: true, owner: r.owner, until: new Date(r.until).toISOString()};
    if (await readerAbove(store, threads, thread, signal)) return no;   // finished, or a part of a reading turn
    return {...no, owner: (await conversationOf(store, threads, thread, signal) as Conversation | undefined)?.kind === "owner"};
  } catch { return no; }
}

/** Only what it was given is forgotten. The record stays for good: without it the thread's log would open to the group. */
export function tidyReaders(store: Store, now: number) {
  for (const {key, value} of store.list<Reader>(readerKey(""))) if (now - value.at > KEEP_MS) store.del(givenKey(key.slice(readerKey("").length)));
}
