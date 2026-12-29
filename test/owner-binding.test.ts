// С180: the owner is named before a code exists, and only this person can become the owner.
import test from "node:test";
import assert from "node:assert/strict";
import {claimOwner, expectedOwner, expectOwner, forgetRefused, ownerPairing, readExpected, refusedOwners, releaseOwner} from "../owner-binding";
import {Bridge, GROUP, GUEST, MIRA, OWNER} from "./whole-bridge";

const memory = () => {
  const rows = new Map<string, unknown>();
  return {get: (k: string) => rows.get(k), put: (k: string, v: unknown) => void rows.set(k, v), del: (k: string) => void rows.delete(k),
    list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value})), atomic: (f: () => unknown) => f()} as any;
};
const id = (n: number) => ({mode: "id" as const, id: n});
const outside = {thread: false}, agent = {thread: true};

test("no owner named: no pairing; named: only this person; the attempt of another is kept", () => {
  const s = memory();
  assert.equal(ownerPairing(s), "owner_not_set");
  assert.deepEqual(expectOwner(s, id(OWNER), agent), {state: "set", exitCode: 0}, "an agent may set up a new bot");
  assert.equal(ownerPairing(s), "ready");
  assert.deepEqual(claimOwner(s, GUEST, undefined, 5), {bound: false, tell: true});
  assert.deepEqual(claimOwner(s, GUEST, undefined, 6), {bound: false, tell: false});
  assert.equal(s.get("owner:id"), undefined); assert.deepEqual(refusedOwners(s), {count: 2, lastAt: 6});
  assert.deepEqual(claimOwner(s, OWNER), {bound: true}); assert.equal(s.get("owner:id"), OWNER); assert.equal(refusedOwners(s)!.count, 2);
});

test("the owner's own attempt under a mistyped ID is not another person's", () => {
  const s = memory(); expectOwner(s, id(999), outside); claimOwner(s, OWNER, undefined, 5); expectOwner(s, id(OWNER), outside);
  assert.deepEqual(claimOwner(s, OWNER), {bound: true}); assert.equal(refusedOwners(s), undefined);
  releaseOwner(s); expectOwner(s, id(999), outside); claimOwner(s, GUEST, undefined, 6); claimOwner(s, OWNER, undefined, 7); expectOwner(s, id(OWNER), outside); claimOwner(s, OWNER);
  assert.deepEqual(refusedOwners(s), {count: 1, lastAt: 6}); forgetRefused(s); assert.equal(refusedOwners(s), undefined);
});

test("after the binding nothing said here changes the owner", () => {
  const s = memory(); expectOwner(s, id(OWNER), outside); claimOwner(s, OWNER);
  assert.deepEqual(expectOwner(s, id(OWNER), agent), {state: "bound", exitCode: 0});
  assert.deepEqual(expectOwner(s, id(GUEST), outside), {state: "bound_other", exitCode: 3});
  assert.deepEqual(expectOwner(s, {mode: "first"}, outside), {state: "bound", exitCode: 0});
  assert.equal(s.get("owner:id"), OWNER); assert.equal((expectedOwner(s) as any).id, OWNER);
});

test("another ID before the first binding replaces the first one and its code; the same one keeps the code", () => {
  const s = memory(); expectOwner(s, id(GUEST), agent); s.put("pair:code", "1");
  assert.equal(expectOwner(s, id(GUEST), agent).state, "same"); assert.equal(s.get("pair:code"), "1");
  assert.equal(expectOwner(s, id(OWNER), agent).state, "set"); assert.equal(s.get("pair:code"), undefined);
});

test("once there was an owner, an agent cannot name the next one", () => {
  const s = memory(); expectOwner(s, id(OWNER), outside); claimOwner(s, OWNER); releaseOwner(s);
  assert.equal(ownerPairing(s), "ready", "the same person is waited for");
  assert.deepEqual(expectOwner(s, id(OWNER), agent), {state: "same", exitCode: 0});
  for (const next of [id(GUEST), {mode: "first" as const}]) assert.deepEqual(expectOwner(s, next, agent), {state: "not_from_here", exitCode: 1});
  assert.equal(expectOwner(s, id(GUEST), outside).state, "set");
  // Bound by a version that kept no mark, then taken off: the conversations are still there.
  for (const key of ["chat:binding:0", "group:policy:-1:0"]) {
    const old = memory(); old.put(key, {});
    assert.equal(expectOwner(old, id(GUEST), agent).exitCode, 1); assert.equal(expectOwner(old, id(OWNER), outside).exitCode, 0);
  }
});

test("«first to send» is a choice for one binding", () => {
  const s = memory(); expectOwner(s, {mode: "first"}, outside); assert.equal(ownerPairing(s), "ready");
  assert.deepEqual(claimOwner(s, GUEST), {bound: true}); releaseOwner(s); assert.equal(ownerPairing(s), "owner_not_set");
});

test("an employee's profile names the owner itself; when it differs or cannot be read nobody is bound", () => {
  const s = memory(), profile = OWNER;
  assert.equal(ownerPairing(s, profile), "ready"); assert.deepEqual(expectedOwner(s, profile), id(OWNER));
  assert.deepEqual(expectOwner(s, id(GUEST), {thread: false, profile}), {state: "profile_differs", exitCode: 4}); assert.equal(s.get("owner:expected"), undefined);
  assert.equal(expectOwner(s, {mode: "first"}, {thread: false, profile}).exitCode, 4);
  expectOwner(s, id(OWNER), {thread: false, profile});
  for (const now of [GUEST, null]) { assert.equal(ownerPairing(s, now), "profile_differs"); assert.equal(claimOwner(s, OWNER, now).bound, false); }
  assert.equal(claimOwner(s, OWNER, profile).bound, true);
});

test("the words of the command", () => {
  assert.deepEqual(readExpected(["--id", "101", "--name", " Анна "]), {mode: "id", id: 101, name: "Анна"});
  assert.deepEqual(readExpected(["--id", "101"]), id(101)); assert.deepEqual(readExpected(["--first-to-send"]), {mode: "first"});
  for (const bad of [[], ["--id"], ["--id", "0"], ["--id", "-5"], ["--id", "1x"], ["--id", "101", "--first-to-send"], ["--first-to-send", "--id", "101"], ["--id", "101", "--name"], ["--id", "9".repeat(16)]])
    assert.equal(readExpected(bad), undefined, bad.join(" "));
});

// ---- the whole bridge
const bench = (run: (b: Bridge) => Promise<void>) => async () => {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"});
  try { await run(b); } finally { await b.close(); }
};
const row = (b: Bridge, key: string) => b.rows(key).length;
const texts = (b: Bridge, id: number) => (b.seen["чат " + id] ?? []).filter((m: any) => m.method === "sendMessage").map((m: any) => m.text as string);

test("a stranger with the right code does not become the owner, the owner does and hears of it", bench(async b => {
  b.del("owner:id"); b.put("owner:expected", id(OWNER)); b.put("pair:code", "123456"); b.start(); await b.pass(2000);
  b.say(GUEST, "/start 123456"); b.say(GUEST, "/start 123456"); await b.pass(3000);
  assert.equal(row(b, "owner:id"), 0); assert.equal(texts(b, GUEST).length, 1); assert.match(texts(b, GUEST)[0], /ждёт другого человека/);
  assert.equal(row(b, "pair:code"), 1, "the owner's link still works");
  b.say(OWNER, "/start 123456"); await b.pass(3000);
  assert.equal(row(b, "owner:id"), 1); assert.match(texts(b, OWNER).join("\n"), /другой человек \(раз: 2\)/);
  assert.doesNotMatch(texts(b, OWNER).join("\n"), new RegExp(String(GUEST)));
  // Taken off and bound again: what was told once is not told again.
  b.del("owner:id"); b.put("pair:code", "654321"); b.say(OWNER, "/start 654321"); await b.pass(3000);
  assert.equal(row(b, "owner:id"), 1); assert.equal(texts(b, OWNER).filter(t => /другой человек/.test(t)).length, 1);
}));

test("the owner who corrected their ID is told of no attempt", bench(async b => {
  b.del("owner:id"); b.put("owner:expected", id(999)); b.put("pair:code", "123456"); b.start(); await b.pass(2000);
  b.say(OWNER, "/start 123456"); await b.pass(3000); assert.equal(row(b, "owner:id"), 0);
  b.put("owner:expected", id(OWNER)); b.say(OWNER, "/start 123456"); await b.pass(3000);
  assert.equal(row(b, "owner:id"), 1); assert.doesNotMatch(texts(b, OWNER).join("\n"), /другой человек/);
}));

test("a code given by an older version is not accepted until the owner is named", bench(async b => {
  b.del("owner:id"); b.put("pair:code", "123456"); b.start(); await b.pass(2000);
  b.say(OWNER, "/start 123456"); await b.pass(3000); assert.equal(row(b, "owner:id"), 0);
}));

test("from a conversation with guests the owner cannot be named, not even the first one", bench(async b => {
  b.access(GROUP, {who: "access", data: "internal"});
  const group = b.rows(`group:policy:${GROUP}:0`)[0] as any;
  b.thread("thr_mira"); b.put("group:thread:thr_mira", `group:policy:${MIRA}:0`);
  b.put(`group:policy:${MIRA}:0`, {...(group.value ?? group), threadId: "thr_mira", chatId: MIRA, privateChat: true, requireMention: false, revision: "r-mira"});
  b.start(); await b.pass(2000);
  for (const bound of [true, false]) {
    if (!bound) b.del("owner:id");
    for (const thread of ["thr_group", "thr_mira"]) for (const said of [["--id", String(GUEST)], ["--id", String(OWNER)], ["--first-to-send"]]) {
      const r = await b.cli(thread, "expect-owner", ...said);
      assert.equal(r.exitCode, 1, thread + said); assert.equal(row(b, "owner:expected"), 0);
    }
  }
  // The person's access is taken back, the thread is still alive and no longer marked.
  b.del("group:thread:thr_mira");
  assert.equal((await b.cli("thr_mira", "expect-owner", "--id", String(MIRA))).exitCode, 1); assert.equal(row(b, "owner:expected"), 0);
  assert.equal((await b.cli("thr_owner", "expect-owner", "--id", String(MIRA))).exitCode, 1, "nor by the owner's agent once there was an owner");
}));
