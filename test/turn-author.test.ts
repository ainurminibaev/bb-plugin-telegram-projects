import test from "node:test";
import assert from "node:assert/strict";
import { placeOf, turnAuthorOf } from "../turn-author";

const OWNER = 1001, TEAM = -100700, PERSON = 3003, GUEST = 4004;

function memoryStore() {
  const rows = new Map<string, any>();
  return { rows, get: <T>(k: string) => rows.get(k) as T, put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    list: <T>(prefix: string) => [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, value: v as T })), atomic: (fn: () => void) => fn() };
}
const access = (id: number) => id === PERSON;

test("С26: one person's word gives the author and their role", () => {
  assert.deepEqual(turnAuthorOf([OWNER], OWNER, access, "chat:1001:0"), { by: OWNER, role: "owner", place: "chat:1001:0" });
  assert.deepEqual(turnAuthorOf([PERSON], OWNER, access, "chat:-100700:5"), { by: PERSON, role: "access", place: "chat:-100700:5" });
  assert.deepEqual(turnAuthorOf([GUEST], OWNER, access, "chat:-100700:5"), { by: GUEST, role: "member", place: "chat:-100700:5" });
});

test("С26: no author when the turn has no person's word or several people's messages joined it", () => {
  assert.equal(turnAuthorOf([], OWNER, access, "chat:1001:0"), null);
  assert.equal(turnAuthorOf([OWNER, GUEST], OWNER, access, "chat:-100700:0"), null);
});

test("С26: the place is the conversation's chat and topic", () => {
  const store = memoryStore() as any;
  store.put("chat:binding:0", { threadId: "thr_dm" });
  store.put("chat:binding:42", { threadId: "thr_topic" });
  assert.equal(placeOf(store, "thr_dm", { kind: "owner" }, OWNER), "chat:1001:0");
  assert.equal(placeOf(store, "thr_topic", { kind: "owner" }, OWNER), "chat:1001:42");
  assert.equal(placeOf(store, "thr_g", { kind: "group", chat: TEAM, topic: 7 }, OWNER), "chat:-100700:7");
  assert.equal(placeOf(store, "thr_g", { kind: "group", chat: TEAM }, OWNER), "chat:-100700:0");
  assert.equal(placeOf(store, "thr_p", { kind: "person", subject: PERSON }, OWNER), "chat:3003:0");
});
