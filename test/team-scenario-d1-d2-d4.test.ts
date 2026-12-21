import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentBotsKey,
  backfillGroupWorkingTools,
  defaultEmployeeGroupSettings,
  effectiveGroupPolicy,
  groupSettings,
  preserveLegacyEmployeeGroups,
  saveGroupSettings,
  senderRole,
  setAccess,
} from "../rights";
import {
  handleSetupUpdate,
  notifyGroupsAdded,
  pendingGroupKey,
  requestGroupApproval,
  requestGroupSetup,
  type PendingGroupApproval,
  type SetupContext,
} from "../setup-screens";
import { canInvokeGroup, unboundAddressedGroupMessage } from "../ingress";
import { recordScheduleRequester, resolveScheduleRequester, sendRefusal } from "../send-command";
import type { Store, Telegram } from "../model";
import { introModeKey } from "../group-presentation";

function memoryStore(): Store {
  const data = new Map<string, unknown>();
  return {
    get: <T>(k: string) => data.get(k) as T | undefined,
    put: (k: string, v: unknown) => { data.set(k, v); },
    del: (k: string) => { data.delete(k); },
    list: <T>(prefix: string) =>
      [...data.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: value as T })),
    atomic: <T>(fn: () => T) => fn(),
  } as Store;
}

test("Д2 & legacy backfill: existing bound groups without a record are backfilled once to who=all; saved groups stay untouched; new groups get passive who=access/mention", async () => {
  const store = memoryStore();
  const BOT = 90001, OWNER = 10001, ALICE = 10002, STRANGER = 10099;
  const NEW_CHAT = -100501, SAVED_CHAT = -100502, LEGACY_BOUND_CHAT = -100503;
  store.put("rights:install-kind", "employee");
  setAccess(store, BOT, [{ id: ALICE, name: "Alice" }]);

  // 1. Pre-existing bound group WITHOUT rights:<bot>:group:<chat> + existing group WITH saved custom settings.
  store.put(`group:policy:${LEGACY_BOUND_CHAT}:0`, { chatId: LEGACY_BOUND_CHAT, topicId: 0, threadId: "thr_old", botId: BOT });
  saveGroupSettings(store, BOT, SAVED_CHAT, { who: "access", reply: "auto", members: "silent", memory: "separate", note: "сохранённая" });
  store.put(`visibility:${BOT}:group:${SAVED_CHAT}`, { chat: SAVED_CHAT, title: "Старая", administrator: true, inviter: OWNER, event: 7 });
  store.put(`rights:${BOT}:added:${SAVED_CHAT}`, JSON.stringify([7, true]));
  store.put(`rights:${BOT}:announced:${SAVED_CHAT}`, 1700000000000);

  // One-time backfill on update: writes who=all for LEGACY_BOUND_CHAT, leaves SAVED_CHAT untouched, repeat is a safe no-op.
  assert.deepEqual(preserveLegacyEmployeeGroups(store, BOT), [LEGACY_BOUND_CHAT]);
  assert.equal(groupSettings(store, BOT, LEGACY_BOUND_CHAT)?.who, "all");
  assert.equal(groupSettings(store, BOT, LEGACY_BOUND_CHAT)?.reply, "mention");
  assert.equal(senderRole(store, BOT, OWNER, LEGACY_BOUND_CHAT, STRANGER), "access");
  assert.equal(groupSettings(store, BOT, SAVED_CHAT)?.who, "access");
  assert.equal(groupSettings(store, BOT, SAVED_CHAT)?.reply, "auto");
  assert.equal(groupSettings(store, BOT, SAVED_CHAT)?.note, "сохранённая");
  assert.deepEqual(preserveLegacyEmployeeGroups(store, BOT), [], "repeating backfill must be a no-op");

  // Existing group gets no re-notification, no re-announcement, no approval prompt.
  const sent: { chat: number; method: string; params: Record<string, unknown> }[] = [];
  const ctx: SetupContext = {
    store,
    bot: BOT,
    owner: OWNER,
    botUsername: "demobot",
    zones: [],
    role: "",
    tg: (chat: number): Telegram =>
      (async (method: string, params?: Record<string, unknown>) => {
        sent.push({ chat, method, params: params ?? {} });
        return { message_id: sent.length };
      }) as Telegram,
  };
  await notifyGroupsAdded(ctx);
  assert.equal(sent.length, 0, "existing group must not be re-notified or re-announced");
  assert.equal(store.get(pendingGroupKey(BOT, SAVED_CHAT)), undefined, "existing group must not get an approval request");

  // 2. Global default & new group added after the update: passive listener (who=access, reply=mention, members=silent).
  const newDef = defaultEmployeeGroupSettings();
  assert.equal(newDef.who, "access");
  assert.equal(newDef.reply, "mention");
  assert.equal(newDef.members, "silent");
  await requestGroupSetup(ctx, { chat: NEW_CHAT, title: "Новая", inviterId: OWNER, inviterName: "Владелец", date: 100, seesAll: true });
  assert.equal(groupSettings(store, BOT, NEW_CHAT)?.who, "access");
  assert.equal(groupSettings(store, BOT, NEW_CHAT)?.reply, "mention");
  assert.equal(senderRole(store, BOT, OWNER, NEW_CHAT, OWNER), "access");
  assert.equal(senderRole(store, BOT, OWNER, NEW_CHAT, ALICE), "access");
  assert.equal(senderRole(store, BOT, OWNER, NEW_CHAT, STRANGER), "none");
});

test("membership-only legacy groups retain their old audience without sending another greeting", async () => {
  const store = memoryStore();
  const BOT = 201, OWNER = 101, CHAT = -902;
  store.put("rights:install-kind", "employee");
  store.put(`visibility:${BOT}:group:${CHAT}`, {chat:CHAT,title:"Archive group",administrator:true,inviter:OWNER,event:30});
  assert.deepEqual(preserveLegacyEmployeeGroups(store,BOT),[CHAT]);
  assert.equal(groupSettings(store,BOT,CHAT)?.who,"all");
  assert.equal(groupSettings(store,BOT,CHAT)?.workingTools,false);
  const calls: string[]=[];
  const ctx: SetupContext={store,bot:BOT,owner:OWNER,zones:[],role:"",
    tg:()=> (async (method: string)=>{calls.push(method);return {message_id:1};}) as Telegram};
  await notifyGroupsAdded(ctx);
  assert.deepEqual(calls,[],"an old membership is neither re-notified nor reintroduced");
  assert.deepEqual(preserveLegacyEmployeeGroups(store,BOT),[]);
});

test("the data access replaces the working tools switch; old groups keep their defaults", async () => {
  const store=memoryStore();
  const bot=201, owner=101, chat=-902, restricted=-903;
  store.put("rights:install-kind","employee");
  store.put(`rights:${bot}:group:${chat}`,{version:1,who:"all",reply:"mention",members:"propose",zones:[],note:""});
  store.put(`rights:${bot}:group:${restricted}`,{version:1,who:"access",reply:"mention",members:"silent",zones:[],note:""});
  backfillGroupWorkingTools(store,bot);
  assert.equal(groupSettings(store,bot,chat)?.workingTools,false);
  assert.equal(groupSettings(store,bot,restricted)?.workingTools,true);
  const updates: Array<Record<string,unknown>>=[];
  store.put(`visibility:${bot}:group:${chat}`,{chat,title:"Demo",administrator:true,inviter:owner,event:1});
  const ctx: SetupContext={store,bot,owner,zones:[],role:"",
    tg:()=> (async (method: string, params: Record<string,unknown>)=>{if(method==="editMessageText") updates.push(params);return true;}) as Telegram};
  const tap=(action:string,extra?:string)=>handleSetupUpdate(ctx,{callback_query:{id:"tap_demo",data:`rs:${action}:${chat}${extra ? ":"+extra : ""}`,
    from:{id:owner},message:{message_id:1,chat:{id:owner,type:"private"}}}});
  const buttons=()=>(updates.at(-1)?.reply_markup as {inline_keyboard: {callback_data?: string; text: string}[][]}).inline_keyboard.flat();
  const dataLabel=()=>buttons().find(button=>button.callback_data===`rs:cx:${chat}`)?.text;
  await tap("ce");
  assert.equal(dataLabel(),"Доступ к данным: не выбран ›");
  assert.ok(!buttons().some(button=>button.callback_data===`rs:ct:${chat}`),"no separate working tools switch");
  await tap("cx");
  assert.deepEqual(buttons().map(button=>button.text),["Только свои","Есть внешние: своим — всё","Есть внешние: только этот чат","← Назад"]);
  await tap("cy","c");
  assert.deepEqual([groupSettings(store,bot,chat)?.data,groupSettings(store,bot,chat)?.workingTools,groupSettings(store,bot,chat)?.memory],["chat",false,"separate"]);
  assert.equal(store.get(`gm:owner-choice:${bot}:${chat}`),"separate","approving a person later keeps this chat's own memory");
  assert.equal(dataLabel(),"Доступ к данным: Есть внешние: только этот чат ›");
  await tap("cx");
  assert.equal(buttons()[2].text,"✅ Есть внешние: только этот чат");
  await tap("cy","s");
  assert.deepEqual([groupSettings(store,bot,chat)?.data,groupSettings(store,bot,chat)?.workingTools],["insiders",true]);
  await tap("ct");
  assert.equal(groupSettings(store,bot,chat)?.workingTools,true,"a switch on an old card changes nothing now");
  saveGroupSettings(store,bot,chat,{who:"access"});
  assert.equal(groupSettings(store,bot,chat)?.workingTools,true,"the audience no longer moves tools chosen with the data access");
  saveGroupSettings(store,bot,restricted,{who:"all"});
  assert.equal(groupSettings(store,bot,restricted)?.workingTools,false,"changing audience updates a non-customized default");
});

test("agentBots: two employee bots in a shared group address each other under both saved who=all and new passive who=access defaults", () => {
  const store = memoryStore();
  const BOT_A = 90001, BOT_B = 90002, OWNER = 10001, STRANGER = 10099;
  const SHARED_NEW = -100801, SHARED_OLD = -100802;
  store.put("rights:install-kind", "employee");
  store.put(agentBotsKey, [BOT_B]);

  // New passive group (who=access, reply=mention): stranger blocked, colleague bot B allowed!
  saveGroupSettings(store, BOT_A, SHARED_NEW, { who: "access", reply: "mention", members: "silent" });
  assert.equal(senderRole(store, BOT_A, OWNER, SHARED_NEW, BOT_B), "access");
  assert.equal(senderRole(store, BOT_A, OWNER, SHARED_NEW, STRANGER), "none");
  const newPolicy = effectiveGroupPolicy(store, {
    chatId: SHARED_NEW, topicId: 0, threadId: "thr_shared_new", botId: BOT_A,
    projectId: "proj_1", ownerOnly: true, requireMention: true,
  }, OWNER);
  assert.deepEqual(newPolicy.agentBots, [BOT_B]);
  assert.equal(canInvokeGroup(newPolicy, OWNER, BOT_B), true, "colleague bot must be allowed to invoke in passive group");
  assert.equal(canInvokeGroup(newPolicy, OWNER, STRANGER), false);

  // Existing open group (who=all, reply=mention): colleague bot B and members both work as before.
  saveGroupSettings(store, BOT_A, SHARED_OLD, { who: "all", reply: "mention", members: "propose" });
  assert.equal(senderRole(store, BOT_A, OWNER, SHARED_OLD, BOT_B), "access");
  const oldPolicy = effectiveGroupPolicy(store, {
    chatId: SHARED_OLD, topicId: 0, threadId: "thr_shared_old", botId: BOT_A,
    projectId: "proj_1", ownerOnly: false, requireMention: true,
  }, OWNER);
  assert.deepEqual(oldPolicy.agentBots, [BOT_B]);
  assert.equal(canInvokeGroup(oldPolicy, OWNER, BOT_B), true);
  assert.equal(canInvokeGroup(oldPolicy, OWNER, STRANGER), true);
});

test("Д1: group added by approved non-owner waits for owner approval; silent on mentions until approved; deny blocks and notifies inviter", async () => {
  const store = memoryStore();
  const BOT = 90001, OWNER = 10001, ALICE = 10002;
  const CHAT_OK = -100601, CHAT_NO = -100602;
  store.put("rights:install-kind", "employee");
  setAccess(store, BOT, [{ id: ALICE, name: "Alice" }]);
  store.put(`visibility:${BOT}:group:${CHAT_OK}`, { chat: CHAT_OK, title: "Склад", administrator: true, inviter: ALICE, event: 1 });

  const sent: { chat: number; method: string; params: Record<string, unknown> }[] = [];
  const approved: PendingGroupApproval[] = [];
  const ctx: SetupContext = {
    store,
    bot: BOT,
    owner: OWNER,
    botUsername: "demobot",
    zones: [],
    role: "",
    tg: (chat: number): Telegram =>
      (async (method: string, params?: Record<string, unknown>) => {
        sent.push({ chat, method, params: params ?? {} });
        return { message_id: sent.length };
      }) as Telegram,
    onApproveGroup: async (p, mode) => { approved.push(p); modes.push(mode); },
  };
  const modes: (string | undefined)[] = [];

  // 1. Alice adds bot to CHAT_OK -> Step 1: [Одобрить] [Отклонить]; notifyGroupsAdded skips it; mention does not auto-bind.
  await requestGroupApproval(ctx, { chat: CHAT_OK, title: "Склад", inviterId: ALICE, inviterName: "Алексей", date: 100, seesAll: true });
  assert.deepEqual(sent.map(s => s.chat), [OWNER, ALICE]);
  assert.match(String(sent[1].params.text), /на модерации у владельца.*после одобрения/);
  assert.equal(sent[0].chat, OWNER);
  assert.equal(sent[0].params.text, "Алексей добавил меня в группу «Склад»");
  const step1Buttons = ((sent[0].params.reply_markup as any).inline_keyboard[0] as any[]).map((b) => b.text);
  assert.deepEqual(step1Buttons, ["Одобрить", "Отклонить"]);
  await notifyGroupsAdded(ctx);
  assert.equal(sent.length, 2, "pending group sends only the moderation notice and owner card");

  const mentionUpdate = {
    update_id: 10,
    message: {
      message_id: 50, date: 200, chat: { id: CHAT_OK, type: "supergroup" },
      from: { id: ALICE }, text: "@demobot привет",
      entities: [{ type: "mention", offset: 0, length: 8 }],
    },
  };
  assert.equal(unboundAddressedGroupMessage(store, mentionUpdate, BOT, "demobot"), undefined);

  // 2. Non-owner (Alice) trying to click Approve is rejected.
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_alice", data: `rs:ga:${CHAT_OK}`, from: { id: ALICE },
      message: { message_id: 1, chat: { id: ALICE, type: "private" } },
    },
  });
  assert.equal(approved.length, 0);

  // 3. Owner clicks Одобрить -> moves to Step 2 (the chat's data access, three values / [Поменять настройки]); group STILL NOT introduced yet!
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_ok", data: `rs:ga:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(approved.length, 0, "group intro must wait until the owner chooses how I introduce myself");
  assert.equal(store.get<PendingGroupApproval>(pendingGroupKey(BOT, CHAT_OK))?.status, "configuring");
  const step2Edit = sent.filter((s) => s.method === "editMessageText").at(-1)!;
  assert.match(String(step2Edit.params.text), /^Настройки группы «Склад»: отвечаю допущенным, по отметке\.\n\nКто в этом чате и какие данные мне здесь можно\?/);
  // С136: one setting, three values, each on its own row.
  assert.deepEqual(((step2Edit.params.reply_markup as any).inline_keyboard as any[][]).map((r) => r.map((b) => b.text)),
    [["Только свои"], ["Есть внешние: своим — всё"], ["Есть внешние: только этот чат"], ["Поменять настройки"]]);

  // 4. Owner clicks Поменять -> toggles reply to auto -> Готово returns to the choice -> «только этот чат» binds/introduces
  // the group in the short mode + final summary has [Поменять].
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_edit", data: `rs:ce:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_cr", data: `rs:cr:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_done", data: `rs:cd:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(approved.length, 0, "Готово during the first setup returns to the choice of introduction");
  assert.match(String(sent.filter((s) => s.method === "editMessageText").at(-1)!.params.text), /по смыслу\.\n\nКто в этом чате/);
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_general", data: `rs:cf:${CHAT_OK}:c`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(approved.length, 1);
  assert.deepEqual(modes, ["general"]);
  assert.equal(store.get(introModeKey(BOT, CHAT_OK)), "general");
  assert.equal(approved[0].chat, CHAT_OK);
  assert.equal(store.get(pendingGroupKey(BOT, CHAT_OK)), undefined);
  const doneEdit = sent.filter((s) => s.method === "editMessageText").at(-1)!;
  assert.equal(doneEdit.params.text, "Группа «Склад»: отвечаю допущенным, по смыслу; данные: «Есть внешние: только этот чат».");
  assert.deepEqual(((doneEdit.params.reply_markup as any).inline_keyboard[0] as any[]).map((b) => b.text), ["Поменять"]);

  // 5. Later reconfiguration via [Поменять] -> [Готово] updates settings WITHOUT re-introducing in the group.
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_reedit", data: `rs:ce:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_reedit_done", data: `rs:cd:${CHAT_OK}`, from: { id: OWNER },
      message: { message_id: 1, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(approved.length, 1, "reconfiguring later must not re-announce in the group");

  // 6. Owner themselves adds bot to CHAT_OWN -> starts directly at Step 2; «своим — всё» introduces in full.
  const CHAT_OWN = -100603;
  await requestGroupSetup(ctx, { chat: CHAT_OWN, title: "Офис", inviterId: OWNER, inviterName: "Владелец", date: 102, seesAll: true });
  const ownMsg = sent.filter((s) => s.method === "sendMessage").at(-1)!;
  assert.match(String(ownMsg.params.text), /^Настройки группы «Офис»: отвечаю допущенным, по отметке\./);
  assert.deepEqual(((ownMsg.params.reply_markup as any).inline_keyboard as any[][]).slice(0, 3).map((r) => r[0].callback_data),
    [`rs:cf:${CHAT_OWN}:i`, `rs:cf:${CHAT_OWN}:s`, `rs:cf:${CHAT_OWN}:c`]);
  assert.equal(approved.length, 1, "not introduced before the choice");
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_cf", data: `rs:cf:${CHAT_OWN}:s`, from: { id: OWNER },
      message: { message_id: 3, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(approved.length, 2);
  assert.deepEqual(modes, ["general", "work"]);
  assert.equal(approved[1].chat, CHAT_OWN);

  // 7. CHAT_NO denied by owner -> stays blocked on mentions and inviter gets one DM line.
  await requestGroupApproval(ctx, { chat: CHAT_NO, title: "Лишняя", inviterId: ALICE, inviterName: "Алексей", date: 101, seesAll: true });
  await handleSetupUpdate(ctx, {
    callback_query: {
      id: "cq_no", data: `rs:gd:${CHAT_NO}`, from: { id: OWNER },
      message: { message_id: 2, chat: { id: OWNER, type: "private" } },
    },
  });
  assert.equal(store.get<PendingGroupApproval>(pendingGroupKey(BOT, CHAT_NO))?.status, "denied");
  const inviterNotice = sent.find((s) => s.chat === ALICE && s.method === "sendMessage" && /отклонил/i.test(String(s.params.text)));
  assert.ok(inviterNotice);
  assert.match(String(inviterNotice.params.text), /отклонил/i);
});

test("schedule requester cannot be replaced by another approved person in the same conversation", () => {
  const store = memoryStore();
  setAccess(store, 201, [{id: 102, name:"A"}, {id: 103, name:"B"}]);
  assert.equal(recordScheduleRequester(store, 201, 101, "thr_demo", 102, "auto_demo"), true);
  assert.equal(recordScheduleRequester(store, 201, 101, "thr_demo", 103, "auto_demo"), false);
  const caller = {kind: "group" as const, chat: -902};
  assert.equal(resolveScheduleRequester(store, 201, 101, caller, "thr_demo", "auto_demo"), 102);
  assert.equal(resolveScheduleRequester(store, 201, 101, caller, "thr_other", "auto_demo"), undefined);
  assert.equal(resolveScheduleRequester(store, 201, 101, caller, "thr_demo"), undefined);
});

test("Д4: scheduled sends inherit approved requester rights (DM->group and group->DM) and stop if member leaves or loses access", async () => {
  const store = memoryStore();
  const BOT = 90001, OWNER = 10001, ALICE = 10002, STRANGER = 10099;
  const GROUP = -100701;
  store.put("rights:install-kind", "employee");
  setAccess(store, BOT, [{ id: ALICE, name: "Alice" }]);
  store.put(`visibility:${BOT}:group:${GROUP}`, { chat: GROUP, title: "Команда", administrator: true, event: 1 });
  store.put(`employee:private:access:${BOT}:${OWNER}:${ALICE}`, { state: "approved" });

  // 1. DM -> Group schedule: verified person DM request is bound to the exact schedule.
  const dmCaller = { kind: "person" as const, subject: ALICE };
  assert.equal(recordScheduleRequester(store, BOT, OWNER, "thr_alice", ALICE, "auto_dm"), true);
  const dmAuthor = resolveScheduleRequester(store, BOT, OWNER, dmCaller, "thr_alice", "auto_dm");
  assert.equal(dmAuthor, ALICE);
  const inGroupLookup = async () => ({ status: "member" });
  const leftGroupLookup = async () => ({ status: "left" });

  assert.equal(
    await sendRefusal(store, BOT, OWNER, dmCaller, { chat: GROUP, topic: 0 }, () => [GROUP], undefined, dmAuthor, false, true, inGroupLookup, undefined, true),
    undefined,
  );
  // If Alice leaves GROUP, scheduled DM->group send is refused!
  const dmRefused = await sendRefusal(store, BOT, OWNER, dmCaller, { chat: GROUP, topic: 0 }, () => [GROUP], undefined, dmAuthor, false, true, leftGroupLookup, undefined, true);
  assert.ok(dmRefused);

  // 2. Group -> DM schedule: bind schedule during Alice's turn (stranger cannot bind).
  assert.equal(recordScheduleRequester(store, BOT, OWNER, "thr_group", STRANGER, "auto_bad"), false);
  assert.equal(recordScheduleRequester(store, BOT, OWNER, "thr_group", ALICE, "auto_ok"), true);
  const groupCaller = { kind: "group" as const, chat: GROUP, topic: 0 };
  const groupAuthor = resolveScheduleRequester(store, BOT, OWNER, groupCaller, "thr_group", "auto_ok");
  assert.equal(groupAuthor, ALICE);

  // Allowed while Alice is in GROUP; refused if Alice leaves GROUP!
  assert.equal(
    await sendRefusal(store, BOT, OWNER, groupCaller, { chat: ALICE, topic: 0 }, () => [GROUP], undefined, groupAuthor, false, true, inGroupLookup, undefined, true),
    undefined,
  );
  const leftRefusal = await sendRefusal(store, BOT, OWNER, groupCaller, { chat: ALICE, topic: 0 }, () => [GROUP], undefined, groupAuthor, false, true, leftGroupLookup, undefined, true);
  assert.match(String(leftRefusal), /вышел из группы/);
});

// 21.12: the group's own owner (no access to the agent) added it; the owner of the agent said «утверди». The agent's
// owner gets the same card in his private chat — only his approval opens the group; he need not be the group's admin.
test("a group added by someone without access waits for the owner's approval in his private chat", async () => {
  const store = memoryStore();
  const BOT = 90001, OWNER = 10001, GROUP_OWNER = 10077, CHAT = -100901;
  store.put("rights:install-kind", "employee");
  store.put(`visibility:${BOT}:group:${CHAT}`, { chat: CHAT, title: "Руководители", administrator: true, inviter: GROUP_OWNER, event: 5 });
  const sent: { chat: number; method: string; params: Record<string, any> }[] = [];
  const approved: PendingGroupApproval[] = [];
  const ctx: SetupContext = { store, bot: BOT, owner: OWNER, botUsername: "demobot", zones: [], role: "",
    tg: (chat: number): Telegram => (async (method: string, params?: Record<string, any>) => {
      sent.push({ chat, method, params: params ?? {} });
      if (method === "getChatMember") return { status: "creator", user: { id: GROUP_OWNER, first_name: "Олег" } };
      return { message_id: sent.length };
    }) as Telegram,
    onApproveGroup: async (p) => { approved.push(p); } };
  await notifyGroupsAdded(ctx);
  const cards = sent.filter((s) => s.method === "sendMessage");
  assert.deepEqual(cards.map((s) => s.chat), [OWNER], "the owner only; nothing to the stranger, nothing into the group");
  assert.equal(cards[0].params.text, "Олег добавил меня в группу «Руководители». Доступа ко мне у него нет: без вашего одобрения я там не работаю.");
  assert.equal(store.get<PendingGroupApproval>(pendingGroupKey(BOT, CHAT))?.status, "pending");
  await notifyGroupsAdded(ctx);
  assert.equal(sent.filter((s) => s.method === "sendMessage").length, 1, "asked once");
  const tap = (from: number, chat: { id: number; type: string }) => handleSetupUpdate(ctx, { callback_query: { id: "cq", data: `rs:ga:${CHAT}`,
    from: { id: from }, message: { message_id: 1, chat } } });
  await tap(GROUP_OWNER, { id: GROUP_OWNER, type: "private" });
  assert.equal(await tap(OWNER, { id: CHAT, type: "supergroup" }), false, "not from the group itself");
  assert.equal(store.get<PendingGroupApproval>(pendingGroupKey(BOT, CHAT))?.status, "pending", "nobody but the owner in his private chat approves");
  await tap(OWNER, { id: OWNER, type: "private" });
  assert.equal(store.get<PendingGroupApproval>(pendingGroupKey(BOT, CHAT))?.status, "configuring");
  await handleSetupUpdate(ctx, { callback_query: { id: "cq2", data: `rs:cf:${CHAT}:w`, from: { id: OWNER },
    message: { message_id: 1, chat: { id: OWNER, type: "private" } } } });
  assert.equal(approved.length, 1, "approved: the group is bound and introduced");
  assert.equal(store.get(pendingGroupKey(BOT, CHAT)), undefined);
});
