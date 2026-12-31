/**
 * The first message of a conversation makes its thread. When the call breaks off, whether BB made the thread is not known.
 * The bridge gives every such message a random mark, written down before the call and kept with the thread by BB:
 * by it the thread is found, and another one is not made. The mark says nothing of the chat, the person or the words.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Threads = Pick<BbPluginApi["sdk"]["threads"], "list" | "getPluginMetadata" | "events">;
export type Making = {
  mark: string; projectId: string;
  /** The reply mark inside the first message, and since when the thread may exist. */
  route: string; at: number;
  /** The last call has not been answered for: since when, and how it failed. */
  open?: {at: number; status?: number; why?: string};
  /** BB made the thread and had not begun its work: how long that has been seen with BB answering and the machine there, and when last. */
  unbegun?: {ms: number; seen: number};
  /** Its author has heard that this is not known. */
  told?: true;
};
/** An older BB does not give the mark back: there it would never be known. */
export const canMark = (threads: Partial<Threads>) => typeof threads.getPluginMetadata === "function";
/** What BB keeps with the thread. */
export const markOf = (m: Making) => ({making: m.mark});
/** A call BB is slow with may still make the thread: that there is none is believed after this long. */
export const MAKING_MS = 120_000;
/** BB itself said no to the call. */
export const refusedMaking = (m: Making) => !!m.open?.status && m.open.status >= 400 && m.open.status < 500 && m.open.status !== 408;
const CLOCK_MS = 60_000;
/** A thread BB has made and not begun is waited for this long. A restart of BB in between leaves it so for good, and it takes no message. */
export const UNBEGUN_MS = 600_000;
/** One look counts for no more than this: a stop of the bridge between two looks is not waiting. */
const LOOK_MS = 30_000;
export const waitedUnbegun = (m: Making, there: boolean, now = Date.now()) =>
  ({ms: (m.unbegun?.ms ?? 0) + (m.unbegun && there ? Math.min(Math.max(now - m.unbegun.seen, 0), LOOK_MS) : 0), seen: now});
/** `begun` — BB has taken the message to work in it. */
export type Made = {id: string; begun: boolean};

/** The threads BB made for this message; undefined — not known: BB did not answer to the end. */
export async function madeFor(threads: Threads, m: Making, signal?: AbortSignal): Promise<Made[] | undefined> {
  try {
    // Without a limit BB gives the whole list, archived threads included.
    const all = await threads.list({projectId: m.projectId, originPluginId: "telegram-projects", includeHidden: true, signal});
    const found: Made[] = [];
    for (const t of all) {
      if (t.projectId !== m.projectId || t.createdAt < m.at - CLOCK_MS) continue;
      const kept = await threads.getPluginMetadata({threadId: t.id, signal});
      if (!kept || typeof kept !== "object" || Array.isArray(kept)) return undefined;   // not what BB answers: nothing follows from it
      if (kept.making !== m.mark) continue;
      const begun = t.status !== "pending" || (await threads.events.list({threadId: t.id, types: ["client/turn/requested"], order: "desc", limit: "1", signal})).length > 0;
      found.push({id: t.id, begun});
    }
    return found;
  } catch { return undefined; }
}
