import type {Archive} from "./archive";
import {currentGroup} from "./group-migration";
import {TelegramFailure, type Store} from "./model";
import {agentBots} from "./rights";
import {samePlace, scheduleAddress} from "./schedule-delivery";
import {loadRun, type StoredRun} from "./schedule-records";
import {exactTime, wrongTime} from "./schedule-moves";
import {startingRequest} from "./schedule-requester";
import {sameHome} from "./stalled-schedule";
import type {Conversation} from "./archive-access";
import {endMarks, scheduleSetBy, turnAskersAt, type AskersDeps} from "./turn-askers";

/**
 * С181: an assignment does not end in silence. The platform keeps the journal and tells of an end; the bridge keeps what
 * only it knows: until when a schedule was asked for, who had it stopped, whom a colleague agent was asked by, whether a
 * message is what it is said to be, and whether a place is gone or only does not answer now.
 */
const DAY = 86_400_000, KEEP = 90 * DAY;

// ---- until when a schedule was asked for
type Ends = {until: number | null; by: number; at: number};
const endsPrefix = (bot: number) => `schedule:ends:${bot}:`;
/** null — without an end, said so. */
export const saveEnds = (store: Store, bot: number, id: string, by: number, until: number | null) =>
  store.put(endsPrefix(bot) + id, {until, by, at: Date.now()} satisfies Ends);

/** Said by whoever may change the schedule, together with its place or by itself. */
export const endsWords = (ends: string) => ends === "none" ? null : exactTime(ends);

// ---- who had it stopped or deleted
export type Stop = {what: "stop" | "delete"; /** A person, or the agent by itself. */ by: number | "agent"; message?: number; at: number};
const stopPrefix = (bot: number) => `schedule:stopped:${bot}:`;
/** Written when the change is allowed; whether it was made, the platform sees in BB. */
export function noteStop(store: Store, bot: number, id: string, stop: Omit<Stop, "at">) {
  for (const {key, value} of store.list<Stop>(stopPrefix(bot))) if (Date.now() - value.at > KEEP) store.del(key);
  store.put(stopPrefix(bot) + id, {...stop, ...(typeof stop.by === "number" && agentBots(store).includes(stop.by) && {by: "agent" as const}), at: Date.now()} satisfies Stop);
}

/** It goes on by somebody's word: what stopped it before says nothing of the next stop. */
export const forgetStop = (store: Store, bot: number, id: string) => { if (store.get(stopPrefix(bot) + id)) store.del(stopPrefix(bot) + id); };

const iso = (at: number) => new Date(at).toISOString();
const topicOf = (topic?: number) => topic && topic > 1 ? topic : 0;
/** A place as the platform names it: the owner's chat by the word, since a case may not know the number. */
export type NamedPlace = {person: number | "owner"} | {chat: number; topic?: number};
const chatOf = (store: Store, owner: number, place: NamedPlace) => "person" in place ? place.person === "owner" ? owner : place.person : place.chat < 0 ? currentGroup(store, place.chat) : place.chat;
const placed = (owner: number, {chat, topic}: {chat: number; topic: number}): NamedPlace => chat === owner ? {person: "owner"} : chat > 0 ? {person: chat} : {chat, ...(topicOf(topic) && {topic})};

/** Everything the bridge knows of schedules asked for in its conversations. */
export function scheduleTerms(store: Store, bot: number, owner: number) {
  const threads = new Map<string, string>(), ids = new Set<string>(), requests = `schedule:req:${bot}:`;
  for (const {key} of store.list(requests)) { const at = key.lastIndexOf(":"), id = key.slice(at + 1); ids.add(id); threads.set(id, key.slice(requests.length, at)); }
  for (const prefix of [`schedule:to:${bot}:`, endsPrefix(bot)]) for (const {key} of store.list(prefix)) ids.add(key.slice(prefix.length));
  const runs = store.list<StoredRun>(`schedule:run:${bot}:`).map(({value}) => loadRun(value));
  return [...ids].map(automation => {
    const address = scheduleAddress(store, bot, automation), by = scheduleSetBy(store, bot, automation), thread = address?.thread ?? threads.get(automation);
    const ends = store.get<Ends>(endsPrefix(bot) + automation)?.until, place = address?.places[0];
    let sent: {message: number; at: number} | undefined;
    for (const run of runs) if (place && run.automation === automation) for (const out of run.outs)
      if (out.messageIds.length && currentGroup(store, out.chat) === currentGroup(store, place.chat) && topicOf(out.topic) === topicOf(place.topic) &&
        (out.at ?? run.at) >= (sent?.at ?? 0)) sent = {message: out.messageIds.at(-1)!, at: out.at ?? run.at};
    return {automation, ...(by !== undefined && {by}), ...(by === owner && {owner: true as const}),
      ...(place && {place: placed(owner, {chat: currentGroup(store, place.chat), topic: place.topic})}), ...(ends && {ends}), ...(thread && {thread}), ...(sent && {sent})};
  });
}
/** Whose word stopped or deleted a schedule; without `by` — the agent did it by itself. */
export const scheduleStops = (store: Store, bot: number, since: number) => store.list<Stop>(stopPrefix(bot)).filter(({value}) => value.at >= since)
  .map(({key, value: {what, by, message, at}}) => ({automation: key.slice(stopPrefix(bot).length), how: what, at, ...(by !== "agent" && {by}), ...(message && {message})}));

/** Which thread leads a place now. */
export function threadOfPlace(store: Store, owner: number, q: NamedPlace) {
  const topic = "chat" in q ? topicOf(q.topic) : 0, chat = chatOf(store, owner, q);
  const threadId = store.get<{threadId?: string}>(chat === owner ? `chat:binding:${topic}` : `group:policy:${chat}:${topic}`)?.threadId;
  return threadId ? {threadId} : null;
}

/**
 * Everybody a turn works for, to be named in a later mark; null — somebody is not known. A mark says nothing but the people,
 * so words that were forwarded or handed over by another thread, which count for less than a person's own, name nobody.
 */
export async function askedBy(deps: AskersDeps, threadId: string, turn: string): Promise<number[] | null> {
  const asked = await turnAskersAt(deps, threadId, turn).catch(() => undefined);
  return !asked || asked.unknown.length || asked.forwarded || asked.handed || !asked.people.size ? null : [...asked.people];
}
/** The place an ended assignment wrote to, when the turn was begun by its end and works for nobody but who set it or the owner. */
export async function endedPlace(deps: AskersDeps, threadId: string, turn: NonNullable<Parameters<typeof startingRequest>[2]>, caller: Conversation,
  named: () => {chat: number; topic: number} | undefined, unnamed: boolean) {
  const {store, bot, owner} = deps, request = await startingRequest(deps.threads.events, threadId, turn, deps.signal).catch(() => undefined);
  const marks = request ? endMarks(request) : [], address = marks.length === 1 && marks[0]?.id.startsWith("auto_") ? scheduleAddress(store, bot, marks[0].id) : undefined;
  if (!address?.places.length || !sameHome(address.home, caller)) return;
  const to = named(), place = unnamed ? address.places.length === 1 ? address.places[0] : undefined : address.places.find(one => to && samePlace(one, to));
  if (!place) return;
  const asked = await turnAskersAt(deps, threadId, turn.id).catch(() => undefined);
  if (!asked || asked.unknown.length || ![...asked.people].every(one => one === owner || one === address.by)) return;
  return {by: place.by, home: address.home, place};
}

// ---- a message named by its number
export function placeMessage(store: Store, archive: Archive, d: {bot: number; owner: number}, q: {place: NamedPlace; message: number; givenBy?: number}) {
  const chat = chatOf(store, d.owner, q.place), topic = "chat" in q.place ? q.place.topic : undefined, row = archive.placed(d.bot, chat, q.message);
  if (!row || (chat < 0 && topicOf(row.topic ?? 0) !== topicOf(topic))) return {from: "unknown" as const};
  const at = row.date * 1000;
  if (row.sender === d.bot) return {from: "bot" as const, at};
  // Another agent's word stops nobody's assignment.
  if (!(row.sender > 0) || agentBots(store).includes(row.sender)) return {from: "unknown" as const, at};
  return {from: "person" as const, by: row.sender, mayStop: row.sender === d.owner || row.sender === q.givenBy, at};
}

// ---- requests to colleague agents
export type Call = {thread: string; turn?: string; chat: number; topic: number; message: number; at: number; /** Colleagues asked. */ to: number[];
  /** Everybody the turn worked for. */ by: number[]; back: number; case?: string};
const callPrefix = (bot: number) => `colleague:call:${bot}:`;
const localHour = (at: number, zone: string) => Number(new Intl.DateTimeFormat("en-GB", {timeZone: zone, hour: "2-digit", hourCycle: "h23"}).format(at));
export const caseId = /^c-[A-Za-z0-9_-]{1,120}$/;
/** A wrong «--case» or «--back», told before anything is sent. */
export function callRefusal(said: {case?: string; back?: string}, now = Date.now()) {
  if (said.case !== undefined && !caseId.test(said.case)) return "case: номер дела вида c-…";
  const back = said.back === undefined ? undefined : exactTime(said.back);
  if (said.back !== undefined && (back === undefined || back <= now || back - now > 30 * DAY))
    return `back: ${back === undefined ? wrongTime : back <= now ? "это время уже прошло" : "не дальше 30 дней"}`;
}
/** When to look for the answer: as the agent said, otherwise in an hour, and not at night. */
export function backAt(said: string | undefined, zone: string, now = Date.now()) {
  if (said) return exactTime(said)!;
  let at = now + 3_600_000;
  if (localHour(at, zone) >= 9 && localHour(at, zone) < 21) return at;
  // To the next nine in the morning there, by quarters of an hour: time zones differ by those.
  at = Math.ceil(at / 900_000) * 900_000;
  while (localHour(at, zone) !== 9) at += 900_000;
  return at;
}
export function noteCall(store: Store, bot: number, call: Call, command = false) {
  // An answer in several messages is one request; every command is its own.
  if (!command && call.turn && store.list<Call>(callPrefix(bot)).some(({value: one}) => one.turn === call.turn && one.thread === call.thread &&
    one.chat === call.chat && one.topic === call.topic && String(one.to) === String(call.to))) return;
  for (const {key, value} of store.list<Call>(callPrefix(bot))) if (Date.now() - value.at > KEEP) store.del(key);
  store.put(`${callPrefix(bot)}${call.chat}:${call.message}`, call);
}
/** What the command said of the request it has just sent; undefined — it asked no colleague. */
export function nameCall(store: Store, bot: number, chat: number, messages: readonly number[], zone: string, said: {case?: string; back?: string}) {
  const call = messages.map(one => store.get<Call>(`${callPrefix(bot)}${chat}:${one}`)).find(Boolean);
  if (!call) return;
  if (said.back || said.case) store.put(`${callPrefix(bot)}${chat}:${call.message}`, {...call, ...(said.case && {case: said.case}), back: backAt(said.back, zone, call.at)} satisfies Call);
  return iso(backAt(said.back, zone, call.at));
}
/** One row for each colleague asked. The later check works for `people`, whoever a case belongs to. Answered — they wrote to us there afterwards; that they stopped the exchange («⏸») is no answer. */
export function colleagueRequests(store: Store, archive: Archive, d: {bot: number; owner: number; me?: string}, since: number, name: (id: number) => string | undefined) {
  return store.list<Call>(callPrefix(d.bot)).map(({value}) => value).filter(call => call.at >= since).sort((a, b) => a.at - b.at).slice(-500).flatMap(call => {
    const chat = currentGroup(store, call.chat), agents = agentBots(store), people = call.by.filter(one => !agents.includes(one));
    // Whose word it was: a person before an agent whose message was in the same turn, and never the owner for somebody else.
    const by = people.find(one => one !== d.owner) ?? people[0] ?? call.by[0];
    return call.to.map(to => {
      const answer = archive.answerFrom(d.bot, chat, call.topic, call.message, to, d.me);
      return {thread: call.thread, chat, ...(topicOf(call.topic) && {topic: call.topic}), message: call.message, at: call.at,
        ...(by !== undefined && {by}), ...(by === d.owner && {owner: true as const}), people: call.by,
        colleague: name(to) ?? String(to), back: call.back, ...(call.case && {case: call.case}), ...(answer && {answered: answer})};
    });
  });
}

// ---- a place that takes nothing
export type PlaceTrouble = "gone" | "blocked" | "temporary" | "unknown";
/** What an unsent message says of its place; undefined — the message itself was at fault. */
export function troubleOf(error: unknown): PlaceTrouble | undefined {
  if (!(error instanceof TelegramFailure)) return;
  if (error.ambiguous && !error.notSent) return error.code === "telegram_network" || /^telegram_(5|invalid)/.test(error.code) ? "unknown" : undefined;
  if (error.notSent || /upgraded to a supergroup/i.test(error.detail) || ["telegram_429", "telegram_401", "telegram_404", "telegram_409"].includes(error.code)) return "temporary";
  if (/chat not found|was kicked|not a member|chat was (?:deleted|deactivated)|group is deactivated|user is deactivated|PEER_ID_INVALID/i.test(error.detail)) return "gone";
  if (["topic_missing", "telegram_rights", "telegram_403"].includes(error.code) || /TOPIC_CLOSED|WRITE_FORBIDDEN|CHAT_RESTRICTED/i.test(error.detail)) return "blocked";
}
