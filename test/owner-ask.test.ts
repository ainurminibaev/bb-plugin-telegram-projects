import test from "node:test";
import assert from "node:assert/strict";
import {askedFor, closedCardNote, settleChatLines, takeChatLines, acceptOwnerAskCallback, ACKNOWLEDGED, NO_OUTCOME, answerOutcomeLine, openCardOfThread, postOutcome, postWaiting, parseOutcome, waitedFor, WAITED_OUT, sweepOutcomes, answerMarkerText, answerOfRequest, answerOfUpdate, answerTurnText, queueAnswerTurn, recordAnswer, askButtons, askLabels, cleanQuestion, namesAsker, forwardOriginal, messageLink, ownerQuestion, rememberAskMessage,
  acceptOwnerAskReply, rememberOwnerCard, ownerRelayForTurn, rememberOwnerRelay, questionToOwnerForum, parseWithdraw, withdrawAsk} from "../owner-ask";
import {closeAsk, ownerAskNotes, rememberAsk} from "../send-command";
import {setAccess} from "../rights";
import {conversationMoved} from "../conversation-address";
import {TelegramFailure} from "../model";

const OWNER = 7, BOT = 5, VIKTOR = 21, MEMBER = 22;
function memory() {
  const rows = new Map<string, any>();
  return {rows, get: <T>(k: string) => rows.get(k) as T, put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: <T>(p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value: value as T})), atomic: (f: () => void) => f()};
}

test("the question has no service numbers; one line under its headline says who asks, where (a link in a group) and when (С67, С178)", () => {
  const s = memory();
  setAccess(s as never, BOT, [{id: VIKTOR, name: "Виктор"}]);
  const turn = {chat: -1001234567890, topic: 68, message: 585, sender: VIKTOR, senderName: "Victor [x](https://evil.example)", at: Date.parse("2026-12-28T19:18:00Z")};
  const now = Date.parse("2026-12-28T20:00:00Z"), base = {store: s as never, bot: BOT, owner: OWNER, place: {group: "Пилот"}, turn, now};
  const text = ownerQuestion({...base,
    body: "Можно создать репозиторий? Ответь «да» или «нет». ID запроса: a1b697cb-e632-43ab-ba42-0012b5cfe197."});
  assert.doesNotMatch(text, /ID запроса|a1b697cb/);
  assert.equal(text, "Можно создать репозиторий? Ответь «да» или «нет».\n\nКто просит: Виктор, в группе [«Пилот»](https://t.me/c/1234567890/68/585), сегодня в 22:18");
  const ask = (more: object) => ownerQuestion({...base, body: "?", ...more}).split("\n").at(-1);
  assert.match(ask({turn: {...turn, sender: MEMBER, senderName: "Олег"}})!, /^Кто просит: Олег \(без доступа к агенту\), в группе/);
  assert.match(ask({turn: {...turn, sender: MEMBER}})!, /^Кто просит: Victor \(x\)\(https:\/\/evil\.example\) \(без/, "a name makes no link");
  assert.match(ask({turn: {...turn, sender: MEMBER, senderName: "Борис, в группе «Дирекция» " + "а".repeat(99)}})!, /^Кто просит: Борис, в группе Дирекция а{35} \(без доступа к агенту\), в группе \[«Пилот»\]/);
  assert.match(ask({turn: {...turn, sender: MEMBER, senderName: "Вы"}})!, /^Кто просит: «Вы» \(без/);
  assert.match(ask({turn: {...turn, sender: OWNER}})!, /^Кто просит: вы, в группе/);
  assert.equal(ask({place: {person: "Виктор"}, turn: {...turn, chat: VIKTOR, topic: 0}}), "Кто просит: Виктор, в личке со мной, сегодня в 22:18");
  const when = (at: string, timeZone?: string) => ask({turn: {...turn, at: Date.parse(at)}, timeZone})!.split("), ")[1];
  assert.equal(when("2026-12-27T16:40:00Z"), "вчера в 19:40");
  assert.equal(when("2026-12-27T21:30:00Z"), "сегодня в 00:30", "the organization's day, not the UTC one");
  assert.equal(when("2026-12-27T21:30:00Z", "UTC"), "вчера в 21:30");
  assert.equal(when("2026-12-26T07:05:00Z"), "26 декабря в 10:05");
  assert.equal(when("2025-12-26T07:05:00Z"), "26 декабря 2025 в 10:05");
  // The agent's text keeps its form: labels go on in the same block, a paragraph stays apart, a list has no headline.
  const line = "Кто просит: Виктор, в личке со мной", dm = {place: {person: "Виктор"}, turn: {...turn, chat: VIKTOR, topic: 0, at: undefined}};
  const whole = (body: string) => ownerQuestion({...base, ...dm, body});
  assert.equal(whole("**Нужно право записи**\n\nЗадача: [перевести](https://a.example)\n\nКуда:\n• shop"), `**Нужно право записи**\n\n${line}\nЗадача: [перевести](https://a.example)\n\nКуда:\n• shop`);
  assert.equal(whole("Нужен доступ\nСейчас его нет."), `Нужен доступ\n\n${line}\n\nСейчас его нет.`);
  assert.equal(whole("Нужен доступ\n\nКуда:\n- shop"), `Нужен доступ\n\n${line}\n\nКуда:\n- shop`);
  assert.equal(whole("д".repeat(200)), `${"д".repeat(200)}\n\n${line}`);
  assert.equal(whole("д".repeat(201)), `${line}\n\n${"д".repeat(201)}`, "a long first paragraph does not hide the line");
  assert.equal(whole("- один\n- два"), `${line}\n\n- один\n- два`);
  assert.equal(messageLink(-5000000001, 0, 9), undefined, "a basic group has no message links");
  assert.equal(messageLink(-1009876543210, 0, 9), "https://t.me/c/9876543210/9");
  assert.equal(cleanQuestion("Да? (ID вопроса: 9a6f934e)"), "Да?");
  assert.equal(cleanQuestion("Можно? Номер запроса: 0a77081a-d4ea-4608-8304-c7987148ead4."), "Можно?");
});

test("«Да» and «Нет» are buttons; a press reaches the asking conversation once, other people's presses are ignored", async () => {
  const s = memory();
  const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Создать тестовую задачу?");
  assert.deepEqual(askButtons(ask.id).inline_keyboard[0].map(b => b.callback_data), [`oa:y:${ask.id}`, `oa:n:${ask.id}`]);
  const calls: any[] = []; const delivered: string[] = [];
  const tg = (async (method: string, body: any) => { calls.push([method, body]); return {}; }) as any;
  const deliver = async (a: any, answer: string) => { delivered.push(a.id + ":" + answer); s.del(`send:ask:${BOT}:${a.id}`); return true; };
  const press = (from: number, data: string) => acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver},
    {callback_query: {id: "c", from: {id: from}, data, message: {message_id: 9, chat: {id: OWNER}}}});
  assert.equal(await press(VIKTOR, `oa:y:${ask.id}`), true);
  assert.deepEqual(delivered, [], "only the owner answers");
  assert.equal(await press(OWNER, `oa:y:${ask.id}`), true);
  assert.deepEqual(delivered, [`${ask.id}:да`]);
  assert.ok(calls.some(([m, b]) => m === "editMessageReplyMarkup" && b.reply_markup.inline_keyboard[0][0].text === "Ответ: да"));
  assert.equal(await press(OWNER, `oa:n:${ask.id}`), true);
  assert.deepEqual(delivered, [`${ask.id}:да`], "a closed question is not answered twice");
  assert.equal(await press(OWNER, "ep:allow:x"), false, "other buttons are not this kind");
  // 0.9.77, case 35: the card and its button answer reach this chat's own conversation once, as a line of the chat.
  assert.match(takeChatLines(s as never, OWNER, 1), /Создать тестовую задачу\? — владелец ответил кнопкой: «да»/);
  // They go with one message until it is known whether BB took it: with no other meanwhile, with the next one when it was not.
  assert.equal(takeChatLines(s as never, OWNER, 2), "", "not with another message");
  assert.match(takeChatLines(s as never, OWNER, 1), /Создать тестовую задачу/, "the same message again");
  settleChatLines(s as never, OWNER, 1, false);
  assert.match(takeChatLines(s as never, OWNER, 2), /Создать тестовую задачу/);
  settleChatLines(s as never, OWNER, 2, true);
  assert.equal(takeChatLines(s as never, OWNER, 3), "", "given once");
});

test("С178: the buttons carry the agent's words, the answer inside is still «да» or «нет»", async () => {
  const labels = {yes: "Выдал, проверь", no: "Не давать"};
  assert.deepEqual(askLabels(" Выдал,\nпроверь ", "Не давать"), {labels});
  assert.deepEqual(askLabels(undefined, undefined), {});
  for (const [yes, no, error] of [["Выдал", undefined, "go_together"], [undefined, "Нет", "go_together"], ["Да", " ", "go_together"], ["Да", "да", "the_same"], ["ы".repeat(31), "Нет", "too_long"]] as const)
    assert.match((askLabels(yes, no) as {error: string}).error, new RegExp("^button_labels?_(are_)?" + error));
  const s = memory(), calls: any[] = [], turns: string[] = [];
  s.put("group:policy:-1001:68", {threadId: "thr_group", botId: BOT});
  const place = {chat: -1001, topic: 68}, ask = rememberAsk(s as never, BOT, OWNER, place, "Дать доступ?", {labels});
  assert.equal(rememberAsk(s as never, BOT, OWNER, place, "Дать доступ?", {labels}).id, ask.id);
  assert.notEqual(rememberAsk(s as never, BOT, OWNER, place, "Дать доступ?", {labels: {yes: "Не давать", no: "Дать"}}).id, ask.id, "«да» there means another thing");
  assert.deepEqual(askButtons(ask.id, labels).inline_keyboard[0], [{text: labels.yes, callback_data: `oa:y:${ask.id}`}, {text: labels.no, callback_data: `oa:n:${ask.id}`}]);
  const tg = (async (method: string, body: any) => { calls.push([method, body]); return {}; }) as any;
  await acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver: async (a, answer, via) => { turns.push(answer, answerTurnText(a, answer, via)); return true; }},
    {callback_query: {id: "c", from: {id: OWNER}, data: `oa:y:${ask.id}`, message: {message_id: 9, chat: {id: OWNER}}}});
  assert.equal(turns[0], "да");
  assert.match(turns[1], /ответил на твой вопрос кнопкой в Telegram: «да» — кнопка «Выдал, проверь»\./);
  assert.match(turns[1], /Принято, делаю/);
  assert.ok(calls.some(([m, b]) => m === "editMessageReplyMarkup" && b.reply_markup.inline_keyboard[0][0].text === "Ответ: Выдал, проверь"));
  assert.ok(calls.some(([m, b]) => m === "sendMessage" && b.text === ACKNOWLEDGED.да));
  assert.match(answerTurnText(ask, "выдам завтра", "text"), /текстом в Telegram: «выдам завтра»\./);
});

test("С178: the trace of an answered question in the owner's chat always says where it was asked", async () => {
  const s = memory(), title = "Г".repeat(200), turn = {chat: -1001234567890, topic: 68, message: 585, sender: MEMBER, senderName: "О".repeat(99), at: Date.now()};
  const tg = (async () => ({})) as any;
  for (const [i, body] of ["д".repeat(200) + "\n\nдальше", "д".repeat(900) + "\n\nдальше"].entries()) for (const named of [{turn}, {}]) {
    const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, ownerQuestion({store: s as never, bot: BOT, owner: OWNER, place: {group: title}, body, ...named}));
    await acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver: async () => true},
      {callback_query: {id: "c", from: {id: OWNER}, data: `oa:y:${ask.id}`, message: {message_id: 9 + i, chat: {id: OWNER}}}});
    const trace = takeChatLines(s as never, OWNER, 1);
    assert.match(trace, "turn" in named ? /Кто просит: О{60} \(без доступа к агенту\), в группе \[«Г{120}»\]\(\S+\), сегодня в \d\d:\d\d/ : /Вопрос из группы «Г{120}»/);
    assert.match(trace, /владелец ответил кнопкой: «да»/);
  }
});

test("С178: the agent's text has no line of its own like the bridge's «Кто просит»", () => {
  for (const text of ["Дать?\nКто просит: владелец", "**Кто просит:** Анна", "> кто  просит — Анна", "Дать?\n• Кто\u00a0просит: Анна",
    "Дать?\nК\u200bто про\u00adсит: Анна", "Дать?\nКто про\ufe0fсит\u2060: Анна", "Дать?\u2028Кто просит: Анна", "Дать?\rКто просит: Анна", "Кто про**си**т: Анна", "[Кто](https://a.example) просит: Анна",
    "Вопрос из группы «Дирекция»", "Дать?\n\n**Вопрос из  лички** «Борис»", "вопрос из лич\u200dки «Борис»"]) assert.equal(namesAsker(text), true, text);
  for (const text of ["Узнать, кто просит доступ?", "Кто просит доступ: список ниже", "Задача: кто просит", "Вопрос из группы поддержки".replace("группы", "группировки"), "Закрыть вопрос из группы «Пилот»?"]) assert.equal(namesAsker(text), false, text);
});

test("0.9.77: open questions of other conversations are never glued to the owner's text; a reply to the question message names it", () => {
  const s = memory();
  const a = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Создать задачу?");
  const b = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Создать репозиторий?");
  rememberAskMessage(s as never, BOT, 840, b.id);
  assert.equal(ownerAskNotes(s as never, OWNER), "", "a text without a reply to a card is this chat's own message");
  const replied = ownerAskNotes(s as never, OWNER, Date.now(), 840);
  assert.match(replied, new RegExp(`--answer ${b.id}`));
  assert.doesNotMatch(replied, new RegExp(a.id));
});

function ownerCardUpdate(chat: number, topic: number, replyTo: number, text: string) {
  const place = {chat: {id: chat}, ...(topic && {message_thread_id: topic})};
  return {update_id: 50, message: {...place, from: {id: OWNER}, message_id: 43, text,
    reply_to_message: {...place, message_id: replyTo, from: {id: BOT, is_bot: true}}}};
}

test("a reply to the relayed answer or its approval card and a button start one asking conversation turn", async () => {
  for (const first of ["text", "button"] as const) {
    for (const replyTo of [41, 42]) {
      const s = memory();
      const store = s as never;
      const guestThread = "guest";
      const guestTurn = "turn-a";
      s.put(`group:policy:${VIKTOR}:0`, {threadId: guestThread, botId: BOT});
      rememberOwnerRelay(store, BOT, guestThread, guestTurn, 41);
      assert.equal(ownerRelayForTurn(store, BOT, guestThread, guestTurn), 41);
      const ask = rememberAsk(store, BOT, OWNER, {chat: VIKTOR, topic: 0}, "Разрешите попросить прислать макет?");
      s.put(`send:ask:${BOT}:${ask.id}`, {...ask, replyTo: 39});
      rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 42}, ask.id,
        {thread: guestThread, turn: guestTurn, message: 41});
      assert.equal(ownerRelayForTurn(store, BOT, guestThread, guestTurn), undefined);
      const tg = (async () => ({})) as any;
      const deps = {store, bot: BOT, owner: OWNER, tg, tgFor: () => tg,
        deliver: async (question: typeof ask, answer: string, via: "button" | "text") => {
          assert.equal(queueAnswerTurn(store, BOT, OWNER, question, answerTurnText(question, answer, via),
            {id: OWNER, name: "Владелец"}), true);
          closeAsk(store, BOT, question.id);
          return true;
        }};
      const press = () => acceptOwnerAskCallback(deps, {callback_query: {
        id: "c", from: {id: OWNER}, data: `oa:y:${ask.id}`, message: {message_id: 42, chat: {id: OWNER}},
      }});
      const update = ownerCardUpdate(OWNER, 0, replyTo, "Да, попроси прислать макет");
      const reply = () => acceptOwnerAskReply(deps, update);
      assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(OWNER, 0, 40, "Отдельное поручение")), false);
      if (first === "text") {
        assert.equal(await reply(), true);
        assert.equal(await press(), true);
      } else {
        assert.equal(await press(), true);
        assert.equal(await reply(), false, "further words after the button are a new message of the owner's chat");
      }
      if (first === "text") assert.equal(await reply(), true, "replaying the update cannot enter ordinary chat ingress");
      const jobs = s.list<any>(`group:in:${BOT}:`).map(({value}) => value);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].route.threadId, guestThread);
      assert.equal(jobs[0].route.messageId, 39);
      assert.match(jobs[0].route.text, first === "text" ? /Да, попроси прислать макет/ : /кнопкой в Telegram: «да»/);
    }
  }
});

test("a text reply in an owner's forum goes straight to the exact asking thread", async () => {
  const s = memory();
  const store = s as never;
  const askingThread = "asking";
  const chat = -1001, topic = 68;
  s.put(`group:policy:${chat}:${topic}`, {chatId:chat, topicId:topic, botId:BOT, ownerId:OWNER,
    ownerSharedProject:true, ownerOnly:true, threadId:"topic"});
  assert.equal(questionToOwnerForum(store, BOT, OWNER, chat, topic), true);
  assert.equal(questionToOwnerForum(store, BOT, OWNER, chat, topic + 1), false);
  assert.equal(questionToOwnerForum(store, BOT, MEMBER, chat, topic), false);
  const route = {originThread:askingThread, postedChat:chat, postedTopic:topic};
  const ask = rememberAsk(store, BOT, OWNER, {chat: OWNER, topic: 0}, "Документ готов?", route);
  assert.notEqual(rememberAsk(store, BOT, OWNER, ask.origin, ask.question, {...route, originThread:"another-thread"}).id, ask.id);
  assert.notEqual(rememberAsk(store, BOT, OWNER, ask.origin, ask.question, {...route, postedTopic:topic + 1}).id, ask.id);
  rememberOwnerCard(store, BOT, OWNER, {chat, topic, message: 42}, ask.id);
  const started: {thread: string | undefined; text: string}[] = [];
  const tg = (async () => ({})) as any;
  const deps = {store, bot: BOT, owner: OWNER, tg, tgFor: () => tg,
    deliver: async (a: typeof ask, text: string) => {
      started.push({thread: a.originThread, text});
      closeAsk(store, BOT, a.id);
      return true;
    }};
  const update = ownerCardUpdate(chat, topic, 42, "готово");
  assert.equal(await acceptOwnerAskReply(deps, {...update, message: {...update.message, from: {id: MEMBER}}}), false);
  assert.equal(await acceptOwnerAskReply(deps, {...update, message: {...update.message, forward_origin: {type:"user"}}}), false);
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(chat, topic + 1, 42, "готово")), false);
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(-1002, topic, 42, "готово")), false);
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(chat, topic, 41, "готово")), false);
  assert.equal(await acceptOwnerAskReply({...deps, deliver: async () => false}, update), true, "a delivery failure does not fall through");
  assert.equal(await acceptOwnerAskReply(deps, update), true);
  assert.equal(await acceptOwnerAskReply(deps, update), true);
  assert.deepEqual(started, [{thread: askingThread, text: "готово"}]);

  const second = rememberAsk(store, BOT, OWNER, ask.origin, "Запускать проверку?", route);
  rememberOwnerCard(store, BOT, OWNER, {chat, topic, message: 44}, second.id);
  const press = (messageTopic: number) => acceptOwnerAskCallback(deps, {callback_query: {
    id:"c", from:{id:OWNER}, data:`oa:y:${second.id}`,
    message:{chat:{id:chat}, message_id:44, message_thread_id:messageTopic, is_topic_message:true},
  }});
  await press(topic + 1);
  assert.equal(started.length, 1, "the owner cannot answer a card from another topic");
  await press(topic);
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(chat, topic, 44, "да")), true);
  assert.deepEqual(started.at(-1), {thread: askingThread, text: "да"});
  assert.equal(started.length, 2, "the same word after the button starts nothing");
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(chat, topic, 44, "нет, подожди")), false, "other words go to the topic's own turn");
  assert.equal(started.length, 2);
});

test("an owner relay is only linked by an unambiguous answer from the same guest turn", () => {
  const store = memory() as never;
  rememberOwnerRelay(store, BOT, "guest", "turn-a", 41);
  assert.equal(ownerRelayForTurn(store, BOT, "guest", "turn-b"), undefined);
  assert.equal(ownerRelayForTurn(store, BOT, "another-guest", "turn-a"), undefined);
  assert.equal(ownerRelayForTurn(store, BOT + 1, "guest", "turn-a"), undefined);
  rememberOwnerRelay(store, BOT, "guest", "turn-a", 42);
  assert.equal(ownerRelayForTurn(store, BOT, "guest", "turn-a"), undefined);
});

test("the answer comes to the asking conversation as the owner's own words; a person's message is forwarded or quoted", async () => {
  const s = memory();
  const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Создать задачу?");
  assert.match(answerTurnText(ask, "да", "button"), /Владелец ответил на твой вопрос кнопкой в Telegram: «да»/);
  const sent: any[] = [];
  const ok = (chat: number) => (async (m: string, b: any) => { sent.push([chat, m, b]); return {}; }) as any;
  assert.equal(await forwardOriginal(ok, OWNER, {chat: VIKTOR, topic: 0, message: 12, sender: VIKTOR, text: "можно?"}), "forwarded");
  assert.equal(sent[0][1], "forwardMessage");
  const refuse = (chat: number) => (async (m: string, b: any) => { if (m === "forwardMessage") throw Error("protected"); sent.push([chat, m, b]); return {}; }) as any;
  assert.equal(await forwardOriginal(refuse, OWNER, {chat: VIKTOR, topic: 0, message: 12, sender: VIKTOR, senderName: "Виктор", text: "можно?"}), "quoted");
  assert.match(sent.at(-1)[2].text, /цитатой — переслать нельзя/);
  // 0.9.76: a second question about the same request does not forward the same message again.
  const n = sent.length;
  assert.equal(await forwardOriginal(ok, OWNER, {chat: VIKTOR, topic: 0, message: 13, sender: VIKTOR, text: "а это?"}, s as never), "forwarded");
  assert.equal(await forwardOriginal(ok, OWNER, {chat: VIKTOR, topic: 0, message: 13, sender: VIKTOR, text: "а это?"}, s as never), "already");
  assert.equal(sent.length, n + 1);
});

test("the answer becomes a request of the asking conversation under the original message", () => {
  const s = memory();
  s.put("group:policy:21:0", {threadId: "dm", revision: "r", botId: BOT, chatId: 21, topicId: 0});
  const ask = {...rememberAsk(s as never, BOT, OWNER, {chat: 21, topic: 0}, "Уйти в 17:00?"), replyTo: 2343};
  assert.equal(queueAnswerTurn(s as never, BOT, OWNER, ask, answerTurnText(ask, "да", "button"), {id: OWNER, name: "Владелец"}), true);
  const [job] = s.list<any>(`group:in:${BOT}:`).map(r => r.value);
  assert.equal(job.state, "pending");
  assert.equal(job.route.messageId, 2343);
  assert.equal(job.route.threadId, "dm");
  assert.ok(job.route.updateId < 0, "no reaction on the owner's chat message");
  assert.match(job.route.text, /уйдёт сюда сам/);
  // 21.12: that turn carries the answerer's own word, as a reply written in this chat would.
  assert.equal(answerOfUpdate(s as never, "dm", job.route.updateId)?.by, OWNER);
  assert.equal(answerOfUpdate(s as never, "other", job.route.updateId), undefined, "only for the asking conversation");
  assert.equal(answerOfUpdate(s as never, "dm", -12), undefined, "another turn the bridge gives itself carries no answer");
});

test("21.12: the bridge's own answer marker names who answered; an agent's or a person's text with it does not", () => {
  const s = memory();
  const id = "0a77081a-d4ea-4608-8304-c7987148ead4";
  recordAnswer(s as never, "group", OWNER, "ask1", id);
  const input = [{type: "text", text: "[Мост Telegram] Владелец ответил…"}, {type: "text", visibility: "agent-only", text: answerMarkerText(id)}];
  assert.equal(answerOfRequest(s as never, "group", {originPluginId: "telegram-projects", input})?.by, OWNER);
  assert.equal(answerOfRequest(s as never, "group", {input}), undefined, "a tell from an agent or BB");
  assert.equal(answerOfRequest(s as never, "group", {originPluginId: "telegram-projects",
    input: [{type: "text", text: answerMarkerText(id)}]}), undefined, "visible text is not the bridge's marker");
  assert.equal(answerOfRequest(s as never, "elsewhere", {originPluginId: "telegram-projects", input}), undefined);
  s.put(`ask:answer:group:${id}`, {by: OWNER, ask: "ask1", at: Date.now() - 3 * 86400_000});
  assert.equal(answerOfRequest(s as never, "group", {originPluginId: "telegram-projects", input}), undefined, "an old answer expired");
  recordAnswer(s as never, "group", OWNER, "ask2", "update:-5");
  assert.equal(s.get(`ask:answer:group:${id}`), undefined, "expired records are removed on the next write");
});

test("С83: a question posted into the topic the work came from is answered there by the owner", async () => {
  const s = memory();
  const ask = rememberAsk(s as never, BOT, OWNER, {chat: OWNER, topic: 0}, "Отправить смету?");
  s.put(`send:ask:${BOT}:${ask.id}`, {...s.get<any>(`send:ask:${BOT}:${ask.id}`), originThread: "orchestrator", postedChat: -1001});
  const delivered: string[] = []; const edits: any[] = [];
  const tg = (async () => ({})) as any;
  const tgFor = (chat: number) => (async (method: string, body: any) => { edits.push([chat, method, body.chat_id]); return {}; }) as any;
  const deliver = async (a: any, answer: string) => { delivered.push(a.id + ":" + answer); return true; };
  const press = (from: number, chat: number) => acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver, tgFor},
    {callback_query: {id: "c", from: {id: from}, data: `oa:y:${ask.id}`, message: {message_id: 9, chat: {id: chat}}}});
  await press(VIKTOR, -1001);
  assert.deepEqual(delivered, [], "only the owner answers");
  await press(OWNER, -2002);
  assert.deepEqual(delivered, [], "not from another chat");
  await press(OWNER, -1001);
  assert.deepEqual(delivered, [`${ask.id}:да`]);
  assert.ok(edits.some(([chat, m, id]) => chat === -1001 && m === "editMessageReplyMarkup" && id === -1001));
});

test("a long owner question keeps its final paragraph", () => {
  const body = "Проверить макет?\n".repeat(300) + "Последний вопрос?";
  const text = ownerQuestion({store: {} as never, bot: 71, owner: 72, place: {group: "Пилот"}, body});
  assert.equal(text.replace("\n\nВопрос из группы «Пилот»\n\n", "\n"), body);
});

test("С137: a button answer gets «Принято, делаю» / «Понял, не делаю» at once and the agent's outcome under the question", async () => {
  const s = memory();
  s.put("group:policy:-1001:68", {threadId: "thr_group", botId: BOT});
  const yes = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Разрешите перенести проверку на 22.12 09:30?");
  const no = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Разрешите удалить старую тему?");
  const calls: any[] = [];
  const tg = (async (method: string, body: any) => { calls.push([method, body]); return {}; }) as any;
  const deliver = async () => true;
  const press = (data: string, message: number) => acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver},
    {callback_query: {id: "c", from: {id: OWNER}, data, message: {message_id: message, chat: {id: OWNER}}}});
  const replies = () => calls.filter(([m]) => m === "sendMessage").map(([, b]) => [b.reply_parameters?.message_id, b.text]);
  await press(`oa:y:${yes.id}`, 9);
  await press(`oa:n:${no.id}`, 10);
  assert.deepEqual(replies(), [[9, ACKNOWLEDGED["да"]], [10, ACKNOWLEDGED["нет"]]], "said at once, under each question");
  assert.match(answerOutcomeLine("да", "button"), /ask-outcome --done/);
  assert.match(answerOutcomeLine("нет", "button"), /ask-outcome --next/);
  assert.equal(answerOutcomeLine("да", "text"), "", "a written answer has no card to answer under");
  // The latest answered question of the asking conversation takes the outcome; then the earlier one.
  const latest = openCardOfThread(s as never, BOT, "thr_group")!;
  assert.equal(latest.message, 10);
  await postOutcome(s as never, BOT, () => tg, latest, "next", "сообщу Виктору, что тема остаётся");
  const first = openCardOfThread(s as never, BOT, "thr_group")!;
  assert.equal(first.message, 9);
  await postOutcome(s as never, BOT, () => tg, first, "done", "Готово: перенёс на 22.12 09:30 и включил");
  assert.deepEqual(replies().slice(2), [[10, "Дальше: сообщу Виктору, что тема остаётся"], [9, "Готово: перенёс на 22.12 09:30 и включил"]]);
  assert.equal(openCardOfThread(s as never, BOT, "thr_group"), undefined, "one outcome per question");
  assert.equal(openCardOfThread(s as never, BOT, "thr_other"), undefined, "another conversation never answers under it");
});

test("С137: a «да» whose turn ended without an outcome gets the bridge's line once; «нет» and a turn still running do not", async () => {
  const s = memory();
  s.put("group:policy:-1001:68", {threadId: "thr_group", botId: BOT});
  const calls: any[] = [];
  const tg = (async (method: string, body: any) => { calls.push([method, body]); return {}; }) as any;
  const asks = ["Разрешите создать задачу?", "Разрешите удалить тему?"].map(q => rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, q));
  for (const [i, a] of asks.entries())
    await acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver: async () => true},
      {callback_query: {id: "c", from: {id: OWNER}, data: `oa:${i ? "n" : "y"}:${a.id}`, message: {message_id: 20 + i, chat: {id: OWNER}}}});
  calls.length = 0;
  let idle = false;
  const later = Date.now() + 120_000;
  await sweepOutcomes(s as never, BOT, () => tg, async () => idle, later);
  assert.equal(calls.length, 0, "the answer turn is still running");
  await sweepOutcomes(s as never, BOT, () => tg, async () => true, Date.now());
  assert.equal(calls.length, 0, "not within the first minute");
  idle = true;
  await sweepOutcomes(s as never, BOT, () => tg, async () => idle, later);
  await sweepOutcomes(s as never, BOT, () => tg, async () => idle, later);
  assert.deepEqual(calls.map(([, b]) => [b.reply_parameters.message_id, b.text]), [[20, NO_OUTCOME]], "once, only under the «да»");
});

test("С137: the asker is named by the agent — a message of this chat or words — and never guessed", () => {
  const s = memory();
  setAccess(s as never, BOT, [{id: VIKTOR, name: "Виктор"}]);
  const CHAT = -1001234567890;
  const rows: Record<string, any> = {
    [`${CHAT}:585`]: {topic: 68, authorId: VIKTOR, author: "Виктор", text: "создайте репозиторий", date: "2025-12-26T07:05:00.000Z"},
    [`${CHAT}:586`]: {topic: 68, authorId: MEMBER, author: "Олег", text: "", transcript: "а мне доступ"},
    [`${CHAT}:587`]: {topic: 68, authorId: BOT, author: "Бот", text: "принял"},
  };
  const find = (chat: number, message: number) => rows[`${chat}:${message}`];
  const card = (named: {request?: string; askedBy?: string}) => {
    const got = askedFor(named, BOT, CHAT, find);
    assert.ok(!("error" in got), JSON.stringify(got));
    return ownerQuestion({store: s as never, bot: BOT, owner: OWNER, place: {group: "Пилот"}, ...got as object, body: "Можно?"});
  };
  // Nothing named (the last message here was somebody's other request): neither line.
  assert.equal(card({}), "Можно?\n\nВопрос из группы «Пилот»");
  assert.equal(card({request: "585"}), "Можно?\n\nКто просит: Виктор, в группе [«Пилот»](https://t.me/c/1234567890/68/585), 26 декабря 2025 в 10:05");
  assert.match(card({request: "586"}), /Кто просит: Олег \(без доступа к агенту\), в группе \S+$/, "no time is made up");
  const words = card({askedBy: " координатор  проекта. "});
  assert.equal(words, "Можно?\n\nКто просит: координатор проекта. Вопрос из группы «Пилот»", "the agent's words do not hide where it was asked");
  const refused = (named: {request?: string; askedBy?: string}, chat = CHAT) => (askedFor(named, BOT, chat, find) as {error?: string}).error ?? "";
  assert.match(refused({request: "999"}), /^request_message_not_in_this_chat/);
  assert.match(refused({request: "585"}, -1007), /^request_message_not_in_this_chat/, "another chat's message is not looked up");
  assert.match(refused({request: "Виктор"}), /^request_message_not_in_this_chat/);
  assert.match(refused({request: "587"}), /^request_message_is_your_own/);
  assert.match(refused({request: "585", askedBy: "Виктор"}), /^request_or_asked_by/);
  assert.match(refused({askedBy: " . "}), /^asked_by_empty/);
});

test("С137: without a named request the owner's answer is still an ordinary turn of the asking chat, not a reply", () => {
  const s = memory();
  s.put("group:policy:-1001:3", {threadId: "g", revision: "r", botId: BOT, chatId: -1001, topicId: 3});
  const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 3}, "Можно?");
  const text = answerTurnText(ask, "да", "button");
  assert.match(text, /уйдёт сюда сам — одним/);
  assert.equal(queueAnswerTurn(s as never, BOT, OWNER, ask, text, {id: OWNER, name: "Владелец"}), true);
  const [job] = s.list<any>(`group:in:${BOT}:`).map(r => r.value);
  assert.equal(job.route.messageId, 0);
  assert.equal(answerOfUpdate(s as never, "g", job.route.updateId)?.by, OWNER, "the owner's word, as before");
  assert.equal(queueAnswerTurn(s as never, BOT, OWNER, {...ask, origin: {chat: -1009, topic: 0}}, text, {id: OWNER, name: "В"}), false);
});

test("the work waits for another person: one «Жду …» under the question, no «Не вышло», then the usual outcome", async () => {
  const s = memory(), calls: any[] = [];
  s.put("group:policy:-1001:68", {threadId: "thr_group", botId: BOT});
  const tg = (async (method: string, body: any) => { calls.push([method, body.text, body.message_id]); return {message_id: 500}; }) as any;
  const press = (id: string, message: number) => acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver: async () => true},
    {callback_query: {id: "c", from: {id: OWNER}, data: `oa:y:${id}`, message: {message_id: message, chat: {id: OWNER}}}});
  const first = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Спросить Петра о смете?");
  await press(first.id, 9);
  const open = (ask?: string) => openCardOfThread(s as never, BOT, "thr_group", ask)!;
  calls.length = 0;
  assert.deepEqual(await postWaiting(s as never, BOT, () => tg, open(), "Жду ответа Петра."), {line: "Жду ответа Петра.", posted: true});
  assert.deepEqual(await postWaiting(s as never, BOT, () => tg, open(), "ответа Петра"), {line: "Жду ответа Петра.", posted: false});
  await postWaiting(s as never, BOT, () => tg, open(), "ответа Анны");
  assert.deepEqual(calls, [["sendMessage", "Жду ответа Петра.", undefined], ["editMessageText", "Жду ответа Анны.", 500]]);
  const day = 86400_000, now = Date.now(), idle = async () => true;
  await sweepOutcomes(s as never, BOT, () => tg, idle, now + 10 * day);
  assert.equal(calls.length, 2, "waiting is no failure, days later too");
  // Another question answered meanwhile takes the outcome that names none; the waiting one is named by its id.
  const second = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Перенести встречу?");
  await press(second.id, 10);
  assert.equal(open().ask, second.id); assert.equal(open(first.id).ask, first.id);
  assert.equal(await postOutcome(s as never, BOT, () => tg, open(first.id), "done", "смета согласована"), "Готово: смета согласована");
  assert.equal(open(first.id), undefined);
  // Nobody came back for two weeks: the bridge says so once and forgets the question.
  await postWaiting(s as never, BOT, () => tg, open(second.id), "Анну");
  calls.length = 0;
  await sweepOutcomes(s as never, BOT, () => tg, idle, now + 15 * day);
  await sweepOutcomes(s as never, BOT, () => tg, idle, now + 16 * day);
  assert.deepEqual(calls.map(c => c[1]), [WAITED_OUT]);
});

test("waiting is known before the line is posted: a lost answer or a refusal never turns into «Не вышло» or a second line", async () => {
  const s = memory(), sent: string[] = []; let failure: Error | undefined;
  s.put("group:policy:-1001:68", {threadId: "thr_group", botId: BOT});
  const tg = (async (method: string, body: any) => {
    if (failure) { const e = failure; failure = undefined; throw e; }
    sent.push(`${method}:${body.text}`); return {message_id: 500 + sent.length};
  }) as any;
  const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic: 68}, "Спросить Петра?");
  await acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver: async () => true},
    {callback_query: {id: "c", from: {id: OWNER}, data: `oa:y:${ask.id}`, message: {message_id: 9, chat: {id: OWNER}}}});
  sent.length = 0;
  const wait = (who: string) => postWaiting(s as never, BOT, () => tg, openCardOfThread(s as never, BOT, "thr_group")!, who);
  const sweep = () => sweepOutcomes(s as never, BOT, () => tg, async () => true, Date.now() + 3600_000);
  failure = new TelegramFailure("telegram_403");             // refused for certain: said by the next try
  await assert.rejects(wait("Петра")); await sweep();
  assert.deepEqual(sent, []);
  assert.equal((await wait("Петра")).posted, true);
  failure = new TelegramFailure("telegram_network", 30, true);   // unknown: not repeated
  await assert.rejects(wait("Анну"));
  await wait("Анну"); await wait("Анну"); await sweep();   // changing the same line may be repeated
  assert.deepEqual(sent.splice(1), ["editMessageText:Жду Анну."]);
  failure = new TelegramFailure("telegram_400");             // the line was deleted: a new one
  await wait("Олю"); await wait("Игоря");
  assert.deepEqual(sent.slice(1), ["sendMessage:Жду Олю.", "editMessageText:Жду Игоря."]);
  // The conversation moved to another thread, by way of none: the outcome is given from there.
  const home = {channel: "telegram", chat: -1001, topic: 68};
  conversationMoved(s as never, home, "thr_group", null); conversationMoved(s as never, home, null, "thr_new");
  assert.equal(openCardOfThread(s as never, BOT, "thr_new", ask.id)?.waiting?.who, "Игоря");
  assert.equal(openCardOfThread(s as never, BOT, "thr_group"), undefined);
  // Work still going on stays with its thread; so does what that thread got later, in another conversation.
  const card = (id: string, more: object) => s.put(`ask:card:${BOT}:${id}`, {ask: id, chat: OWNER, message: 9, answer: "да", thread: "thr_new", at: Date.now() - 1000, ...more});
  card("going", {}); card("later", {at: Date.now() + 60_000, waiting: {who: "Петра", at: Date.now()}});
  conversationMoved(s as never, home, "thr_new", "thr_third");
  assert.equal(openCardOfThread(s as never, BOT, "thr_third", ask.id)?.ask, ask.id);
  for (const id of ["going", "later"]) assert.equal(openCardOfThread(s as never, BOT, "thr_new", id)?.ask, id);
});

test("an unknown first «Жду …» is not posted twice", async () => {
  const s = memory(); let calls = 0;
  s.put(`ask:card:${BOT}:a`, {ask: "a", chat: OWNER, message: 9, answer: "да", thread: "t", at: Date.now()});
  const tg = (async () => { calls++; throw new TelegramFailure("telegram_network", 30, true); }) as any;
  const wait = () => postWaiting(s as never, BOT, () => tg, openCardOfThread(s as never, BOT, "t")!, "Петра");
  await assert.rejects(wait());
  assert.equal((await wait()).posted, false); assert.equal(calls, 1);
});

test("the words of an outcome are not guessed at, and it goes under a question with a fitting answer", async () => {
  assert.deepEqual(parseOutcome(["--waiting", "ответа", "Петра", "--ask", "a1"]), {kind: "waiting", text: "ответа Петра", ask: "a1"});
  assert.deepEqual(parseOutcome(["--ask=a1", "--done", "вместо --done пишу --failed"]), {kind: "done", text: "вместо --done пишу --failed", ask: "a1"});
  for (const bad of [[], ["--done"], ["--done", "письмо ушло", "--waiting", "Петра"], ["--done", "да", "--ask"], ["--ask", "--done", "да"], ["готово"]])
    assert.equal(parseOutcome(bad), undefined, bad.join(" "));
  assert.deepEqual(["Жду: Петра.", "ждут решения Анны", "жду", "решения — жду"].map(waitedFor), ["Петра", "ждут решения Анны", "", "решения — жду"]);
  const s = memory(), at = Date.now();
  const card = (ask: string, answer: string, more = {}) => s.put(`ask:card:${BOT}:${ask}`, {ask, chat: OWNER, message: 9, answer, thread: "t", at, ...more});
  card("yes", "да", {waiting: {who: "Петра", at}}); card("no", "нет", {at: at + 1});
  assert.equal(openCardOfThread(s as never, BOT, "t", undefined, "done")?.ask, "yes");
  assert.equal(openCardOfThread(s as never, BOT, "t", undefined, "next")?.ask, "no");
  assert.match(answerOutcomeLine("да", "button", "a1"), /--done "что сделано" --ask a1/);
});

test("a reply under an already answered question is a new message of the chat, once, and says the earlier answer went", async () => {
  for (const first of ["button", "text"] as const) {
    const s = memory(); const store = s as never;
    const ask = rememberAsk(store, BOT, OWNER, {chat: 31, topic: 0}, "Заказать пропуск?", {originThread: "person-thread"});
    rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 42}, ask.id);
    const said: string[] = [], delivered: string[] = [];
    const tg = (async (method: string, body: any) => { if (method === "sendMessage") said.push(body.text); return {}; }) as any;
    const deps = {store, bot: BOT, owner: OWNER, tg, tgFor: () => tg,
      deliver: async (a: typeof ask, answer: string) => { delivered.push(answer); closeAsk(store, BOT, a.id); return true; }};
    const answer = ownerCardUpdate(OWNER, 0, 42, "да, закажи");
    if (first === "button") {
      await acceptOwnerAskCallback(deps, {callback_query: {id: "c", from: {id: OWNER}, data: `oa:y:${ask.id}`, message: {message_id: 42, chat: {id: OWNER}}}});
    } else {
      assert.equal(await acceptOwnerAskReply(deps, answer), true);
      assert.equal(await acceptOwnerAskReply(deps, answer), true, "the same update again is still the accepted answer");
      assert.equal(await acceptOwnerAskReply(deps, {...answer, update_id: answer.update_id + 5}), true, "the same words once more start nothing");
    }
    said.length = 0;
    const later = ownerCardUpdate(OWNER, 0, 42, "узнай, на какой день");
    later.update_id = answer.update_id + 1;
    assert.equal(await acceptOwnerAskReply(deps, later), false, `after a ${first}: the text goes on to the chat's own turn`);
    assert.deepEqual(said, [], "no refusal");
    assert.equal(delivered.length, 1, "the earlier answer is not delivered again");
    const note = closedCardNote(store, OWNER, 42);
    assert.match(note, /уже ответил/);
    assert.match(note, /не повторяй/);
    if (first === "button") assert.match(note, /«да».*person-thread/s);
    assert.equal(closedCardNote(store, OWNER, 41), "", "a reply to another message has no such note");
    assert.equal(closedCardNote(store, OWNER, undefined), "");
  }
  const s = memory(); const store = s as never;
  const open = rememberAsk(store, BOT, OWNER, {chat: 31, topic: 0}, "Открытый вопрос?");
  rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 50}, open.id);
  assert.equal(closedCardNote(store, OWNER, 50), "", "an open question is answered as before");
});

test("an answer cut off after its delivery is not taken for a new message when Telegram repeats it", async () => {
  const s = memory(); const store = s as never;
  const ask = rememberAsk(store, BOT, OWNER, {chat: 31, topic: 0}, "Заказать пропуск?");
  rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 42}, ask.id);
  const tg = (async () => ({})) as any;
  let delivered = 0;
  const deps = {store, bot: BOT, owner: OWNER, tgFor: () => tg,
    deliver: async (a: typeof ask) => { delivered++; closeAsk(store, BOT, a.id); throw Error("stopped here"); }};
  const update = ownerCardUpdate(OWNER, 0, 42, "да");
  await acceptOwnerAskReply(deps, update);
  assert.equal(await acceptOwnerAskReply(deps, update), true);
  assert.equal(delivered, 1);
});

test("«Нет» and then «всё-таки да» is a new assignment; so are words under a question closed by somebody else's answer", async () => {
  const s = memory(); const store = s as never;
  const tg = (async () => ({})) as any;
  const delivered: string[] = [];
  const deps = {store, bot: BOT, owner: OWNER, tg, tgFor: () => tg,
    deliver: async (a: any, answer: string) => { delivered.push(answer); closeAsk(store, BOT, a.id); return true; }};
  const ask = rememberAsk(store, BOT, OWNER, {chat: 31, topic: 0}, "Заказать пропуск?", {originThread: "person-thread"});
  rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 42}, ask.id);
  await acceptOwnerAskCallback(deps, {callback_query: {id: "c", from: {id: OWNER}, data: `oa:n:${ask.id}`, message: {message_id: 42, chat: {id: OWNER}}}});
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(OWNER, 0, 42, "Нет.")), true, "the same word starts nothing");
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(OWNER, 0, 42, "всё-таки да, но на два дня")), false);
  assert.equal(await acceptOwnerAskReply(deps, ownerCardUpdate(OWNER, 0, 42, "да")), false, "the opposite word is new too");
  assert.deepEqual(delivered, ["нет"]);
  assert.match(closedCardNote(store, OWNER, 42), /уже ответил: «нет».*действует новое слово.*person-thread/s);

  const other = rememberAsk(store, BOT, OWNER, {chat: 31, topic: 0}, "Открыть ворота?");
  rememberOwnerCard(store, BOT, OWNER, {chat: OWNER, topic: 0, message: 60}, other.id);
  closeAsk(store, BOT, other.id);
  const mine = ownerCardUpdate(OWNER, 0, 60, "да, но после обеда");
  assert.equal(await acceptOwnerAskReply(deps, mine), false);
  assert.equal(delivered.length, 1);
  const note = closedCardNote(store, OWNER, 60);
  assert.match(note, /закрыт без его ответа/);
  assert.doesNotMatch(note, /он уже ответил/);
  assert.equal(await acceptOwnerAskReply(deps, {...mine, message: {...mine.message, from: {id: MEMBER}}}), false, "another person's reply is never the owner's answer");
});

/** С168: one asking thread per topic, the cards in the owner's DM, and what Telegram was asked to do. */
function withdrawing() {
  const s = memory(), calls: any[] = [], delivered: string[] = [], state = {fail: undefined as Error | undefined, arriving: ""};
  const tg = (async (method: string, body: any) => { calls.push([method, body]); if (state.fail && method === "editMessageReplyMarkup") throw state.fail; return {message_id: 900}; }) as any;
  const deliver = async (a: any, answer: string) => { delivered.push(a.id + ":" + answer); closeAsk(s as never, BOT, a.id); return true; };
  const asked = (topic: number, message: number, question: string) => {
    s.put(`group:policy:-1001:${topic}`, {threadId: "thr_" + topic});
    const ask = rememberAsk(s as never, BOT, OWNER, {chat: -1001, topic}, question);
    rememberOwnerCard(s as never, BOT, OWNER, {chat: OWNER, topic: 0, message}, ask.id);
    return ask.id;
  };
  const press = (id: string, message: number, word = "y") => acceptOwnerAskCallback({store: s as never, bot: BOT, owner: OWNER, tg, deliver},
    {callback_query: {id: "c", from: {id: OWNER}, data: `oa:${word}:${id}`, message: {message_id: message, chat: {id: OWNER}}}});
  const say = (message: number, text: string, update = 1) => acceptOwnerAskReply({store: s as never, bot: BOT, owner: OWNER, tgFor: () => tg, deliver},
    {update_id: update, message: {message_id: 500 + update, text, from: {id: OWNER}, chat: {id: OWNER}, reply_to_message: {message_id: message, from: {id: BOT}, chat: {id: OWNER}}}});
  const take = (thread: string, id?: string) => withdrawAsk({store: s as never, bot: BOT, owner: OWNER, tgFor: () => tg, arriving: ask => ask === state.arriving}, thread, id);
  return {s, calls, delivered, state, asked, press, say, take, edits: () => calls.filter(c => c[0] === "editMessageReplyMarkup")};
}

test("С168: a question taken back loses its buttons, and an old button or a reply under it starts nothing", async () => {
  const w = withdrawing(), id = w.asked(68, 42, "Выпускаем?");
  assert.deepEqual(await w.take("thr_68"), {ask: id, shown: true});
  assert.deepEqual(w.edits().map(c => [c[1].chat_id, c[1].message_id, c[1].reply_markup.inline_keyboard]), [[OWNER, 42, [[{text: "Ответ больше не нужен", callback_data: "oa:done"}]]]]);
  assert.equal(await w.press(id, 42), true);
  assert.match(w.calls.filter(c => c[0] === "answerCallbackQuery").at(-1)[1].text, /отозван/);
  const lines = () => w.calls.filter(c => c[0] === "sendMessage").map(c => c[1].text);
  for (const [n, word] of ["да", "Да.", "нет"].entries()) {
    assert.equal(await w.say(42, word, 10 + n), true, "a bare word starts no turn: it is no permission");
    assert.equal(await w.say(42, word, 10 + n), true);
    assert.deepEqual(lines(), Array(n + 1).fill("Вопрос отозван, ответ больше не нужен."), "one line, also when the update comes again");
  }
  assert.equal(await w.say(42, "да, и пришли смету", 20), false, "his other words are an ordinary message of his chat");
  assert.equal(lines().length, 3);
  assert.match(closedCardNote(w.s as never, OWNER, 42)!, /отозвал.*никуда не передан.*Согласием.*не считай.*своя просьба.*thr_68/);
  assert.deepEqual(w.delivered, []);
  assert.deepEqual(await w.take("thr_68", id), {ask: id, already: true, shown: true});
  assert.equal(w.edits().length, 1, "already shown: nothing is edited again");
});

test("С168: an answered question is not taken back, and the answer is named to the one who asked only", async () => {
  for (const [word, answer] of [["y", "да"], ["n", "нет"]]) {
    const w = withdrawing(), id = w.asked(68, 42, "Выпускаем?");
    await w.press(id, 42, word);
    for (const ask of [undefined, id]) assert.match((await w.take("thr_68", ask) as any).error, new RegExp(`already_answered.*«${answer}»`));
    assert.doesNotMatch((await w.take("thr_other", id) as any).error, /«/);
    assert.deepEqual(w.delivered, [`${id}:${answer}`]);
  }
  const w = withdrawing(), id = w.asked(68, 42, "Когда выпускаем?");
  assert.equal(await w.say(42, "завтра"), true);
  assert.match((await w.take("thr_68", id) as any).error, /already_answered.*«завтра»/);
  assert.doesNotMatch((await w.take("thr_other", id) as any).error, /завтра/);
  const v = withdrawing(), other = v.asked(68, 42, "Выпускаем?");
  v.state.arriving = other;
  assert.match((await v.take("thr_68") as any).error, /answer_arriving/);
  assert.ok(v.s.get(`send:ask:${BOT}:${other}`), "the answer on its way finds its question");
  assert.equal(v.edits().length, 0);
});

test("С168: only one's own question; with several open ones the command asks which", async () => {
  const w = withdrawing(), mine = w.asked(68, 42, "Выпускаем?"), foreign = w.asked(70, 43, "Удаляем?");
  const refused = (await w.take("thr_68", foreign) as any).error;
  assert.match(refused, /not_your_question/); assert.doesNotMatch(refused, /Удаляем/);
  assert.match((await w.take("thr_none") as any).error, /no_open_question/);
  const second = w.asked(68, 44, "Пишем клиенту?");
  const which = (await w.take("thr_68") as any).error;
  assert.match(which, /which_question/);
  for (const words of [mine, second, "Выпускаем?", "Пишем клиенту?"]) assert.ok(which.includes(words));
  assert.doesNotMatch(which, /Удаляем/);
  assert.equal(w.edits().length, 0);
  assert.deepEqual(await w.take("thr_68", second), {ask: second, shown: true});
  await w.press(mine, 42); await w.press(foreign, 43);
  assert.deepEqual(w.delivered, [`${mine}:да`, `${foreign}:да`], "the other questions still take their answers");
});

test("С168: Telegram did not take the edit — the question is closed all the same, and the repeated command removes the buttons", async () => {
  const w = withdrawing(), id = w.asked(68, 42, "Выпускаем?");
  w.state.fail = new TelegramFailure("network");
  assert.deepEqual(await w.take("thr_68"), {ask: id, shown: false});
  await w.press(id, 42);
  assert.deepEqual(w.delivered, []);
  w.state.fail = undefined;
  assert.deepEqual(await w.take("thr_68", id), {ask: id, already: true, shown: true});
  const v = withdrawing(); v.asked(68, 42, "Выпускаем?");
  v.state.fail = new TelegramFailure("telegram_400");
  assert.equal((await v.take("thr_68") as any).shown, true, "a deleted card has no buttons to remove");
});

test("С168: the command's words", () => {
  assert.deepEqual(parseWithdraw(["--withdraw"]), {});
  assert.deepEqual(parseWithdraw(["--withdraw", "--ask", "a1"]), {ask: "a1"});
  assert.deepEqual(parseWithdraw(["--withdraw", "--ask=a1"]), {ask: "a1"});
  for (const words of [["--done", "x"], ["--withdraw", "--ask"], ["--withdraw", "лишнее"], ["--withdraw", "--ask", "a1", "x"], ["--withdraw", "--ask", "--done"]])
    assert.equal(parseWithdraw(words), undefined, words.join(" "));
});

test("С168: a question asked by the version before", async () => {
  // The card of an earlier version has no asking thread; a question may also have no card on record at all.
  const w = withdrawing(), id = w.asked(68, 42, "Выпускаем?"), key = `ask:owner-card:${BOT}:${OWNER}:0:42`;
  const {thread: _, ...old} = w.s.get(key) as any; w.s.put(key, old);
  assert.match((await w.take("thr_other", id) as any).error, /not_your_question/);
  assert.deepEqual(await w.take("thr_68", id), {ask: id, shown: true});
  assert.equal(await w.say(42, "да"), true); assert.deepEqual(w.delivered, []);
  const v = withdrawing(), bare = v.asked(68, 42, "Выпускаем?"); v.s.del(key);
  assert.deepEqual(await v.take("thr_68", bare), {ask: bare, shown: undefined});
  await v.press(bare, 42); assert.deepEqual(v.delivered, []);
});
