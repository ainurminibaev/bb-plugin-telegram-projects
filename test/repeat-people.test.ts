import test from "node:test";
import assert from "node:assert/strict";
import {noteRepeat, toolsRefusal, turnAskers} from "../turn-askers";
import {authorOfTurn, sendParticipants, starterOfTurn, turnAuthorKey, turnMixedKey, turnParticipantsKey, turnPeople} from "../delete-command";
import {scheduleRequesterKey} from "../send-command";
import {ReplyRoutes} from "../reply-routing";
import {holdRepeat} from "../repeat-people";
import {eventTurn} from "../stalled-schedule";
import {answerMarkerText, recordAnswer} from "../owner-ask";
import type {Store} from "../model";

const BOT = 5, OWNER = 7, FRIEND = 8, STRANGER = 9, COLLEAGUE = 10, SECOND = 11, CHAT = -901, T = "thr_group";
const schedule = (id: string) => ({originPluginId: "automations", input: [{type: "text", text: `[bb automation:${id}] Сводка`}], automationId: id});

/** BB's log and the bridge's records in memory; the routes are written by the bridge's own code. */
function world() {
  const rows = new Map<string, any>(), log: any[] = [], parents = new Map<string, string>();
  const store = {get: (k: string) => rows.get(k), put: (k: string, v: unknown) => { rows.set(k, structuredClone(v)); }, del: (k: string) => { rows.delete(k); },
    list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value})), atomic: (f: () => unknown) => f()} as unknown as Store;
  store.put("group:thread:" + T, `group:policy:${CHAT}:0`);
  store.put(`group:policy:${CHAT}:0`, {threadId: T, chatId: CHAT, topicId: 0, botId: BOT, ownerId: OWNER});
  store.put("chat:binding:0", {threadId: "thr_owner"});
  store.put(`rights:${BOT}:group:${CHAT}`, {version: 8, who: "all", workingTools: true, data: "internal"});
  store.put(`rights:${BOT}:access`, [{id: FRIEND, name: "Свой"}, {id: SECOND, name: "Второй"}]);
  store.put("rights:agent-bots", [COLLEAGUE]);
  const routes = new ReplyRoutes(store);
  let seq = 0, at = 1000, n = 0, update = 7000, broken = false, reads = 0;
  const turnOf = new Map<string, string>(), asked = new Map<string, any[]>();
  const add = (thread: string, type: string, turnId: string | undefined, data: object = {}) =>
    log.push({threadId: thread, seq: ++seq, type, createdAt: ++at, data, scope: turnId ? {kind: "turn", turnId} : {kind: "thread"}});
  const request = (thread: string, data: object) => {
    const one = {requestId: "req_" + ++n, initiator: "user", target: {kind: "new-turn"}, ...data} as any;
    add(thread, "client/turn/requested", undefined, one); routes.requested(thread, one); return one;
  };
  const accept = (thread: string, one: any, turn = turnOf.get(thread)) => {
    if (!turn) { turn = "turn_" + ++n; turnOf.set(thread, turn); add(thread, "turn/started", turn); }
    add(thread, "turn/input/accepted", turn, {clientRequestId: one.requestId}); routes.accept(thread, turn, one.requestId);
    asked.set(turn, [...asked.get(turn) ?? [], one]);
    return one.requestId as string;
  };
  const words = (by: number, thread = T) => {
    const id = ++update;
    store.put(turnAuthorKey(thread, id), by);
    return {originPluginId: "telegram-projects", input: [routes.ingress(thread, {kind: "telegram", chatId: thread === T ? CHAT : OWNER, topicId: 0, updateId: id, messageId: id, senderId: by} as any)]};
  };
  const deps = {store, bot: BOT, owner: OWNER, threads: {
    get: async ({threadId}: any) => ({id: threadId, parentThreadId: parents.get(threadId) ?? null, createdAt: 1}),
    events: {list: async ({threadId, order = "asc", limit = "100", types, afterSeq, beforeSeq}: any) => {
      reads++;
      if (broken) throw Error("bb_unavailable");
      const found = log.filter(e => e.threadId === threadId && (!types || types.includes(e.type)) && (afterSeq === undefined || e.seq > Number(afterSeq)) &&
        (beforeSeq === undefined || e.seq < Number(beforeSeq)));
      if (order === "desc") found.reverse();
      return found.slice(0, Number(limit));
    }}} as any};
  const w = {store, routes, deps, parents, request, accept, words, log,
    say: (by: number, thread = T) => accept(thread, request(thread, words(by, thread))),
    /** As the bridge does it when a message goes into a running turn. */
    join(by: number, thread = T) {
      const turn = turnOf.get(thread)!, trust = (id: number) => id === OWNER ? 2 : [FRIEND, SECOND].includes(id) ? 1 : 0;
      if (by !== OWNER) {
        store.put(turnParticipantsKey(thread, turn), [...new Set([...store.get<number[]>(turnParticipantsKey(thread, turn)) ?? [], by])]);
        const before = store.get<number>(turnMixedKey(thread, turn));
        if (before === undefined || trust(by) < trust(before)) store.put(turnMixedKey(thread, turn), by);
      }
      return w.say(by, thread);
    },
    end(status = "failed", thread = T) { add(thread, "turn/completed", turnOf.get(thread), {status}); turnOf.delete(thread); },
    note: (original: string, thread = T) => noteRepeat(deps, thread, original),
    /** BB sends the request again: the hook first, then the turn. */
    async repeat(original: string, thread = T) {
      await w.note(original, thread);
      const first = log.find(e => e.data.requestId === original)?.data;
      return accept(thread, request(thread, {originPluginId: first?.originPluginId, input: first?.input, retryOfRequestId: original}));
    },
    reads: () => reads,
    /** The agent goes on by itself, after its own background command. */
    goOn(thread = T) { const turn = "turn_" + ++n; turnOf.set(thread, turn); add(thread, "turn/started", turn); },
    fail(on: boolean) { broken = on; },
    async rights(thread = T) {
      const turn = turnOf.get(thread)!, sorted = (ids?: Iterable<number>) => ids && [...new Set(ids)].sort((a, b) => a - b);
      return {tools: (await toolsRefusal(deps, thread, CHAT))?.code, author: authorOfTurn(store, thread, turn, deps),
        send: sorted(sendParticipants(store, thread, turn)), people: sorted(turnPeople(store, thread, turn, asked.get(turn)))};
    }};
  return w;
}
const closed = {tools: "person", author: STRANGER};
const has = (got: any, want: object) => assert.deepEqual(Object.fromEntries(Object.keys(want).map(k => [k, got[k]])), want);

test("a stranger who joined the failed turn stays in its repeat, and in the repeat of the repeat", async () => {
  const w = world(), first = w.say(FRIEND); w.join(STRANGER); w.end();
  for (let i = 0; i < 3; i++) {
    await w.repeat(first);
    has(await w.rights(), {...closed, send: [FRIEND, STRANGER], people: [FRIEND, STRANGER]}); w.end();
  }
});

test("a stranger's failed turn before the failed turn of a person with access is in the repeat too", async () => {
  const w = world(); w.say(STRANGER); w.end(); const mine = w.say(FRIEND); w.end();
  await w.repeat(mine); has(await w.rights(), {...closed, send: [FRIEND, STRANGER]});
});

test("a stranger who came to the first repeat closes the second one, also when that one was put off meanwhile", async () => {
  const w = world(), first = w.say(FRIEND); w.end();
  await w.repeat(first); has(await w.rights(), {tools: undefined, author: FRIEND}); w.join(STRANGER); w.end();
  await w.repeat(first); has(await w.rights(), closed);
  const late = world(), one = late.say(FRIEND); late.end();
  await late.note(one); late.say(STRANGER); late.end();   // the dispatch was held, somebody else's turn failed before the next one
  await late.repeat(one); has(await late.rights(), closed);
});

test("the repeat of one person's turn works as before", async () => {
  for (const by of [OWNER, FRIEND]) {
    const w = world(), first = w.say(by); w.end();
    await w.repeat(first); has(await w.rights(), {tools: undefined, author: by, send: [by], people: [by]}); w.end();
    await w.repeat(first); has(await w.rights(), {tools: undefined, author: by, send: [by], people: [by]});
    assert.equal(w.store.get(turnMixedKey(T, "turn_4")), undefined);
  }
  const w = world(), first = w.say(FRIEND); w.join(SECOND); w.end(); await w.repeat(first);
  has(await w.rights(), {tools: undefined, author: SECOND, send: [FRIEND, SECOND]});
  const both = world(), own = both.say(OWNER); both.join(COLLEAGUE); both.end(); await both.repeat(own);
  has(await both.rights(), {tools: undefined, author: COLLEAGUE, send: [OWNER, COLLEAGUE]});
});

test("a turn that ended well ends the row; the one a person stopped does not", async () => {
  const done = world(); done.say(STRANGER); done.end("completed"); const a = done.say(FRIEND); done.end();
  await done.repeat(a); has(await done.rights(), {tools: undefined, author: FRIEND, send: [FRIEND]});
  const stopped = world(); stopped.say(STRANGER); stopped.end(); stopped.say(FRIEND); stopped.end("interrupted"); const b = stopped.say(FRIEND); stopped.end();
  await stopped.repeat(b); has(await stopped.rights(), closed);
  const between = world(), c = between.say(FRIEND); between.join(STRANGER); between.end(); between.say(FRIEND); between.end("completed");
  await between.repeat(c); has(await between.rights(), closed);
});

test("a request no turn has taken: its author and the turns cut off before it", async () => {
  const w = world(), refused = w.request(T, w.words(FRIEND)).requestId;
  await w.repeat(refused); has(await w.rights(), {tools: undefined, author: FRIEND, send: [FRIEND]});
  const v = world(); v.say(STRANGER); v.end(); const second = v.request(T, v.words(FRIEND)).requestId;
  await v.repeat(second); has(await v.rights(), closed);
});

test("another failed repeat inside the row brings those it was for", async () => {
  const w = world(), theirs = w.say(STRANGER); w.end(); w.say(FRIEND); w.end("completed");
  await w.repeat(theirs); w.end(); const mine = w.say(FRIEND); w.end();
  await w.repeat(mine); has(await w.rights(), closed);
});

test("a repeat that joins a running turn lowers it", async () => {
  const w = world(), theirs = w.say(STRANGER); w.end(); w.say(FRIEND);
  await w.repeat(theirs);
  // Two tasks in one turn: it has no single author, and the tools are closed by the stranger.
  has(await w.rights(), {tools: "person", author: undefined, send: [], people: [FRIEND, STRANGER]});
});

test("inside the row: a button's answer, a schedule, another thread, a subscription are read as in any turn", async () => {
  const answer = (w: ReturnType<typeof world>, by: number) => {
    const id = "00000000-0000-4000-8000-" + String(by).padStart(12, "0");
    recordAnswer(w.store, T, by, "a1b2c3d4", id);
    return {originPluginId: "telegram-projects", input: [{type: "text", visibility: "agent-only", text: answerMarkerText(id)}]};
  };
  const cases: [string, (w: ReturnType<typeof world>) => object, string | undefined][] = [
    ["a button of a person with access", w => answer(w, SECOND), undefined],
    ["a button of a stranger", w => answer(w, STRANGER), "person"],
    ["schedule of a person with access", w => { w.store.put(scheduleRequesterKey(BOT, T, "auto_a"), FRIEND); return schedule("auto_a"); }, undefined],
    ["schedule of a stranger", w => { w.store.put(scheduleRequesterKey(BOT, T, "auto_b"), STRANGER); return schedule("auto_b"); }, "schedule"],
    ["schedule nobody is known to have set", () => schedule("auto_c"), "schedule"],
    ["the owner's own thread", () => ({initiator: "agent", senderThreadId: "thr_owner"}), undefined],
    ["awaited answer for a stranger", () => ({originPluginId: "personal-assistant", input: [{type: "text", text: `[подписка w-1 · по просьбе ${STRANGER}] пришло`}]}), "person"],
    ["a service note", () => ({originPluginId: "telegram-projects", input: [{type: "text", text: "[Мост Telegram] Файл не приложен."}]}), undefined],
  ];
  for (const [name, make, code] of cases) {
    const w = world();
    if (name.startsWith("the owner's")) w.accept("thr_owner", w.request("thr_owner", {senderUserId: "u1"}));
    w.accept(T, w.request(T, make(w))); w.end(); const mine = w.say(FRIEND); w.end(); await w.repeat(mine);
    assert.equal((await w.rights()).tools, code, name);
  }
});

test("the repeat of a schedule keeps the rights of the one who set it, and a stranger in its turn is seen", async () => {
  const w = world(); w.store.put(scheduleRequesterKey(BOT, T, "auto_a"), OWNER);
  const run = w.accept(T, w.request(T, schedule("auto_a"))); w.end(); await w.repeat(run);
  has(await w.rights(), {tools: undefined, author: undefined, send: [], people: []}); w.join(STRANGER); w.end();
  await w.repeat(run); has(await w.rights(), {tools: "person", people: [STRANGER]});
  const lost = world(); lost.store.put(scheduleRequesterKey(BOT, T, "auto_a"), FRIEND);
  const theirs = lost.accept(T, lost.request(T, schedule("auto_a"))); has(await lost.rights(), {tools: undefined}); lost.end();
  lost.store.put(`rights:${BOT}:access`, []);
  await lost.repeat(theirs); has(await lost.rights(), {tools: "schedule"});
});

test("what cannot be told in full is nobody's word", async () => {
  const nobody = {tools: "unknown", author: undefined, send: [], people: undefined};
  const gone = world(); await gone.repeat("req_gone"); has(await gone.rights(), nobody);
  // BB did not answer before the repeat went out: the bridge's own checks stay closed for this turn.
  const w = world(), first = w.say(FRIEND); w.end(); w.fail(true); await w.repeat(first); w.fail(false);
  has(await w.rights(), {author: undefined, send: [], people: undefined}); w.end();
  await w.repeat(first); has(await w.rights(), {tools: undefined, author: FRIEND, send: [FRIEND]});
  // A repeat sent before this version, or with no word from the hook.
  const old = world(), one = old.say(FRIEND); old.end(); old.accept(T, old.request(T, {originPluginId: "telegram-projects", retryOfRequestId: one}));
  has(await old.rights(), {author: undefined, send: [], people: undefined});
});

test("a repeat pressed in BB's own window goes past the hook: the working tools read the row themselves", async () => {
  const pressed = async (by: number, joined?: number) => {
    const w = world(), first = w.say(by); if (joined) w.join(joined); w.end();
    w.accept(T, w.request(T, {originPluginId: "telegram-projects", retryOfRequestId: first})); return (await w.rights()).tools;
  };
  assert.deepEqual([await pressed(OWNER), await pressed(FRIEND), await pressed(STRANGER), await pressed(FRIEND, STRANGER)], [undefined, undefined, "person", "person"]);
});

test("a repeat in which nobody wrote and nobody is named is recorded as unknown, not as empty", async () => {
  const w = world(), note = w.accept(T, w.request(T, {originPluginId: "telegram-projects", input: [{type: "text", text: "[Мост Telegram] Файл не приложен."}]})); w.end();
  await w.repeat(note); has(await w.rights(), {tools: "unknown", people: undefined});
  // The installation's own store knows only that this thread is another channel's.
  const other = world(); other.store.put("channel:thread:thr_elsewhere", "training");
  const one = other.accept("thr_elsewhere", other.request("thr_elsewhere", {originPluginId: "telegram-projects"})); other.end("failed", "thr_elsewhere"); await other.note(one, "thr_elsewhere");
  assert.deepEqual(other.store.list<any>("group:repeat-people:").map(r => [r.value.people, r.value.unknown]), [[[], true]]);
});

test("a forwarded text in the failed turn stays a forwarded text in the repeat", async () => {
  const w = world(), first = w.say(OWNER); w.routes.markForwardedTurn(T, w.log.at(-1).scope.turnId); w.end();
  await w.repeat(first); assert.equal(starterOfTurn(w.store, T, w.log.at(-1).scope.turnId), undefined);
});

test("the owner's private conversation: a forwarded text of the failed turn stays one in its repeat", async () => {
  const last = (w: ReturnType<typeof world>) => starterOfTurn(w.store, "thr_owner", w.log.at(-1).scope.turnId, OWNER);
  const w = world(), first = w.say(OWNER, "thr_owner"); w.routes.markForwardedTurn("thr_owner", w.log.at(-1).scope.turnId); w.end("failed", "thr_owner");
  await w.repeat(first, "thr_owner"); assert.equal(last(w), undefined);
  // Not read before the repeat went out: his word is not taken for granted; the next repeat is read and is his.
  const v = world(), one = v.say(OWNER, "thr_owner"); v.end("failed", "thr_owner"); v.fail(true); await v.repeat(one, "thr_owner"); v.fail(false);
  assert.equal(last(v), undefined);
  const u = world(), two = u.say(OWNER, "thr_owner"); u.end("failed", "thr_owner"); u.fail(true); assert.equal(await u.note(two, "thr_owner"), false); u.fail(false);
  await u.repeat(two, "thr_owner"); assert.equal(last(u), OWNER);
});

test("a person with access who joins a stranger's turn adds no rights to it, nor to its repeat", async () => {
  for (const by of [FRIEND, OWNER]) {
    // A message that joins with its own answer label: the turn keeps its one task and its author.
    const one = world(); one.say(STRANGER); one.store.put(turnMixedKey(T, one.log.at(-1).scope.turnId), by); has(await one.rights(), closed);
    const w = world(), first = w.say(STRANGER); w.join(by); w.end();
    await w.repeat(first); has(await w.rights(), closed);
  }
});

test("hours of failed attempts leave the repeat its people, and they are read once", async () => {
  const w = world(), first = w.say(FRIEND); w.end();
  for (let i = 0; i < 60; i++) { await w.repeat(first); w.end(); }
  const before = w.reads(); await w.note(first); const hook = w.reads() - before;
  await w.repeat(first); const rights = w.reads();
  has(await w.rights(), {tools: undefined, author: FRIEND, send: [FRIEND]});
  assert.ok(hook <= 5 && w.reads() - rights <= 9, `${hook} reads in the hook, ${w.reads() - rights} in the check`);
  const many = world(); many.say(STRANGER); many.end(); for (let i = 0; i < 40; i++) { many.say(FRIEND); many.end(); }
  const last = many.say(FRIEND); many.end(); await many.repeat(last); has(await many.rights(), closed);
});

test("long work that goes on by itself keeps the people who asked for it", async () => {
  const w = world(); w.say(FRIEND); for (let i = 0; i < 60; i++) { w.end("completed"); w.goOn(); }
  const before = w.reads(); assert.deepEqual([...(await turnAskers(w.deps, T)).people], [FRIEND]);
  assert.ok(w.reads() - before <= 9, String(w.reads() - before));
  const turn = await eventTurn(w.deps, T); assert.equal(turn?.people, true);
  const v = world(); v.accept(T, v.request(T, {originPluginId: "personal-assistant", input: [{type: "text", text: "[сбой расписания auto_a] Программа не сработала."}]}));
  for (let i = 0; i < 40; i++) { v.end("completed"); v.goOn(); }
  assert.deepEqual([...(await eventTurn(v.deps, T))!.marks], ["auto_a"]);
});

test("BB does not answer: the repeat waits a minute, five times at most", () => {
  const {store} = world(), hold = (read: boolean, minute: number) => holdRepeat(store, T, "r", read, minute * 60_000);
  assert.deepEqual([1, 1.5, 2, 3, 4, 5].map(m => hold(false, m)), [true, true, true, true, true, true]);
  assert.equal(hold(false, 6), false);
  assert.equal(hold(false, 7), true); assert.equal(hold(true, 8), false);
  assert.equal(store.list("group:repeat-held:").length, 0);
});

test("a subthread's repeat asks for whoever its parent worked for; the owner's private conversation is as before", async () => {
  const w = world(); w.parents.set("sub", T); w.say(STRANGER);
  const task = w.accept("sub", w.request("sub", {initiator: "agent", senderThreadId: T})); w.end("failed", "sub"); await w.repeat(task, "sub");
  assert.deepEqual([...(await turnAskers(w.deps, "sub")).people], [STRANGER]);
  const own = world(), first = own.say(OWNER, "thr_owner"); own.end("failed", "thr_owner"); await own.repeat(first, "thr_owner");
  assert.equal(starterOfTurn(own.store, "thr_owner", own.log.at(-1).scope.turnId, OWNER), OWNER);
  assert.deepEqual([...(await turnAskers(own.deps, "thr_owner")).people], [OWNER]);
});
