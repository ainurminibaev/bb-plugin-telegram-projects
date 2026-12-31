import {execFile, spawn} from "node:child_process";
import {lstat, readFile, readlink, realpath, rename, stat, symlink, writeFile} from "node:fs/promises";
import {homedir} from "node:os";
import {dirname, isAbsolute, join, relative} from "node:path";

/**
 * Why a conversation of another channel than Telegram must not run here, in words for people; nothing — it may.
 * The platform's guard holds back the guests of a conversation, but only when both agents really run it for every tool in
 * every folder, and only a guard that knows other channels: an older one takes such a conversation for the owner's own.
 */
export type GuardPlaces = {home?: string; codexHome?: string; claudeHome?: string; codex?: string;
  /** The folder a conversation's own folder takes its connections from, by links (conversation-folder.ts). */
  installation?: () => Promise<string | undefined>;
  /** Whose folder that is, from the bridge's own records: another one is seen at once. */
  owner?: () => string | undefined;
  /** Said before anything is looked at: people are closed on this installation. */
  closed?: () => string | undefined;
  /** How long the guard may take to answer. */
  answerMs?: number};
/** For the account, or for a turn in the folder of a conversation too: what lies there may switch the guard off as well. */
export type Guard = (folder?: string) => Promise<string | undefined>;
/** Not found out: no turn begins, but a running one is not stopped for one failure to ask. */
export const UNSURE = "не удалось проверить защиту разговоров с гостями";
const MISSING = "не установлена защита разговоров с гостями (guest-thread-guard): её ставит setup.py платформы";
const NOT_CLOSED = "папка владельца не закрыта для разговоров канала: запусти setup.py channel-folders платформы";
const NO_OWNER = "папка владельца не известна: его личка в Telegram ещё не привязана к проекту, без неё настройки папки разговора не проверить";
const RECHECK_MS = 10 * 60_000, SCRIPT = /^python3 (\/.*guest-thread-guard\.py)$/;
type Hooks = {disableAllHooks?: unknown; hooks?: {PreToolUse?: {matcher?: unknown; hooks?: {command?: unknown}[]}[]}};
type Listed = {command?: string; eventName?: string; enabled?: boolean; trustStatus?: string};

/** What Codex itself says of its hooks in each of the folders: whether this one is on and allowed is known to nobody else. */
function codexHooks(codex: string, codexHome: string, cwds: string[], timeoutMs = 20_000): Promise<Listed[][]> {
  return new Promise((resolve, reject) => {
    const child = spawn(codex, ["app-server"], {cwd: codexHome, stdio: ["pipe", "pipe", "ignore"], env: {...process.env, CODEX_HOME: codexHome}});
    const end = (done: () => void) => { clearTimeout(timer); child.kill(); done(); };
    const timer = setTimeout(() => end(() => reject(Error("codex_timeout"))), timeoutMs);
    const say = (message: object) => child.stdin.write(JSON.stringify({jsonrpc: "2.0", ...message}) + "\n");
    let rest = "";
    child.on("error", error => end(() => reject(error)));
    child.on("exit", () => end(() => reject(Error("codex_closed"))));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      const lines = (rest + text).split("\n"); rest = lines.pop()!;
      for (const line of lines) {
        let answer: any; try { answer = JSON.parse(line); } catch { continue; }
        if (answer.id === 1) { say({method: "initialized"}); say({id: 2, method: "hooks/list", params: {cwds}}); }
        if (answer.id === 2) end(() => answer.result?.data?.length === cwds.length ? resolve(answer.result.data.map((d: any) => d.hooks ?? [])) : reject(Error("codex_refused")));
      }
    });
    say({id: 1, method: "initialize", params: {clientInfo: {name: "telegram-projects", version: "1"}}});
  });
}
/** The guard's own settings, next to it; setup.py channel-folders names there the owner's folder, closed to a channel. */
const settingsOf = (script: string) => join(dirname(script), "guest-thread-guard.json");
/** Both as they really are: `folder` is `root` itself or lies in it. */
const within = async (root: string, folder: string) => {
  const rel = relative(await realpath(root), await realpath(folder));
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
const closedRoot = async (script: string) => {
  try { const root = JSON.parse(await readFile(settingsOf(script), "utf8"))?.channelPrivateRoot; return typeof root === "string" && isAbsolute(root) ? root : undefined; } catch { return undefined; }
};
/** The closed folder must be the owner's present one, or one it lies in: after a move the setting may still name the old place. */
const closesOwner = async (script: string, installation: string) => {
  const root = await closedRoot(script);
  return !!root && await within(root, installation).catch(() => false);
};
/** The guard does not close a folder to a conversation that works inside it. */
const INSIDE = "разговор канала работает внутри закрытой папки владельца, там она от него не закрыта: папка разговоров (folders) и папки подтредов должны быть вне её";
/** BB may neither answer nor fail: a check that waits for it for ever would stop nobody. */
const inTime = <T>(asked: Promise<T> | undefined, ms: number) => new Promise<T | undefined>((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("bb_did_not_answer")), ms);
  Promise.resolve(asked).then(resolve, reject).finally(() => clearTimeout(timer));
});
/** An older guard answers something else or nothing; one that was not started or did not manage in time has said nothing yet. */
const knowsChannels = (script: string, timeout: number) => new Promise<boolean>((resolve, reject) => {
  execFile("python3", [script, "--channels"], {timeout}, (error, out) =>
    error && (error.killed || typeof error.code !== "number") ? reject(Error("guard_did_not_answer")) : resolve(!error && String(out).trim() === "guest")).stdin?.end();
});

/** The agents' settings in a conversation's folder: what each file may hold when only the bridge has written there. */
const FOLDER_FILES = [".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json", ".codex/config.toml", ".mcp.json"] as const;
const FOLDER_KEYS = ["$schema", "enableAllProjectMcpServers", "enabledMcpjsonServers", "permissions"];
/** The links to the installation's connections are made once: when the installation's folder has moved, they follow it. */
async function followInstallation(folder: string, installation: string) {
  const marker = JSON.parse(await readFile(join(folder, ".vallis-conversation.json"), "utf8").catch(() => "{}")) as {installation?: unknown};
  if (typeof marker?.installation !== "string" || marker.installation === installation) return;
  for (const rel of [".codex/config.toml", ".mcp.json"]) {
    const at = join(folder, rel), next = `${at}.${process.pid}.new`;
    if (await readlink(at).catch(() => "") !== join(marker.installation, rel)) continue;
    await symlink(join(installation, rel), next); await rename(next, at);
  }
  const marked = join(folder, ".vallis-conversation.json"), next = `${marked}.${process.pid}.new`;
  await writeFile(next, JSON.stringify({installation}) + "\n", {mode: 0o600}); await rename(next, marked);
}
async function folderTrouble(folder: string, installation: string): Promise<string | undefined> {
  const real = (path: string) => realpath(path).catch(() => undefined);
  if (await real(folder) === await real(installation)) return undefined;   // the owner's own settings, closed to guests by the guard
  const changed: string[] = [];
  for (const dir of [".claude", ".codex"]) if (await lstat(join(folder, dir)).then(s => !s.isDirectory(), () => false)) changed.push(dir);
  for (const rel of FOLDER_FILES) {
    const at = join(folder, rel), found = await lstat(at).catch(() => undefined);
    if (!found) continue;
    if (rel === ".codex/config.toml" || rel === ".mcp.json") {
      if (!found.isSymbolicLink() || await real(at) !== await real(join(installation, rel))) changed.push(rel);
      continue;
    }
    let keys: string[] | undefined;
    if (rel !== ".codex/hooks.json") try { const value = JSON.parse(await readFile(at, "utf8")); if (value && typeof value === "object" && !Array.isArray(value)) keys = Object.keys(value); } catch { /* not readable: changed */ }
    if (!keys || keys.some(key => !FOLDER_KEYS.includes(key))) changed.push(rel);
  }
  return changed.length ? `в папке разговора изменены настройки агента, защита от гостей может не работать: ${changed.join(", ")} (${folder})` : undefined;
}

/** The check for one account. It is asked before every turn, so an answer stands while none of its files has changed. */
export function guardWatch(places: GuardPlaces = {}) {
  const home = places.home ?? homedir(), codexHome = places.codexHome || join(home, ".codex"), claudeHome = places.claudeHome || join(home, ".claude");
  const codexFile = join(codexHome, "hooks.json"), claudeFile = join(claudeHome, "settings.json"), localFile = join(claudeHome, "settings.local.json");
  type Kept = {last?: {mark: string; at: number; trouble?: string}; asking?: Promise<string | undefined>};
  const kept = new Map<string, Kept>();

  /** The guard's commands registered for every tool in a file of hooks; "off" — hooks are switched off there. */
  async function registered(path: string): Promise<string[] | "off"> {
    let settings: Hooks;
    try { settings = JSON.parse(await readFile(path, "utf8")); } catch { return []; }
    if (settings?.disableAllHooks) return "off";
    const groups = settings?.hooks?.PreToolUse;
    return (Array.isArray(groups) ? groups : []).filter(g => g?.matcher === undefined || g.matcher === "" || g.matcher === "*")
      .flatMap(g => g.hooks ?? []).map(h => String(h?.command).trim()).filter(c => c.includes("guest-thread-guard.py"));
  }
  const scriptsOf = (commands: (string[] | "off")[]) => [...new Set(commands.flatMap(c => c === "off" ? [] : c))].map(command => SCRIPT.exec(command)?.[1]);
  /** A folder that is not there is judged by the nearest one above it that is. */
  async function inClosed(folder: string) {
    let real = folder;
    while (dirname(real) !== real && !await lstat(real).then(() => true, () => false)) real = dirname(real);
    for (const script of scriptsOf([await registered(codexFile), await registered(claudeFile)])) {
      const root = script && await closedRoot(script);
      if (root && await within(root, real).catch(() => true)) return true;
    }
    return false;
  }
  /** Every file the answer rests on; a link is marked by what it leads to and by itself. */
  async function mark(folder: string) {
    const scripts = scriptsOf([await registered(codexFile), await registered(claudeFile)]).filter(s => s !== undefined);
    const files = [codexFile, join(codexHome, "config.toml"), claudeFile, localFile, ...scripts, ...scripts.map(settingsOf), ...folder ? [".claude", ".codex", ".vallis-conversation.json", ...FOLDER_FILES].map(rel => join(folder, rel)) : []];
    const line = (s: {ino: number; size: number; mtimeMs: number; ctimeMs: number}) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    return (await Promise.all(files.map(async path => `${path}:${await stat(path).then(line, () => "-")}:${await lstat(path).then(s => s.isSymbolicLink() ? line(s) : "", () => "-")}`))).join("\n") + "\n" + (places.owner?.() ?? "");
  }
  async function look(folder: string): Promise<string | undefined> {
    const codex = await registered(codexFile), claude = await registered(claudeFile), local = await registered(localFile);
    if (claude === "off" || local === "off") return "у Claude Code отключены проверки (disableAllHooks), и защита разговоров с гостями не работает";
    if (codex === "off" || !codex.length || !claude.length) return MISSING;
    for (const script of scriptsOf([codex, claude])) if (!script || !await knowsChannels(script, places.answerMs ?? 10_000)) return "защита разговоров с гостями (guest-thread-guard) не знает других каналов: обнови платформу";
    const installation = await inTime(places.installation?.(), places.answerMs ?? 10_000);
    if (!installation) return NO_OWNER;
    for (const script of scriptsOf([codex, claude])) if (!await closesOwner(script!, installation)) return NOT_CLOSED;
    if (folder) {
      if (await inClosed(folder)) return INSIDE;
      await followInstallation(folder, installation).catch(() => {});
      const trouble = await folderTrouble(folder, installation);
      if (trouble) return trouble;
    }
    const listed = await codexHooks(places.codex ?? "codex", codexHome, folder ? [codexHome, folder] : [codexHome]);
    const runs = (hooks: Listed[]) => codex.every(command => hooks.some(h => h.command?.trim() === command && h.enabled !== false &&
      (h.eventName === undefined || /^pre_?tool_?use$/i.test(h.eventName)) && (h.trustStatus === "trusted" || h.trustStatus === "managed")));
    if (!listed.every(runs)) return "Codex не запускает защиту разговоров с гостями: её нужно разрешить (карточка «Codex hooks» в BB или setup.py channel-folders)";
    return undefined;
  }
  function check(folder = "") {
    const closed = places.closed?.();
    if (closed) return Promise.resolve(closed);
    if (kept.size > 1000) for (const [key, k] of kept) if (key && !k.asking) kept.delete(key);
    let k = kept.get(folder); if (!k) kept.set(folder, k = {});
    const own = k;
    return own.asking ??= (async () => {
      for (let n = 0; n < 3; n++) {
        const now = await mark(folder), last = own.last;
        if (last?.mark === now && Date.now() - last.at < (!last.trouble ? RECHECK_MS : last.trouble === UNSURE ? 5000 : 60_000)) return last.trouble;
        let trouble: string | undefined;
        // Codex did not answer: what was found good and has not changed since stays good; anything else is not known to be.
        try { trouble = await look(folder); } catch { if (last?.mark === now && !last.trouble) { last.at = Date.now() - RECHECK_MS + 60_000; return undefined; } trouble = UNSURE; }
        // A file changed while it was being looked at: the answer may be of what is not there any more.
        if (await mark(folder) !== now) continue;
        own.last = {mark: now, at: Date.now(), trouble};
        return trouble;
      }
      return UNSURE;
    })().finally(() => { own.asking = undefined; });
  }
  /**
   * Whether the guard of both agents, asked as they ask it, refuses this very thread a tool that is nothing to it: only a
   * thread whose tools are closed gets that answer. An older guard lets it through. The words of the refusal, the same from both.
   */
  async function closes(thread: string): Promise<string | undefined> {
    const scripts = scriptsOf([await registered(codexFile), await registered(claudeFile)]);
    if (!scripts.length || scripts.some(s => !s)) return undefined;
    const said = await Promise.all(scripts.map(script => new Promise<string>(resolve => {
      const child = execFile("python3", [script!], {timeout: places.answerMs ?? 10_000, env: {...process.env, BB_THREAD_ID: thread}}, (error, _, words) => resolve(error && !error.killed && error.code === 2 ? String(words).trim() : ""));
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({hook_event_name: "PreToolUse", tool_name: "closed_thread_check", tool_input: {}, cwd: home}));
    })));
    return said.every(one => one && one === said[0]) ? said[0] : undefined;
  }
  /** Why conversations must not be made in this folder. */
  const folders = async (root: string) => await inClosed(root) ? INSIDE : undefined;
  return Object.assign(check, {folders, closes});
}
