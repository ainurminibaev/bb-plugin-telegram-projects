import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Store, Telegram } from "./model";

type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;

/** The owner hears about a thread that is still not back after this long; a slow folder is not a failure. */
export const TELL_AFTER_MS = 5 * 60_000;
/** Nothing waits longer: neither for a thread that does not come back, nor for the owner's line about a lost one. */
const GIVE_UP_MS = 24 * 3600_000;
/** While people write to a chat whose thread is lost, the owner is reminded this often. */
const REMIND_MS = 24 * 3600_000;

/** Not tried for this long after the time was due (bridge off, chat closed): the count of the wait begins again. */
const STALE_MS = 15 * 60_000;

/** One record per thread, not per message: the messages of a chat wait together, go in their order and are given up together. */
type Away = {
  since: number; at: number;
  /** BB took a request to restore the folder. */
  restoring?: true;
  /** The folder is seen removed, with no way to restore it, since then. */
  removed?: number;
  /** The owner heard that it takes long. */
  slow?: true;
  /** The thread is lost since then; told: when the owner last heard it; missed: messages closed without an answer after that. */
  lost?: { at: number; told?: number; missed?: number };
};
const awayKey = (threadId: string) => "thread:away:" + threadId;
export const threadBack = (store: Store, threadId: string) => { if (threadAway(store, threadId)) store.del(awayKey(threadId)); };
export const threadAway = (store: Store, threadId: string) => store.get<Away>(awayKey(threadId));

/** The thread will not take messages again: deleted, or it does not come back. */
export class ThreadLost extends Error {}

/** Tried again in 5 seconds at first, then ever more seldom: every minute after 10 minutes, at least every 5 minutes. */
function putOff(store: Store, threadId: string, now: number, asked = false, removed?: boolean) {
  const prior = threadAway(store, threadId), stale = !prior || now - prior.at > STALE_MS;
  // The first accepted request to restore the folder gives it its own day.
  const since = stale || asked && !prior.restoring ? now : prior.since;
  const away: Away = { ...prior, since, at: now + Math.min(300_000, Math.max(5_000, (now - since) / 10)), ...(asked && { restoring: true as const }),
    removed: removed === undefined ? prior?.removed : removed ? !stale && prior.removed || now : undefined };
  store.put(awayKey(threadId), away);
  return away;
}

/** This message waits for its thread. A message the agent already has waits only for the owner's line about a lost thread. */
export function waitsForThread(store: Store, threadId: string, pending: boolean, now: number) {
  const away = threadAway(store, threadId);
  return !!away && away.at > now && (pending || !!away.lost && !away.lost.told);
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
  let asked = false, removed = false;
  try {
    let now = thread;
    if (now.archivedAt) {
      await sdk.threads.unarchive({ threadId });
      now = await sdk.threads.get({ threadId, signal });
    }
    if (!now.archivedAt && now.canRestoreEnvironment) {
      await sdk.threads.restoreEnvironment({ threadId });
      asked = true;
    } else if (!now.archivedAt) {
      const folder = now.environmentId ? (await sdk.environments.get({ environmentId: now.environmentId, signal })).status : "ready";
      if (folder === "ready") {
        store.del(awayKey(threadId));
        return now;
      }
      // Removed, nothing restores it now and BB does not offer to: no machine, no plugin, or a kind that is never restored.
      removed = folder === "destroyed" && ["idle", "error"].includes(now.status);
    }
  } catch (e) {
    if (threadMissing(e)) throw e;
  }
  const away = putOff(store, threadId, Date.now(), asked, removed), now = Date.now();
  // One look at a removed folder proves little: BB may be just removing it, or starting the plugin that restores it.
  if (now - away.since > GIVE_UP_MS || away.removed && now - away.removed > TELL_AFTER_MS) throw new ThreadLost(threadId);
  return undefined;
}

/** Said once per thread, and only when it takes too long. `say` puts the line where the owner reads it. */
export async function tellIfStillAway(store: Store, threadId: string, say: () => unknown) {
  const away = threadAway(store, threadId);
  if (!away || away.slow || away.lost || Date.now() - away.since < TELL_AFTER_MS) return;
  try { await say(); store.put(awayKey(threadId), { ...away, slow: true }); } catch { /* said at the next try */ }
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

/**
 * One line to the owner about a lost thread, then a reminder at most once a day, with the number of messages, while
 * people go on writing there. False: it did not get through, the message is kept and this is tried again.
 */
export async function tellOwnerGone(store: Store, bot: number, owner: number, r: Message, transport: (chat: number) => Telegram,
  next = "Подключите чат к другому разговору.", others = 0) {
  const prior = threadAway(store, r.threadId);
  const { place, from } = lineAbout(store, bot, r);
  if (prior?.lost?.told) {
    const missed = (prior.lost.missed ?? 0) + 1, now = Date.now();
    let after: Away["lost"] = { ...prior.lost, missed };
    if (now - prior.lost.told >= REMIND_MS) try {
      await transport(owner)("sendMessage", { chat_id: owner, text:
        `Напоминаю: в ${place} я не отвечаю — разговор, к которому привязан чат, удалён или не восстанавливается. С прошлого раза без ответа осталось сообщений: ${missed}. ${next}` });
      after = { at: prior.lost.at, told: now };
    } catch { /* with the next message; the count goes on */ }
    store.put(awayKey(r.threadId), { ...prior, lost: after });
    return true;
  }
  const lost = prior?.lost ?? { at: Date.now() };
  const away = { ...putOff(store, r.threadId, Date.now()), lost };
  store.put(awayKey(r.threadId), away);
  try {
    await transport(owner)("sendMessage", { chat_id: owner, text:
      `Не могу ответить в ${place}: разговор, к которому привязан чат, удалён или не восстанавливается. ${others ? `Без ответа осталось сообщений: ${others + 1}.` : `Сообщение${from} осталось без ответа.`} ${next}` });
  } catch { return Date.now() - lost.at > GIVE_UP_MS; }
  store.put(awayKey(r.threadId), { ...away, at: Date.now(), lost: { ...lost, told: Date.now() } });   // the others need not wait
  return true;
}

/** Nobody connects a chat of a channel by hand: without its lost thread, the next message there begins a new conversation. */
export function forgetLostThread(store: Store, bot: number, r: { chatId: number; topicId: number; threadId: string }) {
  const policy = `group:policy:${r.chatId}:${r.topicId}`;
  if (store.get<{ threadId?: string }>(policy)?.threadId !== r.threadId) return;
  store.atomic(() => { store.del(policy); store.del(`employee:conversation:thread:${bot}:${r.chatId}:${r.topicId}`); });
}
