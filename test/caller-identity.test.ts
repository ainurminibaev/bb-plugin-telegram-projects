import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveThreadCaller,
  sendIntegrationDm,
} from "../caller-identity";
import { setAccess } from "../rights";
import { ReplyRoutes } from "../reply-routing";
import { turnAuthorKey, turnMixedKey } from "../delete-command";
import type { Store, Telegram } from "../model";

function memoryStore(): Store {
  const data = new Map<string, unknown>();
  return {
    get: <T>(key: string) => data.get(key) as T | undefined,
    put: (key: string, value: unknown) => { data.set(key, value); },
    del: (key: string) => { data.delete(key); },
    list: <T>(prefix: string) =>
      [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, value]) => ({ key, value: value as T })),
    atomic: <T>(fn: () => T) => fn(),
  } as Store;
}

function fakeThreads(parents: Record<string, string | null> = {}) {
  return {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      parentThreadId: parents[threadId] ?? null,
    }),
  };
}

function fakeTelegram() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let nextMsg = 500;
  const tgFor = (_chatId: number): Telegram =>
    (async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params: params ?? {} });
      if (method === "sendMessage") return { message_id: ++nextMsg };
      return true;
    }) as Telegram;
  return { calls, tgFor };
}

test("resolveThreadCaller resolves owner DM, approved person DM, group caller, and subthreads", async () => {
  const store = memoryStore();
  const BOT = 90001;
  const OWNER = 10001;
  const ALICE = 10002;
  const BOB = 10003;
  const GROUP = -100111222333;

  setAccess(store, BOT, [{ id: ALICE, name: "Alice Demo" }]);
  store.put("chat:binding:0", { threadId: "thr_owner", topicId: 0, projectId: "proj_demo" });

  store.put(`group:policy:${ALICE}:0`, {
    chatId: ALICE, topicId: 0, threadId: "thr_alice", botId: BOT, ownerId: OWNER, privateChat: true,
  });
  store.put("group:thread:thr_alice", `group:policy:${ALICE}:0`);

  store.put(`group:policy:${GROUP}:7`, {
    chatId: GROUP, topicId: 7, threadId: "thr_group_7", botId: BOT, ownerId: OWNER, privateChat: false,
  });
  store.put("group:thread:thr_group_7", `group:policy:${GROUP}:7`);

  const routes = new ReplyRoutes(store);
  for (const [index, actor] of [ALICE, BOB].entries()) {
    const id = index + 1;
    routes.record("thr_group_7", `req_${id}`, { kind: "telegram", chatId: GROUP, topicId: 7, updateId: id });
    routes.accept("thr_group_7", `turn_${id}`, `req_${id}`);
    store.put(turnAuthorKey("thr_group_7", id), actor);
  }
  store.put(turnMixedKey("thr_group_7", "turn_1"), BOB);

  const threads = fakeThreads({
    thr_owner_sub: "thr_owner",
    thr_alice_sub: "thr_alice",
    thr_group_sub: "thr_group_7",
  });

  const ownerCaller = await resolveThreadCaller({ store, threads, threadId: "thr_owner_sub", ownerId: OWNER, botId: BOT });
  assert.ok(ownerCaller);
  assert.equal(ownerCaller.chatKind, "owner");
  assert.equal(ownerCaller.rootThreadId, "thr_owner");
  assert.equal(ownerCaller.telegramUserId, OWNER);
  assert.equal(ownerCaller.isOwner, true);
  assert.equal(ownerCaller.isAdmin, true);
  assert.equal(ownerCaller.hasBotAccess, true);

  const aliceCaller = await resolveThreadCaller({ store, threads, threadId: "thr_alice_sub", ownerId: OWNER, botId: BOT });
  assert.ok(aliceCaller);
  assert.equal(aliceCaller.chatKind, "person");
  assert.equal(aliceCaller.rootThreadId, "thr_alice");
  assert.equal(aliceCaller.telegramUserId, ALICE);
  assert.equal(aliceCaller.isOwner, false);
  assert.equal(aliceCaller.isAdmin, false);
  assert.equal(aliceCaller.hasBotAccess, true);

  const groupCaller = await resolveThreadCaller({ store, threads, threadId: "thr_group_7", currentTurnId: async () => "turn_1", ownerId: OWNER, botId: BOT });
  assert.ok(groupCaller);
  assert.equal(groupCaller.chatKind, "group");
  assert.equal(groupCaller.chatId, GROUP);
  assert.equal(groupCaller.topicId, 7);
  assert.equal(groupCaller.telegramUserId, BOB);
  assert.equal(groupCaller.hasBotAccess, false);
  assert.equal(groupCaller.isAdmin, false);

  store.put(turnMixedKey("thr_group_7", "turn_2"), ALICE);

  const child = await resolveThreadCaller({ store, threads, threadId: "thr_group_sub",
    currentTurnId: async () => "turn_1", ownerId: OWNER, botId: BOT });
  assert.equal(child?.telegramUserId, null, "a child does not borrow an active parent turn");
  const bobInGroup = await resolveThreadCaller({ store, threads, threadId: "thr_group_7", currentTurnId: async () => "turn_2", ownerId: OWNER, botId: BOT });
  assert.ok(bobInGroup);
  assert.equal(bobInGroup.telegramUserId, BOB);
  assert.equal(bobInGroup.hasBotAccess, false);

  setAccess(store, BOT, [{ id: ALICE, name: "Alice Demo" }, { id: BOB, name: "Bob Demo" }]);
  const bothApproved = await resolveThreadCaller({ store, threads, threadId: "thr_group_7",
    currentTurnId: async () => "turn_1", ownerId: OWNER, botId: BOT });
  assert.equal(bothApproved?.telegramUserId, null, "two approved participants do not share a private identity");
  assert.equal(bothApproved?.hasBotAccess, false);

  const unbound = await resolveThreadCaller({ store, threads, threadId: "thr_unknown", ownerId: OWNER, botId: BOT });
  assert.equal(unbound, null);
});

test("integration caller does not reuse a group's persisted sender without a Telegram turn", async () => {
  const store = memoryStore();
  const GROUP = -902;
  store.put(`group:policy:${GROUP}:0`, { chatId: GROUP, topicId: 0, threadId: "thr_demo", privateChat: false });
  store.put("group:thread:thr_demo", `group:policy:${GROUP}:0`);
  store.put("caller:sender:thr_demo", 102); // State left by a previous version of the bridge.
  const caller = await resolveThreadCaller({ store, threads: fakeThreads(), threadId: "thr_demo", ownerId: 101, botId: 201 });
  assert.equal(caller?.telegramUserId, null);
  assert.equal(caller?.isAdmin, false);
});

test("sendIntegrationDm delivers only to owner or approved users", async () => {
  const store = memoryStore();
  const BOT = 90001;
  const OWNER = 10001;
  const ALICE = 10002;
  const STRANGER = 10099;
  setAccess(store, BOT, [{ id: ALICE, name: "Alice Demo" }]);
  const { calls, tgFor } = fakeTelegram();

  const okOwner = await sendIntegrationDm({ store, botId: BOT, ownerId: OWNER, tgFor, telegramUserId: OWNER, text: "Link ready" });
  assert.equal(okOwner.ok, true);
  const okAlice = await sendIntegrationDm({ store, botId: BOT, ownerId: OWNER, tgFor, telegramUserId: ALICE, text: "Link ready" });
  assert.equal(okAlice.ok, true);
  const denied = await sendIntegrationDm({ store, botId: BOT, ownerId: OWNER, tgFor, telegramUserId: STRANGER, text: "Nope" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, "user_not_allowed");
  assert.equal(calls.length, 2);
});
