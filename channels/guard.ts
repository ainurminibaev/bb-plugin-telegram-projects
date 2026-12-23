import {execFile, spawn} from "node:child_process";
import {readFile, stat} from "node:fs/promises";
import {homedir} from "node:os";
import {join} from "node:path";

/**
 * Why a conversation of another channel than Telegram must not run here, in words for people; nothing — it may.
 * The platform's guard holds back the guests of a conversation, but only when both agents really run it for every tool in
 * every folder, and only a guard that knows other channels: an older one takes such a conversation for the owner's own.
 */
export type GuardPlaces = {home?: string; codexHome?: string; claudeHome?: string; codex?: string};
const MISSING = "не установлена защита разговоров с гостями (guest-thread-guard): её ставит setup.py платформы";
const RECHECK_MS = 10 * 60_000, SCRIPT = /^python3 (\/.*guest-thread-guard\.py)$/;
type Hooks = {disableAllHooks?: unknown; hooks?: {PreToolUse?: {matcher?: unknown; hooks?: {command?: unknown}[]}[]}};
type Listed = {command?: string; enabled?: boolean; trustStatus?: string};

/** What Codex itself says of its hooks: whether this one is on and allowed is known to nobody else. */
function codexHooks(codex: string, codexHome: string, timeoutMs = 20_000): Promise<Listed[]> {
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
        if (answer.id === 1) { say({method: "initialized"}); say({id: 2, method: "hooks/list", params: {cwds: [codexHome]}}); }
        if (answer.id === 2) end(() => Array.isArray(answer.result?.data) ? resolve(answer.result.data.flatMap((d: any) => d.hooks ?? [])) : reject(Error("codex_refused")));
      }
    });
    say({id: 1, method: "initialize", params: {clientInfo: {name: "telegram-projects", version: "1"}}});
  });
}
const knowsChannels = (script: string) => new Promise<boolean>(resolve => {
  execFile("python3", [script, "--channels"], {timeout: 10_000}, (error, out) => resolve(!error && String(out).trim() === "guest")).stdin?.end();
});

/** The check for one account. It is asked before every turn, so an answer stands while none of its files has changed. */
export function guardWatch(places: GuardPlaces = {}) {
  const home = places.home ?? homedir(), codexHome = places.codexHome || join(home, ".codex"), claudeHome = places.claudeHome || join(home, ".claude");
  const files = [join(codexHome, "hooks.json"), join(codexHome, "config.toml"), join(claudeHome, "settings.json"), join(claudeHome, "settings.local.json")];
  let scripts: string[] = [], last: {mark: string; at: number; trouble?: string} | undefined, asking: Promise<string | undefined> | undefined;
  const mark = async () => (await Promise.all([...files, ...scripts].map(path => stat(path).then(s => `${path}:${s.ino}:${s.size}:${s.mtimeMs}`, () => path + ":-")))).join("\n");

  /** The guard's commands registered for every tool in a file of hooks; "off" — hooks are switched off there. */
  async function registered(path: string): Promise<string[] | "off"> {
    let settings: Hooks;
    try { settings = JSON.parse(await readFile(path, "utf8")); } catch { return []; }
    if (settings?.disableAllHooks) return "off";
    const groups = settings?.hooks?.PreToolUse;
    return (Array.isArray(groups) ? groups : []).filter(g => g?.matcher === undefined || g.matcher === "" || g.matcher === "*")
      .flatMap(g => g.hooks ?? []).map(h => String(h?.command).trim()).filter(c => c.includes("guest-thread-guard.py"));
  }
  async function look(): Promise<string | undefined> {
    const codex = await registered(files[0]!), claude = await registered(files[2]!), local = await registered(files[3]!);
    if (claude === "off" || local === "off") return "у Claude Code отключены проверки (disableAllHooks), и защита разговоров с гостями не работает";
    if (codex === "off" || !codex.length || !claude.length) return MISSING;
    const found = [...new Set([...codex, ...claude])].map(command => SCRIPT.exec(command)?.[1]);
    scripts = found.filter(s => s !== undefined);
    for (const script of found) if (!script || !await knowsChannels(script)) return "защита разговоров с гостями (guest-thread-guard) не знает других каналов: обнови платформу";
    const listed = await codexHooks(places.codex ?? "codex", codexHome);
    if (!codex.every(command => listed.some(h => h.command?.trim() === command && h.enabled !== false && (h.trustStatus === "trusted" || h.trustStatus === "managed"))))
      return "Codex не запускает защиту разговоров с гостями: её нужно разрешить (карточка «Codex hooks» в BB или setup.py channel-folders)";
    return undefined;
  }
  return function check(): Promise<string | undefined> {
    return asking ??= (async () => {
      const now = await mark();
      if (last?.mark === now && Date.now() - last.at < (last.trouble ? 5000 : RECHECK_MS)) return last.trouble;
      try { const trouble = await look(); last = {mark: await mark(), at: Date.now(), trouble}; return trouble; }
      catch {
        // Codex did not answer: what was found good and has not changed since stays good; anything else is not known to be.
        if (last?.mark === now && !last.trouble) { last.at = Date.now() - RECHECK_MS + 60_000; return undefined; }
        last = {mark: now, at: Date.now(), trouble: "не удалось проверить у Codex защиту разговоров с гостями"};
        return last.trouble;
      }
    })().finally(() => { asking = undefined; });
  };
}
