import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Store, Telegram } from "./model";
import { conversationOfThread, deletedTopicOf, movedConversationOfThread } from "./archive-access";
import { hasAccess, trustIn, installKind, type InstallKind } from "./rights";
import { sendParticipants, turnStartedByMessage } from "./delete-command";

/**
 * Trusted Telegram caller identity resolved from BB thread bindings and bridge state.
 * Never trusts model-supplied user IDs; walks thread ancestors up to the bound root thread.
 */
export type ResolvedThreadCaller = {
  threadId: string;
  rootThreadId: string;
  chatKind: "owner" | "person" | "group";
  chatId: number;
  topicId: number;
  telegramUserId: number | null;
  isOwner: boolean;
  isAdmin: boolean;
  hasBotAccess: boolean;
  installKind: InstallKind;
};

const MAX_ANCESTOR_DEPTH = 200;   // as conversationOf: deep is not unknown

const positiveInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Find the bound conversation and its root thread ID, walking up parent threads. */
export async function findBoundRoot(
  store: Store,
  threads: Pick<BbPluginApi["sdk"]["threads"], "get">,
  threadId: string,
  signal?: AbortSignal,
): Promise<{ rootThreadId: string; kind: "owner" | "person" | "group"; chatId: number; topicId: number } | null> {
  let current: string | undefined = threadId;
  for (let depth = 0; current && depth < MAX_ANCESTOR_DEPTH; depth++) {
    const found = conversationOfThread(store, current);
    if (found) {
      if (found.kind === "owner") {
        return { rootThreadId: current, kind: "owner", chatId: 0, topicId: 0 };
      }
      if (found.kind === "person") {
        return { rootThreadId: current, kind: "person", chatId: found.subject, topicId: 0 };
      }
      return { rootThreadId: current, kind: "group", chatId: found.chat, topicId: found.topic ?? 0 };
    }
    // A deleted topic, or a conversation that moved to another thread: never the one above it.
    if (deletedTopicOf(store, current) || movedConversationOfThread(store, current)) return null;
    const thread = (await threads.get({ threadId: current, signal }).catch(() => undefined)) as
      | { parentThreadId?: string | null }
      | undefined;
    current = thread?.parentThreadId ?? undefined;
  }
  return null;
}

export async function resolveThreadCaller(args: {
  store: Store;
  threads: Pick<BbPluginApi["sdk"]["threads"], "get">;
  threadId: string;
  // Reads BB's active turn in the calling thread, never the active turn of a parent.
  currentTurnId?: () => Promise<string | undefined>;
  ownerId: number | undefined;
  botId: number | undefined;
  adminIds?: readonly number[];
  signal?: AbortSignal;
}): Promise<ResolvedThreadCaller | null> {
  const { store, threads, threadId, ownerId, botId, adminIds = [], signal } = args;
  const bound = await findBoundRoot(store, threads, threadId, signal);
  if (!bound) return null;

  let chatId = bound.chatId;
  let telegramUserId: number | null = null;

  if (bound.kind === "owner") {
    if (!positiveInt(ownerId)) return null;
    chatId = ownerId;
    telegramUserId = ownerId;
  } else if (bound.kind === "person") {
    telegramUserId = bound.chatId;
  } else {
    const turnId = threadId === bound.rootThreadId && await args.currentTurnId?.();
    if (turnId && turnStartedByMessage(store, threadId, turnId)) {
      const participants = sendParticipants(store, threadId, turnId).filter(positiveInt);
      // Includes the starter and everyone the bridge marked as joining. A later author can lower
      // the turn's rights, never raise them. A tie cannot pick one person's private identity over another's.
      const rank = (id: number) => id === ownerId ? 5 : adminIds.includes(id) ? 4 :
        positiveInt(botId) && positiveInt(ownerId) ? trustIn(store, botId, ownerId, id) : 0;
      let minimum = Infinity;
      for (const id of participants) {
        const trust = rank(id);
        if (trust < minimum) {
          minimum = trust;
          telegramUserId = id;
        } else if (trust === minimum) {
          telegramUserId = null;
        }
      }
    }
  }

  const isOwner = positiveInt(ownerId) && telegramUserId === ownerId;
  const isAdmin =
    isOwner || (telegramUserId !== null && adminIds.some((id) => positiveInt(id) && id === telegramUserId));
  const botAccess =
    telegramUserId !== null &&
    (isOwner ||
      (positiveInt(botId) && positiveInt(ownerId) && hasAccess(store, botId, ownerId, telegramUserId)));

  // People and chats of another channel are numbered on their own: shown as Telegram's they would be somebody else's.
  const channel = store.channel?.name;
  return {
    ...(channel && { channel }),
    threadId,
    rootThreadId: bound.rootThreadId,
    chatKind: bound.kind,
    chatId: channel ? 0 : chatId,
    topicId: channel ? 0 : bound.topicId,
    telegramUserId: channel ? null : telegramUserId,
    isOwner,
    isAdmin,
    hasBotAccess: botAccess,
    installKind: installKind(store),
  };
}

export async function sendIntegrationDm(args: {
  store: Store;
  botId: number;
  ownerId: number;
  tgFor: (chatId: number) => Telegram;
  telegramUserId: number;
  text: string;
}): Promise<{ ok: true; messageId: number } | { ok: false; reason: string }> {
  const { store, botId, ownerId, tgFor, telegramUserId, text } = args;
  if (!positiveInt(telegramUserId)) return { ok: false, reason: "invalid_user_id" };
  const allowed =
    telegramUserId === ownerId || hasAccess(store, botId, ownerId, telegramUserId);
  if (!allowed) return { ok: false, reason: "user_not_allowed" };
  const body = text.trim();
  if (!body) return { ok: false, reason: "empty_text" };
  const sent = (await tgFor(telegramUserId)("sendMessage", {
    chat_id: telegramUserId,
    text: body,
    disable_web_page_preview: true,
  })) as { message_id?: number };
  if (!positiveInt(sent?.message_id)) return { ok: false, reason: "send_unconfirmed" };
  return { ok: true, messageId: sent.message_id };
}
