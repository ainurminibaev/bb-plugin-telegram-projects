import test from "node:test";
import assert from "node:assert/strict";
import { newThreadEnvironment } from "../thread-environment";

const projects = (sources: any[]) => ({ get: async () => ({ sources }) });

test("С135: with the setting a new thread opens in the project's own folder, not a worktree from the repository root", async () => {
  const folder = "/home/agent/workspace/org/employees/agent-one";
  assert.deepEqual(
    await newThreadEnvironment(projects([{ hostId: "host_a", path: "/elsewhere" }, { hostId: "host_a", path: folder, isDefault: true }]), "proj_a", true),
    { type: "host", hostId: "host_a", workspace: { type: "unmanaged", path: folder } });
  assert.deepEqual(await newThreadEnvironment(projects([{ hostId: "host_a", path: folder }]), "proj_a", true),
    { type: "host", hostId: "host_a", workspace: { type: "unmanaged", path: folder } });
});

test("С135: without the setting, or without a folder on a machine, the project's default stays", async () => {
  let asked = 0;
  const counting = { get: async () => { asked++; return { sources: [{ hostId: "host_a", path: "/x" }] }; } };
  assert.deepEqual(await newThreadEnvironment(counting, "proj_a", false), { type: "project-default" });
  assert.equal(asked, 0);
  assert.deepEqual(await newThreadEnvironment(projects([{ hostId: null, path: "/x" }]), "proj_a", true), { type: "project-default" });
  assert.deepEqual(await newThreadEnvironment(projects([]), "proj_a", true), { type: "project-default" });
});
