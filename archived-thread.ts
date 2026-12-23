import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Store, Telegram } from "./model";

type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;

/** How soon a thread that could not be returned from the archive is tried again. */
export const REVIVE_RETRY_MS = 60_000;

/** BB says the thread itself is gone; any other failure, a 404 included, may pass. */
export const threadMissing = (e: any) => e?.code === "thread_not_found" || /thread.not.found/i.test(String(e?.message ?? e));

/** The thread is deleted. A failed read proves nothing: the message keeps waiting. */
export async function threadGone(sdk: Sdk, threadId: string, signal?: AbortSignal) {
  try { return !!(await sdk.threads.get({ threadId, signal })).deletedAt; } catch (e) { return threadMissing(e); }
}

/**
 * The thread of a chat, returned from the archive: a person wrote there, so the conversation goes on, with its history.
 * The caller has already checked that the thread serves this chat and that the writer has access. Undefined: not returned now.
 */
export async function returnedThread(sdk: Sdk, thread: Thread, signal?: AbortSignal): Promise<Thread | undefined> {
  if (!thread.archivedAt) return thread;
  try {
    await sdk.threads.unarchive({ threadId: thread.id });
    const now = await sdk.threads.get({ threadId: thread.id, signal });
    return now.archivedAt ? undefined : now;
  } catch (e) {
    if (threadMissing(e)) throw e;
    return undefined;
  }
}

const toldKey = (bot: number, threadId: string) => `thread:unavailable:${bot}:${threadId}`;

/** One line to the owner per thread, not per message. Marked only once it got there. */
export async function tellThreadUnavailable(store: Store, bot: number, owner: number,
  r: { chatId: number; threadId: string; senderName?: string }, why: "gone" | "archived", transport: (chat: number) => Telegram) {
  const key = toldKey(bot, r.threadId);
  if (store.get<string>(key) === why) return;
  const title = store.get<{ title?: string }>(`visibility:${bot}:group:${r.chatId}`)?.title;
  const place = r.chatId > 0 ? `личном чате${r.senderName ? " с " + r.senderName : ""}` : `«${title ?? r.chatId}»`;
  const from = r.senderName ? " от " + r.senderName : "";
  const text = why === "gone"
    ? `Не могу ответить в ${place}: разговор BB, к которому привязан чат, удалён. Сообщение${from} осталось без ответа. Подключите чат к другому разговору.`
    : `Пока не могу ответить в ${place}: разговор BB, к которому привязан чат, в архиве и не возвращается. Сообщение${from} ждёт. Верните разговор из архива, и я отвечу.`;
  try { await transport(owner)("sendMessage", { chat_id: owner, text }); store.put(key, why); } catch { /* said with the next message */ }
}

/** The thread works again: a later loss is news. */
export const threadServes = (store: Store, bot: number, threadId: string) => {
  if (store.get(toldKey(bot, threadId))) store.del(toldKey(bot, threadId));
};
