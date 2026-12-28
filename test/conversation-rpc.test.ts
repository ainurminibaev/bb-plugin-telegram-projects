// What the bridge tells other plugins of a thread's conversation: a failure is not «no chat».
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, OWNER} from "./whole-bridge";

test("conversationOf: a chat, no chat and a failure are three different answers", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    b.thread("thr_plain"); b.thread("thr_sub", {parentThreadId: "thr_group"} as never); b.thread("thr_orphan", {parentThreadId: "thr_gone"} as never);
    const ask = (threadId: string) => b.host.harness.behavior.callRpc("conversationOf", {threadId}) as Promise<unknown>;
    const group = {kind: "group", chatId: GROUP, topicId: 0}, owner = {kind: "owner", chatId: OWNER, topicId: 0};
    assert.deepEqual(await ask("thr_owner"), owner); assert.deepEqual(await ask("thr_group"), group); assert.deepEqual(await ask("thr_sub"), group);
    assert.equal(await ask("thr_plain"), null, "an ordinary thread has no chat");
    await assert.rejects(ask("thr_orphan"), "whose subthread it is cannot be told");
    b.silent = true;
    assert.deepEqual(await ask("thr_group"), group, "known without BB");
    await assert.rejects(ask("thr_sub")); await assert.rejects(ask("thr_plain"));
    b.silent = false;
    assert.deepEqual(await ask("thr_sub"), group, "the failure is not remembered");
    b.put("owner:id", null);
    await assert.rejects(ask("thr_owner"), /owner_not_known/); assert.equal(await ask("thr_plain"), null);
  } finally { b.silent = false; await b.close(); }
});

test("a former thread of a topic that stands under the owner's conversation, a deleted topic's thread and their subthreads are never the owner", async () => {
  const b = await Bridge.open();
  try {
    b.start(); await b.pass(2000);
    const under = (id: string, parentThreadId: string) => b.thread(id, {parentThreadId} as never);
    under("thr_former", "thr_owner"); under("thr_former_sub", "thr_former"); b.put("group:thread:thr_former", `group:policy:${GROUP}:0`);
    under("thr_deleted", "thr_owner"); under("thr_deleted_sub", "thr_deleted"); b.put("group:thread:thr_deleted", `group:deleted:${GROUP}:7`);
    under("thr_work", "thr_owner");
    const rpc = (method: string, threadId: string) => b.host.harness.behavior.callRpc(method, {threadId}) as Promise<any>;
    for (const id of ["thr_former", "thr_former_sub"]) {
      await assert.rejects(rpc("conversationOf", id), /conversation_moved/, id);
      assert.notEqual((await rpc("resolveThreadCaller", id).catch(() => null))?.isOwner, true, id);
    }
    for (const id of ["thr_deleted", "thr_deleted_sub"]) {
      assert.deepEqual(await rpc("conversationOf", id), {kind: "group", chatId: GROUP, topicId: 7}, id);
      assert.notEqual((await rpc("resolveThreadCaller", id).catch(() => null))?.isOwner, true, id);
    }
    // The owner's chat is not found from there either: a deleted topic finds what its closed group does, a former thread nothing.
    b.agent = () => [{after: 1000, say: "Понял."}]; b.say(OWNER, "ключ от сейфа у Миры"); await b.pass(20_000);
    const find = async (id: string) => { const r = await b.cli(id, "search-history", "сейфа") as any; return {code: r.exitCode as number, text: String(r.stdout ?? "") + String(r.stderr ?? "")}; };
    assert.match((await find("thr_owner")).text, /ключ от сейфа/, "the owner finds it himself");
    for (const id of ["thr_former", "thr_former_sub"]) { const r = await find(id); assert.equal(r.code, 1, id); assert.match(r.text, /conversation_moved/); }
    for (const id of ["thr_former", "thr_former_sub", "thr_deleted", "thr_deleted_sub", "thr_group"]) assert.doesNotMatch((await find(id)).text, /ключ от сейфа/, id);
    // The owner's own subthread stays his, and so does the topic's present thread its own.
    assert.deepEqual(await rpc("conversationOf", "thr_work"), {kind: "owner", chatId: OWNER, topicId: 0});
    assert.equal((await rpc("resolveThreadCaller", "thr_work"))?.isOwner, true);
    assert.deepEqual(await rpc("conversationOf", "thr_group"), {kind: "group", chatId: GROUP, topicId: 0});
  } finally { await b.close(); }
});
