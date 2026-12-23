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

test("a subthread of any depth belongs to its conversation; a circle is an error, not an ordinary thread", async () => {
  const store = {get: () => undefined, list: (p: string) => p === "chat:binding:" ? [{key: p + 0, value: {threadId: "t0"}}] : []} as unknown as Store;
  const threads = {get: async ({threadId}: {threadId: string}) => ({parentThreadId: threadId === "ring" ? "ring" : "t" + (Number(threadId.slice(1)) - 1)})} as any;
  assert.deepEqual(await conversationOf(store, threads, "t30"), {kind: "owner"});
  await assert.rejects(conversationOf(store, threads, "ring"), /thread_origin_unknown/);
});
