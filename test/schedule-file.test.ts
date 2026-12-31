// A schedule's result with a file: the file goes to the recorded place together with the words.
import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {Bridge, BOT, GROUP, MIRA} from "./whole-bridge";
import {recordAddress} from "../schedule-delivery";

const bench = async (run: (b: Bridge) => Promise<void>) => { const b = await Bridge.open(); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };
const file = (b: Bridge, name: string) => { const p = join(b.dir, "outputs", name); writeFileSync(p, name); return p; };
const text = (b: Bridge, chat: number) => JSON.stringify(b.seen["чат " + chat] ?? []);

test("a schedule's result with a document: the file goes with its words, once", () => bench(async b => {
  const store = {get: (k: string) => b.rows(k).find(r => r.key === k)?.value, list: (k: string) => b.rows(k), put: (k: string, v: unknown) => b.put(k, v), del: (k: string) => b.del(k), atomic: (f: () => void) => f()} as any;
  const tried: {method: string; body: any}[] = []; b.fail = (method, body) => { if (/^send/.test(method)) tried.push({method, body}); return undefined; };
  b.schedules.push({id: "auto_file", name: "Неделя", thread: "thr_group", enabled: true});
  recordAddress(store, BOT, "auto_file", {by: MIRA, home: {kind: "group", chat: GROUP, topic: 0}, thread: "thr_group", place: {channel: "telegram", chat: GROUP, topic: 0}} as any);
  b.agent = () => [{after: 1000, say: `Итог за неделю.\n[запись](${file(b, "week.pdf")})`}];
  assert.equal(await b.due("thr_group", "auto_file"), "proceed"); await b.pass(60_000);
  assert.deepEqual(tried.map(one => one.method), ["sendDocument"]); assert.equal(String(tried[0].body.chat_id), String(GROUP)); assert.equal(tried[0].body.caption, "Итог за неделю.\nзапись");
  assert.doesNotMatch(text(b, GROUP), /outputs/);
}));
