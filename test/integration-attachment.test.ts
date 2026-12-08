import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp, mkdir, writeFile, rm, symlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {workspaceAttachment} from "../integration-attachment";

test("integration attachments must be regular files directly under the conversation outputs tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "tg-output-test-"));
  try {
    await mkdir(join(root, "outputs"));
    await writeFile(join(root, "outputs", "ok.txt"), "fixture");
    await writeFile(join(root, "elsewhere.txt"), "fixture");
    await symlink("../elsewhere.txt", join(root, "outputs", "shortcut.txt"));
    assert.deepEqual(await workspaceAttachment(root, "outputs/ok.txt"), {
      name: "ok.txt", data: Buffer.from("fixture").toString("base64"),
    });
    for (const file of ["elsewhere.txt", "outputs/../elsewhere.txt", "outputs/shortcut.txt"]) {
      await assert.rejects(workspaceAttachment(root, file), {message: "attachment_not_available"});
    }
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
