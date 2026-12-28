// The whole bridge: BB repeats a failed turn of a group, and the bridge's own commands know everyone whose words are in it.
import test from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, GUEST, MIRA} from "./whole-bridge";

const bench = async (run: (b: Bridge) => Promise<void>) => { const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"}); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };

for (const joined of [false, true]) test(joined ? "somebody without access wrote during the failed turn: its repeat has no tools" : "one person with access: the repeat has the tools as before", () => bench(async b => {
  const codes: unknown[] = [];
  const check = async () => { const r = await b.cli("thr_group", "check-data-access"); codes.push(r.exitCode ? /tools_[a-z_]+/.exec(String(r.stderr))?.[0] : "open"); };
  b.agent = () => [{after: 20_000, run: check}, {after: 1000, end: "failed"}];
  b.say(MIRA, "@bot посчитай смету", {}, GROUP); await b.pass(8000);
  if (joined) { b.say(GUEST, "@bot привет", {}, GROUP); await b.pass(8000); }
  await b.pass(16_000);
  const first = b.threads.get("thr_group")!.events.find(e => e.type === "client/turn/requested")!.data.requestId;
  // Somebody else's message does not join: it has a turn of its own, which fails too and goes on in the same repeat.
  if (joined) { await b.pass(40_000); assert.deepEqual(codes, ["open", "tools_asked_by_outsider"]); }
  for (let i = 0; i < 2; i++) { assert.equal((await b.repeat("thr_group", first)).action, "proceed"); await b.pass(26_000); }
  assert.deepEqual(codes, joined ? ["open", ...Array(3).fill("tools_asked_by_outsider")] : Array(3).fill("open"));
  // The same people for the bridge's checks that do not read BB's history.
  assert.deepEqual(b.rows("group:repeat-people:").map(r => r.value.people.sort()), [joined ? [MIRA, GUEST] : [MIRA]]);
}));
