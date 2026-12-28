// С173: whom a turn's answer is for, by their accounts in the messenger. The tool catalog shows a meeting only to its people by this.
import test from "node:test";
import assert from "node:assert/strict";
import {bridge, mention, OWNER, until} from "./channel-bridge";
import {said, TrainingChannel} from "./training-channel";

type B = Awaited<ReturnType<typeof bridge>>;
const linked = (c: TrainingChannel, people: object[], chats: string[] = []) => ({plugin: "plugin-" + c.name, owner: "7", chats, people});
const access = (b: B, ...ids: number[]) => b.put("rights:5:access", ids.map(id => ({id, name: "Человек " + id})));
const readers = (b: B, threadId: string, channel = "training") => b.harness.behavior.callRpc("channelReaders", {threadId, channel}, {experimental_caller: {kind: "plugin", pluginId: "tool-catalog"}} as any) as Promise<any>;
/** A turn of an ordinary thread that goes on, asked for by `from`. */
let n = 0;
const turn = (b: B, thread: string, from: object) => { const id = "t" + ++n; b.event(thread, "client/turn/requested", {requestId: "q" + id, input: [{type: "text", text: "когда встреча?"}], ...from}, id); b.event(thread, "turn/started", {}, id); b.event(thread, "turn/input/accepted", {clientRequestId: "q" + id}, id); };

test("in the messenger: a chat with everybody who asked in the turn, a private chat, a subthread", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}, {account: "23", person: 102}], ["42"])]);
  try {
    access(b, 101, 102); await b.connect(c);
    await b.give(c, said("17", "42", "@агент привет", mention(c)), said("17", "17", "привет")); await until(() => c.sent.length === 2, "разговоры");
    const chat = b.turns.find(t => c.sent.length && b.rows()["channel:training:group:thread:" + t.thread]?.includes(":-"))!.thread, private_ = b.turns.find(t => t.thread !== chat)!.thread;
    assert.deepEqual((await readers(b, chat)).accounts, null, "между ходами не спрашивает никто");
    b.running.set(chat, ""); await b.give(c, said("17", "42", "@агент когда встреча?", mention(c))); await until(() => b.running.get(chat), "ход в чате");
    assert.deepEqual(await readers(b, chat), {place: "group", owner: false, accounts: ["17"], chat: "42"});
    b.parents.set("thr_sub", chat); turn(b, "thr_sub", {initiator: "agent", senderThreadId: chat});
    assert.deepEqual(await readers(b, "thr_sub"), {place: "group", owner: false, accounts: ["17"], chat: "42"}, "подтред — за тех же");
    const before = b.turns.length; await b.give(c, said("23", "42", "@агент и мне", mention(c))); await until(() => b.turns.length > before, "второй вошёл");
    assert.deepEqual((await readers(b, chat)).accounts.sort(), ["17", "23"]);
    assert.deepEqual(await readers(b, chat, "other"), {place: "group", owner: false, accounts: null, chat: null}, "в другом мессенджере их номеров нет");
    b.running.set(private_, ""); await b.give(c, said("17", "17", "а в личке?")); await until(() => b.running.get(private_), "ход в личке");
    assert.deepEqual(await readers(b, private_), {place: "person", owner: false, accounts: ["17"], chat: null});
  } finally { await b.close(); }
});

test("the owner there: his private chat is his own, a common chat is not", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [], ["42"])]);
  try {
    await b.connect(c); await b.give(c, said("7", "42", "@агент привет", mention(c))); await until(() => c.sent.length === 1, "разговор");
    const chat = b.turns[0].thread; b.running.set(chat, ""); await b.give(c, said("7", "42", "@агент когда встреча?", mention(c))); await until(() => b.running.get(chat), "ход");
    assert.deepEqual(await readers(b, chat), {place: "group", owner: false, accounts: ["7"], chat: "42"});
  } finally { await b.close(); }
});

test("from Telegram: the owner alone, his turn with somebody else's word, people with and without an account there", async () => {
  const c = new TrainingChannel(), b = await bridge([c], [linked(c, [{account: "17", person: 101}])]);
  try {
    access(b, 101, 102); await b.connect(c);
    for (const [thread, person] of [["thr_p1", 101], ["thr_p2", 102]] as const) {
      b.put("group:thread:" + thread, `group:policy:${person}:0`); b.put(`group:policy:${person}:0`, {threadId: thread, chatId: person, topicId: 0, privateChat: true, projectId: "proj_owner", botId: 5, ownerId: OWNER});
    }
    const his = {initiator: "user", senderUserId: "u1"}, mine = {place: "owner", owner: true, accounts: ["7"], chat: null};
    turn(b, "thr_owner", his); assert.deepEqual(await readers(b, "thr_owner"), mine);
    turn(b, "thr_plain", his); assert.deepEqual(await readers(b, "thr_plain"), mine, "обычный тред BB — его работа");
    b.event("thr_owner", "turn/completed", {status: "completed"}, "t" + (n - 1));
    turn(b, "thr_p1", {originPluginId: "somebody"}); assert.deepEqual(await readers(b, "thr_p1"), {place: "person", owner: false, accounts: null, chat: null}, "чьи слова — не известно");
    b.event("thr_p1", "turn/completed", {status: "completed"}, "t" + n);
    turn(b, "thr_owner", {initiator: "agent", senderThreadId: "thr_p1"});
    assert.deepEqual(await readers(b, "thr_owner"), {place: "owner", owner: false, accounts: ["17"], chat: null}, "чужое слово в его разговоре");
    for (const [thread, accounts] of [["thr_p1", ["17"]], ["thr_p2", null]] as const) {
      turn(b, "thr_ask" + thread, {initiator: "agent", senderThreadId: thread}); b.parents.set("thr_ask" + thread, thread);
      const got = await readers(b, "thr_ask" + thread); assert.equal(got.place, "person"); assert.equal(got.owner, false); assert.equal(got.chat, null);
      assert.deepEqual(got.accounts, accounts, thread);
    }
    b.lost.add("thr_gone"); await assert.rejects(readers(b, "thr_gone"), "BB не отвечает — ошибка, а не «никто»");
  } finally { await b.close(); }
});
