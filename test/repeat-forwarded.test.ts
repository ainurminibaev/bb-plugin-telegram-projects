// A repeat goes where its broken turn would have gone, and stays marked by forwarded words in it, whichever request BB
// names and also when nobody could write down beforehand whose words it carries.
import test from "node:test";
import assert from "node:assert/strict";
import {ReplyRoutes} from "../reply-routing";
import {recordRepeat} from "../repeat-people";

const OWNER = 1001, BOT = 3003;
const route = (update: number, forwardedOnly: boolean) => ({kind: "telegram" as const, chatId: OWNER, topicId: 0, updateId: update, messageId: update, ...(forwardedOnly && {forwardedOnly: true as const})});
for (const [name, first, last] of [["own words, then forwarded", false, true], ["forwarded, then own words", true, false], ["own words only", false, false]] as const)
  for (const written of [true, false]) test(name + (written ? "" : ", nothing written down before the repeat"), () => {
    const rows = new Map<string, any>([["owner:id", OWNER], ["chat:binding:0", {threadId: "t"}]]);
    const store = {get: (k: string) => structuredClone(rows.get(k)), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
      atomic: (run: () => unknown) => run(), list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value}))} as any;
    const routes = new ReplyRoutes(store);
    routes.record("t", "first", route(1, first)); routes.record("t", "last", route(2, last));
    routes.accept("t", "broken", "first"); routes.accept("t", "broken", "last");
    if (written) recordRepeat(store, "t", "last", {people: [OWNER], bot: BOT, owner: OWNER, ...((first || last) && {forwarded: true as const})});
    routes.requested("t", {requestId: "again", retryOfRequestId: "last"} as any); routes.accept("t", "repeat", "again");
    assert.equal(routes.hasForwardedInput("t", "broken"), first || last);
    assert.equal(routes.hasForwardedInput("t", "repeat"), first || last);
    assert.equal((routes.destination("t", "repeat") as any).messageId, 1);
  });

// What joined last may have no address at all: a subthread's result, the note about promises.
for (const [name, first, middle] of [["own words, forwarded, then a notice", false, true], ["forwarded, own words, then a notice", true, false], ["own words twice, then a notice", false, false]] as const)
  for (const notice of [{originPluginId: undefined, initiator: "system", systemMessageKind: "child-failed"}, {originPluginId: "telegram-projects", input: [{type: "text", text: "[bb-telegram-promise-note]"}]}])
    test(name + (notice.originPluginId ? " about promises" : " of a subthread") + ", nothing written down, broken twice", () => {
      const rows = new Map<string, any>([["owner:id", OWNER], ["chat:binding:0", {threadId: "t"}]]);
      const store = {get: (k: string) => structuredClone(rows.get(k)), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
        atomic: (run: () => unknown) => run(), list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value}))} as any;
      const routes = new ReplyRoutes(store);
      routes.record("t", "first", route(1, first)); routes.record("t", "middle", route(2, middle));
      routes.accept("t", "broken", "first"); routes.accept("t", "broken", "middle");
      const joins = (turn: string, id: string) => { routes.requested("t", {requestId: id, ...notice} as any); routes.accept("t", turn, id); };
      joins("broken", "last"); assert.equal(routes.hasForwardedInput("t", "broken"), first || middle);
      routes.requested("t", {requestId: "again", retryOfRequestId: "last"} as any); routes.accept("t", "repeat", "again");
      assert.equal(routes.hasForwardedInput("t", "repeat"), first || middle); assert.equal((routes.destination("t", "repeat") as any)?.messageId, 1);
      joins("repeat", "last2"); routes.requested("t", {requestId: "again2", retryOfRequestId: "last2"} as any); routes.accept("t", "repeat2", "again2");
      assert.equal(routes.hasForwardedInput("t", "repeat2"), first || middle); assert.equal((routes.destination("t", "repeat2") as any)?.messageId, 1);
    });

test("one forwarded message, broken twice; an ordinary turn writes no pointer", () => {
  const rows = new Map<string, any>([["owner:id", OWNER], ["chat:binding:0", {threadId: "t"}]]);
  const store = {get: (k: string) => structuredClone(rows.get(k)), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    atomic: (run: () => unknown) => run(), list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value}))} as any;
  const routes = new ReplyRoutes(store);
  routes.record("t", "only", route(1, true)); routes.accept("t", "broken", "only");
  assert.deepEqual([...rows.keys()].filter(k => k.startsWith("reply:taken-into:")), []);
  routes.requested("t", {requestId: "again", retryOfRequestId: "only"} as any); routes.accept("t", "repeat", "again");
  routes.requested("t", {requestId: "again2", retryOfRequestId: "again"} as any); routes.accept("t", "repeat2", "again2");
  for (const turn of ["repeat", "repeat2"]) assert.equal(routes.hasForwardedInput("t", turn), true);
});

test("a repeat of own words marked by what joined it, broken again with nothing joined", () => {
  const rows = new Map<string, any>([["owner:id", OWNER], ["chat:binding:0", {threadId: "t"}]]);
  const store = {get: (k: string) => structuredClone(rows.get(k)), put: (k: string, v: unknown) => { rows.set(k, v); }, del: (k: string) => { rows.delete(k); },
    atomic: (run: () => unknown) => run(), list: (p: string) => [...rows].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({key, value}))} as any;
  const routes = new ReplyRoutes(store);
  routes.record("t", "own", route(1, false)); routes.record("t", "forwarded", route(2, true));
  routes.accept("t", "broken", "own"); routes.accept("t", "broken", "forwarded");
  routes.requested("t", {requestId: "again", retryOfRequestId: "forwarded"} as any); routes.accept("t", "repeat", "again");
  routes.requested("t", {requestId: "again2", retryOfRequestId: "again"} as any); routes.accept("t", "repeat2", "again2");
  assert.equal(routes.hasForwardedInput("t", "repeat2"), true);
});
