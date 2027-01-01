// The bot links to BB only by an address a person could open: never by somebody else's and never by a broken one.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {bbAddress} from "../bb-address";
import {overviewState, settled} from "../overview-state";
import {preferencesSchema} from "../settings";
import {forgetUsage} from "../limit-wait";
import {Bridge, OWNER} from "./whole-bridge";

beforeEach(forgetUsage);
const OLD = "https://vechkasov.getbb.app";
const all = (b: Bridge) => JSON.stringify(b.seen);

test("the address: the setting, then BB's own, then none", () => {
  assert.equal(bbAddress("https://bb.example/some/page", "https://own.example"), "https://bb.example");
  assert.equal(bbAddress("", "https://own.example"), "https://own.example");
  for (const none of ["", undefined, null, "bb.example", "http://bb.example", "https://localhost:3000", "https://127.0.0.1", "https://[::1]:8", OLD, OLD + "/"])
    assert.equal(bbAddress(none, undefined), undefined, String(none));
  assert.equal(bbAddress(OLD, "https://own.example"), "https://own.example", "the old default that was saved is nobody's choice");
  assert.equal(bbAddress(OLD, OLD), OLD, "the BB whose own address it is keeps it");
});
test("the settings take an empty address and refuse a wrong one", () => {
  const field = preferencesSchema.shape.appUrl;
  for (const good of ["", "https://bb.example"]) assert.equal(field.safeParse(good).success, true, good);
  for (const bad of ["http://bb.example", "bb.example"]) assert.equal(field.safeParse(bad).success, false, bad);
});
test("the overview says «works» only of a bot that is connected, linked and answers", () => {
  const ready = {enabled: true, bot: "bot", owner: OWNER, chatEnabled: true};
  assert.equal(overviewState(ready), "works");
  assert.equal(overviewState({...ready, enabled: false}), "off"); assert.equal(overviewState({...ready, bot: ""}), "no_bot");
  assert.equal(overviewState({...ready, owner: null}), "no_owner"); assert.equal(overviewState({...ready, chatEnabled: false}), "no_chat");
  assert.equal(overviewState({enabled: false, bot: "", owner: null, chatEnabled: false}), "off");
  // The page goes on reading the state until the bot is ready and no failure is shown.
  assert.equal(settled({...ready, error: null, chatError: null, ingressError: null}), true);
  for (const wait of [{enabled: false}, {bot: ""}, {owner: null}, {chatEnabled: false}, {error: "owner_not_paired"}, {chatError: "x"}, {ingressError: "telegram_409"}])
    assert.equal(settled({...ready, ...wait}), false, JSON.stringify(wait));
});

/** What the bot says to its owner over a whole day's work: an answer, the chat's menus, the project topics. */
async function work(appUrl: string) {
  const b = await Bridge.open({appUrl, bbMentions: "on"}); b.forums.add(OWNER); b.start();
  try {
    await b.pass(2000);
    b.say(OWNER, "Привет"); await b.pass(10_000);
    for (const command of ["/chats", "/menu", "/status"]) { b.say(OWNER, command); await b.pass(5000); }
    const call = (name: string) => (b as any).host.harness.behavior.callRpc(name, null);
    await call("initTopics");
    b.put("queue:test:1", {id: "test:1", projectId: "proj", taskId: "demo", key: "TEST", title: "Проверка уведомления", tracker: "Проверка", status: "todo", kind: "test",
      dueDate: null, at: new Date().toISOString(), urgent: false});
    const state = await call("sync");
    return {said: all(b), state};
  } finally { await b.close(); }
}
for (const [name, address] of [["none", ""], ["the old default", OLD]] as const)
  test(`no address (${name}): the bridge starts, takes a message and answers; no link to BB in anything it says`, async () => {
    const {said, state} = await work(address);
    assert.match(said, /Готово\./); assert.match(said, /Рабочее пространство/); assert.match(said, /Проверка уведомления/);
    assert.equal(state.error, "tasks_cli_unavailable", "the bench has no Tasks; the address is no error");
    assert.doesNotMatch(said, /https?:\/\/(?!t\.me\/)|localhost|undefined\/|Открыть BB|Открыть чат в BB/);
  });
test("with an address the same work has the links", async () => {
  const {said} = await work("https://bb.example");
  assert.match(said, /"url":"https:\/\/bb\.example/); assert.match(said, /Открыть чат в BB/); assert.match(said, /Открыть BB/);
  assert.match(said, /https:\/\/bb\.example\/plugins\/telegram-projects/);
});

for (const chatEnabled of [true, false])
  test(`linked to the owner, chat ${chatEnabled ? "on" : "off"}: the bot says so and what to do next, in plain words`, async () => {
    const b = await Bridge.open({chatEnabled});
    b.del("owner:id"); b.put("owner:expected", {mode: "id", id: OWNER}); b.put("pair:code", "code-1"); b.start();
    try {
      await b.pass(2000); b.say(OWNER, "/start code-1"); await b.pass(5000);
      const said = all(b);
      assert.match(said, /Готово, бот привязан к тебе/); assert.match(said, chatEnabled ? /Напиши сюда, в этот чат/ : /включи в настройках бота/);
      assert.doesNotMatch(said, /Privacy Mode|Бот привязан к BB|Темы проектов/);
    } finally { await b.close(); }
  });
