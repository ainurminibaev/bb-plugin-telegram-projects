// The base's queries read many times a second, against what they took the place of: the same rows in the same order.
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {stateStore} from "../state-store";
import {inChannel, scopedStore} from "../channels/scope";
import type {Store} from "../model";

const open = () => { const db = new Database(":memory:"); db.exec("CREATE TABLE state(key TEXT PRIMARY KEY, value TEXT NOT NULL)"); return {db, s: stateStore(db)}; };
/** As the bridge read a list before 0.9.136. */
const byGlob = (db: Database.Database, prefix: string) => (db.prepare("SELECT key,value FROM state WHERE key GLOB ? ORDER BY key")
  .all(prefix.replace(/[[*?]/g, c => "[" + c + "]") + "*") as any[]).map(r => ({key: r.key, value: JSON.parse(r.value)}));
const waits = (rows: {key: string; value: any}[]) => rows.filter(r => !r.value.sentId);

test("what waits to be sent: the same rows in the same order as by reading them all", () => {
  const {db, s} = open(), put = (key: string, value: unknown) => s.put(key, value);
  assert.deepEqual(s.unsent(), []);
  const marks: Record<string, unknown> = {none: {}, null: {sentId: null}, zero: {sentId: 0}, unknown: {sentId: -1}, sent: {sentId: 77}};
  for (const [name, mark] of Object.entries(marks)) for (const kind of ["event", "progress", "explicit", "end"])
    for (const more of [{}, {error: "telegram_429"}]) put(`chat:out:${kind}:${name}:${Object.keys(more).length}`, {topicId: 0, text: "Слово «раз»", at: 5, retryAt: 9, ...mark as object, ...more});
  put("chat:out:event:none:part:0", 41); put("chat:out:event:sent:part:1", 0); put("chat:out:я", {sentId: 0}); put("chat:out:", {});
  put("chat:out", {}); put("chat:out;", {}); put("chat:outer:1", {}); put("chat:in:1", {state: "done"}); put("group:out:1", {});
  const want = waits(byGlob(db, "chat:out:"));
  assert.deepEqual(s.unsent(), want); assert.ok(want.length > 20);
  for (const {key} of want) if (typeof s.get<any>(key) === "object") s.put(key, {...s.get<any>(key), sentId: 5});
  assert.deepEqual(s.unsent().map(r => r.key), ["chat:out:event:none:part:0", "chat:out:event:sent:part:1"], "the same query sees what has changed");
});

test("a list by its beginning: the same rows in the same order as by GLOB", () => {
  const {db, s} = open();
  const keys = ["a", "a*b", "a*b:1", "a?b", "a?b:1", "a[1]", "a[1]:x", "a[", "a]", "a:b", "chat:out", "chat:out:", "chat:out:1", "chat:out:10", "chat:out:2", "chat:out;", "chat:out;1", "chat:", "Chat:out:1",
    "тема:", "тема:Ёж", "тема:ёж", "тема:яма", "темы", "😀", "😀:1", "😁:1", "a😀", "a\uFFFD", "\u{10FFFE}x", "reply:turn:[\"thr_1\",\"turn\"]", "reply:turn:[\"thr_10\",\"turn\"]"];
  for (const [n, key] of keys.entries()) s.put(key, {n});
  for (const prefix of ["", "a", "a*", "a*b", "a?", "a[", "a[1]", "a]", "a:", "chat:", "chat:out", "chat:out:", "chat:out;", "chat:out:1", "тема:", "тема:ё", "тем", "😀", "😁", "a😀", "reply:turn:[\"thr_1\"", "no such"])
    assert.deepEqual(s.list(prefix), byGlob(db, prefix), JSON.stringify(prefix));
  assert.equal(s.list("").length, keys.length);
});

test("another connection reads only its own unsent rows, and Telegram's are not among them", () => {
  const {s} = open(), base = s as unknown as Store, prefix = "channel:b24:";
  const own: Store = {get: key => base.get(prefix + key), put: (key, value) => base.put(prefix + key, value), del: key => base.del(prefix + key), atomic: fn => base.atomic(fn),
    list: <T>(p: string) => base.list<T>(prefix + p).map(r => ({key: r.key.slice(prefix.length), value: r.value}))};
  const store = scopedStore(base);
  base.put("chat:out:telegram", {text: "раз"}); own.put("chat:out:channel", {text: "два"});
  assert.deepEqual(store.unsent!().map(r => r.key), ["chat:out:telegram"]);
  inChannel({name: "b24", title: "Б24", store: own, transport: () => { throw Error("no"); }}, () => assert.deepEqual(store.unsent!().map(r => r.key), ["chat:out:channel"]));
});
