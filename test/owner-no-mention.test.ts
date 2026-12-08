import test from "node:test";
import assert from "node:assert/strict";
import { acceptGroupUpdate, releaseGroupAlbums, routeUpdate } from "../ingress";
import {
  backfillGroupWorkingTools, defaultGroupSettings, effectiveGroupPolicy, groupSettings,
  installKindKey, preserveLegacyEmployeeGroups, rulesNote, saveGroupSettings,
  type GroupSettings, type InstallKind,
} from "../rights";

const OWNER = 11, COLLEAGUE = 22, BOT = 70, TOPIC = 3;
const chat = { id: -1001, type: "supergroup" };
const policyKey = `group:policy:${chat.id}:${TOPIC}`;
const policy = { chatId: chat.id, topicId: TOPIC, threadId: "t", ownerOnly: false, requireMention: true,
  botId: BOT, botUsername: "test_bot", includeTopicContext: true, revision: "test-revision" };
const mention = { type: "mention", offset: 0, length: "@test_bot".length };
const doc = { file_id: "fixture", mime_type: "application/pdf", file_name: "fixture.pdf" };
const reply = { message_id: 8, message_thread_id: TOPIC, is_topic_message: true, chat, from: { id: BOT, is_bot: true } };

function fixture(kind: InstallKind) {
  const rows = new Map<string, unknown>();
  const store = { get: <T>(k: string) => rows.get(k) as T, put: (k: string, v: unknown) => { rows.set(k, v); },
    del: (k: string) => { rows.delete(k); },
    list: <T>(prefix: string) => [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, value: v as T })),
    atomic: (fn: () => void) => fn() };
  store.put(installKindKey, kind);
  store.put(policyKey, policy);
  let id = 100;
  const post = (body: Record<string, unknown>, sender = OWNER) => {
    const updateId = ++id;
    acceptGroupUpdate(store, { update_id: updateId, message: { message_id: updateId, message_thread_id: TOPIC, is_topic_message: true,
      date: 1_800_000_000, chat, from: { id: sender }, ...body } }, OWNER, BOT);
    return store.get<{ route: { ownerUnaddressed?: true; examples?: { fileId: string }[] } }>(`group:in:${BOT}:${updateId}`)?.route;
  };
  const updateSettings = (change: Partial<GroupSettings>) => saveGroupSettings(store, BOT, chat.id, change);
  return { store, post, updateSettings };
}

for (const kind of ["employee", "assistant"] as const) {
  test(`С55 ${kind}: no turn for unaddressed owner text or a bare file by default`, () => {
    const { store, post, updateSettings } = fixture(kind);
    assert.equal(effectiveGroupPolicy(store, policy, OWNER).ownerWithoutMention, false);
    assert.equal(post({ text: "Что по задаче?" }), undefined);
    assert.equal(post({ document: doc }), undefined);
    const legacy = updateSettings({ who: "access" });
    assert.equal(Object.hasOwn(legacy, "ownerNoMention"), false);
    assert.equal(post({ text: "Договорились" }), undefined);
    assert.equal(post({ document: doc }), undefined);
    assert.equal(store.list(`group:in:${BOT}:`).length, 0);
  });

  test(`С55 ${kind}: owner text and files addressed by mention or bot reply queue turns`, () => {
    const { post } = fixture(kind);
    for (const body of [
      { text: "@test_bot что по задаче?", entities: [mention] },
      { text: "Согласен", reply_to_message: reply },
      { document: doc, caption: "@test_bot проверь", caption_entities: [mention] },
      { document: doc, reply_to_message: reply },
    ]) {
      const route = post(body);
      assert.ok(route);
      assert.equal(route.ownerUnaddressed, undefined);
      if (body.document) assert.equal(route.examples?.[0]?.fileId, doc.file_id);
    }
  });

  test(`С55 ${kind}: explicit group opt-in queues unaddressed owner text and a bare file`, () => {
    const { store, post, updateSettings } = fixture(kind);
    // Give the colleague access so the mention rule (not access) filters the message.
    store.put(`rights:${BOT}:access`, [{ id: COLLEAGUE, name: "Коллега" }]);
    updateSettings({ ownerNoMention: true });
    assert.equal(post({ text: "Что по задаче?" })?.ownerUnaddressed, true);
    const file = post({ document: doc });
    assert.equal(file?.ownerUnaddressed, true);
    assert.equal(file.examples?.[0]?.fileId, doc.file_id);
    assert.equal(post({ text: "А сроки?" }, COLLEAGUE), undefined);
    updateSettings({ ownerNoMention: false });
    assert.equal(post({ text: "Что по задаче?" }), undefined);
    assert.equal(post({ document: doc }), undefined);
  });
}

test("С55: a bare album queues one turn only when the group opts in", t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { store, post, updateSettings } = fixture("employee");
  for (const ownerNoMention of [false, true]) {
    updateSettings({ ownerNoMention });
    const media_group_id = `fixture-album-${ownerNoMention}`;
    for (const file_id of ["first", "second"]) post({ media_group_id, document: { ...doc, file_id } });
    now += 10_000;
    releaseGroupAlbums(store, OWNER, BOT);
    const jobs = store.list<{ route: { ownerUnaddressed?: true; examples: { fileId: string }[] } }>(`group:in:${BOT}:`);
    assert.equal(jobs.length, ownerNoMention ? 1 : 0);
    if (ownerNoMention) {
      assert.equal(jobs[0].value.route.ownerUnaddressed, true);
      assert.deepEqual(jobs[0].value.route.examples.map(file => file.fileId), ["first", "second"]);
    }
  }
});

test("С55: upgrade keeps explicit opt-ins and does not backfill missing choices", () => {
  const { store } = fixture("employee");
  const optedInChat = -1002, newBackfillChat = -1003;
  saveGroupSettings(store, BOT, chat.id, { who: "all" });
  saveGroupSettings(store, BOT, optedInChat, { ownerNoMention: true });
  store.put(`rights:${BOT}:added:${newBackfillChat}`, "legacy-membership");
  preserveLegacyEmployeeGroups(store, BOT);
  backfillGroupWorkingTools(store, BOT);
  for (const id of [chat.id, newBackfillChat]) {
    const settings = groupSettings(store, BOT, id);
    assert.ok(settings);
    assert.equal(Object.hasOwn(settings, "ownerNoMention"), false);
    assert.equal(effectiveGroupPolicy(store, { ...policy, chatId: id }, OWNER).ownerWithoutMention, false);
  }
  assert.equal(groupSettings(store, BOT, optedInChat)?.ownerNoMention, true);
  assert.equal(effectiveGroupPolicy(store, { ...policy, chatId: optedInChat }, OWNER).ownerWithoutMention, true);
  const note = (settings: GroupSettings) => rulesNote({ title: "Группа", settings, role: "access", senderName: "Владелец" });
  assert.doesNotMatch(note(defaultGroupSettings()), /владелец обращается и без отметки/);
  assert.match(note(groupSettings(store, BOT, optedInChat)!), /владелец обращается и без отметки/);
});

test("С55: opt-in still ignores messages addressed to other people and treats the topic root as unaddressed", () => {
  const route = (body: Record<string, unknown>) => routeUpdate({ update_id: 10, message: {
    message_id: 10, message_thread_id: TOPIC, is_topic_message: true, chat, from: { id: OWNER }, ...body,
  } }, OWNER, undefined, { ...policy, ownerWithoutMention: true });
  assert.equal(route({ text: "Согласен", reply_to_message: { ...reply, from: { id: COLLEAGUE } } }).kind, "ignore");
  assert.equal(route({ text: "@oleg посмотри", entities: [{ type: "mention", offset: 0, length: 5 }] }).kind, "ignore");
  const root = route({ text: "Что по задаче?", reply_to_message: { ...reply, message_id: TOPIC } });
  assert.equal(root.kind === "group" && root.ownerUnaddressed, true);
});
