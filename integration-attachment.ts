import {constants} from "node:fs";
import {open, realpath} from "node:fs/promises";
import {basename, dirname, isAbsolute, relative, resolve, sep} from "node:path";
import {safeTelegramFilename} from "./telegram-files";

export const MAX_INTEGRATION_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const inside = (root: string, file: string) => {
  const rel = relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

// Read from an already authorized tree. Check the opened descriptor as well as the resolved path.
export async function confinedAttachment(root: string, file: string, exactPath = false) {
  const base = await realpath(root);
  const resolved = await realpath(file);
  if (!inside(base, resolved) || (exactPath && (root !== base || resolved !== file))) {
    throw Error("attachment_not_available");
  }
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (await realpath(`/proc/self/fd/${handle.fd}`) !== resolved) throw Error("attachment_not_available");
    const info = await handle.stat();
    if (!info.isFile() || (exactPath && info.nlink !== 1)) throw Error("attachment_not_available");
    if (info.size > MAX_INTEGRATION_ATTACHMENT_BYTES) throw Error("attachment_too_large");
    const buffer = Buffer.alloc(info.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const {bytesRead} = await handle.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== info.size) throw Error("attachment_changed");
    return {name: safeTelegramFilename(basename(file)), data: buffer.subarray(0, read).toString("base64")};
  } finally {
    await handle.close();
  }
}

export async function workspaceAttachment(threadStorage: string, path: string) {
  if (!isAbsolute(threadStorage) || !path || path.split(/[\\/]/).includes("..")) throw Error("attachment_not_available");
  const storage = resolve(threadStorage);
  const root = resolve(await realpath(dirname(storage)), basename(storage));
  // BB's data directory may have an alias, but this thread's storage must not redirect to another tree.
  if (await realpath(storage) !== root) throw Error("attachment_not_available");
  const file = resolve(storage, path);
  const canonical = inside(storage, file) ? resolve(root, relative(storage, file)) : file;
  return confinedAttachment(resolve(root, "outputs"), canonical, true);
}

export async function downloadIntegrationAttachment(response: Response, name: string) {
  if (!response.ok || !response.body) throw Error("attachment_not_available");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_INTEGRATION_ATTACHMENT_BYTES) throw Error("attachment_too_large");
      chunks.push(value);
    }
    return {name: safeTelegramFilename(name), data: Buffer.concat(chunks, length).toString("base64")};
  } finally {
    await reader.cancel().catch(() => {});
  }
}
