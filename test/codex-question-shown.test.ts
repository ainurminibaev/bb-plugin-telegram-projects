// The same Codex question asked again, and one whose turn is not known: whom it is shown to, whose answer is taken, who hears of a refusal.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, MIRA, OWNER, type Step} from "./whole-bridge";

const codex = {kind: "plugin", origin: {kind: "plugin", pluginId: "provider-codex", rendererId: "async-question"}, data: {questions: [{title: "Какой цвет?", options: ["Красный", "Синий"]}]}};
const chat = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage") as any[];
const cards = (b: Bridge, id: number) => chat(b, id).filter(m => /Какой цвет\?/.test(m.text));
const told = (b: Bridge) => (b.seen.BB ?? []).filter((x: any) => x.вопрос).map((x: any) => x.решено) as any[];
const asking = (): Step[] => [{after: 1000, ask: codex}, {after: 1000, say: "Спросил."}];
async function bench(f: (b: Bridge) => Promise<void>, more: any = {}) {
  const b = await Bridge.open(more); try { b.agent = asking; b.start(); await b.pass(2000); await f(b); } finally { await b.close(); }
}
/** The agent asks in the turns a person began by «спроси»; what an answer began is only taken note of. */
const onAsk = (b: Bridge) => { b.agent = ((input: any) => /спроси/.test(JSON.stringify(input)) && !/Какой цвет/.test(JSON.stringify(input)) ? asking() : [{after: 1000, say: "Понял."}]) as any; };

test("a group: another person's turn asks the same after the first is answered; each answers their own", () => bench(async b => {
  onAsk(b); b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(15_000); assert.equal(cards(b, GROUP).length, 1);
  b.pressAs(MIRA, "Синий", GROUP); await b.pass(15_000); const before = told(b).length; assert.equal(before, 1);
  b.say(OWNER, "@bot спроси и меня", {}, GROUP); await b.pass(15_000); assert.equal(cards(b, GROUP).length, 2, JSON.stringify(chat(b, GROUP).map(m => m.text)));
  b.pressAs(MIRA, "Красный", GROUP); await b.pass(5000); assert.equal(told(b).length, before, "not hers");
  b.pressAs(OWNER, "Красный", GROUP); await b.pass(5000); assert.equal(told(b).length, before + 1);
}));

const lost = (b: Bridge) => { const real = (b as any).event.bind(b); (b as any).event = (t: any, type: string, ...rest: any[]) => type === "thread/extensionState/updated" ? undefined : real(t, type, ...rest); };
const unshown = (b: Bridge, id: number) => chat(b, id).filter(m => m.text === "Агент задал вопрос, но показать его здесь не вышло. Ответить на него можно в BB.");
const open = (b: Bridge) => b.interactions.filter((i: any) => i.status === "pending").length;

test("a group: whose turn asked is not known — shown to nobody, one line, the question stays open in BB", () => bench(async b => {
  lost(b); b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(120_000, 500);
  assert.ok(!chat(b, GROUP).some(m => /^❓/.test(m.text))); assert.equal(unshown(b, GROUP).length, 1, JSON.stringify(chat(b, GROUP).map(m => m.text)));
  assert.equal(open(b), 1); assert.equal(unshown(b, OWNER).length, 0);
}));

test("a group: another person's turn runs while the unknown question is refused — it does not hear of it", () => bench(async b => {
  lost(b); b.agent = (() => { let n = 0; return () => n++ ? [{after: 60_000, say: "Готово."}] : asking(); })();
  b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(3000); b.say(OWNER, "@bot посчитай", {}, GROUP); await b.pass(90_000, 500);
  assert.equal(unshown(b, GROUP).length, 1); assert.deepEqual(told(b), []); assert.ok(!/показать|не показан/.test(JSON.stringify(b.threads.get("thr_group")!.events)));
}));

test("a group: a question with two parts, asked by a turn already over: the chat hears that it was not shown", () => bench(async b => {
  const two = {...codex, data: {questions: [...codex.data.questions, {title: "Какой размер?", options: ["1", "2"]}]}};
  b.agent = (() => { let n = 0; return () => n++ ? [{after: 1000, say: "Понял."}] : [{after: 1000, ask: two}, {after: 1, say: "Спросил."}]; })();
  b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(60_000, 500);
  assert.equal(cards(b, GROUP).length, 0); assert.ok(unshown(b, GROUP).length + told(b).length >= 1); assert.ok(unshown(b, GROUP).length <= 1);
}));

test("the owner's chat: the same question twice in one conversation, each is shown", () => bench(async b => {
  b.say(OWNER, "спроси"); await b.pass(15_000); assert.equal(cards(b, OWNER).length, 1); b.press(OWNER, "Синий"); await b.pass(15_000);
  b.say(OWNER, "спроси ещё раз"); await b.pass(15_000); assert.equal(cards(b, OWNER).length, 2);
}));

test("the owner's chat: the turn is not known — one line after half a minute, no card; an old question is left", () => bench(async b => {
  lost(b); const line = () => chat(b, OWNER).filter(m => /показать его здесь не вышло/.test(m.text)).length;
  b.say(OWNER, "спроси"); await b.pass(15_000); assert.equal(line(), 0); await b.pass(60_000); assert.equal(line(), 1); assert.equal(cards(b, OWNER).length, 0);
  await b.pass(600_000, 1000); await b.restart(); await b.pass(60_000, 500); assert.equal(line(), 1);
}));

test("an installation that does not name BB: the line about a question that could not be shown does not name it either", () => bench(async b => {
  lost(b); b.access(GROUP, {data: "internal"}); b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(120_000, 500);
  const about = chat(b, GROUP).filter(m => /показать его здесь не вышло/.test(m.text)); assert.equal(about.length, 1); assert.doesNotMatch(about[0].text, /BB/);
}, {installKind: "employee"}));

// Found on the stand of 0.9.133: the refusal for a question of an unknown turn is for Codex's late questions alone.
test("a group: Claude's question whose turn BB does not name is shown, not refused", () => bench(async b => {
  const claude = {kind: "user_question", questions: [{id: "colour", prompt: "Какой цвет?", options: [{label: "Красный", value: "red"}, {label: "Синий", value: "blue"}], multiSelect: false, allowFreeText: true}]};
  b.agent = (() => [{after: 1000, ask: claude}, {after: 1000, say: "Спросил."}]) as any;
  const add = b.interactions.push.bind(b.interactions); b.interactions.push = (...rows: any[]) => { for (const r of rows) delete r.turnId; return add(...rows); };
  const real = (b as any).event.bind(b); (b as any).event = (t: any, type: string, ...rest: any[]) => type === "turn/started" && t.id === "thr_group" ? undefined : real(t, type, ...rest);
  b.say(MIRA, "@bot спроси", {}, GROUP); await b.pass(30_000, 500);
  assert.equal(cards(b, GROUP).length, 1, JSON.stringify(chat(b, GROUP).map(m => m.text))); assert.equal(open(b), 1);
}));
