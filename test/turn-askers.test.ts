import test from "node:test";
import assert from "node:assert/strict";
import { allowSchedule, checkTools, toolsRefusal, turnAskers, leastTrusted } from "../turn-askers";
import { scheduleRequesterForEdit, scheduleRequesterKey } from "../send-command";
import type { Store } from "../model";

const BOT = 5, OWNER = 7, FRIEND = 8, STRANGER = 9, COLLEAGUE = 10, CHAT = -901;

/** BB's own log of threads and the bridge's records, both in memory. */
function world(data: string | undefined = "insiders") {
  const rows = new Map<string, any>(), log = new Map<string, any[]>(), parents = new Map<string, string>();
  let seq = 0, at = 1000;
  const store = { get: <T>(k: string) => rows.get(k) as T, put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: <T>(p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value: value as T })), atomic: <T>(f: () => T) => f() } as unknown as Store;
  const group = (thread: string, chat: number, more: object = {}) => {
    store.put("group:thread:" + thread, `group:policy:${chat}:0`);
    store.put(`group:policy:${chat}:0`, { threadId: thread, chatId: chat, topicId: 0, botId: BOT, ownerId: OWNER, ...more });
  };
  group("thr_group", CHAT);
  store.put("chat:binding:0", { threadId: "thr_owner" });
  store.put(`rights:${BOT}:group:${CHAT}`, { version: 8, who: "all", workingTools: true, ...(data && { data }) });
  store.put(`rights:${BOT}:access`, [{ id: FRIEND, name: "Свой" }]);
  store.put("rights:agent-bots", [COLLEAGUE]);
  const events = (thread: string) => log.get(thread) ?? log.set(thread, []).get(thread)!;
  const add = (thread: string, type: string, turnId?: string, data: object = {}) => {
    const row = { seq: ++seq, type, createdAt: ++at, data, ...(turnId && { scope: { kind: "turn", turnId } }) };
    events(thread).push(row); return row;
  };
  let n = 0;
  const w = {
    store, group, parents, add,
    wait: (ms: number) => { at += ms; },
    end: (thread: string, turn: string) => add(thread, "turn/completed", turn),
    /** A turn with these requests; it stays open until `end`. */
    turn(thread: string, ...requests: object[]) {
      const turn = "turn_" + ++n, ids = requests.map((data, i) => {
        const requestId = `req_${n}_${i}`;
        add(thread, "client/turn/requested", undefined, { requestId, initiator: "agent", ...data }); return requestId;
      });
      add(thread, "turn/started", turn);
      for (const id of ids) add(thread, "turn/input/accepted", turn, { clientRequestId: id });
      return { turn, ids };
    },
    message(thread: string, by: number | undefined, chat = CHAT) {
      const t = w.turn(thread, { originPluginId: "telegram-projects", initiator: "user" }), update = 7000 + n;
      store.put(`reply:turn:${JSON.stringify([thread, t.turn])}`, { requestIds: t.ids });
      store.put(`reply:request:${JSON.stringify([thread, t.ids[0]])}`, { kind: "telegram", chatId: chat, topicId: 0, updateId: update, messageId: update });
      if (by) store.put(`group:turn-author:${thread}:${update}`, by);
      return t.turn;
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, parentThreadId: parents.get(threadId) ?? null }),
      events: { list: async ({ threadId, order = "asc", limit = "100", types, afterSeq, beforeSeq }: any) => {
        const found = events(threadId).filter(e => (!types || types.includes(e.type)) && (afterSeq === undefined || e.seq > Number(afterSeq)) &&
          (beforeSeq === undefined || e.seq < Number(beforeSeq)));
        return (order === "desc" ? found.reverse() : found).slice(0, Number(limit));
      } },
    } as any,
  };
  return Object.assign(w, { deps: { store, bot: BOT, owner: OWNER, threads: w.threads },
    refusal: async (thread = "thr_group") => (await toolsRefusal({ store, bot: BOT, owner: OWNER, threads: w.threads }, thread, CHAT))?.code });
}
const schedule = (id: string) => ({ originPluginId: "automations", initiator: "system", input: [{ type: "text", text: `[bb automation due:${id}]\nсводка` }] });

test("the tools serve people with access, whatever the chat's setting; a stranger's word in the turn closes them", async () => {
  for (const data of ["internal", "insiders", undefined]) {
    const w = world(data);
    const first = w.message("thr_group", FRIEND);
    assert.equal(await w.refusal(), undefined, `${data}: a person with access`);
    w.store.put(`group:turn-participants:thr_group:${first}`, [STRANGER]);
    assert.equal(await w.refusal(), "person", `${data}: a stranger joined`);
    w.end("thr_group", first);
    assert.equal(await w.refusal(), "unknown", "nobody asks between turns");
    w.end("thr_group", w.message("thr_group", OWNER));
    w.message("thr_group", STRANGER);
    assert.equal(await w.refusal(), "person", `${data}: a stranger after the owner`);
  }
  const w = world(); w.message("thr_group", undefined);
  assert.equal(await w.refusal(), "unknown", "the author is not recorded");
});

test("a colleague agent is one of the chat's own only in an internal chat", async () => {
  for (const [data, code] of [["internal", undefined], ["insiders", "person"], [undefined, "person"]] as const) {
    const w = world(data); w.message("thr_group", COLLEAGUE);
    assert.equal(await w.refusal(), code, String(data));
  }
});

test("a schedule works with the rights of the one who set it, as they are when it starts", async () => {
  const w = world();
  w.store.put(scheduleRequesterKey(BOT, "thr_group", "auto_a"), FRIEND);
  w.turn("thr_group", schedule("auto_a"));
  assert.equal(await w.refusal(), undefined);
  w.store.put(`rights:${BOT}:access`, []);
  assert.equal(await w.refusal(), "schedule", "the access was taken away since");
  const key = `rights:${BOT}:group:${CHAT}`, was = w.store.get<object>(key);
  w.store.put(key, { ...was, toolsFor: [{ id: FRIEND, name: "F" }] });
  assert.equal(await w.refusal(), "schedule", "«свои в этом чате» ask here and now, a schedule of theirs gets nothing");
  w.store.put(key, was);
  const other = world(); other.turn("thr_group", schedule("auto_b"));
  assert.equal(await other.refusal(), "schedule", "who set it is not recorded");
  other.store.put("schedule:legacy-group:5:thr_group:auto_b", { owner: OWNER, chat: CHAT, topic: 0, createdAt: 1 });
  assert.equal(await other.refusal(), "schedule", "the bridge's own mark of an old schedule is not the owner's word");
});

test("a subthread works for whoever asked in the turn that gave it the task", async () => {
  const w = world(); w.parents.set("thr_sub", "thr_group"); w.parents.set("thr_deep", "thr_sub");
  const asked = w.message("thr_group", STRANGER);
  const sub = w.turn("thr_sub", { senderThreadId: "thr_group" });
  w.end("thr_group", asked);
  w.message("thr_group", OWNER);
  assert.equal(await w.refusal("thr_sub"), "person", "a stranger's task does not become the owner's when they write next");
  w.end("thr_sub", sub.turn);
  w.turn("thr_sub", { senderThreadId: "thr_group" });
  w.turn("thr_deep", { senderThreadId: "thr_sub" });
  assert.equal(await w.refusal("thr_sub"), undefined, "the owner's task");
  assert.equal(await w.refusal("thr_deep"), undefined, "and its own subthread");
});

test("a subthread that came back brings the one who asked for it, not nobody", async () => {
  for (const [by, code] of [[FRIEND, undefined], [STRANGER, "person"]] as const) {
    const w = world(); w.parents.set("thr_sub", "thr_group");
    const asked = w.message("thr_group", by), sub = w.turn("thr_sub", { senderThreadId: "thr_group" });
    w.end("thr_group", asked); w.end("thr_sub", sub.turn);
    w.turn("thr_group", { senderThreadId: "thr_sub", initiator: "system" });
    assert.equal(await w.refusal(), code);
  }
});

test("BB's own word that a subthread is done is the word of whoever it worked for", async () => {
  const done = (...ids: string[]) => ({ initiator: "system", senderThreadId: null, senderUserId: "usr_1", systemMessageKind: ids.length > 1 ? "child-outcome-batch" : "child-completed",
    systemMessageSubject: { kind: "thread", ...(ids.length === 1 && { threadId: ids[0] }), outcomes: ids.map(threadId => ({ threadId, status: "completed" })) } });
  for (const [by, code] of [[FRIEND, undefined], [STRANGER, "person"]] as const) {
    const w = world(); w.parents.set("thr_sub", "thr_group");
    const asked = w.message("thr_group", by), sub = w.turn("thr_sub", { senderThreadId: "thr_group" });
    w.end("thr_group", asked);
    w.end("thr_group", w.message("thr_group", by === FRIEND ? STRANGER : FRIEND));
    w.end("thr_sub", sub.turn);
    w.turn("thr_group", done("thr_sub"));
    assert.equal(await w.refusal(), code, "not of whoever wrote last");
  }
  for (const [told, code] of [[false, "person"], [true, undefined]] as const) {
    const w = world(); w.parents.set("thr_sub", "thr_group");
    for (const by of [STRANGER, FRIEND]) {
      const asked = w.message("thr_group", by); w.end("thr_sub", w.turn("thr_sub", { senderThreadId: "thr_group" }).turn); w.end("thr_group", asked);
      if (told && by === STRANGER) w.end("thr_group", w.turn("thr_group", done("thr_sub")).turn);
    }
    w.turn("thr_group", done("thr_sub"));
    assert.equal(await w.refusal(), code, "every piece of work since the last notice");
  }
  const w = world(); w.parents.set("thr_a", "thr_group"); w.parents.set("thr_b", "thr_group");
  for (const [sub, by] of [["thr_a", FRIEND], ["thr_b", STRANGER]] as const) {
    const asked = w.message("thr_group", by); w.end(sub, w.turn(sub, { senderThreadId: "thr_group" }).turn); w.end("thr_group", asked);
  }
  w.end("thr_group", w.turn("thr_group", done("thr_a")).turn);
  assert.equal(await w.refusal(), "unknown", "between turns");
  const both = w.turn("thr_group", done("thr_a", "thr_b"));
  assert.equal(await w.refusal(), "person"); w.end("thr_group", both.turn);
  for (const odd of [done("thr_plain"), { ...done("thr_a"), systemMessageSubject: null }]) {
    const t = w.turn("thr_group", odd); assert.equal(await w.refusal(), "unknown"); w.end("thr_group", t.turn);
  }
});

test("a message left waiting does not take the rights of a later turn", async () => {
  const w = world(); w.parents.set("thr_sub", "thr_group");
  w.end("thr_group", w.message("thr_group", STRANGER));
  w.end("thr_group", w.message("thr_group", FRIEND));
  w.turn("thr_sub", { senderThreadId: "thr_group" });
  assert.equal(await w.refusal("thr_sub"), "unknown");
});

test("a word from another conversation counts as the one who asked there", async () => {
  const w = world(); w.group("thr_other", -902); w.group("thr_dm", FRIEND, { privateChat: true }); w.group("thr_dm9", STRANGER, { privateChat: true });
  w.store.put("group:thread:thr_former", `group:policy:${CHAT}:0`);
  w.message("thr_other", STRANGER);
  for (const [from, code] of [["thr_other", "person"], ["thr_dm", undefined], ["thr_dm9", "person"], ["thr_owner", undefined], ["thr_plain", undefined],
    ["thr_former", "unknown"]] as const) {
    const t = w.turn("thr_group", { senderThreadId: from });
    assert.equal(await w.refusal(), code, from); w.end("thr_group", t.turn);
  }
  (w.store as any).channel = { name: "other" };
  w.turn("thr_group", { senderThreadId: "thr_plain" });
  assert.equal(await w.refusal(), "unknown", "a channel does not know whose an unknown thread is");
});

test("a turn that went on by itself is still the previous one's; a service note is nobody's word", async () => {
  const w = world();
  w.end("thr_group", w.message("thr_group", FRIEND));
  const on = w.turn("thr_group"); assert.equal(await w.refusal(), undefined, "after the friend's turn"); w.end("thr_group", on.turn);
  w.end("thr_group", w.message("thr_group", STRANGER));
  const off = w.turn("thr_group"); assert.equal(await w.refusal(), "person", "after a stranger's turn"); w.end("thr_group", off.turn);
  const note = { originPluginId: "telegram-projects", input: [{ type: "text", text: "[Мост Telegram] Файл не приложен." }] };
  const alone = w.turn("thr_group", note); assert.equal(await w.refusal(), "unknown", "only a note"); w.end("thr_group", alone.turn);
  const other = w.turn("thr_group", { originPluginId: "telegram-projects", input: [{ type: "text", text: "сделай" }] });
  assert.equal(await w.refusal(), "unknown", "words whose author the bridge did not keep"); w.end("thr_group", other.turn);
  w.turn("thr_group", note, { initiator: "user", senderUserId: "u1" });
  assert.equal(await w.refusal(), "unknown", "BB's signature in a guest conversation names nobody");
  w.turn("thr_owner", { initiator: "user", senderUserId: "u1" });
  assert.deepEqual([...(await turnAskers(w.deps, "thr_owner")).people], [OWNER], "in the owner's own conversation it is the owner");
});

test("a repeat of a failed request belongs to whoever sent the first one", async () => {
  const w = world();
  w.store.put(scheduleRequesterKey(BOT, "thr_group", "auto_a"), OWNER);
  const first = w.turn("thr_group", schedule("auto_a")); w.end("thr_group", first.turn);
  const again = w.turn("thr_group", { originPluginId: "provider-retry", retryOfRequestId: first.ids[0] });
  assert.equal(await w.refusal(), undefined); w.end("thr_group", again.turn);
  w.turn("thr_group", { originPluginId: "provider-retry", retryOfRequestId: "req_gone" });
  assert.equal(await w.refusal(), "unknown");
});

test("a schedule left without its tools is not silent: the agent is told what to say, the owner gets one line a day", async () => {
  const w = world(), told: string[] = [];
  w.turn("thr_group", schedule("auto_b"));
  const check = () => checkTools({ ...w.deps, conversation: async () => ({ kind: "group", chat: CHAT }), scheduleName: async () => "Сводка",
    chatTitle: () => "Команда", tellOwner: async text => { told.push(text); } }, "thr_group");
  const refused = await check(); await check();
  assert.equal(refused.exitCode, 1); assert.match(refused.stderr!, /^tools_schedule_not_allowed: .*одной строкой/);
  w.end("thr_group", "turn_1"); w.message("thr_group", FRIEND);
  assert.deepEqual(JSON.parse((await check()).stdout!), { people: [{ id: FRIEND, name: "Свой" }] }, "whose word it is");
  const alone = (subject: number) => checkTools({ ...w.deps, conversation: async () => ({ kind: "person", subject }), scheduleName: async () => undefined,
    chatTitle: () => undefined, tellOwner: async () => {} }, "thr_dm");
  assert.deepEqual(JSON.parse((await alone(FRIEND)).stdout!), { people: [{ id: FRIEND, name: "Свой" }] }, "a private chat speaks for its person");
  assert.match((await alone(STRANGER)).stderr!, /^tools_asked_by_outsider/, "whose access was taken back");
  assert.equal(told.length, 1); assert.match(told[0], /«Сводка» в «Команда».*не записано, кто его поставил.*auto_b/);
});

test("the owner allows one named old schedule; nobody else can, and from then on it is the owner's", async () => {
  const w = world(), known: any = { id: "auto_b", projectId: "proj_a", name: "Сводка", execution: { mode: "script" } };
  const deps = { ...w.deps, sdk: { plugins: { callRpc: async ({ input }: any) => input.automationId === known.id && input.projectId === known.projectId ? known : undefined } } as any };
  const allow = (thread?: string, id = "auto_b") => allowSchedule(["allow-schedule", "--automation", id, "--project", "proj_a"], deps, thread);
  w.message("thr_group", OWNER);
  assert.equal((await allow("thr_group")).exitCode, 1, "not from a group, even by the owner");
  assert.equal((await allow("thr_plain")).exitCode, 1, "not from an ordinary thread");
  w.end("thr_owner", w.turn("thr_owner", { senderThreadId: "thr_group" }).turn);
  w.turn("thr_owner", { originPluginId: "personal-assistant" });
  assert.equal((await allow("thr_owner")).exitCode, 1, "not in a turn without the owner's words");
  w.message("thr_owner", undefined, OWNER);
  assert.equal((await allow("thr_owner", "auto_none")).exitCode, 1, "no such schedule");
  const done = await allow("thr_owner"); assert.equal(done.exitCode, 0, (done as any).stderr);
  assert.equal(scheduleRequesterForEdit(w.store, BOT, "auto_b"), OWNER);
  w.end("thr_group", "turn_1"); w.turn("thr_group", schedule("auto_b"));
  assert.equal(await w.refusal(), undefined, "it runs with the owner's rights");
  w.store.put(scheduleRequesterKey(BOT, "thr_group", "auto_c"), FRIEND); known.id = "auto_c";
  assert.equal((await allow(undefined, "auto_c")).exitCode, 1, "a schedule somebody with access set stays theirs");
  known.id = "auto_d"; assert.equal((await allow(undefined, "auto_d")).exitCode, 0, "the server's administrator");
  assert.deepEqual([...(await turnAskers(w.deps, "thr_group")).people], [OWNER]);
});

test("the owner names the person an old schedule belongs to; it stops having tools when that person loses access", async () => {
  const w = world(), known = { id: "auto_b", projectId: "proj_a", name: "Сводка", execution: { mode: "agent", targetThreadId: "thr_group" } };
  const deps = { ...w.deps, sdk: { plugins: { callRpc: async () => known } } as any };
  const allow = (...by: string[]) => allowSchedule(["allow-schedule", "--automation", "auto_b", "--project", "proj_a", ...by], deps, undefined);
  for (const wrong of [["--by"], ["--by", "Свой"], ["--by", "0"], ["--to", String(FRIEND)]]) assert.equal((await allow(...wrong)).exitCode, 2, wrong.join(" "));
  for (const id of [STRANGER, COLLEAGUE]) assert.match((await allow("--by", String(id)) as any).stderr, /^requester_without_access/);
  assert.equal(scheduleRequesterForEdit(w.store, BOT, "auto_b"), undefined, "a refusal records nobody");
  for (let again = 0; again < 2; again++) assert.equal(JSON.parse((await allow("--by", String(FRIEND)) as any).stdout).by, "Свой");
  w.turn("thr_group", schedule("auto_b"));
  assert.deepEqual([...(await turnAskers(w.deps, "thr_group")).people], [FRIEND]);
  assert.equal(await w.refusal(), undefined, "it runs with that person's rights");
  assert.equal((await allow()).exitCode, 1, "it is not taken from a person with access");
  w.store.put(`rights:${BOT}:access`, []);
  assert.equal(await w.refusal(), "schedule", "and without their access it has no tools");
  assert.equal((await allow()).exitCode, 0, "the owner may take it over then");
  assert.equal(await w.refusal(), undefined);
});

test("an awaited answer goes on for whoever asked to wait, while they have access", async () => {
  const w = world(), note = (by: string) => ({ originPluginId: "personal-assistant", input: [{ type: "text", text: `[подписка w-ab12${by}] Ответили в переписке «Пётр»: 1 сообщение.` }] });
  for (const [by, code] of [[` · по просьбе ${FRIEND}`, undefined], [` · по просьбе ${FRIEND}, ${STRANGER}`, "person"], [` · по просьбе ${STRANGER}`, "person"], ["", "unknown"]] as const) {
    const { turn } = w.turn("thr_group", note(by));
    assert.equal(await w.refusal(), code, by); w.end("thr_group", turn);
  }
  const both = (first: string, second: string) => ({ ...note(first), input: [...note(first).input, ...note(second).input] });
  for (const [first, second, code] of [[FRIEND, OWNER, undefined], [FRIEND, STRANGER, "person"]] as const) {
    const { turn } = w.turn("thr_group", both(` · по просьбе ${first}`, ` · по просьбе ${second}`));
    assert.equal(await w.refusal(), code, `${first} и ${second}`); w.end("thr_group", turn);
  }
  const { turn } = w.turn("thr_group", both(` · по просьбе ${OWNER}`, ""));
  assert.equal(await w.refusal(), "unknown", "one of them names nobody"); w.end("thr_group", turn);
  w.turn("thr_group", { ...note(` · по просьбе ${FRIEND}`), originPluginId: "another-plugin" });
  assert.equal(await w.refusal(), "unknown", "only the platform's word counts");
});

test("a schedule set in a turn someone without access joined is theirs", () => {
  const { store } = world();
  assert.equal(leastTrusted(store, BOT, OWNER, [FRIEND, OWNER]), FRIEND);
  assert.equal(leastTrusted(store, BOT, OWNER, [FRIEND, STRANGER]), STRANGER);
  assert.equal(leastTrusted(store, BOT, OWNER, [OWNER, STRANGER]), STRANGER);
});

test("the first words of a subthread serve whoever asked for it in its parent's turn", async () => {
  const spawned = { initiator: "user", senderThreadId: null, senderUserId: "usr_1", source: "spawn" };
  for (const [by, code] of [[FRIEND, undefined], [OWNER, undefined], [STRANGER, "person"], [undefined, "unknown"]] as const) {
    const w = world(), asked = w.message("thr_group", by);
    w.parents.set("thr_part", "thr_group"); w.parents.set("thr_deep", "thr_part");
    w.turn("thr_part", spawned);
    assert.equal(await w.refusal("thr_part"), code, String(by));
    w.turn("thr_deep", spawned);
    assert.equal(await w.refusal("thr_deep"), code, `${by}: a subthread of the subthread`);
    w.end("thr_group", asked); w.message("thr_group", by === STRANGER ? FRIEND : STRANGER);
    assert.equal(await w.refusal("thr_part"), code, `${by}: somebody else asks in the parent since`);
  }
  const w = world(); w.end("thr_group", w.message("thr_group", FRIEND)); w.wait(1000);
  w.parents.set("thr_part", "thr_group"); w.turn("thr_part", spawned);
  assert.equal(await w.refusal("thr_part"), "unknown", "started when nobody was asking");
});

test("words that come to a Telegram group from another channel's conversation are not the owner's", async () => {
  const w = world(), agent = (from: string) => ({ initiator: "agent", senderThreadId: from, input: [{ type: "text", text: "ответ" }] });
  w.turn("thr_work"); w.turn("thr_there"); w.turn("thr_there_part"); w.parents.set("thr_there_part", "thr_there");
  const own = w.turn("thr_group", agent("thr_work")); assert.equal(await w.refusal(), undefined, "the owner's own thread"); w.end("thr_group", own.turn);
  w.store.put("channel:thread:thr_there", "bitrix");
  for (const from of ["thr_there", "thr_there_part"]) {
    const { turn } = w.turn("thr_group", agent(from));
    assert.equal(await w.refusal(), "unknown", from); w.end("thr_group", turn);
  }
});
