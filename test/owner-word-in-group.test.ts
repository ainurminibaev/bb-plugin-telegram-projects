import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { processGroupInputs } from "../group-worker.ts";
import { acceptGroupUpdate } from "../ingress.ts";
import { activeTurn, requestsOfTurn } from "../schedule-requester.ts";
import { ownerAmongColleagues } from "../turn-askers.ts";
import { scheduleRequesterKey } from "../send-command.ts";

// The owner tells the agent in a group to write to several people, and a colleague agent's lines join that turn: the sending
// stays the owner's. Run on the real plugin, by its command.
const BOT = 201, OWNER = 101, COLLEAGUE = 202, ANNA = 102, BORIS = 103, VERA = 104, NEW = 105, STRANGER = 106, OTHER_BOT = 203;
const GROUP = -901, WORK = -902, FOREIGN = -903, INSIDERS = -904, CHAT = -905, thread = "thr_group", projectId = "proj_demo", T = "turn_now";

/** One request of the turn: a person's message (or press, or forward), another thread's words, a schedule's run, a subthread's result. */
type Part = { by: number; click?: true; forwarded?: true; answer?: true; done?: true } | { thread: string } | { schedule: true } | { child: string }
  /** A service record that is nobody's words: the platform's line about a case, the bridge's own note about promises. */
  | { note: "case" | "promise" };
type Turn = { parts: Part[]; data?: string; tools?: boolean };

async function world(run: (w: any) => Promise<void>) {
  const people: Record<string, number> = { thr_anna: ANNA, thr_boris: BORIS, thr_vera: VERA }, logs: Record<string, any[]> = {}, schedule = { createdAt: 0, createdByThreadId: thread };
  const { bb, harness } = createFakePluginHost({ pluginId: "telegram-projects", settings: { enabled: false, botToken: "201:fixture" },
    sdk: { threads: { get: async ({ threadId }: any) => ({ id: threadId, projectId, title: "Demo", parentThreadId: threadId === "thr_sub" ? thread : null }), send: async () => ({}),
      events: { list: async ({ threadId, types, order, limit, afterSeq, beforeSeq }: any) => (logs[threadId] ?? [])
        .filter((e: any) => types.includes(e.type) && (afterSeq === undefined || e.seq > Number(afterSeq)) && (beforeSeq === undefined || e.seq < Number(beforeSeq)))
        .sort((a, b) => order === "asc" ? a.seq - b.seq : b.seq - a.seq).slice(0, Number(limit)) } },
    plugins: { callRpc: async () => ({ id: "auto_demo", projectId, ...schedule, execution: { mode: "agent", targetThreadId: thread } }) } } } as any);
  const prior = globalThis.fetch, sent: number[] = [];
  let numbered = 0, update = 10;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/sendMessage")) sent.push(body.chat_id);
    if (String(url).endsWith("/getChatMember")) return Response.json({ ok: true, result: { status: "member" } });
    return Response.json({ ok: true, result: { chat: { id: body.chat_id, type: body.chat_id > 0 ? "private" : "supergroup" }, from: { id: BOT, is_bot: true },
      date: Math.floor(Date.now() / 1000), message_id: 40 + ++numbered, text: body.text } });
  };
  try {
    await plugin(bb);
    const db = bb.storage.database(), write = db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
    const put = (key: string, value: unknown) => write.run(key, JSON.stringify(value));
    const rows = (like: string) => (db.prepare("SELECT value FROM state WHERE key LIKE ?").all(like) as { value: string }[]).map(r => JSON.parse(r.value));
    /** The turn as BB logs it and as the bridge records its messages: the first part begins it, the others join while it runs. */
    const turn = ({ parts, data, tools }: Turn, id = thread, chat = GROUP) => {
      sent.length = 0;
      put(`rights:${BOT}:group:${GROUP}`, { version: 1, who: "all", workingTools: tools ?? true, data: data ?? "internal" });
      db.prepare("DELETE FROM state WHERE key LIKE 'group:turn-participants:%' OR key LIKE 'group:turn-mixed:%' OR key LIKE 'reply:turn:%' OR key LIKE 'group:in:%'").run();
      const now = Date.now(), log: any[] = logs[id] = [];
      let seq = 0;
      parts.forEach((part, i) => {
        const requestId = `req_${id}_${++update}`, at = now - 9000 + i * 10;
        const data: any = { requestId, initiator: "user", originPluginId: "telegram-projects", input: [{ type: "text", text: "Слова" }] };
        if ("by" in part) {
          const n = part.answer ? -update : update;
          put(`reply:request:${JSON.stringify([id, requestId])}`, { kind: "telegram", chatId: chat, topicId: 0, updateId: n, messageId: update, ...(part.forwarded && { forwardedOnly: true }) });
          put(`group:turn-author:${id}:${n}`, part.by);
          // Answered while the turn still goes on: only the receipt is left of it.
          if (part.done) put(`group:receipt:${BOT}:${n}`, { state: "done", chatId: chat, topicId: 0, messageId: update, senderId: part.by, threadId: id, ...(part.click && { click: true }) });
          else put(`group:in:${BOT}:${n}`, { state: "submitted", route: { senderId: part.by, messageId: update, updateId: n, chatId: chat, threadId: "thr_job", ...(part.click && { click: true }) } });
          if (part.answer) put(`ask:answer:${id}:update:${n}`, { by: part.by, ask: "a1b2c3d4", at: now });
          if (i === 0) put(`reply:turn:${JSON.stringify([id, T])}`, { requestIds: [requestId] });
          else if (part.by !== OWNER) {
            // As group-worker does for a message that joins: the least trusted stays in the mark.
            const joined = rows(`group:turn-participants:${id}:%`)[0] ?? [], mixed = rows(`group:turn-mixed:${id}:%`)[0];
            const trust = (one: number) => [ANNA, BORIS, VERA].includes(one) ? 1 : 0;
            put(`group:turn-participants:${id}:${T}`, [...joined, part.by]);
            if (mixed === undefined || trust(part.by) < trust(mixed)) put(`group:turn-mixed:${id}:${T}`, part.by);
          }
        } else {
          delete data.originPluginId; data.initiator = "agent";
          if ("note" in part) {
            data.initiator = "user"; data.originPluginId = part.note === "case" ? "personal-assistant" : "telegram-projects";
            data.input = part.note === "case" ? [{ type: "text", text: "Расписание «Сверка» привязано к делу" }]
              : [{ type: "text", visibility: "agent-only", text: "[bb-telegram-promise-note]\nОбещания этого хода" }];
            if (part.note === "case") put(`reply:request:${JSON.stringify([id, requestId])}`, { kind: "bb" });
          }
          if ("thread" in part) data.senderThreadId = part.thread;
          if ("schedule" in part) { data.originPluginId = "automations"; data.input = [{ type: "text", text: "[bb automation due:auto_demo]\n\nСпроси" }]; }
          if ("child" in part) Object.assign(data, { initiator: "system", systemMessageKind: "child-completed",
            systemMessageSubject: { kind: "thread", threadId: part.child, outcomes: [{ threadId: part.child, status: "completed" }] } });
        }
        log.push({ seq: ++seq, type: "client/turn/requested", scope: { kind: "thread" }, createdAt: at, data });
        if (i === 0) log.push({ seq: ++seq, type: "turn/started", scope: { kind: "turn", turnId: T }, createdAt: at + 1, data: {} });
        log.push({ seq: ++seq, type: "turn/input/accepted", scope: { kind: "turn", turnId: T }, createdAt: at + 2, data: { clientRequestId: requestId } });
      });
    };
    put("bot:id", BOT); put("owner:id", OWNER); put("rights:agent-bots", [COLLEAGUE]);
    put(`rights:${BOT}:access`, [[ANNA, "Анна"], [BORIS, "Борис"], [VERA, "Вера"], [NEW, "Нина"]].map(([id, name]) => ({ id, name })));
    for (const id of [ANNA, BORIS, VERA]) put(`employee:private:access:${BOT}:${OWNER}:${id}`, { state: "approved" });
    for (const [id, person] of Object.entries(people)) {
      put(`group:thread:${id}`, `group:policy:${person}:0`);
      put(`group:policy:${person}:0`, { chatId: person, topicId: 0, threadId: id, botId: BOT, privateChat: true });
    }
    put("chat:binding:0", { topicId: 0, threadId: "thr_owner", projectId, revision: "r0" });
    put("group:thread:thr_work", `group:policy:${WORK}:0`);
    put(`group:policy:${WORK}:0`, { chatId: WORK, topicId: 0, threadId: "thr_work", botId: BOT });
    put(`group:thread:${thread}`, `group:policy:${GROUP}:0`);
    put(`group:policy:${GROUP}:0`, { chatId: GROUP, topicId: 0, threadId: thread, botId: BOT });
    for (const [chat, title, data] of [[GROUP, "Координация", "internal"], [WORK, "Рабочая", "internal"], [INSIDERS, "С подрядчиком", "insiders"], [CHAT, "Клиент", "chat"]] as const) {
      put(`visibility:${BOT}:group:${chat}`, { chat, title });
      put(`rights:${BOT}:group:${chat}`, { version: 1, who: "all", workingTools: data !== "chat", data });
    }
    const send = (id: string, ...args: string[]) => harness.behavior.runCli(["send", ...args], { threadId: id, projectId } as any);
    /** Binds the schedule, made in this turn unless said otherwise; nothing of an earlier binding is left. */
    const bind = async (made: "now" | "before" | "elsewhere", ...args: string[]) => {
      db.prepare("DELETE FROM state WHERE key LIKE '%auto_demo%'").run();
      Object.assign(schedule, { createdAt: Date.now() - (made === "before" ? 3600_000 : 0), createdByThreadId: made === "elsewhere" ? "thr_work" : thread });
      return harness.behavior.runCli(["bind-schedule", "--automation", "auto_demo", ...args], { threadId: thread, projectId } as any);
    };
    const bound = () => (db.prepare("SELECT value FROM state WHERE key=?").get(scheduleRequesterKey(BOT, thread, "auto_demo")) as { value: string } | undefined)?.value;
    await run({ turn, send, bind, bound, sent, rows, db });
  } finally { globalThis.fetch = prior; await harness.lifecycle.dispose(); }
}
const own = { by: OWNER }, colleague = { by: COLLEAGUE }, stranger = { by: STRANGER };

test("the owner's word in a group sends the agent to people and to a working group, also beside a colleague agent; the answers come back", async () => {
  await world(async ({ turn, send, sent, rows, db }) => {
    // The question may name its request in this chat: the answer goes under it. A number that is not here is refused.
    db.prepare("INSERT INTO archive (bot,chat,topic,message,date,sender,sender_name,chat_type,chat_title,text,search) VALUES (?,?,0,7,1,?,'Хозяин','supergroup','Координация','Спроси всех','спроси всех')").run(BOT, GROUP, OWNER);
    turn({ parts: [own, colleague] });
    const named = await send(thread, "--person", String(ANNA), "--ask", "--request", "7", "--text", "Когда смета?");
    assert.equal(named.exitCode, 0, named.stderr);
    assert.equal(rows(`send:ask:${BOT}:%`)[0].replyTo, 7);
    assert.match((await send(thread, "--person", String(ANNA), "--ask", "--request", "8", "--text", "Когда?")).stderr!, /request_message_not_in_this_chat/);
    turn({ parts: [colleague] });
    assert.match((await send(thread, "--person", String(ANNA), "--ask", "--request", "7", "--text", "Когда?")).stderr!, /not_allowed/, "naming his message gives no right");
    for (const [name, parts] of Object.entries<Part[]>({ "the owner alone": [own], "the owner, then two lines of a colleague": [own, colleague, colleague],
      "a colleague began, the owner confirmed": [colleague, own],
      "the owner's message is answered already, the turn goes on": [{ by: OWNER, done: true }, colleague],
      "words of both, then two service records": [own, colleague, own, colleague, colleague, own, colleague, { note: "case" }, { note: "promise" }] })) {
      turn({ parts });
      const targets = JSON.parse((await send(thread, "--targets")).stdout!), alone = parts.length === 1;
      assert.deepEqual(targets.people.filter((p: any) => !p.note).map((p: any) => p.id), [ANNA, BORIS, VERA], name);
      assert.deepEqual(targets.groups.map((g: any) => g.chat).sort(), (alone ? [GROUP, WORK, INSIDERS, CHAT] : [GROUP, WORK]).sort(), name);
      for (const person of [ANNA, BORIS, VERA]) {
        const asked = await send(thread, "--person", String(person), "--ask", "--text", `Какой срок? ${name}`);
        assert.equal(asked.exitCode, 0, `${name}: ${asked.stderr}`);
      }
      const post = await send(thread, "--chat", String(WORK), "--text", `Нина, какой срок? ${name}`);
      assert.equal(post.exitCode, 0, `${name}: ${post.stderr}`);
      assert.deepEqual(sent, [ANNA, BORIS, VERA, WORK], name);
      assert.match((await send(thread, "--person", String(NEW), "--text", "Какой срок?")).stderr!, /person_has_not_started_the_bot/);
      assert.notEqual((await send(thread, "--person", String(STRANGER), "--text", "Какой срок?")).exitCode, 0, "no access");
      assert.notEqual((await send(thread, "--chat", String(FOREIGN), "--text", "Какой срок?")).exitCode, 0, "the bot is not there");
      assert.equal(sent.length, 4, "nothing more went out");
      // An external chat takes the owner's own turn, as before, and not one a colleague agent shares.
      for (const chat of [INSIDERS, CHAT]) assert.equal((await send(thread, "--chat", String(chat), "--text", `Итог ${name}`)).exitCode === 0, alone, `${name}: ${chat}`);
    }
    // Each answer is one turn of the conversation that asked.
    const asks = rows(`send:ask:${BOT}:%`).filter((a: any) => /two lines/.test(a.question));
    assert.equal(asks.length, 3);
    for (const [i, [id, person]] of ([["thr_anna", ANNA], ["thr_boris", BORIS], ["thr_vera", VERA]] as const).entries()) {
      turn({ parts: [{ by: person }] }, id, person);
      const back = await send(id, "--answer", asks.find((a: any) => a.target === person).id, "--text", `Ответ ${i}`);
      assert.equal(back.exitCode, 0, back.stderr);
      const came = rows(`group:in:${BOT}:-%`).filter((j: any) => j.route.text?.includes(`Ответ ${i}`));
      assert.deepEqual(came.map((j: any) => [j.route.threadId, j.route.chatId, j.route.senderId]), [[thread, GROUP, person]]);
    }
  });
});

test("anyone or anything else in the turn, another kind of group, a forward, a press or a schedule gives nothing", async () => {
  await world(async ({ turn, send, sent }) => {
    const refused: Record<string, Turn> = {
      "a colleague without the owner": { parts: [colleague] },
      "a stranger": { parts: [stranger] },
      "a stranger joined": { parts: [own, stranger] },
      "a colleague, then a stranger": { parts: [own, colleague, stranger] },
      "a stranger, then a colleague": { parts: [own, stranger, colleague] },
      "the owner joined a stranger's turn": { parts: [stranger, own] },
      "the owner and a stranger joined a colleague's turn": { parts: [colleague, own, stranger] },
      "a person with access and a colleague": { parts: [own, { by: ANNA }, colleague] },
      "another agent joined": { parts: [own, { by: OTHER_BOT }] },
      "another agent and a colleague": { parts: [own, colleague, { by: OTHER_BOT }] },
      "an external chat": { parts: [own, colleague], data: "insiders" },
      "a chat without tools": { parts: [own, colleague], data: "chat", tools: false },
      "tools switched off": { parts: [own, colleague], tools: false },
      "a forward by the owner": { parts: [{ by: OWNER, forwarded: true }, colleague] },
      "the owner only pressed a button": { parts: [colleague, { by: OWNER, click: true }] },
      "the owner only pressed a button, answered already": { parts: [colleague, { by: OWNER, click: true, done: true }] },
      "the owner only answered a question": { parts: [colleague, { by: OWNER, answer: true }] },
      "a colleague and words from a person's private chat": { parts: [own, colleague, { thread: "thr_anna" }] },
      "a colleague and words from another group, whose is not seen": { parts: [own, colleague, { thread: "thr_work" }] },
      "a colleague and a schedule nobody is recorded for": { parts: [own, colleague, { schedule: true }] },
      "a schedule nobody is recorded for": { parts: [{ schedule: true }] },
      "such a schedule, the owner and a colleague spoke in it": { parts: [{ schedule: true }, colleague, own] },
      "a colleague and a subthread that is not here": { parts: [own, colleague, { child: "thr_elsewhere" }] },
      "only the owner's other thread, beside a colleague": { parts: [colleague, { thread: "thr_owner" }] },
    };
    for (const [name, t] of Object.entries(refused)) {
      turn(t);
      const got = await Promise.all([["--person", String(BORIS), "--ask"], ["--chat", String(WORK)]].map(args => send(thread, ...args, "--text", "Какой срок?")));
      for (const one of got) assert.notEqual(one.exitCode, 0, name);
      assert.deepEqual(sent, [], name);
    }
    // With a person who has access it is as before: a group where both are, and nobody's private chat.
    turn({ parts: [own, { by: ANNA }] });
    assert.notEqual((await send(thread, "--person", String(BORIS), "--text", "Какой срок?")).exitCode, 0);
    assert.equal((await send(thread, "--chat", String(WORK), "--text", "Какой срок?")).exitCode, 0);
    // A subthread of the group has no message of its own: refused as before.
    turn({ parts: [own, colleague] }); turn({ parts: [{ thread }] }, "thr_sub");
    assert.notEqual((await send("thr_sub", "--person", String(BORIS), "--text", "Какой срок?")).exitCode, 0);
    assert.deepEqual(sent, []);
  });
});

test("a schedule the owner asks for in his turn reports into this group, also beside a colleague agent; nothing wider and nothing older", async () => {
  await world(async ({ turn, bind, bound }) => {
    for (const [name, parts] of Object.entries<Part[]>({ "the owner alone": [own], "a colleague joined": [own, colleague, colleague],
      "the owner's message is answered already": [{ by: OWNER, done: true }, colleague],
      "words of both, then two service records": [own, colleague, own, colleague, { note: "case" }, { note: "promise" }] })) {
      turn({ parts });
      const got = await bind("now", "--here");
      assert.equal(got.exitCode, 0, `${name}: ${got.stderr}`);
      assert.equal(bound(), String(OWNER), name);
      if (parts.length === 1) continue;
      for (const place of [["--chat", String(WORK)], ["--person", "owner"], ["--person", String(ANNA)], ["--topic", "0"], []]) {
        assert.notEqual((await bind("now", ...place)).exitCode, 0, `${name}: ${place}`);
        assert.equal(bound(), undefined, `${name}: ${place}`);
      }
      for (const made of ["before", "elsewhere"] as const) {
        assert.match((await bind(made, "--here")).stderr!, /schedule_must_be_created_in_this_turn/, `${name}: ${made}`);
        assert.equal(bound(), undefined, `${name}: ${made}`);
      }
    }
    // The owner alone still moves an earlier schedule, as before.
    turn({ parts: [own] });
    assert.equal((await bind("before", "--here")).exitCode, 0);
    const refused: Record<string, Turn> = {
      "a colleague alone": { parts: [colleague] },
      "a colleague began, the owner joined": { parts: [colleague, own] },
      "a stranger joined": { parts: [own, stranger] },
      "a colleague, then a stranger": { parts: [own, colleague, stranger] },
      "a stranger, then a colleague": { parts: [own, stranger, colleague] },
      "the owner joined a stranger's turn": { parts: [stranger, own, colleague] },
      "a person with access and a colleague": { parts: [own, { by: ANNA }, colleague] },
      "a person with access began": { parts: [{ by: ANNA }, own, colleague] },
      "another agent joined": { parts: [own, { by: OTHER_BOT }] },
      "an external chat": { parts: [own, colleague], data: "insiders" },
      "tools switched off": { parts: [own, colleague], tools: false },
      "a schedule nobody is recorded for joined": { parts: [own, colleague, { schedule: true }] },
      "words from another group": { parts: [own, colleague, { thread: "thr_work" }] },
      "the owner only pressed a button": { parts: [{ by: OWNER, click: true }, colleague] },
      "the owner only answered a question": { parts: [{ by: OWNER, answer: true }, colleague] },
      "a forward by the owner": { parts: [{ by: OWNER, forwarded: true }, colleague] },
    };
    for (const [name, t] of Object.entries(refused)) for (const made of ["now", "before"] as const) {
      turn(t);
      assert.notEqual((await bind(made, "--here")).exitCode, 0, `${name}, ${made}`);
      assert.notEqual(bound(), String(OWNER), `${name}, ${made}`);
    }
  });
});

test("the owner and a colleague agent have turns of their own; the owner's word is seen in his also when its record is closed; a press is not a word", async () => {
  for (const first of ["colleague", "owner"] as const) for (const closed of [false, true]) for (const press of [false, true]) {
    const rows = new Map<string, any>(), rights = "rights:5:group:-1001";
    const store: any = { get: (k: string) => rows.get(k), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
      list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })), atomic: (fn: () => void) => fn() };
    store.put("group:project:p", true); store.put("group:thread:t", "group:policy:-1001:3"); store.put("rights:agent-bots", [COLLEAGUE]);
    store.put("group:policy:-1001:3", { chatId: -1001, topicId: 3, threadId: "t", botId: 5, botUsername: "bot", requireMention: false, ownerOnly: true, agentBots: [COLLEAGUE] });
    const events: any[] = [], modes: string[] = []; let status = "idle", n = 0;
    const ev = (type: string, data: any, turnId?: string) => events.push({ type, data, seq: events.length + 1, createdAt: Date.now(), scope: turnId ? { kind: "turn", turnId } : { kind: "thread" } });
    const threads: any = { get: async () => ({ id: "t", projectId: "p", visibility: "visible", status }),
      events: { list: async (q: any) => events.filter(e => e.seq > Number(q.afterSeq ?? 0) && e.seq < Number(q.beforeSeq ?? Infinity) && (!q.types || q.types.includes(e.type)))
        .sort((a, b) => q.order === "desc" ? b.seq - a.seq : a.seq - b.seq).slice(0, Number(q.limit ?? 100)) },
      send: async (q: any) => {
        if (++n > 1) { modes.push(q.mode); return; }   // BB keeps it until the turn is over
        const id = "r" + n; ev("client/turn/requested", { requestId: id, originPluginId: "telegram-projects", initiator: "user", input: q.input });
        ev("turn/started", {}, "T"); status = "active";
        ev("turn/input/accepted", { clientRequestId: id }, "T");
      } };
    const said: string[] = [], signal = new AbortController().signal;
    const tick = () => processGroupInputs(store, { threads } as any, 7, 5, () => async (method: string, p: any) => {
      if (method === "sendMessage") said.push(p.text); return { message_id: 90 + said.length } as any; }, signal);
    const say = (update_id: number, who: "owner" | "colleague") => assert.ok(acceptGroupUpdate(store, { update_id, message: { message_id: update_id + 2, chat: { type: "supergroup", id: -1001 },
      from: who === "owner" ? { id: 7 } : { id: COLLEAGUE, is_bot: true }, is_topic_message: true, message_thread_id: 3, ...(who === "owner" ? { text: "слово" } : { text: "@bot слово", entities: [{ type: "mention", offset: 0, length: 4 }] }) } } as any, 7, 5));
    say(8, first); await tick();
    say(9, first === "owner" ? "colleague" : "owner");
    store.put(rights, { version: 1, who: "all", workingTools: true, data: "internal", reply: "mention", members: "propose", zones: [], note: "" });
    for (let i = 0; i < 5; i++) await tick();
    const name = `${first} first, closed ${closed}, press ${press}`;
    assert.deepEqual(modes, ["queue-if-active"], name + ": the second one waits for a turn of its own");
    const job = store.get("group:in:5:8"), route = { ...job.route, ...(press && { click: true }) };
    if (closed) { store.del("group:in:5:8"); store.put("group:receipt:5:8", { state: "done", senderId: route.senderId, messageId: route.messageId, ...(press && { click: true }) }); }
    else store.put("group:in:5:8", { ...job, route });
    const turn = await activeTurn(threads.events, "t", signal);
    assert.equal(await ownerAmongColleagues({ store, bot: 5, owner: 7, threads, signal } as any, "t", -1001, await requestsOfTurn(threads.events, "t", turn!, signal) as any), first === "owner" && !press, name);
  }
});
