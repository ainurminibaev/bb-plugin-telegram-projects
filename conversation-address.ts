import type { Store } from "./model";
import { scheduleRequesterKey } from "./send-command";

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
}

export function formerThreads(store: Store) {
  return store.list<Former>(formerPrefix).map(({ key, value }) => ({ threadId: key.slice(formerPrefix.length), ...value }));
}

export type Schedule = { id: string; projectId?: string };
export type FollowDeps = {
  store: Store;
  bot: number | undefined;
  /** The thread that leads the conversation at this address now, if any. */
  current: (address: ConversationAddress) => string | undefined;
  schedulesOf: (threadId: string) => Promise<Schedule[]>;
  retarget: (schedule: Schedule, to: string) => Promise<boolean>;
  notice?: (from: string, to: string, moved: string[], left: string[]) => void;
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
    const moved: string[] = [], left: string[] = [];
    for (const schedule of list) {
      if (!(await d.retarget(schedule, to).catch(() => false))) { left.push(schedule.id); continue; }
      moved.push(schedule.id);
      // Who asked for the schedule goes with it: the protection of its edits stays (bind-schedule).
      if (d.bot) {
        const fromKey = scheduleRequesterKey(d.bot, former.threadId, schedule.id);
        const requester = d.store.get<number>(fromKey);
        if (requester !== undefined) d.store.atomic(() => {
          d.store.put(scheduleRequesterKey(d.bot!, to, schedule.id), requester);
          d.store.del(fromKey);
        });
      }
    }
    if (!left.length) d.store.del(key);
    // A schedule that would not move is named once, not on every pass.
    const tell = moved.length > 0 || (left.length > 0 && !former.leftNoticed);
    if (left.length && !former.leftNoticed) d.store.put(key, { ...d.store.get<Former>(key)!, leftNoticed: true });
    if (tell) d.notice?.(former.threadId, to, moved, left);
    if (moved.length || left.length) result.push({ from: former.threadId, to, moved, left });
  }
  return result;
}
