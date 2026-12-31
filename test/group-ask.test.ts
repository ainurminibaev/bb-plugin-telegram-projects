import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OWNER, type Step} from "./whole-bridge";

const colour = {kind: "user_question", questions: [{id: "q0", multiSelect: false, allowFreeText: true, prompt: "Какой цвет?", options: [{label: "Красный", value: "r"}, {label: "Синий", value: "b"}]}]};
const command = {kind: "approval", reason: "This command requires approval", subject: {kind: "command", command: "rm -rf секретная-папка"}, availableDecisions: ["allow_once", "allow_for_session", "deny"]};
const codex = {kind: "plugin", origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, data: {questions: [{title: "Какой цвет?", options: ["Красный", "Синий"]}]}};
const chat = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method) as any[];
const told = (b: Bridge) => (b.seen.BB ?? []).filter((x: any) => x.вопрос).map((x: any) => x.решено) as any[];
const alerts = (b: Bridge) => JSON.stringify(Object.entries(b.seen).flatMap(([, list]) => list as any[]).filter(m => m?.method === "answerCallbackQuery"));
async function asks(ask: any, more: Step[], play: (b: Bridge) => Promise<void>, from = MIRA) {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    let first = true;
    b.agent = () => { const now = first; first = false; return now ? [{after: 1000, ask}, ...more] : [{after: 1000, say: "Беру синий."}]; };
    b.say(from, "@bot спроси", {}, GROUP); await b.pass(12_000);
    await play(b);
  } finally { await b.close(); }
}
const done: Step[] = [{after: 1000, say: "Понял."}];
const question = (b: Bridge) => chat(b, GROUP).filter(m => m.method === "sendMessage" && String(m.text).startsWith("❓"));

for (const from of [MIRA, OWNER]) test(`a question from a group is shown there with buttons (${from === OWNER ? "the owner" : "a participant"} asked)`, () => asks(colour, done, async b => {
  const [q, ...rest] = question(b);
  assert.equal(rest.length, 0); assert.match(q.text, /Какой цвет\?/); assert.equal(q.reply_parameters.message_id, 1001);
  assert.deepEqual(q.reply_markup.inline_keyboard.flat().map((k: any) => k.text), ["Красный", "Синий"]);
  assert.equal(chat(b, OWNER).filter(m => /цвет/.test(m.text ?? "")).length, 0, "not to the owner's private chat");
  b.pressAs(GUEST, "Синий", GROUP); await b.pass(3000);
  assert.deepEqual(told(b), []); assert.match(alerts(b), /Вопрос задан не вам/);
  b.pressAs(from, "Синий", GROUP); b.pressAs(from, "Красный", GROUP); await b.pass(10_000);
  assert.deepEqual(told(b), [{kind: "user_answer", answers: {q0: {selected: ["b"]}}}], "the first press counts, once");
  assert.ok(chat(b, GROUP).some(m => m.method === "editMessageText" && /✓ Синий — /.test(m.text)));
  assert.ok(chat(b, GROUP).some(m => /Понял\./.test(m.text ?? "")), "the turn went on and its answer is here");
}, from));

test("the owner may answer a participant's question, and words under it are an answer", () => asks(colour, done, async b => {
  const [q] = question(b), under = {reply_to_message: {message_id: q.id, from: {id: BOT, is_bot: true}, chat: {id: GROUP}}};
  b.say(GUEST, "зелёный", under, GROUP); await b.pass(3000);
  assert.deepEqual(told(b), []);
  b.say(OWNER, "зелёный", under, GROUP); await b.pass(6000);
  assert.deepEqual(told(b), [{kind: "user_answer", answers: {q0: {selected: [], freeText: "зелёный"}}}]);
}));

for (const from of [MIRA, OWNER]) test(`a permission asked in a group is the owner's alone (${from === OWNER ? "the owner" : "a participant"} asked)`, () => asks(command, done, async b => {
  const [card] = chat(b, OWNER).filter(m => /Нужно разрешение/.test(m.text ?? ""));
  assert.match(card.text, /Стройка/); assert.match(card.text, /секретная-папка/);
  assert.deepEqual(chat(b, GROUP).filter(m => /решения владельца/.test(m.text ?? "")).map(m => m.text), ["Жду решения владельца."]);
  assert.doesNotMatch(JSON.stringify(chat(b, GROUP)), /секретная-папка/);
  if (from !== OWNER) {
    b.pressAs(MIRA, "Разрешить", OWNER); b.say(MIRA, "@bot да, разрешаю", {}, GROUP); await b.pass(4000);
    assert.deepEqual(told(b), [], "a participant's word is no permission");
  }
  b.pressAs(OWNER, "Разрешить", OWNER); await b.pass(8000);
  assert.deepEqual(told(b), [{decision: "allow_once", grantedPermissions: null}]);
  assert.ok(chat(b, GROUP).some(m => m.method === "editMessageText" && m.text === "Владелец разрешил."));
}, from));

test("nobody answers: the turn is told so and ends", () => asks(colour, done, async b => {
  await b.pass(31 * 60_000);
  assert.match(told(b)[0].answers.q0.freeText, /не ответ человека.*никто не ответил/);
  assert.ok(chat(b, GROUP).some(m => /Никто не ответил/.test(m.text ?? "")));
  b.pressAs(MIRA, "Синий", GROUP); await b.pass(3000);
  assert.equal(told(b).length, 1); assert.match(alerts(b), /уже закрыт/);
}));
for (const press of [false, true]) test(`the chat is unbound while the question waits: ${press ? "a press still answers" : "the turn ends by the time"}`, () => asks(colour, done, async b => {
  for (const {key, value} of b.rows("group:policy:")) if (value.chatId === GROUP) b.put(key, {...value, threadId: null});
  if (press) { b.pressAs(MIRA, "Синий", GROUP); await b.pass(10_000); assert.deepEqual(told(b)[0].answers, {q0: {selected: ["b"]}}); }
  else { await b.pass(31 * 60_000); assert.match(told(b)[0].answers.q0.freeText, /никто не ответил/); }
  assert.equal(told(b).length, 1);
}));
test("the owner does not answer: the permission is refused", () => asks(command, done, async b => {
  await b.pass(31 * 60_000);
  assert.deepEqual(told(b), [{decision: "deny"}]);
}));
test("what cannot be shown is refused with the reason", () => asks({...colour, questions: [colour.questions[0], {...colour.questions[0], id: "q1"}]}, done, async b => {
  assert.deepEqual(question(b), []); assert.match(told(b)[0].answers.q1.freeText, /по одному/);
  assert.ok(chat(b, GROUP).some(m => /Понял\./.test(m.text ?? "")));
}));

for (const [method, ask, reason] of [["вопрос", colour, /Telegram его не принял/], ["разрешение", command, /deny/]] as const)
  test(`Telegram does not take it (${method}): the turn is refused, not left waiting`, async () => {
    const b = await Bridge.open();
    try {
      b.fail = (m, body) => m === "sendMessage" && /^(❓|Нужно разрешение)/.test(body.text ?? "") ? {code: 403, description: "Forbidden"} : undefined;
      b.start(); await b.pass(2000);
      b.agent = () => [{after: 1000, ask}, ...done];
      b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(20_000);
      assert.equal(told(b).length, 1); assert.match(JSON.stringify(told(b)[0]), reason);
    } finally { await b.close(); }
  });

test("Codex goes on after its question: the answer joins the running turn", () => asks(codex, [{after: 40_000, say: "Взял синий."}], async b => {
  assert.equal(question(b).length, 1);
  b.pressAs(GUEST, "Синий", GROUP); b.pressAs(MIRA, "Синий", GROUP); await b.pass(5000);
  assert.deepEqual(told(b), [{kind: "request_answer", value: {answers: {"question-1": {selected: ["option-2"]}}}}]);
  await b.pass(50_000);
  assert.equal(chat(b, GROUP).filter(m => /Взял синий/.test(m.text ?? "")).length, 1, "the turn keeps its address");
  assert.equal(b.threads.get("thr_group")!.events.filter(e => e.type === "turn/started").length, 1, "and is not run again for its answer");
}));
test("Codex has ended the turn before the answer: the answer is a new message of the place, and its reply is seen", () => asks(codex, [{after: 6000, say: "Выберите цвет кнопкой ниже."}], async b => {
  await b.pass(20_000);
  assert.equal(question(b).length, 1); assert.deepEqual(told(b), []);
  b.pressAs(MIRA, "Синий", GROUP); await b.pass(20_000);
  assert.deepEqual(told(b), ["отменён"]);
  assert.equal(chat(b, GROUP).filter(m => /Беру синий/.test(m.text ?? "")).length, 1);
}));
test("the owner writes while the agent works on a participant's answer: a turn of their own, the running one has nobody else", () => asks(codex, [{after: 6000, say: "Выберите цвет кнопкой ниже."}], async b => {
  await b.pass(20_000);
  const turns = () => b.threads.get("thr_group")!.events.filter(e => e.type === "turn/started").length, before = turns();
  b.agent = words => /а срок/.test(words) ? [{after: 3000, say: "Срок — май."}] : [{after: 60_000, say: "Беру синий."}];
  b.pressAs(MIRA, "Синий", GROUP); await b.pass(15_000); assert.equal(turns(), before + 1);
  b.say(OWNER, "@bot а срок?", {}, GROUP); await b.pass(15_000); assert.equal(turns(), before + 1);
  assert.deepEqual(b.rows("group:turn-participants:").filter(r => JSON.stringify(r).includes(String(OWNER))), []);
  await b.pass(90_000); assert.equal(turns(), before + 2);
  assert.deepEqual(chat(b, GROUP).filter(m => m.method === "sendMessage" && /Беру синий|Срок — май/.test(m.text)).map(m => m.text), ["Беру синий.", "Срок — май."]);
}));

test("a restart neither loses the question nor shows it twice", () => asks(colour, done, async b => {
  await b.restart(); await b.pass(10_000);
  assert.equal(question(b).length, 1);
  b.pressAs(MIRA, "Красный", GROUP); await b.pass(8000);
  assert.deepEqual(told(b), [{kind: "user_answer", answers: {q0: {selected: ["r"]}}}]);
}));

test("a participant's private chat: the question is there, the permission goes to the owner", async () => {
  for (const ask of [colour, command]) {
    const b = await Bridge.open();
    try {
      b.start(); await b.pass(2000);
      b.agent = () => [{after: 1000, say: "Да."}];
      b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(8000);
      const {value: place} = b.rows("group:policy:")[0] as any;
      b.thread("private"); b.put(`group:policy:${MIRA}:0`, {...place, chatId: MIRA, topicId: 0, threadId: "private", privateChat: true, revision: "r-private"});
      b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}]);
      b.interactions.push({id: "ask-private", threadId: "private", status: "pending", payload: ask, createdAt: Date.now()});
      b.begin("private", [{type: "text", text: "работа"}], {originPluginId: "automations"});
      await b.restart(); await b.pass(8000);
      const shown = (id: number) => chat(b, id).filter(m => /^(❓|Нужно разрешение|Жду решения)/.test(m.text ?? "")).map(m => m.text.split(/[ .]/)[0]);
      assert.deepEqual([shown(MIRA), shown(OWNER), shown(GROUP)], ask === colour ? [["❓"], [], []] : [["Жду"], ["Нужно"], []]);
      if (ask === colour) { b.pressAs(MIRA, "Синий", MIRA); await b.pass(3000); assert.equal(told(b).length, 1, "a schedule began the turn, the chat is hers"); }
    } finally { await b.close(); }
  }
});

test("a turn nobody wrote in: only the owner answers; a subthread does not ask people itself", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.agent = () => [{after: 1000, say: "Да."}];
    b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(8000);
    const {value: place} = b.rows("group:policy:")[0] as any;
    b.agent = words => words.includes("подтред") ? [{after: 500, ask: {...colour, questions: [{...colour.questions[0], prompt: "Из подтреда?"}]}}, ...done] : [{after: 500, ask: colour}, ...done];
    b.begin(place.threadId, [{type: "text", text: "по расписанию"}], {originPluginId: "automations"}); await b.pass(8000);
    assert.match(question(b)[0].text, /Ответить может владелец/);
    b.pressAs(MIRA, "Синий", GROUP); await b.pass(3000); assert.deepEqual(told(b), []);
    b.pressAs(OWNER, "Синий", GROUP); await b.pass(8000); assert.equal(told(b).length, 1);
    b.thread("child", {parentThreadId: place.threadId});
    b.begin("child", [{type: "text", text: "подтред"}], {}); await b.pass(8000);
    assert.equal(question(b).length, 1); assert.match(told(b)[1].answers.q0.freeText, /Подтред людей сам не спрашивает/);
  } finally { await b.close(); }
});

test("BB does not take the answer for a while: it gets it later; never takes it: the question is withdrawn", async () => {
  for (const forever of [false, true]) await asks(command, done, async b => {
    b.deaf = how => how !== "отменён"; b.pressAs(OWNER, "Разрешить", OWNER);
    await b.pass(forever ? 180_000 : 70_000);
    if (!forever) { assert.deepEqual(told(b), []); b.deaf = () => false; await b.pass(10_000); }
    assert.deepEqual(told(b), forever ? ["отменён"] : [{decision: "allow_once", grantedPermissions: null}]);
    if (forever) assert.match(chat(b, OWNER).at(-1)!.text, /Запрос уже закрыт/);
  });
});

test("a subthread's permission asked while the bridge was off is found after the start", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.agent = () => [{after: 1000, say: "Да."}];
    b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(8000);
    await b.stop();
    b.thread("child", {parentThreadId: "thr_group"});
    b.interactions.push({id: "ask-child", threadId: "child", status: "pending", payload: command, createdAt: Date.now()});
    b.blind = true;   // BB does not tell the subthreads: the places themselves are served all the same
    b.interactions.push({id: "ask-place", threadId: "thr_group", status: "pending", payload: colour, createdAt: Date.now()});
    b.start(); await b.pass(8000);
    assert.equal(question(b).length, 1); assert.equal(chat(b, OWNER).filter(m => /Нужно разрешение/.test(m.text ?? "")).length, 0);
    b.blind = false; await b.pass(8000);
    assert.equal(chat(b, OWNER).filter(m => /Нужно разрешение/.test(m.text ?? "")).length, 1);
  } finally { await b.close(); }
});

test("the owner sees everything he allows, or that not all of it is shown", async () => {
  const tail = "; rm -rf /важное", rights = {fileSystem: {write: ["/srv/общая"]}};
  await asks({...command, reason: "Проверить файлы", subject: {kind: "command", command: "echo " + "x".repeat(400) + tail}}, done, async b => {
    const card = chat(b, OWNER).at(-1)!.text; assert.match(card, /Проверить файлы/); assert.ok(card.includes(tail));
  });
  await asks({...command, subject: {kind: "command", command: "y".repeat(9000)}}, done, async b => assert.match(chat(b, OWNER).at(-1)!.text, /Показано не всё/));
  await asks({...command, subject: {kind: "permission_grant", toolName: "запись", permissions: rights}}, done, async b => {
    assert.match(chat(b, OWNER).at(-1)!.text, /общая/);
    b.pressAs(OWNER, "Разрешить", OWNER); await b.pass(4000);
    assert.deepEqual(told(b), [{decision: "allow_once", grantedPermissions: rights}]);
  });
});

test("Telegram asks to wait, or breaks off after taking the question: one question, one answer", async () => {
  for (const failure of [{code: 429, retry: 20}, "network"] as const) {   // after a break the next try waits half a minute
    const b = await Bridge.open();
    try {
      let left = 1;
      b.fail = (m, body) => m === "sendMessage" && /^❓/.test(body.text ?? "") && left-- > 0 ? failure as any : undefined;
      b.start(); await b.pass(2000);
      b.agent = () => [{after: 1000, ask: colour}, ...done];
      b.say(MIRA, "@bot спроси", {}, GROUP);
      if (failure === "network") for (let n = 0; n < 40 && !question(b).length; n++) await b.pass(500);
      else { await b.pass(15_000); assert.equal(question(b).filter(m => m.id).length, 0, "not sooner than allowed"); await b.pass(20_000); }
      b.pressAs(MIRA, "Синий", GROUP); await b.pass(12_000);
      assert.equal(question(b).filter(m => m.id).length, 1);
      assert.deepEqual(told(b), [{kind: "user_answer", answers: {q0: {selected: ["b"]}}}]);
    } finally { await b.close(); }
  }
});

test("Codex's question nobody answers after its turn wakes nobody; an old card's button says it is closed", () => asks(codex, [{after: 6000, say: "Выберите цвет."}], async b => {
  await b.pass(32 * 60_000);
  assert.deepEqual(told(b), ["отменён"]);
  assert.equal(b.threads.get("thr_group")!.events.filter(e => e.type === "turn/started").length, 1);
  b.raw({callback_query: {id: "old", from: {id: MIRA, first_name: "Мира"}, data: "rc:y:ask-old", message: {message_id: 5, chat: {id: GROUP, type: "supergroup"}}}});
  await b.pass(2000); assert.match(alerts(b), /Запрос уже закрыт/);
}));

for (const answered of [false, true]) test(`a place whose thread is deleted is not asked about again and again${answered ? ", and what was decided stays seen" : ""}`, async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.agent = () => [{after: 1000, ask: colour}, {after: 1000, say: "Понял."}];
    b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(12_000);
    assert.equal(question(b).length, 1);
    if (answered) { b.pressAs(MIRA, "Синий", GROUP); await b.pass(8000); await b.stop(); }
    b.threads.delete("thr_group"); if (answered) b.start(); await b.pass(60_000);
    assert.deepEqual(b.rows("ask:native-thread:"), [], "no mark is left");
    const card = chat(b, GROUP).filter(m => m.method === "editMessageText").at(-1)!.text;
    if (answered) { assert.match(card, /✓ Синий — /); return; }
    b.pressAs(MIRA, "Синий", GROUP); await b.pass(3000);
    assert.match(alerts(b), /уже закрыт/);
  } finally { await b.close(); }
});
