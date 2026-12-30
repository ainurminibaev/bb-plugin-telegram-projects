// С58: a topic made by the bot gets an icon by its name, whoever asked and by whichever way; a person's icon is kept.
import test from "node:test";
import assert from "node:assert/strict";
import {BOT, Bridge, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

const ICONS = [{emoji: "💰", custom_emoji_id: "money"}, {emoji: "🛠", custom_emoji_id: "tools"}, {emoji: "❤️", custom_emoji_id: "heart"}];
const CHOOSES = `if grep -q "теме*ы*: «Ремонт"; then echo '{"answers":[{"choice":"🛠"}]}'; else echo '{"answers":[{"choice":"💰"}]}'; fi`;

async function bench(settings: Record<string, unknown> = {}) {
  const b = await Bridge.open(settings);
  b.forums.add(GROUP); b.icons = ICONS; b.program("decide", CHOOSES);
  const live = {environmentId: "env", visibility: "visible"} as any;
  b.thread("thr_owner", live); b.thread("thr_group", {...live, projectId: "grp"}); b.thread("thr_new", {...live, projectId: "grp"});
  // The group has a project of its own.
  b.put(`group:policy:${GROUP}:0`, {...b.rows(`group:policy:${GROUP}:0`)[0].value as any, projectId: "grp", inOwnerProject: undefined}); b.put("group:project:grp", true);
  b.start(); await b.pass(1000);
  return b;
}
const calls = (b: Bridge, method: string, chat = GROUP) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === method);
const icons = (b: Bridge, chat = GROUP) => calls(b, "editForumTopic", chat).map(m => m.icon_custom_emoji_id);
const known = (b: Bridge, topic: number, chat = GROUP) => { const v = b.rows(`group:topic-icon:${BOT}:${chat}:${topic}`)[0]?.value as any; if (v) delete v.at; return v; };
const service = (b: Bridge, topic: number, what: any, from = MIRA) => b.say(from, undefined, {message_thread_id: topic, is_topic_message: true,
  chat: {id: GROUP, type: "supergroup", title: "Стройка", is_forum: true}, ...what}, GROUP);
const inBench = (name: string, run: (b: Bridge) => Promise<void>, settings?: Record<string, unknown>) =>
  test(name, async () => { const b = await bench(settings); try { await run(b); } finally { await b.close(); } });
const create = async (b: Bridge, ...more: string[]) => {
  const r = await b.cli("thr_owner", "topic", "create", "--chat", "Стройка", "--thread", "thr_new", "--name", "Ремонт", ...more);
  assert.equal(r.exitCode, 0, r.stderr);
  return JSON.parse(r.stdout!).topic as number;
};

inBench("topic create: the icon comes by the name after the command has answered", async b => {
  const topic = await create(b);
  await b.pass(3000);
  assert.deepEqual(calls(b, "editForumTopic").map(m => [m.message_thread_id, m.icon_custom_emoji_id, m.name]), [[topic, "tools", undefined]]);
  assert.deepEqual(known(b, topic), {by: "bot", emoji: "🛠"});
});

inBench("topic create --icon: the named icon goes with the creation, nothing is chosen", async b => {
  const topic = await create(b, "--icon", "❤");   // typed without the invisible sign Telegram's emoji has
  await b.pass(3000);
  assert.deepEqual(calls(b, "createForumTopic").map(m => m.icon_custom_emoji_id), ["heart"]);
  assert.deepEqual(icons(b), []);
  assert.deepEqual(known(b, topic), {by: "bot", emoji: "❤️"});
});

inBench("an icon Telegram does not have is refused with the list, and no topic is made", async b => {
  const r = await b.cli("thr_owner", "topic", "create", "--chat", "Стройка", "--thread", "thr_new", "--name", "Ремонт", "--icon", "🦄");
  assert.equal(r.exitCode, 1); assert.match(r.stderr!, /такого значка .*💰 🛠/);
  assert.deepEqual(calls(b, "createForumTopic"), []);
});

inBench("the owner's tool in the private chat makes a topic with an icon", async b => {
  const FORUM = -1001234567;
  b.forums.add(FORUM); b.people = 2;
  b.thread("thr_forum", {environmentId: "env", visibility: "visible"} as any);
  b.thread("thr_sub", {parentThreadId: "thr_owner", environmentId: "env", visibility: "visible"} as any);
  b.put(`group:policy:${FORUM}:0`, {chatId: FORUM, topicId: 0, threadId: "thr_forum", projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "f",
    ownerOnly: true, ownerSharedProject: true, requireMention: false, acceptAfterSecond: 1});
  b.put("group:thread:thr_forum", `group:policy:${FORUM}:0`); b.put("group:shared-thread:thr_forum", true); b.put("group:shared-project:proj", true);
  b.say(OWNER, "заведи тему Ремонт"); await b.pass(1500);
  const made = JSON.parse(await b.tool("thr_owner", "telegram_create_private_forum_topic",
    {confirm: true, title: "Ремонт", threadId: "thr_sub", routeToken: "3f0f5a52-0f4c-4b0e-9d6e-0a1b2c3d4e5f"}) as string);
  await b.pass(3000);
  assert.ok(made); assert.equal(calls(b, "createForumTopic", FORUM).length, 1);
  assert.deepEqual(icons(b, FORUM), ["tools"]);
});

inBench("topics of projects in the owner's private chat get icons, one choice at a time", async b => {
  b.forums.add(OWNER); b.put("topicsBootstrapped", true);
  void (b as any).host.harness.behavior.runService("project-task-sync");
  await b.pass(8000);
  const made = calls(b, "createForumTopic", OWNER);
  assert.ok(made.length >= 1, "a topic was made");
  assert.equal(icons(b, OWNER).length, made.length);
});

inBench("a topic a person made without an icon gets one; made with an icon — it is kept", async b => {
  b.put(`chat:mode:${BOT}:${GROUP}`, {mode: "lead"});   // the agent leads the chat, so it picks new topics up
  service(b, 40, {forum_topic_created: {name: "Ремонт", icon_color: 1}}); await b.pass(5000);
  service(b, 41, {forum_topic_created: {name: "Ремонт", icon_color: 1, icon_custom_emoji_id: "own"}}); await b.pass(5000);
  assert.equal(b.rows(`group:policy:${GROUP}:4`).length, 2, "both topics were picked up");
  assert.deepEqual(calls(b, "editForumTopic").map(m => [m.message_thread_id, m.icon_custom_emoji_id]), [[40, "tools"]]);
  assert.deepEqual(known(b, 41), {by: "person"});
  assert.deepEqual(known(b, 40), {by: "bot", emoji: "🛠"});
});

inBench("no service, a refusal of Telegram, icons switched off: the topic is made all the same", async b => {
  b.program("decide", "cat > /dev/null; exit 1");
  const topic = await create(b); await b.pass(3000);
  assert.deepEqual(icons(b), []); assert.deepEqual(known(b, topic), {by: "none"});
});
inBench("no right to change the topic: it is made, the icon is not", async b => {
  b.fail = m => m === "editForumTopic" ? {code: 400, description: "Bad Request: not enough rights to manage topics"} : undefined;
  const topic = await create(b); await b.pass(3000);
  assert.deepEqual(known(b, topic), {by: "none"});
  const r = await b.cli("thr_owner", "topic", "icon", "--chat", "Стройка", "--topic", String(topic), "--icon", "💰");
  assert.equal(r.exitCode, 1); assert.match(r.stderr!, /у бота нет права «Управление темами» в группе «Стройка»/);
});
inBench("icons switched off: nothing is chosen, a named one can be set", async b => {
  const topic = await create(b); await b.pass(3000);
  assert.deepEqual(icons(b), []);
  const asked = await b.cli("thr_owner", "topic", "icon", "--chat", "Стройка", "--topic", String(topic));
  assert.match(asked.stderr!, /подбор значков выключен/);
  assert.equal((await b.cli("thr_owner", "topic", "icon", "--chat", "Стройка", "--topic", String(topic), "--icon", "💰")).exitCode, 0);
  assert.deepEqual(icons(b), ["money"]);
}, {topicIcons: false});

inBench("topic icon and topic rename --icon: by the name, by an emoji, the name and the icon together", async b => {
  const topic = String(await create(b)); await b.pass(3000);
  const run = (...a: string[]) => b.cli("thr_owner", "topic", a[0], "--chat", "Стройка", "--topic", topic, ...a.slice(1));
  assert.deepEqual(JSON.parse((await run("icon", "--icon", "💰")).stdout!), {icon: "💰", topic: Number(topic)});
  assert.deepEqual(JSON.parse((await run("icon")).stdout!), {icon: "🛠", topic: Number(topic)});
  assert.deepEqual(JSON.parse((await run("rename", "--name", "Финансы", "--icon", "❤️")).stdout!), {renamed: true, name: "Финансы", icon: "❤️", topic: Number(topic)});
  assert.deepEqual(calls(b, "editForumTopic").at(-1), {method: "editForumTopic", message_thread_id: Number(topic), name: "Финансы", icon_custom_emoji_id: "heart"});
  assert.equal((await run("rename", "--name", "Смета")).exitCode, 0);
  assert.deepEqual(calls(b, "editForumTopic").at(-1), {method: "editForumTopic", message_thread_id: Number(topic), name: "Смета"});
  assert.equal((await run("close", "--icon", "💰")).exitCode, 2);
});

inBench("a person's icon is changed by no command; taken off by the person — it may be set again", async b => {
  const topic = await create(b), run = (...a: string[]) => b.cli("thr_owner", "topic", a[0], "--chat", "Стройка", "--topic", String(topic), ...a.slice(1));
  await b.pass(3000);
  service(b, topic, {forum_topic_edited: {name: "Ремонт", icon_custom_emoji_id: "own"}}); await b.pass(500);
  const before = calls(b, "editForumTopic").length;
  for (const a of [["icon"], ["icon", "--icon", "💰"], ["icon", "--icon", "💰", "--agreed"], ["rename", "--name", "Иначе", "--icon", "💰"]]) {
    const r = await run(...a); assert.equal(r.exitCode, 1); assert.match(r.stderr!, /поставил человек/);
  }
  service(b, topic, {forum_topic_edited: {name: "Новое имя"}}); await b.pass(500);
  assert.deepEqual(known(b, topic), {by: "person"});   // only the name was changed
  assert.equal(calls(b, "editForumTopic").length, before);
  service(b, topic, {forum_topic_edited: {name: "Ремонт", icon_custom_emoji_id: ""}}); await b.pass(500);
  assert.equal((await run("icon", "--icon", "💰")).exitCode, 0);
});

inBench("a person sets an icon while the bot is choosing: theirs stays", async b => {
  b.program("decide", "sleep 1; " + CHOOSES);
  const topic = await create(b);
  service(b, topic, {forum_topic_edited: {name: "Ремонт", icon_custom_emoji_id: "own"}});
  await b.pass(5000);
  assert.deepEqual(icons(b), []); assert.deepEqual(known(b, topic), {by: "person"});
});

inBench("a topic from before: the bot does not know its icon and says so; --agreed sets it", async b => {
  b.put(`group:topic-name:${BOT}:${GROUP}:77`, {name: "Ремонт", updateId: 1});
  const run = (...a: string[]) => b.cli("thr_owner", "topic", "icon", "--chat", "Стройка", "--topic", "Ремонт", ...a);
  const first = await run(); assert.equal(first.exitCode, 1); assert.match(first.stderr!, /какой значок у темы сейчас.*--agreed/);
  assert.deepEqual(icons(b), []);
  assert.deepEqual(JSON.parse((await run("--agreed")).stdout!), {icon: "🛠", topic: 77});
});

inBench("rights are those of renaming: a group — its own topics, a person's private chat — none", async b => {
  const topic = String(await create(b, "--icon", "💰"));
  assert.equal((await b.cli("thr_group", "topic", "icon", "--topic", topic, "--icon", "🛠")).exitCode, 0);
  assert.match((await b.cli("thr_other", "topic", "icon", "--chat", "Стройка", "--topic", topic, "--icon", "🛠")).stderr!, /another_group/);
  assert.equal((await b.cli("thr_stranger", "topic", "icon", "--chat", "Стройка", "--topic", topic, "--icon", "🛠")).exitCode, 1);
  assert.deepEqual(icons(b), ["tools"]); void GUEST;
});

inBench("what the bot put is sure for ten minutes only: Telegram does not tell of an icon a person changed alone", async b => {
  const topic = String(await create(b)), run = (...a: string[]) => b.cli("thr_owner", "topic", "icon", "--chat", "Стройка", "--topic", topic, ...a);
  await b.pass(3000);
  assert.equal((await run("--icon", "💰")).exitCode, 0);
  await b.pass(601_000, 5000);
  const later = await run("--icon", "❤️"); assert.equal(later.exitCode, 1); assert.match(later.stderr!, /--agreed/);
  assert.equal((await run("--icon", "❤️", "--agreed")).exitCode, 0);
  assert.deepEqual(icons(b), ["tools", "money", "heart"]);
});
