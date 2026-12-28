// С178 on the whole bridge: what the owner sees when a conversation asks them something, and what comes back after a press.
import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {BOT, Bridge, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

const bench = async (run: (b: Bridge) => Promise<void>, settings = {}) => { const b = await Bridge.open(settings); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };
/** Mira's own chat with the agent, led by a thread of its own. */
function own(b: Bridge) {
  const group = b.rows(`group:policy:${GROUP}:0`)[0].value;
  b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
  b.put(`group:policy:${MIRA}:0`, {...group, threadId: "thr_mira", chatId: MIRA, topicId: 0, privateChat: true, requireMention: false, revision: "r-mira"});
}
/** The agent runs `send --person owner --ask` in the turn of this person's message; `<id>` is the number of that message. */
async function ask(b: Bridge, from: number, chat: number, ...words: string[]) {
  let said: any, id = 0;
  b.agent = () => [{after: 1700, run: async () => {
    said = await b.cli(chat === GROUP ? "thr_group" : "thr_mira", "send", "--person", "owner", "--ask", ...words.map(w => w.replaceAll("<id>", String(id)).replaceAll("<dir>", b.dir)));
  }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
  id = b.say(from, chat < 0 ? "@bot дай доступ" : "дай доступ", {}, chat); await b.pass(25_000);
  assert.ok(said, "the agent ran the command");
  return {id, code: said.exitCode as number, text: String(said.stdout ?? "") + String(said.stderr ?? "")};
}
const cards = (b: Bridge) => (b.seen["чат " + OWNER] as any[] ?? []).filter(m => m.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith?.("oa:"));
const TEXT = "**Нужно право записи**\n\nЗадача: [перевести приложения](https://task.example/1)\n\nКуда:\n- shop-web\n- billing-api";

test("a question from a group: the headline is bold, the bridge's line links the request, the buttons are the agent's; a press comes back as «да»", () => bench(async b => {
  const {id, code, text} = await ask(b, MIRA, GROUP, "--request", "<id>", "--text", TEXT, "--yes", "Выдал, проверь", "--no", "Не давать");
  assert.equal(code, 0, text);
  const [card] = cards(b);
  assert.equal(card.parse_mode, "HTML");
  assert.match(card.text, new RegExp(`^<b>Нужно право записи</b>\\n\\nКто просит: Мира, в группе <a href="https://t\\.me/c/1/${id}">«Стройка»</a>, сегодня в \\d\\d:\\d\\d\\n` +
    `Задача: <a href="https://task\\.example/1">перевести приложения</a>\\n\\nКуда:\\n• shop-web\\n• billing-api$`));
  assert.deepEqual(card.reply_markup.inline_keyboard[0].map((x: any) => x.text), ["Выдал, проверь", "Не давать"]);
  let turn = "";
  b.agent = (input: any) => { turn = JSON.stringify(input ?? ""); return [{after: 1000, say: "Проверил."}]; };
  b.press(OWNER, "Выдал, проверь"); await b.pass(25_000);
  const seen = JSON.stringify(b.seen["чат " + OWNER]);
  assert.match(seen, /Ответ: Выдал, проверь/); assert.match(seen, /Принято, делаю/);
  assert.match(JSON.stringify([turn, b.threads.get("thr_group")]), /«да» — кнопка «Выдал, проверь»/);
}));

test("from a person's own chat the place is named without a link; nobody named — only the place", () => bench(async b => {
  own(b);
  assert.equal((await ask(b, MIRA, MIRA, "--request", "<id>", "--text", "Дать доступ?")).code, 0);
  assert.match(cards(b)[0].text, /^Дать доступ\?\n\nКто просит: Мира, в личке со мной, сегодня в \d\d:\d\d$/);
  assert.deepEqual(cards(b)[0].reply_markup.inline_keyboard[0].map((x: any) => x.text), ["Да", "Нет"], "without words of its own — as before");
  assert.equal((await ask(b, MIRA, MIRA, "--text", "Закрыть задачу?")).code, 0);
  assert.equal(cards(b)[1].text, "Закрыть задачу?\n\nВопрос из лички «Мира»");
}));

test("nothing about a person's own chat reaches a group: the request must be of the same chat, and a refused question leaves nothing open", () => bench(async b => {
  own(b);
  const dm = b.say(MIRA, "личная просьба"); await b.pass(25_000);
  assert.ok((b.seen["чат " + MIRA] ?? []).length, "the private message was taken");
  const before = cards(b).length, open = () => b.rows(`send:ask:${BOT}:`).length;
  assert.match((await ask(b, MIRA, GROUP, "--request", String(dm), "--text", "Можно?")).text, /request_message_not_in_this_chat/);
  assert.match((await ask(b, MIRA, GROUP, "--text", "Можно?\nКто просит: Хозяин")).text, /asker_line_is_the_bridges/);
  assert.match((await ask(b, MIRA, GROUP, "--text", "Можно?", "--yes", "Выдал")).text, /button_labels_go_together/);
  assert.equal(cards(b).length, before); assert.equal(open(), 0);
  assert.ok(!JSON.stringify(b.seen["чат " + GROUP] ?? []).includes("личк"));
}));

test("buttons with words need a question to the owner", () => bench(async b => {
  let said: any[] = [];
  b.agent = () => [{after: 1700, run: async () => { for (const words of [["--person", "Мира", "--ask"], ["--person", "Мира"]])
    said.push(await b.cli("thr_owner", "send", ...words, "--text", "Готово?", "--yes", "Готово", "--no", "Ещё нет")); }, tool: {type: "commandExecution"}}, {after: 1000, say: "NO_REPLY"}];
  b.say(OWNER, "спроси Миру"); await b.pass(25_000);
  assert.match(said[0].stderr, /button_labels_only_for_the_owner/); assert.match(said[1].stderr, /button_labels_only_with_ask/);
  assert.deepEqual(b.rows(`send:ask:${BOT}:`), []); assert.ok(!b.seen["чат " + MIRA]);
}));

test("a question with a file has its buttons too, under the file; a person without access is marked", () => bench(async b => {
  writeFileSync(join(b.dir, "outputs", "a.csv"), "a");
  const asked = await ask(b, GUEST, GROUP, "--request", "<id>", "--text", "Отправить смету?", "--file", "<dir>/outputs/a.csv", "--yes", "Отправить", "--no", "Не надо");
  assert.equal(asked.code, 0, asked.text);
  const [card] = cards(b);
  assert.equal(card.method, "sendDocument");
  assert.match(card.caption, /^Отправить смету\?\n\nКто просит: Гость \(без доступа к агенту\), в группе <a /);
  b.agent = () => [{after: 1000, say: "Отправил."}];
  b.press(OWNER, "Отправить"); await b.pass(25_000);
  assert.match(JSON.stringify(b.seen["чат " + OWNER]), /Ответ: Отправить/);
}, {installKind: "employee", leadsChatsByDefault: "no"}));
