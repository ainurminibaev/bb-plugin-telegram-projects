import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Store, Telegram } from "./model";

type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;

/** The owner hears about a thread that is still not back after this long; a slow folder is not a failure. */
export const TELL_AFTER_MS = 5 * 60_000;
/** Nothing waits longer: neither for a thread that does not come back, nor for the owner's line about a lost one. */
const GIVE_UP_MS = 24 * 3600_000;

/** One record per thread, not per message: the messages of a chat wait together and go in their order. */
type Away = { since: number; at: number; gone?: true; told?: true };
const awayKey = (threadId: string) => "thread:away:" + threadId;
export const threadAway = (store: Store, threadId: string) => store.get<Away>(awayKey(threadId));

/** The thread will not take messages again: deleted, or its folder cannot be restored. */
export class ThreadLost extends Error {}

/** Tried again in 5 seconds at first, then ever more seldom: every minute after 10 minutes, at least every 5 minutes. */
function putOff(store: Store, threadId: string, now: number, gone?: true) {
  const prior = threadAway(store, threadId), since = prior && prior.gone === gone ? prior.since : now;
  const away: Away = { since, at: now + Math.min(300_000, Math.max(5_000, (now - since) / 10)), ...(gone && { gone }),
    ...(prior?.told && prior.gone === gone && { told: true as const }) };
  store.put(awayKey(threadId), away);
  return away;
}

/** This message waits for its thread. A message the agent already has waits only for the owner's line about a deleted thread. */
export function waitsForThread(store: Store, threadId: string, pending: boolean, now: number) {
  const away = threadAway(store, threadId);
  return !!away && away.at > now && (away.gone ? !away.told : pending);
}

/** BB says the thread itself is gone; any other failure, a 404 included, may pass. */
export const threadMissing = (e: any) => e?.code === "thread_not_found" || /thread.not.found/i.test(String(e?.message ?? e));

/** The thread is deleted. A failed read proves nothing: the message keeps waiting. */
export async function threadGone(sdk: Sdk, threadId: string, signal?: AbortSignal) {
  try { return !!(await sdk.threads.get({ threadId, signal })).deletedAt; } catch (e) { return threadMissing(e); }
}

/** The thread cannot take a message as it is: archived, its folder removed with it, or still on its way back. */
export const threadIsAway = (store: Store, thread: Thread) =>
  !!thread.archivedAt || !!thread.canRestoreEnvironment || !!threadAway(store, thread.id);

/**
 * The thread of a chat, returned from the archive with its history: a person wrote there, so the conversation goes on.
 * BB removes a thread's own folder some time after archiving; it is restored too, in the background. Undefined: not back
 * yet, the message waits; ThreadLost: it never will be. The caller has already checked that the thread serves this chat and the writer has access.
 */
export async function returnedThread(sdk: Sdk, store: Store, thread: Thread, signal?: AbortSignal): Promise<Thread | undefined> {
  if (!threadIsAway(store, thread)) return thread;
  const threadId = thread.id;
  try {
    let now = thread;
    if (now.archivedAt) {
      await sdk.threads.unarchive({ threadId });
      now = await sdk.threads.get({ threadId, signal });
    }
    if (!now.archivedAt && now.canRestoreEnvironment) await sdk.threads.restoreEnvironment({ threadId });
    else if (!now.archivedAt) {
      const folder = now.environmentId ? (await sdk.environments.get({ environmentId: now.environmentId, signal })).status : "ready";
      if (folder === "ready") {
        store.del(awayKey(threadId));
        return now;
      }
      // Removed, nothing restores it now and BB does not offer to: no machine, no plugin, or a kind that is never restored.
      if (folder === "destroyed" && ["idle", "error"].includes(now.status)) throw new ThreadLost(threadId);
    }
  } catch (e) {
    if (e instanceof ThreadLost || threadMissing(e)) throw e;
  }
  const away = putOff(store, threadId, Date.now());
  if (Date.now() - away.since > GIVE_UP_MS) throw new ThreadLost(threadId);
  return undefined;
}

/** Said once per thread, and only when it takes too long. `say` puts the line where the owner reads it. */
export async function tellIfStillAway(store: Store, threadId: string, say: () => unknown) {
  const away = threadAway(store, threadId);
  if (!away || away.told || Date.now() - away.since < TELL_AFTER_MS) return;
  try { await say(); store.put(awayKey(threadId), { ...away, told: true }); } catch { /* said at the next try */ }
}

type Message = { chatId: number; threadId: string; senderName?: string };
const lineAbout = (store: Store, bot: number, r: Message) => {
  const title = store.get<{ title?: string }>(`visibility:${bot}:group:${r.chatId}`)?.title;
  return { place: r.chatId > 0 ? `личном чате${r.senderName ? " с " + r.senderName : ""}` : `«${title ?? r.chatId}»`,
    from: r.senderName ? " от " + r.senderName : "" };
};

export function tellOwnerStillAway(store: Store, bot: number, owner: number, r: Message, transport: (chat: number) => Telegram) {
  const { place, from } = lineAbout(store, bot, r);
  return tellIfStillAway(store, r.threadId, () => transport(owner)("sendMessage", { chat_id: owner, text:
    `Пока не могу ответить в ${place}: разговор, к которому привязан чат, был в архиве и ещё не вернулся. Сообщение${from} ждёт. Я продолжаю пробовать.` }));
}

/** One line to the owner about a lost thread. False: it did not get through, the message is kept and this is tried again. */
export async function tellOwnerGone(store: Store, bot: number, owner: number, r: Message, transport: (chat: number) => Telegram) {
  const prior = threadAway(store, r.threadId);
  if (prior?.gone && prior.told) return true;
  const { place, from } = lineAbout(store, bot, r), away = putOff(store, r.threadId, Date.now(), true);
  try {
    await transport(owner)("sendMessage", { chat_id: owner, text:
      `Не могу ответить в ${place}: разговор, к которому привязан чат, удалён или не восстанавливается. Сообщение${from} осталось без ответа. Подключите чат к другому разговору.` });
  } catch { return Date.now() - away.since > GIVE_UP_MS; }
  store.put(awayKey(r.threadId), { ...away, told: true });
  return true;
}
