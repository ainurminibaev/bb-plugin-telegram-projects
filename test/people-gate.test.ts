// С188: a new installation of an assistant serves its owner alone, in their private chat. The whole bridge, over what Telegram brings.
import {askPeopleGate} from "../people-gate";
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";
import {guardWatch} from "../channels/guard";
import {ADD_REFUSED, CHANNELS_CLOSED, closedUpdate, mayWriteHere, PEOPLE_CLOSED, peopleClosed, peopleClosedKey} from "../people-gate";
import {hasAccess, hasFullAccess, hasToolsIn, mayChangeRules, senderRole, setAccess, trustIn} from "../rights";

beforeEach(forgetUsage);
const NEW = {required: true, state: "closed", missing: ["isolation"], unsure: [], later: "a field of a later version"};
const memory = () => { const m = new Map<string, any>(); return {get: (k: string) => m.get(k), put: (k: string, v: any) => void m.set(k, v), del: (k: string) => void m.delete(k),
  list: (p: string) => [...m].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value})), atomic: (f: () => any) => f()} as any; };
const sent = (b: Bridge, chat: number) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage").map(m => String(m.text));
const turns = (b: Bridge) => Object.keys(b.seen).filter(k => k.startsWith("агент ")).reduce((n, k) => n + (b.seen[k] as any[]).length, 0);
/** A bridge that already has people and a group, as after a move or by hand. */
const bench = (gate: unknown, run: (b: Bridge) => Promise<void>, settings = {}) => async () => {
  const b = await Bridge.open(settings);
  b.gate = gate; b.thread("thr_topic");
  b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}]);
  b.put(`group:policy:${GROUP}:3`, {chatId: GROUP, topicId: 3, threadId: "thr_topic", projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r",
    ownerOnly: false, requireMention: true, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1});
  b.put("group:thread:thr_topic", `group:policy:${GROUP}:3`);
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const topic = {is_topic_message: true, message_thread_id: 3};
/** What others wrote; the bot's own line to a stranger is its own. */
const archived = (b: Bridge) => (b.host.bb.storage.database().prepare("SELECT count(*) n FROM archive WHERE chat!=? AND sender!=?").get(OWNER, BOT) as {n: number}).n;

test("one decision, by the pair of a person and a chat", () => {
  const s = memory();
  for (const [chat, person] of [[OWNER, OWNER], [GROUP, OWNER], [MIRA, MIRA], [GROUP, GUEST]]) assert.equal(mayWriteHere(s, OWNER, chat, person), true);
  s.put(peopleClosedKey, {at: 1});
  assert.equal(mayWriteHere(s, OWNER, OWNER, OWNER), true);
  for (const [chat, person] of [[GROUP, OWNER], [MIRA, OWNER], [OWNER, MIRA], [MIRA, MIRA], [GROUP, GUEST], [undefined, OWNER], [OWNER, undefined], [undefined, undefined]])
    assert.equal(mayWriteHere(s, OWNER, chat, person), false, `${chat} ${person}`);
  // No owner yet: the code is written in a private chat only.
  assert.equal(mayWriteHere(s, undefined, MIRA, MIRA), true); assert.equal(mayWriteHere(s, undefined, GROUP, MIRA), false); assert.equal(mayWriteHere(s, undefined, undefined, undefined), false);
});

test("the list of access stays but is without effect; nobody is added, a person can be taken off", () => {
  const s = memory(); setAccess(s, BOT, [{id: MIRA, name: "Мира"}, {id: GUEST, name: "Гость"}]);
  s.put(peopleClosedKey, {at: 1});
  assert.equal(hasAccess(s, BOT, OWNER, MIRA), false); assert.equal(hasFullAccess(s, BOT, OWNER, MIRA), false); assert.equal(mayChangeRules(s, BOT, OWNER, MIRA), false);
  assert.equal(hasToolsIn(s, BOT, OWNER, GROUP, MIRA), false); assert.equal(trustIn(s, BOT, OWNER, MIRA), 0);
  assert.equal(senderRole(s, BOT, OWNER, GROUP, MIRA), "none"); assert.equal(senderRole(s, BOT, OWNER, GROUP, OWNER), "none"); assert.equal(senderRole(s, BOT, OWNER, OWNER, OWNER), "access");
  assert.throws(() => setAccess(s, BOT, [{id: MIRA, name: "Мира"}, {id: 777, name: "Новый"}]), {message: PEOPLE_CLOSED});
  assert.deepEqual(setAccess(s, BOT, [{id: MIRA, name: "Мира"}]).map(p => p.id), [MIRA]);
  s.del(peopleClosedKey); assert.equal(hasAccess(s, BOT, OWNER, MIRA), true);
});

test("the owner's private chat works; people, the group and the owner in it are not served and not kept", bench(NEW, async b => {
  const before = archived(b);
  b.say(MIRA, "Привет"); b.say(MIRA, "Ты тут?"); b.say(MIRA, "@bot сделай", topic, GROUP); b.say(GUEST, "просто разговор", topic, GROUP); b.say(OWNER, "@bot а теперь?", topic, GROUP); b.say(OWNER, "@bot ну?", topic, GROUP);
  await b.pass(30_000);
  assert.equal(turns(b), 0); assert.equal(archived(b), before); assert.deepEqual(b.rows("group:in:"), []);
  assert.deepEqual(sent(b, MIRA), ["Этот бот отвечает только своему владельцу."]); assert.deepEqual(sent(b, GROUP), []);
  const told = sent(b, OWNER).filter(t => t.includes("не отвечаю в группе")); assert.equal(told.length, 1);
  b.say(OWNER, "Сделай отчёт"); await b.pass(10_000); assert.equal(turns(b), 1);
  await b.pass(25 * 3600_000, 600_000); b.say(MIRA, "А сегодня?"); await b.pass(5000);
  assert.equal(sent(b, MIRA).length, 2, "the line is said again only on another day");
}));

test("edits, reactions, presses, being added to a group, a kind not known: nothing of it goes further", bench(NEW, async b => {
  const before = archived(b), from = {id: MIRA, is_bot: false, first_name: "Мира"}, chat = {id: GROUP, type: "supergroup", title: "Отдел"}, date = Math.floor(Date.now() / 1000);
  b.raw({edited_message: {message_id: 5, from, chat, date, edit_date: date, text: "@bot правка", ...topic}});
  b.raw({message_reaction: {chat, message_id: 5, user: from, date, old_reaction: [], new_reaction: [{type: "emoji", emoji: "👍"}]}});
  b.raw({callback_query: {id: "77", from, data: "aa:e:1", message: {message_id: 5, chat, date, text: "?"}}});
  b.raw({message: {message_id: 6, from: {id: 5555, is_bot: true, first_name: "Коллега"}, chat, date, text: "@bot привет", ...topic}});
  b.raw({guest_message: {message_id: 7, from, chat, date, text: "@bot"}});
  b.raw({my_chat_member: {chat, from: {id: OWNER, is_bot: false, first_name: "Анна"}, date, old_chat_member: {status: "left", user: {id: BOT}}, new_chat_member: {status: "member", user: {id: BOT}}}});
  await b.pass(20_000);
  assert.equal(turns(b), 0); assert.equal(archived(b), before); assert.deepEqual(sent(b, GROUP), []); assert.deepEqual(sent(b, MIRA), []);
  assert.deepEqual(sent(b, OWNER).filter(t => t.includes("«Отдел»")).length, 1);
}));

test("nothing is sent to a person or a group, a question neither; the owner is written to", bench(NEW, async b => {
  for (const to of [["--person", "Мира"], ["--chat", String(GROUP)]]) for (const more of [[], ["--ask"]]) {
    const said = await b.cli("thr_owner", "send", ...to, "--text", "Привет", ...more);
    assert.notEqual(said.exitCode, 0); assert.match(String(said.stderr), /people_closed/, [...to, ...more].join(" ") + ": " + said.stderr);
  }
  await b.pass(5000); assert.deepEqual(sent(b, MIRA), []); assert.deepEqual(sent(b, GROUP), []);
}));

test("the installer hears that it is remembered; afterwards no answer and no other answer opens anything", bench(undefined, async b => {
  assert.equal((await b.cli("", "people-gate")).exitCode, 1, "not told: not confirmed");
  b.gate = NEW; const said = await b.cli("", "people-gate");
  assert.equal(said.exitCode, 0); assert.deepEqual(JSON.parse(said.stdout!), {required: true, people: "closed", platform: "answered"});
  for (const later of [undefined, {required: false, state: "open"}, "?", {...NEW, state: "open"}]) {
    b.gate = later; await b.pass(130_000, 1000);
    b.say(MIRA, "@bot ?", topic, GROUP); await b.pass(5000); assert.equal(turns(b), 0);
    assert.equal(JSON.parse((await b.cli("", "people-gate")).stdout!).required, true);
  }
}));

for (const [name, gate] of [["the platform does not know the question", undefined], ["the platform says it is not a new one", {required: false, state: "open"}], ["the platform's record is broken, yet it is not a new one", {required: false, state: "broken", missing: ["record"]}], ["an answer that is not understood", {required: "да"}], ["an empty one", {}]] as const)
  test(`a standing installation goes on as before: ${name}`, bench(gate, async b => {
    assert.ok(b.gateAsked > 0);
    b.say(MIRA, "@bot сделай", topic, GROUP); await b.pass(20_000);
    assert.equal(turns(b), 1); assert.ok(archived(b) > 0);
    assert.equal(b.rows(peopleClosedKey).length, 0);
  }));

test("the owner adds a person with the button of the bot: the reason, and nobody is added", bench(NEW, async b => {
  b.say(OWNER, undefined, {users_shared: {request_id: 1, users: [{user_id: GUEST, first_name: "Гость"}]}}); await b.pass(5000);
  assert.ok(sent(b, OWNER).includes(ADD_REFUSED), JSON.stringify(sent(b, OWNER)));
  assert.deepEqual(b.rows(`rights:${BOT}:access`)[0].value.map((p: {id: number}) => p.id), [MIRA]);
}));

test("a slow or failing Telegram holds nothing: what is said to others is not waited for", () => {
  const s = memory(); s.put(peopleClosedKey, {at: 1});
  const from = (id: number) => ({message: {from: {id}, chat: {id, type: "private"}, text: "?"}}), added = {my_chat_member: {chat: {id: GROUP, title: "Отдел"}, from: {id: OWNER}, old_chat_member: {status: "left"}, new_chat_member: {status: "member"}}};
  for (const tg of [() => async () => { await new Promise(() => {}); }, () => async () => { throw Error("429"); }, () => { throw Error("no transport"); }] as any[])
    for (const update of [from(MIRA), added]) assert.equal(closedUpdate(s, OWNER, update, tg, 1), true);
  assert.equal(closedUpdate(s, OWNER, from(OWNER), () => { throw Error("not for the owner"); }, 1), false);
});

test("other channels do not begin, and nothing is looked at for it; open again — the guard is asked as before", async () => {
  let closed: string | undefined = CHANNELS_CLOSED, looked = 0;
  const guard = guardWatch({home: "/nonexistent", codexHome: "/nonexistent", claudeHome: "/nonexistent", closed: () => closed, installation: async () => { looked++; return undefined; }});
  assert.equal(await guard(), CHANNELS_CLOSED); assert.equal(await guard("/some/folder"), CHANNELS_CLOSED); assert.equal(looked, 0);
  closed = undefined; assert.notEqual(await guard(), CHANNELS_CLOSED);
});

test("a platform whose call throws at once is a platform that did not answer: the start goes on, nothing is closed or opened", async () => {
  for (const closed of [false, true]) {
    const rows = new Map<string, unknown>(closed ? [["rights:people-closed", {at: 1}]] : []), said: string[] = [];
    const store = {get: (k: string) => rows.get(k), put: (k: string, v: unknown) => { rows.set(k, v); }} as any;
    assert.equal(await askPeopleGate(store, () => { throw Error("no such call"); }, line => said.push(line)), undefined);
    assert.equal(rows.size, closed ? 1 : 0); assert.equal(said.length, 1);
  }
});
