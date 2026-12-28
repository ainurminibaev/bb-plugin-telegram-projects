// How a turn ended, by the words BB 0.52 and its providers really write when the agent's program goes down.
import test from "node:test";
import assert from "node:assert/strict";
import {endOf} from "../turn-entry";

type Row = {seq: number; type: string; data: any};
const end = (rows: Row[]) => endOf(async ({beforeSeq, order, limit, types}) => rows.filter(r => types.includes(r.type) && (!beforeSeq || r.seq < Number(beforeSeq)))
  .sort((a, b) => order === "desc" ? b.seq - a.seq : a.seq - b.seq).slice(0, Number(limit)), "t", rows.find(r => r.type === "turn/completed")!);
const codex = (message: string): Row[] => [{seq: 1, type: "turn/started", data: {}}, {seq: 9, type: "turn/completed", data: {status: "failed", error: {message}}}];
const claude = (detail: string, seq = 8): Row[] => [{seq: 2, type: "turn/started", data: {}}, {seq, type: "provider/error", data: {message: "Provider error", detail}}, {seq: 9, type: "turn/completed", data: {status: "failed"}}];

test("killed or closed: the turn was cut off", async () => {
  for (const words of ["codex app-server exited unexpectedly (code 0, signal null): 2026", "codex app-server exited unexpectedly (code null, signal SIGKILL)",
    "codex app-server exited unexpectedly (code 143, signal null)", 'Provider "codex" exited unexpectedly with code 0']) assert.equal(await end(codex(words)), "cut", words);
  for (const words of ["Claude Code process terminated by signal SIGKILL", "Claude Code process exited with code 143. stderr: x", "Claude Code process exited with code 137"])
    assert.equal(await end(claude(words)), "cut", words);
});

test("a refusal with a code of its own, and words that only mention an exit, are failures", async () => {
  for (const words of ["codex app-server exited unexpectedly (code 75, signal null): limits", "codex app-server exited unexpectedly (code 1, signal null)",
    "The command says: codex app-server exited unexpectedly (code 0, signal null)", "You've hit your usage limit"]) assert.equal(await end(codex(words)), "failed", words);
  for (const words of ["Claude Code process exited with code 75. stderr: x", "Claude Code process exited with code 1. stderr: x", "Claude Code process exited with code 14", "API Error: 529"])
    assert.equal(await end(claude(words)), "failed", words);
});

test("an exit of an earlier turn says nothing of this one, and a person's stop stays a stop", async () => {
  assert.equal(await end(claude("Claude Code process terminated by signal SIGKILL", 1)), "failed");
  assert.equal(await end([...claude("Claude Code process terminated by signal SIGTERM"), {seq: 7, type: "system/thread/interrupted", data: {reason: "manual-stop"}}]), "stopped");
});
