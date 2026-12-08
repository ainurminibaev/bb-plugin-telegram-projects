import assert from "node:assert/strict";
import test from "node:test";
import { archiveRow } from "../archive";
import { bindGroupTopic, processGroupInputs } from "../group-worker";
import { acceptGroupUpdate } from "../ingress";
import type { Store } from "../model";
import { installKindKey, saveGroupSettings, setAccess } from "../rights";

const OWNER = 11, MEMBER = 22, OUTSIDER = 33, BOT = 70;
const chat = { id: -1001, type: "supergroup", title: "Тестовая группа" };
const threadId = "group-thread", projectId = "group-project";
const owner = { id: OWNER, is_bot: false, first_name: "Владелец" };
const member = { id: MEMBER, is_bot: false, first_name: "Участник" };
const outsider = { id: OUTSIDER, is_bot: false, first_name: "Гость" };
const bot = { id: BOT, is_bot: true, first_name: "Помощник", username: "test_bot" };
const date = 1_800_000_000;

function fixture() {
  const rows = new Map<string, unknown>();
  const store: Store = {
    get: <T>(key: string) => rows.get(key) as T | undefined,
    put: (key, value) => { rows.set(key, value); },
    del: (key) => { rows.delete(key); },
    list: <T>(prefix: string) => [...rows].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value: value as T })),
    atomic: fn => fn(),
  };
  store.put(installKindKey, "employee");
  store.put(`visibility:${BOT}:group:${chat.id}`, { chat: chat.id, administrator: true });
  setAccess(store, BOT, [{ id: MEMBER, name: member.first_name }]);
  saveGroupSettings(store, BOT, chat.id, { who: "access", reply: "mention", ownerNoMention: false });
  bindGroupTopic(store, { chatId: chat.id, topicId: 0, threadId, botId: BOT, botUsername: bot.username,
    ownerId: OWNER, ownerOnly: false, requireMention: true, includeTopicContext: true,
    acceptAfterSecond: date - 1 }, projectId);
  return store;
}

const greeting = { chat, date, message_id: 7, from: bot, text: "Здравствуйте! Я помощник." };
const mention = { chat, date, message_id: 9, from: owner, text: "@test_bot где отчёт?",
  entities: [{ type: "mention", offset: 0, length: "@test_bot".length }] };
// Telegram omits nested reply_to_message; the bot's answer itself is on thread 9.
const answer = { chat, date, message_id: 10, from: bot, message_thread_id: 9, text: "В общей папке." };
const human = { chat, date, message_id: 8, from: member, text: "Отчёт ещё не готов." };

for (const from of [owner, member]) {
  for (const [label, target] of [["обычный ответ", answer], ["приветствие", greeting]] as const) {
    test(`С55, обычная супергруппа: ${from.first_name} отвечает на ${label} бота без @`, async () => {
      const store = fixture();
      const message = { chat, date, message_id: 11, from, text: "А можно подробнее?",
        message_thread_id: "message_thread_id" in target ? target.message_thread_id : target.message_id,
        reply_to_message: target };
      const update = { update_id: message.message_id, message };
      const archived = archiveRow(update);
      assert.equal(archived?.topic, 0);
      assert.equal(acceptGroupUpdate(store, update, OWNER, BOT), true, "bound group handles the reply");
      const requested: { threadId: string; input: { text: string }[] }[] = [];
      const sdk = { threads: {
        get: async () => ({ id: threadId, projectId, visibility: "visible" }),
        events: { list: async () => [] },
        send: async (request: typeof requested[number]) => { requested.push(request); },
      } };
      await processGroupInputs(store, sdk as unknown as Parameters<typeof processGroupInputs>[1], OWNER, BOT,
        () => async <T>() => ({} as T), new AbortController().signal);
      assert.equal(requested.length, 1, "exactly one BB turn started");
      assert.equal(requested[0].threadId, threadId);
      assert.match(requested[0].input[0].text, new RegExp(`Ответ на сообщение № ${target.message_id} .*тема 0`));
      assert.match(requested[0].input[0].text, /А можно подробнее\?/);
      assert.equal(archived?.replyTo, target.message_id);
    });
  }
}

test("С55: отметка создаёт ход; личный реплай, фоновый текст/файл и реплай гостя — нет", () => {
  const store = fixture();
  for (const message of [
    { chat, date, message_id: 5, from: owner, text: "Фоновый текст" },
    { chat, date, message_id: 6, from: owner, document: { file_id: "fixture", file_name: "file.txt" } },
    mention,
    ...[owner, member].map((from, i) => ({ chat, date, message_id: 12 + i, from, text: "Согласен",
      message_thread_id: human.message_id, reply_to_message: human })),
    { chat, date, message_id: 14, from: outsider, text: "А можно подробнее?",
      message_thread_id: greeting.message_id, reply_to_message: greeting },
  ]) {
    acceptGroupUpdate(store, { update_id: message.message_id, message }, OWNER, BOT);
  }
  assert.deepEqual(store.list(`group:in:${BOT}:`).map(({ key }) => key), [`group:in:${BOT}:9`]);
});
