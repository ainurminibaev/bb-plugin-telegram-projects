// What must not be lost or held in Telegram itself: one bad message, an answer that did not leave, a deep subthread.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, MIRA, OWNER} from "./whole-bridge";
import {conversationOf} from "../archive-access";
import type {Store} from "../model";

const said = (b: Bridge, chat: number) => ((b.seen["чат " + chat] ?? []) as any[]).filter(m => m.method === "sendMessage").map(m => m.text as string);
const bench = async (run: (b: Bridge) => Promise<void>) => { const b = await Bridge.open(); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };

test("a message that always breaks its handling is put aside; those after it are answered", () => bench(async b => {
  b.raw({message: {message_id: 1, date: Math.floor(Date.now() / 1000), chat: {id: GROUP, type: "supergroup", title: "Стройка"}, from: {id: MIRA, first_name: "Мира"}, text: "@bot сломай", entities: 5}});
  b.say(MIRA, "@bot привет", {}, GROUP);
  await b.pass(120_000);
  assert.ok(said(b, GROUP).includes("Готово."), JSON.stringify(b.seen));
  assert.equal(said(b, OWNER).filter(t => /Не смог обработать сообщение из «Стройка»/.test(t)).length, 1);
  assert.equal(b.rows("intake:aside:").length, 1);
}));

test("Telegram is away for long: no message is put aside", () => bench(async b => {
  b.fail = m => m === "sendMessage" ? "network" : undefined;
  b.say(OWNER, "/start"); await b.pass(200_000); b.fail = () => undefined; await b.pass(60_000);
  assert.equal(b.rows("intake:aside:").length, 0);
}));

test("an answer to a group that Telegram asked to hold back goes later, once", () => bench(async b => {
  let n = 0; b.fail = (m, body) => m === "sendMessage" && body.text === "Готово." && ++n <= 2 ? {code: 429, description: "Too Many Requests", retry: 7} : undefined;
  b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(90_000);
  assert.equal(n, 3); assert.equal(said(b, GROUP).filter(t => t === "Готово.").length, 1);
}));

test("an answer cut off on the way is not repeated, and a person is told — when the line is back", () => bench(async b => {
  let cut = false; b.fail = (m, body) => m === "sendMessage" && (cut ||= body.text === "Готово.") ? "network" : undefined;
  b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(30_000);
  b.fail = () => undefined; const before = said(b, OWNER).length; await b.pass(120_000);
  assert.equal(said(b, GROUP).filter(t => t === "Готово.").length, 1);   // the one that was cut off
  const told = said(b, OWNER).slice(before); assert.equal(told.length, 1); assert.match(told[0], /Не знаю, дошёл ли мой ответ в «Стройка» для Мира/);
}));

test("an answer Telegram refused is called refused; the answer to a question deleted meanwhile is nobody's trouble", () => bench(async b => {
  let why = "Bad Request: message to be replied not found";
  b.fail = (m, body) => m === "sendMessage" && body.text === "Готово." ? {code: 400, description: why} : undefined;
  let before = said(b, OWNER).length;
  b.say(MIRA, "@bot привет", {}, GROUP); await b.pass(60_000); assert.deepEqual(said(b, OWNER).slice(before), []);
  why = "Bad Request: something else"; b.say(MIRA, "@bot привет ещё раз", {}, GROUP); await b.pass(60_000);
  assert.deepEqual(said(b, OWNER).slice(before), ["Не смог отправить ответ в «Стройка» для Мира: сообщение не принято. Сам ответ есть в треде этого разговора."]);
  assert.equal(b.rows("group:in:").length, 0);
}));

test("a subthread of any depth belongs to its conversation; a circle is an error, not an ordinary thread", async () => {
  const store = {get: () => undefined, list: (p: string) => p === "chat:binding:" ? [{key: p + 0, value: {threadId: "t0"}}] : []} as unknown as Store;
  const threads = {get: async ({threadId}: {threadId: string}) => ({parentThreadId: threadId === "ring" ? "ring" : "t" + (Number(threadId.slice(1)) - 1)})} as any;
  assert.deepEqual(await conversationOf(store, threads, "t30"), {kind: "owner"});
  await assert.rejects(conversationOf(store, threads, "ring"), /thread_origin_unknown/);
});

test("the bench itself: a real program is refused and fails the test even when the bridge says nothing", async () => {
  const b = await Bridge.open({decideCommand: "vallis-decide"});
  b.start(); await b.pass(2000); b.say(OWNER, "привет"); await b.pass(15_000);
  assert.ok(said(b, OWNER).includes("Готово."));   // the bridge went on as if nothing had happened
  await assert.rejects(b.close(), /tried to start real programs: vallis-decide/);
});
