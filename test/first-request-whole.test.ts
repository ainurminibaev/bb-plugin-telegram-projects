// A person without access asks the agent in a group, on the whole bridge: once the access is opened the agent answers
// what was asked, and nobody writes it again.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, BOT, GROUP, GUEST, MIRA, OTHER, OWNER, PIXEL} from "./whole-bridge";

const DAY = 86400_000;
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  b.agent = () => [{after: 2000, say: "Готово."}];
  for (const chat of [GROUP, OTHER]) b.access(chat, {who: "access", data: "internal"});
  try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); }
};
const chat = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage") as any[];
const texts = (b: Bridge, id: number) => chat(b, id).map(m => m.text as string);
const asked = (b: Bridge, id = "thr_group") => b.threads.get(id)!.events.filter(e => e.type === "client/turn/requested").map(e => e.data.input.map((x: any) => x.text ?? `<${x.type}>`).join("\n"));
const waiting = (b: Bridge) => b.rows(`access-said:${BOT}:`);
const NO_ACCESS = /нет доступа/, AGAIN = /Повторите/;

for (const button of ["В этом чате", "Везде"]) test(`«${button}»: the agent itself answers the first request, once, under it`, bench(async b => {
  b.say(MIRA, "коллеги, отчёт у меня", {}, GROUP); const id = b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  assert.equal(asked(b).length, 0); assert.match(texts(b, GROUP)[0], NO_ACCESS);
  assert.doesNotMatch(JSON.stringify(b.seen["чат " + OWNER]), /смету/, "the card does not show what was asked");
  b.say(MIRA, "а я обедать", {}, GROUP);
  b.press(OWNER, button); await b.pass(15_000);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /посчитай смету/); assert.match(asked(b)[0], /отчёт у меня/); assert.doesNotMatch(asked(b)[0], /обедать/);
  assert.equal(texts(b, GROUP).length, 2); assert.equal(chat(b, GROUP)[1].text, "Готово."); assert.equal(chat(b, GROUP)[1].reply_parameters.message_id, id);
  assert.deepEqual(waiting(b), []);
  b.say(GUEST, "@bot и ещё", {}, GROUP); await b.pass(15_000); assert.equal(asked(b).length, 2); assert.equal(texts(b, GROUP).length, 3);
}));

test("several messages are one request, a corrected one as it is now; the file goes with it", bench(async b => {
  const first = b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(2000);
  b.say(GUEST, undefined, {photo: [{file_id: "p", file_unique_id: "u", width: 1, height: 1, file_size: PIXEL.length}], caption: "@bot вот план", caption_entities: [{type: "mention", offset: 0, length: 4}]}, GROUP); b.files.set("p", PIXEL); await b.pass(2000);
  b.edit(GUEST, first, "@bot посчитай смету крыши", GROUP); b.say(GUEST, "@bot ну как?", {}, GROUP); await b.pass(2000);
  b.press(OWNER, "В этом чате"); await b.pass(40_000);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /посчитай смету крыши\n(@bot )?вот план\n(@bot )?ну как\?/); assert.match(asked(b)[0], /<local(Image|File)>|<image>|<file>/);
  assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1);
}));

test("a restart between the request and the decision loses nothing", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000); await b.restart(); await b.pass(3000);
  b.press(OWNER, "Везде"); await b.pass(15_000); await b.restart(); await b.pass(10_000);
  assert.equal(asked(b).length, 1); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1);
}));

test("a refusal erases what was asked, and a later request of the refused is not kept", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000); assert.equal(waiting(b).length, 1);
  b.press(OWNER, "Не открывать"); await b.pass(5000); assert.deepEqual(waiting(b), []);
  b.say(GUEST, "@bot ну пожалуйста", {}, GROUP); await b.pass(5000);
  assert.deepEqual(waiting(b), []); assert.equal(asked(b).length, 0);
}));

test("only the chat that was opened: what was asked in another one does not reach the agent", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); b.say(GUEST, "@bot покажи отчёт", {}, OTHER); await b.pass(5000);
  b.press(OWNER, "В этом чате"); await b.pass(15_000);
  assert.equal(asked(b).length, 1); assert.equal(asked(b, "thr_other").length, 0); assert.deepEqual(waiting(b), []);
}));

test("«Везде» answers in each chat where it was asked", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); b.say(GUEST, "@bot покажи отчёт", {}, OTHER); await b.pass(5000);
  b.press(OWNER, "Везде"); await b.pass(20_000);
  assert.equal(asked(b).length, 1); assert.equal(asked(b, "thr_other").length, 1); assert.match(asked(b, "thr_other")[0], /покажи отчёт/); assert.doesNotMatch(asked(b, "thr_other")[0], /смету/);
}));

test("the access is taken away before the agent has begun: nothing is given", bench(async b => {
  b.agent = () => [{after: 20_000, say: "Готово."}]; b.say(OWNER, "@bot долгое дело", {}, GROUP); await b.pass(3000);
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(3000); b.press(OWNER, "Везде"); await b.pass(1000);
  b.put(`rights:${BOT}:access`, []); await b.pass(60_000);
  assert.equal(asked(b).filter(t => /смету/.test(t.split("Текущее обращение").at(-1)!)).length, 0);
}));

test("the conversation was begun anew, or a week has passed: the person is asked to repeat, as before", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  const {key, value} = b.rows(`group:policy:${GROUP}:0`)[0]; b.put(key, {...value, acceptAfterSecond: Math.floor(Date.now() / 1000)});
  b.press(OWNER, "В этом чате"); await b.pass(10_000);
  assert.equal(asked(b).length, 0); assert.match(texts(b, GROUP).at(-1)!, AGAIN);
}));

test("what was asked is kept a week at most", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  const [{key, value}] = waiting(b) as any; value.updates[0].message.date -= 7 * DAY / 1000; b.put(key, value);
  b.press(OWNER, "В этом чате"); await b.pass(10_000);
  assert.equal(asked(b).length, 0); assert.match(texts(b, GROUP).at(-1)!, AGAIN); assert.deepEqual(waiting(b), []);
}));

test("the settings let the person in, they asked again and were answered: a press on the old card does not do it a second time", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  assert.match(JSON.stringify(b.seen["чат " + OWNER]), /После открытия сразу отвечу на его просьбу/);
  b.put(`rights:${BOT}:access`, [{id: GUEST, name: "Гость"}]); await b.pass(2000);
  b.say(GUEST, "коллеги, я на месте", {}, GROUP); await b.pass(5000); assert.equal(waiting(b).length, 1);
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(15_000); assert.equal(asked(b).length, 1); assert.deepEqual(waiting(b), []);
  b.press(OWNER, "В этом чате"); await b.pass(20_000);
  assert.equal(asked(b).length, 1); assert.equal(texts(b, GROUP).filter(t => t === "Готово.").length, 1); assert.ok(!texts(b, GROUP).some(t => AGAIN.test(t)));
}));

test("a request whose week is over is erased from the base without any press; the agent hears when a late one was written", bench(async b => {
  b.say(GUEST, "@bot посчитай смету", {}, GROUP); await b.pass(5000);
  const [{key, value}] = waiting(b) as any; value.updates[0].message.date -= 2 * DAY / 1000; b.put(key, value);
  b.say(GUEST, "@bot проверь крышу", {}, OTHER); await b.pass(5000);
  const two = waiting(b)[0] as any; two.value.updates[1].message.date -= 8 * DAY / 1000; b.put(two.key, two.value);
  await b.pass(120_000); assert.equal((waiting(b)[0] as any).value.updates.length, 1); assert.ok(!JSON.stringify(b.rows("access-")).includes("крышу"));
  b.press(OWNER, "Везде"); await b.pass(15_000);
  assert.equal(asked(b).length, 1); assert.match(asked(b)[0], /Это сообщение написано \d+ \S+ в? ?\d\d:\d\d МСК\. Доступ к тебе автору открыли только сейчас/);
}));
