import test from "node:test";
import assert from "node:assert/strict";
import { allowSchedule, answerAuthors, checkTools, toolsRefusal, turnAskers, leastTrusted, messageWaits, noteRepeat, turnReaders } from "../turn-askers";
import { scheduleRequesterForEdit, scheduleRequesterKey } from "../send-command";
import type { Store } from "../model";
import { answerMarkerText, recordAnswer } from "../owner-ask";
import { peopleOfRequest } from "../delete-command";
import { askedBy } from "../assignment-ends";
import { readerStart } from "../reader";
import { ReplyRoutes } from "../reply-routing";
import { peopleOfRepeat } from "../repeat-people";
import { acceptSaid, acceptWindowCallback, askWindow, queueMoved, showWindows, windowState } from "../owner-window";
import { signWords, type WindowKey } from "../window-key";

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
    const row = { seq: ++seq, type, createdAt: ++at, data, scope: turnId ? { kind: "turn", turnId } : { kind: "thread" } };
    events(thread).push(row); return row;
  };
  let n = 0;
  const w = {
    store, group, parents, add,
    wait: (ms: number) => { at += ms; }, now: () => at,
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

test("a message that waited goes out while its sender works for somebody else: nobody's; in the same turn, or sent at once, it is the asker's", async () => {
  const text = "проверь доску", from = (more: object = {}) => ({ senderThreadId: "thr_group", input: [{ type: "text", text: "[bb message from thread:thr_group]\n\n" + text }], ...more });
  const row = (createdAt: number, more: object = {}) => ({ id: "qmsg_1", threadId: "thr_sub", senderThreadId: "thr_group", createdAt, content: [{ type: "text", text }], ...more });
  const sub = () => { const w = world(); w.parents.set("thr_sub", "thr_group"); return w; };
  const waitedOver = (more: (w: ReturnType<typeof world>, row: any) => void) => async () => {
    const w = sub(), first = w.message("thr_group", STRANGER), kept = row(w.now()); messageWaits(w.store, kept, "waits");
    w.end("thr_group", first); w.wait(60_000); w.message("thr_group", FRIEND); more(w, kept);
    return w.refusal("thr_sub");
  };
  assert.equal(await waitedOver((w, kept) => { w.turn("thr_sub", from()); messageWaits(w.store, kept, "left", w.now()); })(), "unknown", "it is out");
  assert.equal(await waitedOver(w => { w.turn("thr_sub", from()); })(), "unknown", "BB has not told yet that it is out");
  assert.equal(await waitedOver((w, kept) => { w.turn("thr_sub", from({ input: [{ type: "text", text: "другое" }] })); messageWaits(w.store, { ...kept, content: [{ type: "text", text: "другое" }] }, "left", w.now()); })(), "unknown", "it was changed while it waited");
  assert.equal(await waitedOver((w, kept) => { w.turn("thr_sub", from({ inputGroups: [[{ text: "ещё" }], [{ text }]] })); messageWaits(w.store, kept, "left", w.now() + 60_000); })(), "unknown", "it is one of several");
  assert.equal(await waitedOver((w, kept) => { messageWaits(w.store, kept, "gone"); w.turn("thr_sub", from()); })(), undefined, "taken back, then sent anew by a friend's word");
  assert.equal(await waitedOver(w => { w.turn("thr_sub", from({ input: [{ type: "text", text: "сводка" }] })); })(), undefined, "another one, sent at once, while the first still waits");
  const w = sub(); w.message("thr_group", FRIEND); const kept = row(w.now()); messageWaits(w.store, kept, "waits"); w.wait(60_000);
  w.turn("thr_sub", from()); messageWaits(w.store, kept, "left", w.now());
  assert.equal(await w.refusal("thr_sub"), undefined, "the subthread was only starting: the turn is the same");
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

/** A browser with its key, as window-key.ts makes it. */
async function browser(): Promise<WindowKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const { x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { pair, key: { kty: "EC", crv: "P-256", x: x!, y: y! } };
}
function windows(w: ReturnType<typeof world>) {
  const calls: [string, any][] = [], queue: any[] = [];
  w.wait(Date.now() - 1000);
  const deps = { ...w.deps, threads: { ...w.threads, queuedMessages: { list: async () => queue } } };
  const tg = (async (method: string, body: any) => { calls.push([method, body]); return { message_id: 1 }; }) as any;
  const press = (data: string, from = OWNER, tg2 = tg) => acceptWindowCallback({ ...deps, tg: tg2 }, { callback_query: { id: "1", data, from: { id: from }, message: { message_id: 1, chat: { id: from } } } });
  const buttons = () => calls.filter(([m]) => m === "sendMessage").at(-1)![1].reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
  const ask = (b: WindowKey) => askWindow({ ...deps, tg }, { key: b.key, browser: "Chrome", system: "Mac" });
  return { calls, queue, deps, tg, press, buttons, ask,
    confirm: async (b: WindowKey) => { const { code } = await ask(b) as { code: string }; await press(buttons().find(one => one.text === code)!.callback_data); },
    say: (said: any) => acceptSaid(deps, said, async thread => thread === "thr_group") };
}
const typed = (text: string, more: object = {}) => ({ initiator: "user", senderThreadId: null, senderUserId: "usr_1", source: "tell", input: [{ type: "text", text }], ...more });

test("a browser is confirmed once, by the owner, with the code on its screen", async () => {
  const w = world(), o = windows(w), mine = await browser(), alien = await browser();
  assert.equal(windowState(o.deps, null).state, "new");
  const { code } = await o.ask(mine) as { code: string };
  assert.deepEqual(windowState(o.deps, mine.key), { state: "asked", code });
  assert.equal((await o.ask(mine) as any).code, code); assert.equal(o.calls.length, 1, "asked once");
  const right = o.buttons().find(one => one.text === code)!.callback_data;
  await o.press(right, STRANGER); assert.equal(windowState(o.deps, mine.key).state, "asked", "somebody else's press");
  await o.press(right); assert.equal(windowState(o.deps, mine.key).state, "confirmed");
  assert.match(o.calls.at(-1)![1].text, /подтверждён/);
  await o.ask(mine); assert.equal(o.calls.filter(([m]) => m === "sendMessage").length, 1, "never asked again");
  await o.ask(alien); await o.press(o.buttons().find(one => one.text !== windowState(o.deps, alien.key).code && /^\d/.test(one.text))!.callback_data);
  assert.equal(windowState(o.deps, alien.key).state, "refused", "another code");
  const third = await browser(); await o.ask(third); await o.press(o.buttons().at(-1)!.callback_data);
  assert.equal(windowState(o.deps, third.key).state, "refused", "not me");
  // Three questions an hour, whoever asks and whatever the answers were.
  assert.deepEqual(await o.ask(await browser()), { state: "new", reason: "too_many" }); assert.equal((await o.ask(alien) as any).reason, "too_many");
  assert.equal(o.calls.filter(([m]) => m === "sendMessage").length, 3);
  assert.equal(await showWindows({ ...o.deps, tg: o.tg }), 1, "every confirmed browser once more");
  assert.match(o.calls.at(-1)![1].reply_markup.inline_keyboard[0][0].callback_data, /^ow:off:/);
  await o.press(o.calls.find(([m, b]) => m === "editMessageText" && /подтверждён \(/.test(b.text) && b.reply_markup.inline_keyboard.length)![1].reply_markup.inline_keyboard[0][0].callback_data);
  assert.equal(windowState(o.deps, mine.key).state, "refused", "taken back"); assert.match(o.calls.at(-1)![1].text, /отозван/);
  assert.equal(windowState({ ...o.deps, owner: FRIEND }, mine.key).state, "new", "another owner confirms anew");
});

test("what the owner types into a group's thread in a confirmed window is theirs; the same from a command is nobody's", async () => {
  const w = world(), o = windows(w), mine = await browser(), alien = await browser();
  await o.confirm(mine);
  const late = (on: string, text: string) => w.turn("thr_group", typed(text));
  const first = late("", "сделай  отчёт\n"), said = await signWords(mine, "thr_group", "сделай отчёт");
  assert.equal(await o.say(said), true); assert.equal(await w.refusal(), undefined);
  assert.equal(await o.say(said), false, "one signature, one message"); w.end("thr_group", first.turn);
  const again = late("", "сделай отчёт"); assert.equal(await o.say(said), false); assert.equal(await w.refusal(), "unknown", "the same words from a command"); w.end("thr_group", again.turn);

  const cases: [string, string, () => Promise<any>, object?][] = [
    ["an unconfirmed browser", "а", () => signWords(alien, "thr_group", "а")],
    ["another key's signature", "б", async () => ({ ...await signWords(alien, "thr_group", "б"), key: mine.key })],
    ["other words", "в", () => signWords(mine, "thr_group", "не в")],
    ["another thread", "г", async () => ({ ...await signWords(mine, "thr_owner", "г"), thread: "thr_group" })],
    ["an old signature", "д", () => signWords(mine, "thr_group", "д", 0, Date.now() - 2 * 86400_000)],
    ["sent by a thread", "е", () => signWords(mine, "thr_group", "е"), { initiator: "agent", senderThreadId: "thr_gone" }],
    ["sent by a plugin", "ж", () => signWords(mine, "thr_group", "ж"), { originPluginId: "other" }],
  ];
  await Promise.all(cases.map(async ([why, text, sign, more], n) => {
    const own = world(), at = windows(own); await at.confirm(mine);
    if (more) own.parents.set("thr_gone", "thr_group");
    own.turn("thr_group", typed(text, more));
    assert.equal(await at.say(await sign()), false, why); assert.equal(await own.refusal(), "unknown", why);
  }));
  // A stranger who joined that turn closes the tools as everywhere.
  const joined = late("", "и ещё"); await o.say(await signWords(mine, "thr_group", "и ещё"));
  w.store.put(`group:turn-participants:thr_group:${joined.turn}`, [STRANGER]); assert.equal(await w.refusal(), "person"); w.end("thr_group", joined.turn);
  // Taken back: from the next message on.
  await o.press(o.calls.find(([m]) => m === "editMessageText")![1].reply_markup.inline_keyboard[0][0].callback_data);
  late("", "после"); assert.equal(await o.say(await signWords(mine, "thr_group", "после")), false); assert.equal(await w.refusal(), "unknown", "taken back");
});

test("the button to take a browser back is there even when the question cannot be changed", async () => {
  const w = world(), o = windows(w), mine = await browser(), { code } = await o.ask(mine) as { code: string };
  const gone = (async (method: string, body: any) => { if (method === "editMessageText") throw Error("message to edit not found"); return o.tg(method, body); }) as any;
  const right = o.buttons().find(one => one.text === code)!.callback_data;
  for (let n = 0; n < 2; n++) {
    await o.press(right, OWNER, gone);
    assert.equal(windowState(o.deps, mine.key).state, "confirmed");
    const [method, body] = o.calls.at(-1)!; assert.equal(method, "sendMessage"); assert.match(body.reply_markup.inline_keyboard[0][0].callback_data, /^ow:off:/);
  }
});

test("a signature names one message: with its files, without hidden parts, and none of two alike", async () => {
  const file = { type: "localFile", path: "/tmp/x.md" }, hidden = { type: "text", text: "ещё", visibility: "agent-only" };
  for (const [why, parts, files, taken] of [["a file the window did not name", [file], 0, false], ["its own file", [file], 1, true], ["a hidden part", [hidden], 0, false]] as const) {
    const w = world(), o = windows(w), mine = await browser(); await o.confirm(mine);
    w.turn("thr_group", typed("да", { input: [...typed("да").input, ...parts] }));
    assert.equal(await o.say(await signWords(mine, "thr_group", "да", files)), taken, why);
    assert.equal(await w.refusal(), taken ? undefined : "unknown", why);
  }
  const w = world(), o = windows(w), mine = await browser(); await o.confirm(mine);
  const own = w.turn("thr_group", typed("да")); w.turn("thr_group", typed("да"));
  assert.equal(await o.say(await signWords(mine, "thr_group", "да")), false); assert.equal(await w.refusal(), "unknown", "two alike"); assert.ok(own);
});

test("the owner's words that wait in the queue stay theirs: once, as they were signed, while the browser is", async () => {
  const cases: [string, (row: any, o: ReturnType<typeof windows>, w: ReturnType<typeof world>) => unknown, string | undefined][] = [
    ["sent", () => {}, undefined], ["changed by a command", row => { row.content = typed("подменено").input; }, "unknown"],
    ["a file put to it", row => { row.content = [...row.content, { type: "localFile", path: "/tmp/x" }]; }, "unknown"],
    ["the browser taken back", (_, o) => o.press(o.calls.find(([m]) => m === "editMessageText")![1].reply_markup.inline_keyboard[0][0].callback_data), "unknown"],
  ];
  for (const [why, change, code] of cases) for (const together of [false, true]) {
    const w = world(), o = windows(w), mine = await browser(); await o.confirm(mine);
    const asked = w.message("thr_group", STRANGER), words = together ? ["позже", "и это"] : ["позже"];
    const rows = words.map((text, n) => ({ id: "qmsg_" + n, createdAt: w.add("thr_group", "item/completed").createdAt, content: typed(text).input, initiator: "user", senderThreadId: null, originPluginId: null, payload: { kind: "inline" } }));
    o.queue.push(...rows);
    for (const text of words) assert.equal(await o.say(await signWords(mine, "thr_group", text)), true, text);
    o.queue.length = 0; await change(rows[0], o, w); w.end("thr_group", asked);
    for (const row of rows) queueMoved(w.store, row, true);
    const input = rows.flatMap((row, n) => n ? [{ type: "text", text: "\n\n" }, ...row.content] : row.content), sent = { input, ...(together && { inputGroups: rows.map(row => row.content) }) };
    const first = w.turn("thr_group", typed("", sent));
    for (const again of ["", ", asked again"]) assert.equal(await w.refusal(), code, why + again);
    w.end("thr_group", first.turn); w.turn("thr_group", typed("", sent));
    assert.equal(await w.refusal(), "unknown", `${why}: a copy`);
  }
  // Taken out of the queue, or not sent yet: the same words from a command are nobody's.
  for (const taken of [true, false]) {
    const w = world(), o = windows(w), mine = await browser(); await o.confirm(mine);
    const row = { id: "qmsg_1", createdAt: w.add("thr_group", "item/completed").createdAt, content: typed("удали").input, initiator: "user", senderThreadId: null, originPluginId: null, payload: { kind: "inline" } };
    o.queue.push(row); await o.say(await signWords(mine, "thr_group", "удали")); if (taken) { queueMoved(w.store, row, false); queueMoved(w.store, row, true); }
    w.turn("thr_group", typed("удали")); assert.equal(await w.refusal(), "unknown");
  }
});

test("what a conversation sends to itself through the queue is nobody's, whoever asked last", async () => {
  const w = world(), asked = w.message("thr_group", OWNER); w.end("thr_group", asked);
  w.turn("thr_group", typed("сверка")); assert.equal(await w.refusal(), "unknown");
});

test("a person's answer to the owner's question stays theirs when the owner's chat passes the work to a group", async () => {
  const MARK = "0f0e0d0c-1111-4222-8333-444455556666";
  const answered = (w: ReturnType<typeof world>, thread: string, by: number) => {
    recordAnswer(w.store, thread, by, "a1b2c3d4", MARK);
    return w.turn(thread, { originPluginId: "telegram-projects", initiator: "user", input: [{ type: "text", text: "Ответ человека" },
      { type: "text", visibility: "agent-only", text: answerMarkerText(MARK) }] });
  };
  for (const [by, code] of [[STRANGER, "person"], [FRIEND, undefined]] as const) {
    // The owner's chat itself and the thread of its schedule's run, which is nobody's conversation.
    for (const asker of ["thr_owner", "thr_run"]) {
      const w = world(); answered(w, asker, by);
      w.turn("thr_group", { senderThreadId: asker });
      assert.equal(await w.refusal(), code, `${asker}, ${by}`);
    }
    const w = world(); w.parents.set("thr_part", "thr_owner"); answered(w, "thr_owner", by);
    w.turn("thr_part", { senderThreadId: "thr_owner" });
    w.turn("thr_group", { senderThreadId: "thr_part" });
    assert.equal(await w.refusal(), code, "through a subthread of the owner's chat");
  }
  // The owner's next turn is his own again, and so is a turn whose log BB does not tell.
  const w = world(), first = answered(w, "thr_owner", STRANGER); w.end("thr_owner", first.turn);
  w.message("thr_owner", OWNER, OWNER); w.turn("thr_group", { senderThreadId: "thr_owner" });
  assert.equal(await w.refusal(), undefined);
  const silent = world(); silent.turn("thr_group", { senderThreadId: "thr_owner" });
  assert.equal(await silent.refusal(), undefined);
  // The same text without the bridge's own mark is nobody's answer.
  const fake = world(); recordAnswer(fake.store, "thr_owner", STRANGER, "a1b2c3d4", MARK);
  fake.turn("thr_owner", { originPluginId: "telegram-projects", initiator: "user", input: [{ type: "text", text: answerMarkerText(MARK) }] });
  fake.turn("thr_group", { senderThreadId: "thr_owner" });
  assert.equal(await fake.refusal(), undefined);
});

test("a deleted thread that once wrote to the owner's chat does not take his work away; a failure to look does", async () => {
  for (const [error, ok] of [[Object.assign(Error("Thread not found"), { code: "thread_not_found", status: 404 }), true], [Error("timeout"), false]] as const) {
    const w = world(), get = w.threads.get;
    w.threads.get = async (q: { threadId: string }) => { if (q.threadId === "thr_old") throw error; return get(q); };
    w.turn("thr_owner", { senderThreadId: "thr_old" }); w.turn("thr_group", { senderThreadId: "thr_owner" });
    if (ok) assert.equal(await w.refusal(), undefined); else await assert.rejects(w.refusal(), /timeout/);
  }
});

test("С185: an answer from another group counts by its authors, for their access only", async () => {
  const MARK = "0f0e0d0c-1111-4222-8333-444455556666", THERE = -902;
  const request = { originPluginId: "telegram-projects", initiator: "user", input: [{ type: "text", text: "Ответ из группы" },
    { type: "text", visibility: "agent-only", text: answerMarkerText(MARK) }] };
  const answered = (w: ReturnType<typeof world>, authors?: number[], thread = "thr_group") => {
    recordAnswer(w.store, thread, THERE, "a1b2c3d4", MARK, authors); return w.turn(thread, request); };
  for (const [authors, code] of [[[COLLEAGUE], undefined], [[FRIEND], undefined], [[OWNER], undefined], [[STRANGER], "person"], [[COLLEAGUE, STRANGER], "person"], [undefined, "unknown"], [[], "unknown"]] as const) {
    const w = world("internal"); answered(w, authors && [...authors]);
    assert.equal(await w.refusal(), code, String(authors));
    assert.equal(peopleOfRequest(w.store, "thr_group", request as any), "bridge", "nobody's word for everything else");
    assert.equal((await turnReaders(w.deps, "thr_group")).people, undefined, "nothing is shown as theirs");
  }
  for (const by of [OWNER, FRIEND, COLLEAGUE]) {
    const w = world("internal"), { turn } = answered(w, [by]), asked = await turnAskers(w.deps, "thr_group");
    assert.deepEqual([[...asked.people], [...asked.authors!], asked.unknown.length], [[], [by], 1], "kept apart from those who asked");
    assert.equal(await askedBy(w.deps, "thr_group", turn), null, "an assignment gets no name from it");
    w.parents.set("thr_read", "thr_group");
    assert.deepEqual(await readerStart({ ...w.deps, everywhere: true }, "thr_read", "thr_group"), { ok: false, reason: "asker_unknown" });
    const o = world("internal"); answered(o, [by], "thr_owner");
    const known = { id: "auto_b", projectId: "proj_a", name: "Сводка", execution: { mode: "script" } };
    const sdk = { plugins: { callRpc: async () => known } } as any;
    assert.equal((await allowSchedule(["allow-schedule", "--automation", "auto_b", "--project", "proj_a"], { ...o.deps, sdk }, "thr_owner")).exitCode, 1, "no consent of the owner's");
  }
  // Outside «Только свои» a colleague is an outsider, as when it writes there itself.
  const outside = world("insiders"); answered(outside, [COLLEAGUE]); assert.equal(await outside.refusal(), "person");
  // Its work in a subthread, and in a repeat after a break.
  const w = world("internal"), first = answered(w, [COLLEAGUE]);
  w.parents.set("thr_part", "thr_group"); w.turn("thr_part", { senderThreadId: "thr_group" });
  assert.equal((await toolsRefusal(w.deps, "thr_part", CHAT))?.code, undefined);
  w.end("thr_group", first.turn);
  assert.ok(await noteRepeat(w.deps, "thr_group", first.ids[0]));
  assert.equal(peopleOfRepeat(w.store, "thr_group", first.ids[0]), "unknown", "for everything else the repeat is nobody's word");
  w.turn("thr_group", { originPluginId: "provider-retry", retryOfRequestId: first.ids[0] });
  assert.equal(await w.refusal(), undefined, "the repeat is read by the same answer");
  // The owner's thread asked a group: whoever answered there is in the work it passes on.
  for (const [by, code] of [[STRANGER, "person"], [FRIEND, undefined]] as const) {
    const o = world("internal"); answered(o, [by], "thr_owner"); o.turn("thr_group", { senderThreadId: "thr_owner" });
    assert.equal(await o.refusal(), code);
  }
});

test("С185: whose words an answer carries is told by the turn that passes it on; another's words have no author", async () => {
  const told = async (begin: (w: ReturnType<typeof world>) => unknown) => { const w = world("internal"); begin(w); return answerAuthors(w.deps, "thr_group"); };
  assert.deepEqual(await told(w => w.message("thr_group", COLLEAGUE)), [COLLEAGUE]);
  assert.deepEqual(await told(w => w.message("thr_group", STRANGER)), [STRANGER], "a stranger is told, not hidden");
  assert.deepEqual((await told(w => w.store.put(`group:turn-participants:thr_group:${w.message("thr_group", COLLEAGUE)}`, [STRANGER])))?.sort(), [STRANGER, COLLEAGUE].sort());
  assert.equal(await told(w => w.message("thr_group", undefined)), undefined, "the author is not recorded");
  assert.equal(await told(() => {}), undefined, "no turn");
  assert.equal(await told(w => { w.store.put(scheduleRequesterKey(BOT, "thr_group", "auto_1"), FRIEND); w.turn("thr_group", schedule("auto_1")); }), undefined, "a schedule looks at what somebody wrote");
  assert.equal(await told(w => w.turn("thr_group", { originPluginId: "personal-assistant", input: [{ type: "text", text: "[подписка w-ab12 · по просьбе 8] Ответили в переписке." }] })), undefined, "an awaited answer names who waited");
  assert.equal(await told(w => new ReplyRoutes(w.store).markForwardedTurn("thr_group", w.message("thr_group", FRIEND))), undefined, "a forwarded text");
  assert.equal(await told(w => { w.message("thr_owner", OWNER, OWNER); w.turn("thr_group", { senderThreadId: "thr_owner" }); }), undefined, "handed over from the owner's thread");
});
