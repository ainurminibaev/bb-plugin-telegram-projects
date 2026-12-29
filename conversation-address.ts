import type { Store } from "./model";
import { moveAnswerCards, moveAsks } from "./owner-ask";
import { expectScheduleMove, moveSchedulePermissions, recoverSchedulePermissions } from "./legacy-group-schedules";

/**
 * С141: a conversation's address does not depend on the thread that leads it — channel + chat + topic. A schedule that
 * works for a conversation follows it: when another thread takes the conversation over (/new, a thread transfer, a new
 * binding of a group or topic), the schedules aimed at the former thread are aimed at the current one.
 */
export type ConversationAddress = { channel: string; chat: number | string; topic: number | string };
type Former = ConversationAddress & { since: number; leftNoticed?: true };

const formerPrefix = "conversation:former:";
/** A former thread is followed this long; after that its schedules are left where they are. */
export const followFormerMs = 7 * 86400_000;

export const sameAddress = (a: ConversationAddress, b: ConversationAddress) =>
  a.channel === b.channel && String(a.chat) === String(b.chat) && String(a.topic) === String(b.topic);

/** The conversation at this address is now led by `current` (or by no thread yet); `previous` led it before. */
export function conversationMoved(store: Store, address: ConversationAddress, previous: string | null | undefined,
  current: string | null | undefined, now = Date.now()) {
  if (current) {
    const back = store.get<Former>(formerPrefix + current);
    // The conversation came back to a thread it had before: that thread is current again, not former.
    if (back && sameAddress(back, address)) store.del(formerPrefix + current);
  }
  if (previous && previous !== current) store.put(formerPrefix + previous, { ...address, since: now } satisfies Former);
  // Answered questions whose work waits for someone go along — also when no thread led it for a while.
  if (current) for (const {key, value} of store.list<Former>(formerPrefix))
    if (sameAddress(value, address)) {
      const former = key.slice(formerPrefix.length);
      moveAnswerCards(store, former, current, value.since);
      if (Number(address.chat) === store.get<number>("owner:id")) moveAsks(store, former, current, value.since);
    }
}

export function formerThreads(store: Store) {
  return store.list<Former>(formerPrefix).map(({ key, value }) => ({ threadId: key.slice(formerPrefix.length), ...value }));
}

export type Schedule = { id: string; projectId?: string; createdByThreadId?: unknown; enabled?: unknown; lastError?: unknown; trigger?: unknown };
/** The thread for whose deletion BB switched this schedule off; one that a person paused has no such reason. */
export const offWithThread = (s: Schedule) =>
  s.enabled === false && typeof s.lastError === "string" ? /^Target thread (\S+) (?:was deleted|no longer exists)$/.exec(s.lastError)?.[1] : undefined;
/** Its only time passed while it was off: BB does not switch such a one on. */
const missed = (s: Schedule, now: number) => {
  const trigger = s.trigger as { triggerType?: unknown; runAt?: unknown } | undefined;
  return trigger?.triggerType === "once" && Number(trigger.runAt) <= now;
};
/** «auto_x (--project proj_a)»: a schedule stays stored in the project it was made in, commands about it need that project. */
export const scheduleNames = (list: Schedule[]) =>
  list.map(s => s.projectId ? `${s.id} (--project ${s.projectId})` : s.id).join(", ");

export type FollowDeps = {
  store: Store;
  bot: number | undefined;
  /** The thread that leads the conversation at this address now, if any. */
  current: (address: ConversationAddress) => string | undefined;
  schedulesOf: (threadId: string) => Promise<Schedule[]>;
  retarget: (schedule: Schedule, to: string) => Promise<boolean>;
  /**
   * The project of a thread, null when BB has no such thread any more: a schedule from elsewhere aimed at the former
   * thread is not recognized in the new one. Not known now (it throws) — nothing moves in this pass.
   */
  projectOf?: (threadId: string) => Promise<string | null | undefined>;
  /** Switches on a schedule that BB switched off together with the former thread. */
  resume?: (schedule: Schedule) => Promise<boolean>;
  notice?: (from: string, to: string, moved: Schedule[], left: Schedule[], missed: Schedule[]) => void;
  now?: number;
};

/**
 * Aims the schedules of every former conversation thread at the conversation's current thread. A former thread is
 * forgotten once nothing is left on it; one with a schedule that would not move is tried again on the next pass.
 * Without former threads nothing is asked of BB (an idle installation makes no calls).
 */
export async function followConversations(d: FollowDeps) {
  const now = d.now ?? Date.now();
  const result: { from: string; to: string; moved: string[]; left: string[] }[] = [];
  for (const former of formerThreads(d.store)) {
    const key = formerPrefix + former.threadId;
    if (now - former.since > followFormerMs) { d.store.del(key); continue; }
    const to = d.current(former);
    // No thread leads the conversation yet (after /new, before the next message): wait for it.
    if (!to) continue;
    if (to === former.threadId) { d.store.del(key); continue; }
    let list: Schedule[];
    try { list = await d.schedulesOf(former.threadId); } catch { continue; }
    const moved: Schedule[] = [], late: Schedule[] = [];
    let left: Schedule[] = [], home: string | null | undefined;
    try { home = list.length ? await d.projectOf?.(former.threadId) : undefined; } catch { continue; }
    for (const schedule of list) {
      if (d.bot) expectScheduleMove(d.store, d.bot, former.threadId, to, schedule, home);
      // First on, then to the new thread: a failure in between leaves it with the former one for the next pass.
      if (d.resume && offWithThread(schedule) === former.threadId) {
        if (missed(schedule, Date.now())) late.push(schedule);
        else if (!(await d.resume(schedule).catch(() => false))) { left.push(schedule); continue; }
      }
      if (!(await d.retarget(schedule, to).catch(() => false))) { left.push(schedule); continue; }
      moved.push(schedule);
      if (d.bot) moveSchedulePermissions(d.store, d.bot, former.threadId, to, schedule);
    }
    // «Failed» may be a lost answer: what no longer runs in the former thread did move.
    if (left.length) {
      const still = await d.schedulesOf(former.threadId).then(rows => new Set(rows.map(s => s.id)), () => undefined);
      if (still) { moved.push(...left.filter(s => !still.has(s.id))); left = left.filter(s => still.has(s.id)); }
    }
    // Read after the former thread's list: what left it by then is already seen in the new one.
    // An earlier pass may have moved a schedule in BB without hearing of it: its permissions are still under the former thread.
    const recovered = !d.bot || await recoverSchedulePermissions(d.store, d.bot, former.threadId, to, d.schedulesOf).then(() => true, () => false);
    if (!left.length && recovered) d.store.del(key);
    // A schedule that would not move is named once, not on every pass.
    const tell = moved.length > 0 || (left.length > 0 && !former.leftNoticed);
    if (left.length && !former.leftNoticed) d.store.put(key, { ...d.store.get<Former>(key)!, leftNoticed: true });
    if (tell) d.notice?.(former.threadId, to, moved, left, late.filter(s => moved.includes(s)));
    if (moved.length || left.length) result.push({ from: former.threadId, to, moved: moved.map(s => s.id), left: left.map(s => s.id) });
  }
  return result;
}
