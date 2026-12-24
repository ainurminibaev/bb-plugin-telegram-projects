import assert from "node:assert/strict";
import {test} from "node:test";
import {formatGroupMembers, groupMembers, MEMBER_CHECKS} from "../group-members";
import {BOT as BENCH_BOT, Bridge, GROUP, MIRA, OWNER as BENCH_OWNER} from "./whole-bridge";

const BOT = 5, OWNER = 7, CHAT = -1005001;
type Answer = {status: string; is_member?: boolean; user?: Record<string, unknown>} | "refused";
const telegram = (total: number | "refused", admins: unknown[], members: Record<number, Answer>, calls: string[] = []) => (async (method: string, body: any) => {
  calls.push(method);
  if (method === "getChatMemberCount") { if (total === "refused") throw Error("telegram_403"); return total; }
  if (method === "getChatAdministrators") return admins;
  if (method === "getChatMember") { const a = members[body.user_id] ?? "refused"; if (a === "refused") throw Error("telegram_400"); return a; }
  throw Error("not a read: " + method);
}) as any;

test("known people in the group are named with their access, the others are counted", async () => {
  const calls: string[] = [];
  const tg = telegram(6, [{status: "creator", user: {id: OWNER, first_name: "Анна"}}], {
    [BOT]: {status: "member", user: {id: BOT, is_bot: true, first_name: "Помощник"}},
    11: {status: "member", user: {id: 11, first_name: "Мира"}},
    12: {status: "restricted", is_member: true, user: {id: 12, first_name: "Глеб"}},
    13: {status: "left", user: {id: 13, first_name: "Ушедший"}},
    14: {status: "kicked", user: {id: 14, first_name: "Удалённый"}},
  }, calls);
  const g = await groupMembers(tg, {chatId: CHAT, title: "Склад", bot: BOT, owner: OWNER,
    access: [{id: 11, name: "Мира"}, {id: 15, name: "Пётр"}], writers: [{id: 12, name: "Глеб"}, {id: 13, name: "Ушедший"}, {id: 14, name: "Удалённый"}, {id: 11, name: "Мира"}]});
  assert.deepEqual([g.total, g.inside.length, g.unknown], [6, 4, 2]);
  assert.deepEqual(g.unchecked, [{id: 15, name: "Пётр"}]);
  const text = formatGroupMembers([g]);
  assert.match(text, /всего 6, известны 4, неизвестных 2/);
  assert.match(text, /Анна \(7\) — доступ есть, администратор/);
  assert.match(text, /Мира \(11\) — доступ есть$/m); assert.match(text, /Глеб \(12\) — доступа нет$/m); assert.match(text, /Помощник \(5\) — этот бот/);
  assert.match(text, /Не удалось проверить, в группе ли: Пётр \(15\)/);
  assert.doesNotMatch(text, /Ушедший|Удалённый/);
  assert.equal(calls.filter(c => c === "getChatMember").length, 6, "each one is asked about once");
});

test("everyone is known: nothing is said about unknown or unchecked ones", async () => {
  const g = await groupMembers(telegram(2, [{user: {id: OWNER, first_name: "Анна"}}, {user: {id: BOT, is_bot: true, first_name: "Помощник"}}], {}),
    {chatId: CHAT, title: "Склад", bot: BOT, owner: OWNER, access: [{id: 15, name: "Пётр"}], writers: []});
  assert.equal(g.unknown, 0);
  assert.doesNotMatch(formatGroupMembers([g]), /Неизвестные|Не удалось/);
});

test("bots: an administrator found one by one is an administrator, a bot of the organization is told from a stranger's", async () => {
  let asked: any;
  const inner = telegram(5, [{status: "administrator", user: {id: 21, is_bot: true, first_name: "Модератор"}}], {
    [BOT]: {status: "administrator", user: {id: BOT, is_bot: true, first_name: "Помощник"}},
    22: {status: "member", user: {id: 22, is_bot: true, first_name: "Пекарь"}},
  });
  const g = await groupMembers(((method: string, body: any) => { if (method === "getChatAdministrators") asked = body; return inner(method, body); }) as any,
    {chatId: CHAT, title: "Склад", bot: BOT, access: [], writers: [], agents: [22]});
  assert.equal(asked.return_bots, true, "Telegram leaves the other bots out without it");
  const text = formatGroupMembers([g]);
  assert.match(text, /Модератор \(21\) — чужой бот, администратор/); assert.match(text, /Помощник \(5\) — этот бот, администратор/); assert.match(text, /Пекарь \(22\) — бот организации$/m);
  assert.equal(g.inside.find(m => m.id === 22)!.access, true);
});

test("the archive cannot be read, or Telegram asks to wait: it is said, and Telegram is not asked further", async () => {
  const closed = await groupMembers(telegram(3, [], {[BOT]: {status: "member", user: {id: BOT, is_bot: true}}}), {chatId: CHAT, title: "Склад", bot: BOT, access: [], writers: undefined});
  assert.match(formatGroupMembers([closed]), /Архив переписки не прочитан/);
  let asked = 0;
  const g = await groupMembers((async (method: string) => {
    if (method === "getChatMemberCount") return 50; if (method === "getChatAdministrators") return [];
    asked++; throw Error("telegram_429");
  }) as any, {chatId: CHAT, title: "Склад", bot: BOT, access: [], writers: Array.from({length: 40}, (_, i) => ({id: 100 + i, name: "У" + i}))});
  assert.equal(asked, 5); assert.equal(g.unchecked.length, 41); assert.equal(g.unknown, 50); assert.equal(g.busy, true);
});

test("Telegram gives no number: the group is not read, and not shown as empty", async () => {
  const g = await groupMembers(telegram("refused", [], {}), {chatId: CHAT, title: "Склад", bot: BOT, access: [], writers: []});
  assert.equal(g.total, undefined); assert.equal(g.unknown, undefined);
  assert.match(formatGroupMembers([g]), /состав не прочитан — telegram_403/);
});

test("a long history: no more than the limit is asked about, the rest are not checked", async () => {
  const calls: string[] = [], writers = Array.from({length: MEMBER_CHECKS + 30}, (_, i) => ({id: 1000 + i, name: "Участник " + i}));
  const g = await groupMembers(telegram(900, [], Object.fromEntries(writers.map(w => [w.id, {status: "member", user: {id: w.id, first_name: w.name}}])), calls),
    {chatId: CHAT, title: "Склад", bot: BOT, access: [], writers});
  assert.equal(calls.filter(c => c === "getChatMember").length, MEMBER_CHECKS);
  assert.equal(g.inside.length + g.unchecked.length, MEMBER_CHECKS + 31);
  assert.equal(g.unknown, 900 - g.inside.length);
});

test("the owner's conversation reads the members; a group and a person's chat are refused; nothing is sent", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.access(GROUP, {who: "all", data: "internal"});
    let inGroup: any, owners: any, json: any, strange: any;
    b.agent = () => [{after: 1000, run: async () => { inGroup = await b.cli("thr_group", "members"); }}, {after: 500, say: "Готово."}];
    b.say(MIRA, "@bot кто тут", {}, GROUP); await b.pass(25_000);
    // Mira's private conversation, a subthread of it, and a thread of no conversation at all.
    b.thread("thr_mira"); b.thread("thr_under", {parentThreadId: "thr_mira"}); b.thread("thr_plain");
    b.put(`group:policy:${MIRA}:0`, {chatId: MIRA, topicId: 0, threadId: "thr_mira", projectId: "proj", botId: BENCH_BOT, ownerId: BENCH_OWNER, revision: "r-mira", privateChat: true});
    b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
    // The group was an ordinary one before: it is one group, by its present number.
    b.put(`visibility:${BENCH_BOT}:group:-77`, {chat: -77, title: "Стройка (старая)"}); b.put("group:moved:-77", GROUP);
    // An employee's owner conversation and its groups may live in one project.
    b.put("group:project:proj", true);
    const before = JSON.stringify(b.seen);
    owners = await b.cli("thr_owner", "members", "--chat", "Стройка");
    json = await b.cli("thr_owner", "members", "--json");
    strange = await b.cli("thr_owner", "members", "--chat", "-1009999");
    assert.equal(inGroup.exitCode, 1, JSON.stringify(inGroup));
    // Threads under the owner's conversation: one that was a group's topic and moved away, one under it, one of a group with an answer owed to the owner.
    b.thread("thr_was", {parentThreadId: "thr_owner"}); b.put("group:thread:thr_was", `group:policy:${GROUP}:5`); b.thread("thr_was_under", {parentThreadId: "thr_was"});
    b.thread("thr_errand", {parentThreadId: "thr_group"}); b.put("reply:watch:errand", {threadId: "thr_errand", owner: BENCH_OWNER});
    b.thread("thr_own", {parentThreadId: "thr_owner"}); assert.equal((await b.cli("thr_own", "members", "--chat", "Стройка") as any).exitCode, 0);
    for (const thread of ["thr_mira", "thr_under", "thr_plain", "thr_was", "thr_was_under", "thr_errand"]) {
      const r: any = await b.cli(thread, "members"); assert.equal(r.exitCode, 1, thread);
      assert.match(r.stderr, /not_available_in_this_conversation/, thread);
    }
    assert.match(inGroup.stderr, /not_available_in_this_conversation/);
    assert.equal(owners.exitCode, 0, JSON.stringify(owners)); assert.match(owners.stdout, /«Стройка».*всего 4/); assert.match(owners.stdout, new RegExp(`\\(${MIRA}\\)`));
    const all = JSON.parse(json.stdout).groups;
    assert.deepEqual(all.filter((g: any) => g.chatId === -77 || g.chatId === GROUP).map((g: any) => [g.chatId, g.title, g.total]), [[GROUP, "Стройка", 4]]);
    // Somebody joined and wrote nothing the archive keeps: named all the same; a channel is no person.
    b.put(`gm:unknown:${BENCH_BOT}:${GROUP}`, [{id: 404, name: "Новый Сосед"}, {id: -100500, name: "Канал", channel: true}]);
    const met: any = await b.cli("thr_owner", "members", "--chat", "Стройка", "--json");
    const found = JSON.parse(met.stdout).groups[0].inside; assert.equal(found.find((p: any) => p.id === 404)?.access, false); assert.ok(!found.some((p: any) => p.id < 0));
    const old: any = await b.cli("thr_owner", "members", "--chat", "-77", "--json"); assert.equal(JSON.parse(old.stdout).groups[0].chatId, GROUP);
    assert.match(strange.stderr, /group_not_connected/);
    assert.equal(JSON.stringify(b.seen), before, "something was sent");
    assert.doesNotMatch(owners.stdout + json.stdout, /token/i);
  } finally { await b.close(); }
});
