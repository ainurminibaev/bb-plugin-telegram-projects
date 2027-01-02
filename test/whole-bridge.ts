// The whole bridge on a bench: the real plugin with its services, a Bot API in memory, a scripted BB and a clock of its own.
// What is recorded is only what is seen from outside — the calls to Telegram by chat, what the agents were given, what BB
// was asked to do — so the record outlives any rebuilding inside.
import {mock} from "node:test";
import {existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import childProcess from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {join} from "node:path";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

export const OWNER = 101, BOT = 201, MIRA = 102, GUEST = 103, GROUP = -1001, OTHER = -1002;
export const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=", "base64");
const people: Record<number, string> = {[OWNER]: "Хозяин", [MIRA]: "Мира", [GUEST]: "Гость"};
const START = Date.UTC(2026, 11, 23, 9, 0, 0);
/** Calls that only ask; they are no behaviour anybody sees. */
const READS = new Set(["getMe", "getUpdates", "getChat", "getChatMember", "getChatAdministrators", "getChatMemberCount", "getForumTopicIconStickers",
  "setMyCommands", "setMyDescription", "setMyShortDescription", "setChatMenuButton"]);

/**
 * No program of this machine may be started from the bench: some of them are paid for, some talk to people. The bridge
 * may swallow the refusal, so it is remembered and fails the test at its end.
 */
let bench: {dir: string; started: string[]} | undefined;
const stop = (file: unknown) => {
  if (!bench || String(file).startsWith(bench.dir + "/")) return;
  bench.started.push(String(file)); throw Error("a real program in the bench: " + file);
};
const spawns = (childProcess as any).ChildProcess.prototype, spawnReal = spawns.spawn;
spawns.spawn = function (options: any) { stop(options.file); return spawnReal.call(this, options); };
for (const name of ["spawnSync", "execFileSync", "execSync"] as const) {
  const real = (childProcess as any)[name];
  (childProcess as any)[name] = (file: string, ...rest: unknown[]) => { stop(file); return real(file, ...rest); };
}
syncBuiltinESMExports();

export type Step = {after?: number; say?: string; tool?: Record<string, unknown>; ask?: any; end?: "completed" | "failed" | "interrupted"; run?: () => unknown};
type Thread = {id: string; projectId: string; title: string; status: string; events: any[]; seq: number; queue: any[]; turn?: string; parentThreadId?: string; repeats?: any[]; decided?: any; starting?: Promise<unknown>};
type Failure = {code: number; description?: string; retry?: number} | "network";

/** Who asks when BB sends a turn once more: BB itself, whoever asked at first. */
const AGAIN = {initiator: "system"};
export class Bridge {
  seen: Record<string, unknown[]> = {};
  threads = new Map<string, Thread>();
  interactions: any[] = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), "whole-bridge-")));
  files = new Map<string, Buffer>();
  /** What the agent does with a turn, by the words it was given. */
  agent: (words: string, thread: string) => Step[] = () => [{after: 3000, say: "Готово."}];
  fail: (method: string, body: any) => Failure | undefined = () => undefined;
  /** Telegram would take a message of any length. */
  takesLong = false;
  /** BB does not take a message with these words now. */
  refuse: ((words: string) => boolean) | undefined;
  /** Before the bridge reads a thread's queue or its requests: it may fail. */
  /** BB does not show what this thread did. */
  unread?: string;
  reading: ((what: "queue" | "requests", thread: string) => unknown) | undefined;
  /** Somebody reads back what a thread did last: BB may fail to show it. */
  looking: ((thread: string) => void) | undefined;
  /** Before BB is asked about a thread, its questions or its project: it may fail. */
  asking: ((what: "thread" | "questions" | "project" | "threads" | "mark" | "host", id: string) => unknown) | undefined;
  /** Stands around the call that gives BB a message: it may fail after BB took it, or be taken later. */
  sending: ((a: any, give: (a: any) => Promise<any>) => Promise<any>) | undefined;
  /** BB cannot make the thread ready for this message: why. */
  unready: ((thread: string, text: string) => string | undefined) | undefined;
  /** BB takes a message and refuses it before any turn, with these words. */
  reject: ((thread: string, words: string) => string | undefined) | undefined;
  /** What clearing a thread's context does: BB may refuse it. */
  clear: (thread: string) => void = () => {};
  /** Whose agent leads the threads. */ provider = "claude-code";
  /** Every new thread as it was asked for. */
  spawned: any[] = [];
  /** Something happens while a new thread is being begun. */
  whileSpawning: () => void = () => {};
  /** Threads in the archive: they take no message until they are returned. */
  archived = new Set<string>();
  /** …before BB begins it: it may refuse. */
  spawning: () => void = () => {};
  /** The thread is made and has its first message; what is thrown here is the answer that did not come back. */
  made: (id: string) => unknown = () => {};
  /** Is the machine of the threads connected to BB. */
  machine: "connected" | "disconnected" = "connected";
  back() { this.machine = "connected"; for (const t of this.threads.values()) if (!t.turn && t.queue.length) { const next = t.queue.shift(); void this.turn(t, next.input, next.from); } }
  /** The answer to a Codex question is taken by BB and never reaches the agent. */ loseAnswer = false;
  /** Plugin metadata of threads, and when each was made. */
  metadata = new Map<string, any>(); born = new Map<string, number>();
  /** BB does not answer when asked about a thread. */
  silent = false;
  /** The platform's word on the employee's pause; none — an older platform. */
  paused?: boolean;
  /** What Telegram makes of a clip: one without sound is an animation, one of another make a document. */
  clipAs: "video" | "animation" | "document" = "video";
  /** BB does not take an answer to a question. */
  deaf: (how: unknown) => boolean = () => false;
  /** The machine takes a repeat this much later than BB asks for it. */
  slowStart = 0;
  /** How long the folder of a new thread is made ready. */ preparing = 0;
  /** Schedules BB keeps; it may not answer when asked to pause one. */
  schedules: {id: string; name: string; /** "" — a program, aimed at no thread */ thread: string; enabled: boolean; updatedAt?: number; runs?: any[]; createdByThreadId?: string | null; createdAt?: number;
    trigger?: any; lastError?: string | null; lastRunAt?: number; lastRunStatus?: string; failures?: number}[] = [];
  /** Runs asked for by hand, by the key BB does not begin twice. */
  ranByHand: string[] = [];
  deafSchedules = false;
  /** Called each time the whole list of schedules is asked for. */
  listing: () => void = () => {};
  /** BB does not tell who is under a thread. */
  blind = false;
  /** The model's limit is used up until this time: every turn fails, and BB keeps a repeat of the last one of a thread. */
  limited: number | undefined;
  /** BB repeats nothing after a failure (its own waiting is shorter than the limit). */
  noRepeats = false;
  /** Why BB repeats: its own word. */
  reason = "Rate limited";
  /** Used-up numbers of the provider differ from what the turns meet. */
  numbers: (() => any) | undefined;
  /** Groups with topics; the bot runs their topics. The owner's private chat has topics too when it is here. */
  forums = new Set<number>();
  /** Telegram's standard topic icons. */
  icons: {emoji: string; custom_emoji_id: string}[] = [];
  /** How many are in a group. */
  people = 4;
  /** Rights of people in chats, as Telegram tells them. */
  member: (chat: number, user: number) => string = (_c, user) => user === OWNER ? "creator" : "member";
  private updates: any[] = []; private update = 0; private message = 1000; private n = 0;
  private poll: (() => void) | undefined; private changed = new Set<(e: any) => void>();
  private host!: ReturnType<typeof createFakePluginHost>; private services: {controller: AbortController; done: Promise<void>}[] = [];
  private fetch = globalThis.fetch; private env = {...process.env}; private commands = 0;

  private note(who: string, what: unknown) { (this.seen[who] ??= []).push(what); }
  /** What the platform says of a new installation (peopleGate); undefined: it does not know the question. */
  gate?: unknown; gateAsked = 0;
  static async open(settings: Record<string, unknown> = {}) {
    const b = new Bridge();
    mkdirSync(join(b.dir, "outputs"));
    // Nothing of this machine takes part: no programs, no home folder, no settings of a bot that works here.
    for (const name of Object.keys(process.env)) if (/^(BB_|CODEX_|CLAUDE)/.test(name)) delete process.env[name];
    process.env.HOME = b.dir;
    bench = {dir: b.dir, started: []};
    b.program("bb", "exit 1"); b.program("decide", "cat > /dev/null; exit 1");
    mock.timers.enable({apis: ["setTimeout", "setInterval", "Date"], now: START});
    b.watchTimers();
    b.host = createFakePluginHost({pluginId: "telegram-projects", settings: {enabled: true, chatEnabled: true, botToken: BOT + ":fixture", appUrl: "https://bb.example",
        cliPath: join(b.dir, "bb"), decideCommand: join(b.dir, "decide"), ...settings},
      sdk: b.sdk() as any} as any);
    globalThis.fetch = b.api as any;
    await plugin(b.host.bb);
    b.put("owner:id", OWNER); b.put("bot:id", BOT); b.put("bot:username", "bot");
    b.thread("thr_owner"); b.thread("thr_group"); b.thread("thr_other");
    b.put("chat:binding:0", {topicId: 0, projectId: "proj", threadId: "thr_owner", ready: true, revision: "r-owner", cursor: 0});
    for (const [chat, thread, title] of [[GROUP, "thr_group", "Стройка"], [OTHER, "thr_other", "Отчёты"]] as const) {
      b.put(`group:policy:${chat}:0`, {chatId: chat, topicId: 0, threadId: thread, projectId: "proj", botId: BOT, botUsername: "bot", ownerId: OWNER, revision: "r" + chat,
        ownerOnly: false, requireMention: true, inOwnerProject: true, includeTopicContext: true, acceptAfterSecond: 1});
      b.put("group:thread:" + thread, `group:policy:${chat}:0`);
      b.put(`visibility:${BOT}:group:${chat}`, {chat, title});
      b.put(`rights:${BOT}:added:${chat}`, "[null,false]");   // the owner was told about this chat long ago
      b.access(chat, {data: chat === GROUP ? "insiders" : "internal", ...(chat === GROUP && {memory: "separate"})});
    }
    b.put(`rights:${BOT}:access`, [{id: MIRA, name: "Мира"}]);
    b.put(`employee:private:access:${BOT}:${OWNER}:${MIRA}`, {state: "approved"});
    return b;
  }
  /** A program the bridge calls: what it does, in shell; every call is noted. */
  program(name: string, does: string) { writeFileSync(join(this.dir, name), `#!/bin/sh\necho "$@" >> "${this.dir}/${name}.calls"\n${does}\n`, {mode: 0o755}); }
  calls(name: string) { const f = join(this.dir, name + ".calls"); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []; }
  del(key: string) { this.host.bb.storage.database().prepare("DELETE FROM state WHERE key=?").run(key); }
  put(key: string, value: unknown) { this.host.bb.storage.database().prepare("INSERT OR REPLACE INTO state VALUES (?,?)").run(key, JSON.stringify(value)); }
  /** Settings of a group: by default everybody may ask, outsiders get the general view. */
  access(chat: number, extra: Record<string, unknown> = {}) { this.put(`rights:${BOT}:group:${chat}`, {version: 1, who: "all", reply: "mention", members: "read", zones: [], note: "", workingTools: true, ...extra}); }
  rows(prefix: string) { return (this.host.bb.storage.database().prepare("SELECT key,value FROM state WHERE key GLOB ? ORDER BY key").all(prefix + "*") as any[]).map(r => ({key: r.key, value: JSON.parse(r.value)})); }
  thread(id: string, extra: Partial<Thread> = {}) { const t = {id, projectId: "proj", title: id, status: "idle", events: [], seq: 0, queue: [], ...extra}; this.threads.set(id, t); return t; }

  start() { for (const s of ["telegram-ingress", "telegram-chat", "rights-consent"]) this.services.push(this.host.harness.behavior.runService(s)); }
  /** When each timer of the bridge and of this bench goes off: time in which none does is passed at once. */
  alarms = new Map<unknown, number>();
  watchTimers() {
    const {setTimeout: once, setInterval: every, clearTimeout: drop, clearInterval: stop} = globalThis as any, due = this.alarms;
    Object.assign(globalThis, {
      setTimeout: (run: any, ms = 0, ...a: any[]) => { const t = once((...x: any[]) => { due.delete(t); run(...x); }, ms, ...a); due.set(t, Date.now() + Math.max(1, ms || 0)); return t; },
      setInterval: (run: any, ms = 0, ...a: any[]) => { const t = every((...x: any[]) => { due.set(t, Date.now() + Math.max(1, ms || 0)); run(...x); }, ms, ...a); due.set(t, Date.now() + Math.max(1, ms || 0)); return t; },
      clearTimeout: (t: any) => { due.delete(t); drop(t); }, clearInterval: (t: any) => { due.delete(t); stop(t); },
    });
  }
  /** Lets time go by. The clock stands while a file is read or a program answers: how fast this machine is must not show. */
  async pass(ms: number, step = 100) {
    const busy = () => (process as any).getActiveResourcesInfo().some((r: string) => /^(FSReq|FileHandle|ProcessWrap|Process$|WorkReq|ZLIB)/i.test(r));
    for (let t = 0; t < ms; t += step) {
      // Steps in which no timer goes off change nothing but the date. No leap while a program is running: it may ask for a moment at any time;
      // nor at the very beginning: what was asked just before this has not set its timers yet.
      const idle = this.commands || !t ? 0 : Math.min(Math.floor((Math.min(...this.alarms.values()) - Date.now() - 1) / step), Math.ceil((ms - t) / step) - 1);
      if (idle > 0) { mock.timers.tick(idle * step); t += idle * step; }
      mock.timers.tick(Math.min(step, ms - t));
      const end = performance.now() + 10_000;
      for (let quiet = 0; quiet < 6 && performance.now() < end; quiet++) { await new Promise(r => setImmediate(r)); if (busy()) quiet = -1; }
      // A command reads and sends files in ways that cannot be seen from here; it gets a moment, and more clock only if it asks for it.
      for (const moment = performance.now() + 150; this.commands && performance.now() < moment;) await new Promise(r => setImmediate(r));
    }
  }
  async stop() { for (const s of this.services) s.controller.abort(); this.poll?.(); await this.pass(300); this.services = []; }
  async restart() { await this.stop(); this.host = await this.host.harness.lifecycle.reload(plugin as any) as any; this.start(); }
  async close() {
    const started = bench?.started ?? [];
    await this.stop(); await this.host.harness.lifecycle.dispose(); bench = undefined;
    globalThis.fetch = this.fetch; mock.timers.reset(); for (const name of Object.keys(process.env)) if (!(name in this.env)) delete process.env[name]; Object.assign(process.env, this.env); rmSync(this.dir, {recursive: true, force: true});
    if (started.length) throw Error("the bench tried to start real programs: " + [...new Set(started)].join(", "));
  }
  async cli(thread: string, ...argv: string[]) {
    this.commands++;
    try { return await this.host.harness.behavior.runCli(argv, {threadId: thread, projectId: "proj", cwd: this.dir} as any); } finally { this.commands--; }
  }

  /** The agent of a thread calls a tool of the bridge. */
  tool(thread: string, name: string, args: unknown) { return this.host.harness.behavior.callAgentTool(name, args, {threadId: thread, projectId: "proj"} as any); }

  // ---- Telegram
  private give(u: any) { this.updates.push({update_id: ++this.update, ...u}); this.poll?.(); }
  /** An update as it is, of any form. */
  raw(update: any) { this.give(update); }
  say(from: number, text: string | undefined, extra: any = {}, chat: number = from) {
    const id = ++this.message, group = chat < 0;
    const entities = text?.startsWith("@bot") ? [{type: "mention", offset: 0, length: 4}] : text?.startsWith("/") ? [{type: "bot_command", offset: 0, length: text.split(" ")[0].length}] : undefined;
    this.give({message: {message_id: id, date: Math.floor(Date.now() / 1000), chat: group ? {id: chat, type: "supergroup", title: "Стройка"} : {id: chat, type: "private"},
      from: {id: from, first_name: people[from], is_bot: false}, ...(text !== undefined && {text}), ...(entities && {entities}), ...extra}});
    return id;
  }
  edit(from: number, id: number, text: string, chat: number = from) {
    this.give({edited_message: {message_id: id, date: Math.floor(Date.now() / 1000), edit_date: Math.floor(Date.now() / 1000), chat: {id: chat, type: chat < 0 ? "supergroup" : "private"},
      from: {id: from, first_name: people[from], is_bot: false}, text}});
  }
  /** Presses a button of the latest message in the chat whose label has these words. */
  press(from: number, words: string, chat: number = from) { this.pressAs(from, words, chat); }
  /** The same by somebody the card was not sent to. */
  pressAs(from: number, words: string, chat: number) {
    const shown = [...(this.seen["чат " + chat] ?? [])].reverse() as any[];
    for (const m of shown) for (const b of (m.reply_markup?.inline_keyboard ?? []).flat())
      if (String(b.text).includes(words) && b.callback_data) {
        this.give({callback_query: {id: "cb" + ++this.n, from: {id: from, first_name: people[from], is_bot: false}, data: b.callback_data,
          message: {message_id: m.message_id ?? m.id, date: Math.floor(Date.now() / 1000), chat: {id: chat, type: chat < 0 ? "supergroup" : "private"}, text: m.text}}});
        return;
      }
    throw Error("no button «" + words + "» in " + chat);
  }
  lastId(chat: number) { return ([...(this.seen["чат " + chat] ?? [])].reverse() as any[]).find(m => m.id)?.id as number; }
  private api = async (url: any, init: any) => {
    const path = String(url), method = path.split("/").at(-1)!;
    if (path.includes("/file/bot")) { const f = this.files.get(path.split("/files/")[1]); return f ? new Response(new Uint8Array(f)) : new Response("", {status: 404}); }
    const body: any = {};
    if (init?.body instanceof FormData) for (const [k, v] of init.body.entries()) body[k] = typeof v === "string" ? (/^[[{]|^-?\d+$/.test(v) ? JSON.parse(v) : v) : `<файл ${(v as File).name}, ${(v as File).size} байт>`;
    else Object.assign(body, JSON.parse(String(init?.body ?? "{}")));
    const ok = (result: unknown) => Response.json({ok: true, result});
    if (method === "getUpdates") {
      const ready = () => this.updates.filter(u => u.update_id >= (body.offset ?? 0));
      if (!ready().length) await new Promise<void>(r => { const end = () => { clearTimeout(timer); r(); }; const timer = setTimeout(end, 25_000); this.poll = end; init.signal?.addEventListener("abort", end, {once: true}); });
      init.signal?.throwIfAborted();
      return ok(ready());
    }
    if (method === "getMe") return ok({id: BOT, username: "bot", ...(this.forums.size && {is_bot: true}), has_topics_enabled: this.forums.has(OWNER), can_read_all_group_messages: true});
    if (method === "getMyCommands") return ok([]);
    if (method === "getChatMember" && body.user_id === BOT && this.forums.has(body.chat_id)) return ok({status: "administrator", can_manage_topics: true, can_delete_messages: true, user: {id: BOT, is_bot: true, first_name: "Бот"}});
    if (method === "getForumTopicIconStickers") return ok(this.icons);
    if (method === "getChatMember") return ok({status: this.member(body.chat_id, body.user_id), user: {id: body.user_id, first_name: people[body.user_id] ?? "Бот"}});
    if (method === "getChat") return ok({id: body.chat_id, type: body.chat_id < 0 ? "supergroup" : "private", title: "Стройка", ...(this.forums.has(body.chat_id) && {is_forum: true})});
    if (method === "getChatMemberCount") return ok(this.people);
    if (method === "getChatAdministrators") return ok([{status: "creator", user: {id: OWNER}}]);
    if (method === "getFile") return ok({file_id: body.file_id, file_size: this.files.get(body.file_id)?.length, file_path: "files/" + body.file_id});
    // Marks are put in the background and may come before or after a neighbouring message: they have an order of their own.
    const {chat_id, ...rest} = body, who = (method === "setMessageReaction" ? "знаки в чате " : "чат ") + chat_id;
    // For a deleted topic too Telegram says «ok».
    if (method === "sendChatAction") { if (!(this.seen[who] ??= []).includes("печатает…")) this.note(who, "печатает…"); return ok(true); }
    const failure = this.fail(method, body);
    if (failure && failure !== "network") {
      this.note(who, {[method]: rest, отказ: failure.code});
      return Response.json({ok: false, error_code: failure.code, description: failure.description ?? "", ...(failure.retry && {parameters: {retry_after: failure.retry}})}, {status: failure.code});
    }
    if (method === "sendMessage" && String(body.text ?? "").length > 4096 && !this.takesLong) return Response.json({ok: false, error_code: 400, description: "Bad Request: message is too long"}, {status: 400});
    const sends = /^(send|copy|forward)/.test(method), id = sends ? ++this.message : undefined;
    if (!READS.has(method)) this.note(who, {method, ...(id && {id}), ...rest, ...(failure && {обрыв: true})});
    if (failure) throw new TypeError("fetch failed");
    if (method === "createForumTopic") return ok({message_thread_id: ++this.message, name: body.name});
    if (!sends) return ok(true);
    const one = (message_id: number, extra: any = {}) => ({message_id, date: Math.floor(Date.now() / 1000), chat: {id: chat_id}, from: {id: BOT, is_bot: true, first_name: "Бот"},
      ...(body.message_thread_id && {message_thread_id: body.message_thread_id, is_topic_message: true}), ...(body.reply_parameters && {reply_to_message: {message_id: body.reply_parameters.message_id}}), ...extra});
    if (method === "sendMediaGroup") return ok(body.media.map((m: any, i: number) => one(i ? ++this.message : id!, {media_group_id: "g" + id, ...(m.type === "photo" ? {photo: [{file_id: "p" + i}]} : {document: {file_id: "d" + i}})})));
    // Telegram gives back the words without the markup, and the file by its name and size.
    const plain = (t: unknown) => typeof t === "string" ? (body.parse_mode === "HTML" ? t.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&") : t) : undefined;
    const file = init?.body instanceof FormData ? [...init.body.values()].find(v => typeof v !== "string") as File | undefined : undefined;
    const caption = body.caption === undefined ? {} : {caption: plain(body.caption)};
    return ok(one(id!, method === "sendDocument" ? {document: {file_id: "d", file_name: file?.name, file_size: file?.size}, ...caption}
      : method === "sendVideo" ? {[this.clipAs]: {file_id: "v", file_name: file?.name, file_size: file?.size}, ...caption}
      : method === "sendPhoto" ? {photo: [{file_id: "p", width: 1, height: 1, file_size: file?.size}], ...caption} : {text: plain(body.text)}));
  };

  // ---- BB
  private event(t: Thread, type: string, data: any, turn?: string) {
    t.events.push({id: `${t.id}-${t.seq + 1}`, threadId: t.id, type, data, seq: ++t.seq, createdAt: Date.now(), scope: turn ? {kind: "turn", turnId: turn} : {kind: "thread"}});
    for (const f of this.changed) f({id: t.id});
  }
  /** The time of a schedule has come: BB asks the plugin first, as for any dispatch. */
  async due(id: string, automation: string, byHand = false) {
    const t = this.threads.get(id)!, input = [{type: "text", text: `[bb automation due:${automation}]\nпора`}];
    const said = await (this.host.harness.inspection as any).registrations.hooks["message.dispatch"]({thread: {id, projectId: t.projectId, title: t.title, parentThreadId: t.parentThreadId ?? null},
      attempt: "new-turn", input: {blocks: input}, initiator: "user", originPluginId: "automations", senderThreadId: null, queuedMessages: []});
    if (said.action === "proceed") await this.begin(id, input, {originPluginId: "automations", initiator: "user", ...(byHand && {byHand})});
    return said.action as string;
  }
  /** As BB 0.52: it says the thread failed, and repeats a refused run of a recurring schedule after 30 and 60 seconds. */
  private failed(t: Thread, from: Record<string, unknown>, input: any[]) {
    void this.host.harness.behavior.emitThreadEvent("thread.failed", {thread: {id: t.id}, error: null} as any);
    const s = this.schedules.find(s => String(input[0]?.text).startsWith(`[bb automation due:${s.id}]`)); if (!s || from.originPluginId !== "automations") return;
    s.lastRunAt = Date.now(); s.lastRunStatus = "failed"; s.failures = (s.failures ?? 0) + 1;
    if (s.trigger?.triggerType !== "once" && !from.byHand && s.failures <= 2) setTimeout(() => void this.due(s.thread, s.id), 30_000 * 2 ** (s.failures - 1));
  }
  /** Somebody deletes a thread in BB for good; as BB 0.52, it switches off the schedules aimed at it. */
  remove(id: string) {
    this.threads.delete(id);
    for (const s of this.schedules) if (s.thread === id && s.enabled) { s.enabled = false; s.lastError = `Target thread ${id} was deleted`; }
  }
  /** A turn somebody else began: a schedule, another thread, the person in BB. */
  begin(id: string, input: any[], from: Record<string, unknown>) { return this.turn(this.threads.get(id)!, input, from); }
  /** BB sends a failed request once more by itself: the plugin is asked first, as for any dispatch. */
  async repeat(id: string, original: string) {
    const t = this.threads.get(id)!, first = t.events.find(e => e.data.requestId === original)?.data, input = first?.input ?? [];
    const from = AGAIN, row = {id: "again-" + ++this.n, content: input, payload: {kind: "retry", retryOfTurnRequestId: original}};
    const said = await (this.host.harness.inspection as any).registrations.hooks["message.dispatch"]({thread: {id, projectId: t.projectId}, attempt: t.turn ? "join-turn" : "new-turn",
      input: {blocks: input}, initiator: from.initiator, originPluginId: null, senderThreadId: null, queuedMessages: [row]});
    if (said.action !== "proceed") return said;
    await this.turn(t, input, {...from, retryOfRequestId: original});
    return said;
  }
  private async turn(t: Thread, input: any[], from: Record<string, unknown>) {
    const turn = `turn-${++this.n}`, request = `request-${this.n}`;
    t.turn = turn; t.status = "active";
    this.overtake(t, from.retryOfRequestId);
    this.event(t, "client/turn/requested", {requestId: request, target: {kind: "new-turn"}, input, ...from});
    const unready = this.unready?.(t.id, input.map((b: any) => b.text ?? "").join("\n"));
    if (unready !== undefined) {   // BB has the request, cannot make the thread ready for it, and lets it go
      setTimeout(() => { t.turn = undefined; t.status = "error";
        this.event(t, "system/error", {code: "thread_provisioning_failed", message: "Provisioning thread failed", detail: unready}); }, 20_000);
      return request;
    }
    const message = this.reject?.(t.id, input.map((b: any) => b.text ?? "").join("\n"));
    if (message !== undefined) {
      setTimeout(() => { t.turn = undefined; t.status = "error"; this.event(t, "client/turn/rejected", {requestId: request, reason: "command_failed", message});
        this.event(t, "system/error", {code: "thread_command_failed", message});
        this.failed(t, from, input);
        const next = t.queue.shift(); if (next) void this.turn(t, next.input, next.from); }, 1000);
      return request;
    }
    if (this.preparing && !t.events.some(e => e.type === "turn/started")) {   // a folder of its own is made ready first: BB has the request at once, the turn begins later
      t.status = "starting"; t.starting = new Promise(r => setTimeout(r, this.preparing));
      void t.starting.then(() => { t.starting = undefined; t.status = "active"; return this.begun(t, turn, request, input, from); });
      return request;
    }
    return this.begun(t, turn, request, input, from);
  }
  private async begun(t: Thread, turn: string, request: string, input: any[], from: Record<string, unknown>) {
    if (this.slowStart && from.retryOfRequestId) { await (t.starting = new Promise(r => setTimeout(r, this.slowStart))); t.starting = undefined; }
    this.event(t, "turn/started", {}, turn); this.event(t, "turn/input/accepted", {clientRequestId: request}, turn);
    const run = from.originPluginId === "automations" && this.schedules.find(s => String(input[0]?.text).startsWith(`[bb automation due:${s.id}]`)); if (run) { run.failures = 0; run.lastRunStatus = "succeeded"; }
    if (this.limited !== undefined && Date.now() < this.limited) { void this.play(t, turn, [{after: 500, end: "failed"}]); return request; }
    void this.play(t, turn, this.agent(input.map((b: any) => b.text ?? "").join("\n"), t.id));
    return request;
  }
  private async play(t: Thread, turn: string, steps: Step[]) {
    let ended = false;
    for (const [i, s] of steps.entries()) {
      await new Promise(r => setTimeout(r, s.after ?? 1000));
      if (t.turn !== turn) return;
      if (s.run) await s.run();
      if (s.tool) this.event(t, "item/started", {item: s.tool}, turn);
      if (s.ask) {
        // Codex asks by its plugin's form: the turn goes on, and the form does not name it.
        const {origin, ...payload} = s.ask;
        const row = {id: "ask-" + ++this.n, threadId: t.id, status: "pending", payload, createdAt: Date.now(), ...(origin ? {origin} : {turnId: turn})};
        this.interactions.push(row);
        if (origin) this.event(t, "thread/extensionState/updated", {kind: "provider-codex/async-question", payload: payload.data}, turn);
        for (const f of this.changed) f({id: t.id, changes: ["interactions-changed"]});
        while (!origin && row.status === "pending") await new Promise(r => setTimeout(r, 500));
      }
      if (s.say !== undefined) this.event(t, "item/completed", {item: {id: `item-${++this.n}`, type: "agentMessage", text: s.say}}, turn);
      if (s.end || i === steps.length - 1) { ended = true; this.end(t, turn, s.end ?? "completed"); break; }
    }
    if (!ended) this.end(t, turn, "completed");
  }
  /** As BB 0.52: anything newer asked of the thread takes the place of its waiting repeat; words the agent never got stay, never sent. */
  private overtake(t: Thread, repeats?: unknown) {
    t.repeats = (t.repeats ?? []).filter(r => r.payload.retryOfTurnRequestId === repeats || !r.accepted);
    for (const r of t.repeats) if (r.payload.retryOfTurnRequestId !== repeats) { r.waitingOn = {kind: "superseded"}; r.sendAt = null; }
  }
  /** The platform lets the thread's waiting repeat go: the begun turn is told to go on. */
  async release(id: string) {
    const t = this.threads.get(id)!, row = (t.repeats ?? []).find(r => !r.waitingOn);
    if (!row) throw Error("nothing waits in " + id);
    t.repeats = t.repeats!.filter(r => r !== row);
    const original = row.payload.retryOfTurnRequestId, first = t.events.find(e => e.data.requestId === original)?.data;
    const from = AGAIN, input = first && [{type: "text", text: "Please continue."}];
    const said = await (this.host.harness.inspection as any).registrations.hooks["message.dispatch"]({thread: {id, projectId: t.projectId}, attempt: "new-turn",
      input: {blocks: input}, initiator: from.initiator, originPluginId: null, senderThreadId: null, queuedMessages: [row]});
    if (said.action !== "proceed") throw Error("the repeat is held: " + JSON.stringify(said));
    await this.turn(t, input, {...from, retryOfRequestId: original});
  }
  /** Something else joins the running turn: a subthread's result, a service note, another thread's message. */
  join(id: string, input: any[], from: Record<string, unknown>) {
    const t = this.threads.get(id)!, request = `request-${++this.n}`;
    this.overtake(t);
    this.event(t, "client/turn/requested", {requestId: request, target: {kind: "steer", expectedTurnId: t.turn}, input, ...from}, t.turn);
    this.event(t, "turn/input/accepted", {clientRequestId: request}, t.turn);
  }
  /** BB carries the cut-off turn on: a repeat waits in the queue for a moment and goes out like any other. */
  async carryOn(id: string, sendAt = Date.now() + 5000) {
    const t = this.threads.get(id)!, {requestId, retryOfRequestId} = t.events.findLast(e => e.type === "client/turn/requested")!.data;
    const row = {id: "wait-" + ++this.n, state: "waiting", createdAt: Date.now(), sendAt, accepted: true, payload: {kind: "retry", retryOfTurnRequestId: retryOfRequestId ?? requestId, attempt: 1, reason: "restart"}};
    (t.repeats ??= []).push(row);
    setTimeout(() => { if (t.repeats?.includes(row) && !(row as any).waitingOn && !t.turn) void this.release(id); }, sendAt - Date.now());
  }
  /** BB cannot carry a cut-off turn on. */
  noRetry = false;
  waiting(id: string) { return (this.threads.get(id)!.repeats ?? []).length; }
  /** The running turn meets the used-up limit. */
  cut(id: string) { const t = this.threads.get(id)!; if (t.turn) this.end(t, t.turn, "failed"); }
  /** The running turn is ended from outside: by a person, or by BB's own restart. BB writes the two in this order. */
  halt(id: string, reason: "manual-stop" | "host-daemon-restarted" | "provider-exited") {
    if (reason === "provider-exited") return this.gone(id);
    const t = this.threads.get(id)!, turn = t.turn!, note = () => this.event(t, "system/thread/interrupted", {reason});
    if (reason === "manual-stop") note();
    this.end(t, turn, "interrupted");
    if (reason !== "manual-stop") note();
  }
  /** The agent's program went down before BB wrote that it is stopping. */
  gone(id: string, told = true, stopped = false) {
    const t = this.threads.get(id)!, turn = t.turn!, message = 'Provider "codex" exited unexpectedly with code 0';
    if (stopped) this.event(t, "system/thread/interrupted", {reason: "manual-stop"});
    t.status = "error"; t.turn = undefined;
    this.event(t, "turn/completed", {status: "failed", ...(told && {error: {message}})}, turn);
    this.event(t, "system/error", {code: "provider_process_exited", message}, turn);
  }
  /** The same in the words of the agent's own provider: Codex names it in the turn's end, Claude in a record before it. */
  left(id: string, words: string) {
    const t = this.threads.get(id)!, turn = t.turn!, claude = words.startsWith("Claude");
    if (claude) this.event(t, "provider/error", {message: "Provider error", detail: words}, turn);
    t.status = "error"; t.turn = undefined;
    this.event(t, "turn/completed", {status: "failed", ...(!claude && {error: {message: words}})}, turn);
    this.event(t, "provider/warning", {category: "general", summary: words}, turn);
  }
  private end(t: Thread, turn: string, status: string) {
    t.status = "idle"; t.turn = undefined;
    if (status === "failed" && this.limited !== undefined) {
      t.status = "error";
      this.event(t, "provider/error", {errorInfo: {category: this.reason === "Rate limited" ? "rate-limit" : "overloaded"}}, turn);
      // As BB 0.52: the failed request is the last one asked of the thread, also when it joined the running turn.
      const asked = t.events.findLast(e => e.type === "client/turn/requested")!.data, id = asked.requestId;
      const original = asked.retryOfRequestId ?? id, until = this.limited;
      // BB decides a moment after the failure.
      setTimeout(() => {
        t.decided = {requestId: id, decision: this.noRepeats ? {kind: "decline", reason: "beyond-maximum-wait"} : {kind: "retry", reason: this.reason, sendAt: until}};
        if (!this.noRepeats) (t.repeats ??= []).push({id: "wait-" + ++this.n, state: "waiting", createdAt: Date.now(), sendAt: until, accepted: true, payload: {kind: "retry", retryOfTurnRequestId: original, attempt: 1, reason: this.reason}});
      }, 700);
    }
    this.event(t, "turn/completed", {status}, turn);
    // As BB 0.52: what waits in the queue stays behind the repeat of the turn the limit cut off.
    if (status === "failed" && this.limited !== undefined && !this.noRepeats) return;
    const next = t.queue.shift();
    if (next) void this.turn(t, next.input, next.from);
  }
  private sdk() {
    const find = (id: string) => { const t = this.threads.get(id); if (!t) throw Object.assign(Error("Thread not found"), {status: 404}); return t; };
    const give = async (a: any) => {
      const t = find(a.threadId), from = {originPluginId: "telegram-projects", initiator: "agent"}; if (this.archived.has(t.id)) throw Object.assign(Error("Thread is archived"), {status: 409});
      this.note("агент " + t.id, {mode: a.mode, ...(a.permissionMode && {permission: a.permissionMode}), input: words(a.input)});
      if (this.refuse?.(words(a.input).join?.("\n") ?? JSON.stringify(words(a.input)))) throw Error("BB does not answer");
      if (this.machine !== "connected") { t.queue.push({id: "queued-" + ++this.n, input: a.input, from}); return; }   // BB keeps it until the machine is back: `back()`
      if (!t.turn) return void await this.turn(t, a.input, from);
      // As BB: the plugin says whether the message may join; one that may not has a turn of its own.
      const joins = a.mode.startsWith("steer") && (await (this.host.harness.inspection as any).registrations.hooks["message.dispatch"]({thread: {id: t.id, projectId: t.projectId, title: t.title}, attempt: "join-turn",
        input: {blocks: a.input}, initiator: "user", originPluginId: "telegram-projects", senderThreadId: null, queuedMessages: []})).action === "proceed" && !!t.turn;
      if (!t.turn) return void await this.turn(t, a.input, from);
      if (!joins) { t.queue.push({id: "queued-" + ++this.n, input: a.input, from}); return; }
      const request = `request-${++this.n}`;
      this.overtake(t);
      this.event(t, "client/turn/requested", {requestId: request, target: {kind: "steer", expectedTurnId: t.turn}, input: a.input, ...from}, t.turn);
      const takes = () => this.event(t, "turn/input/accepted", {clientRequestId: request}, t.turn);
      if (t.starting) void t.starting.then(() => setTimeout(takes, 0)); else takes();
    };
    const shown = (t: Thread) => ({id: t.id, projectId: t.projectId, title: t.title, status: t.status, providerId: this.provider, visibility: "visible", environmentId: "env",
      parentThreadId: t.parentThreadId ?? null, archivedAt: this.archived.has(t.id) ? START : null, deletedAt: null, createdAt: this.born.get(t.id) ?? START, originPluginId: this.born.has(t.id) ? "telegram-projects" : null});
    const words = (input: any[]) => input.map(b => b.text ?? {type: b.type});
    const settle = (id: string, how: unknown) => { if (this.deaf(how)) throw Error("BB is not answering"); const row = this.interactions.find(i => i.id === id); if (!row || row.status !== "pending") throw Error("not pending"); row.status = "resolved"; row.resolution = row.origin ? {kind: "plugin_submitted", description: {title: "Answered"}} : how; this.note("BB", {вопрос: id, решено: how}); };
    const subscribe = ({event, callback}: any) => { if (event === "thread:changed") this.changed.add(callback); return () => { this.changed.delete(callback); }; };
    return {
      subscribe,
      projects: {list: async () => [{id: "proj", name: "Дом", kind: "standard"}], get: async () => { await this.asking?.("project", "proj"); return {id: "proj", name: "Дом", kind: "standard"}; }},
      environments: {get: async () => ({id: "env", path: this.dir, hostId: "host", status: "ready"}), list: async () => []},
      hosts: {list: async () => [{id: "host", name: "Tru", status: this.machine}], get: async () => { await this.asking?.("host", "host"); return {id: "host", name: "Tru", status: this.machine}; }},
      providers: {list: async () => [{id: "claude-code", displayName: "Claude", available: true}], models: async () => ({models: [{model: "model-a", displayName: "Модель А"}], modelLoadError: null})},
      system: {usageLimits: async () => this.numbers?.() ?? (this.limited === undefined ? {providers: []} : {"claude-code": {windows: [{usedPercent: Date.now() < this.limited ? 100 : 3, resetsAt: new Date(Date.now() < this.limited ? this.limited : this.limited + 5 * 3600_000).toISOString()}]}}), transcribeVoice: async () => ({text: "привет, это голосовое"})},
      plugins: {list: async () => ({plugins: []}), callRpc: async ({method, input, outputSchema}: any) => {
        if (method === "pauseStatus" && this.paused !== undefined) return outputSchema.parse({paused: this.paused, since: null});
        if (method === "automations_overview") { if (this.deafSchedules) throw Error("BB is not answering"); this.listing(); return outputSchema.parse({automations: this.schedules.map(({thread, ...s}) => ({project: {id: "proj", name: "Дом"},
          automation: {updatedAt: s.createdAt, ...s, projectId: "proj", execution: thread ? {mode: "agent", targetThreadId: thread} : {mode: "script", scriptFile: "run.py"}}}))}); }
        if (method === "automations_update" && input.agent?.target?.threadId) { const s = this.schedules.find(s => s.id === input.automationId); if (this.deafSchedules || !s) throw Error("no such schedule"); s.thread = input.agent.target.threadId; return outputSchema.parse({}); }
        if (method === "automations_run") { const s = this.schedules.find(s => s.id === input.automationId); if (this.deafSchedules || !s || input.projectId !== "proj") throw Error("no such schedule");
          if (!this.ranByHand.includes(input.idempotencyKey)) { this.ranByHand.push(input.idempotencyKey); setTimeout(() => void this.due(s.thread, s.id, true), 0); } return outputSchema.parse({run: {}}); }
        if (method === "peopleGate") { this.gateAsked++; if (this.gate === undefined) throw Error("unknown method"); return this.gate; }
        if (method === "automations_list") return this.schedules.filter(s => s.thread === input.targetThreadId).map(({thread, ...s}) => ({...s, projectId: "proj"}));
        if (method === "automations_get" || method === "automations_runs") { const s = this.schedules.find(s => s.id === input.automationId); if (this.deafSchedules || !s || input.projectId !== "proj") throw Error("no such schedule");
          return method === "automations_runs" ? {runs: s.runs ?? [], nextCursor: null} : {...s, projectId: "proj", updatedAt: s.updatedAt ?? 1}; }
        if (method === "automations_resume") { const s = this.schedules.find(s => s.id === input.automationId); if (this.deafSchedules || !s || input.projectId !== "proj") throw Error("no such schedule");
          if (s.trigger?.triggerType === "once" && s.trigger.runAt! <= Date.now()) throw Error("One-shot run time must be in the future"); s.enabled = true; s.lastError = null; return outputSchema.parse({}); }
        if (method === "automations_pause") { if (this.deafSchedules) throw Error("BB is not answering"); const s = this.schedules.find(s => s.id === input.automationId); if (!s || input.projectId !== "proj") throw Error("no such schedule"); s.enabled = false; return {}; } if (method === "decision.get" && this.limited !== undefined) return this.threads.get(input.threadId)?.decided ?? null; throw Error("no such plugin"); }},
      threads: {
        get: async ({threadId}: any) => { if (this.silent) throw Error("BB does not answer"); await this.asking?.("thread", threadId); return shown(find(threadId)); },
        experimental_listAncestors: async ({threadIds}: any) => ({threads: threadIds.map((id: string) => {
          const above: string[] = []; for (let t = this.threads.get(id); t?.parentThreadId; t = this.threads.get(t.parentThreadId)) above.push(t.parentThreadId);
          return {threadId: id, ancestorIds: above}; })}),
        experimental_listDescendants: async ({threadIds}: any) => { if (this.blind) throw Error("no tree"); if (threadIds.length > 200) throw Error("too many"); return ({threads: threadIds.map((id: string) => {
          const below = (of: string): string[] => [...this.threads.values()].filter(t => t.parentThreadId === of).flatMap(t => [t.id, ...below(t.id)]);
          return {threadId: id, descendantIds: below(id)}; })}); },
        list: async (a: any = {}) => { if (a.originPluginId) await this.asking?.("threads", a.projectId); return [...this.threads.values()].map(shown).filter(t => !a.originPluginId || t.originPluginId === a.originPluginId && t.projectId === a.projectId); },
        getPluginMetadata: async ({threadId}: any) => { await this.asking?.("mark", threadId); return this.metadata.get(threadId) ?? {}; },
        defaultExecutionOptions: async () => ({model: "model-a"}), output: async () => ({output: ""}), update: async (a: any) => { this.note("BB", {правка: a}); },
        spawn: async (a: any) => { this.spawning(); const t = this.thread("thr_new" + ++this.n, {title: a.title, ...(a.projectId && {projectId: a.projectId})}); this.note("BB", {новый: t.id, title: a.title, input: words(a.input)}); this.spawned.push({id: t.id, ...a}); this.born.set(t.id, Date.now()); this.metadata.set(t.id, a.pluginMetadata); this.whileSpawning();
          await this.turn(t, a.input, {originPluginId: "telegram-projects", initiator: "agent"}); await this.made(t.id); return shown(t); },
        clearContext: async ({threadId}: any) => { const t = find(threadId); if (t.turn) throw Object.assign(Error("Context can only be cleared when the thread is idle or failed"), {status: 409});
          this.clear(threadId); this.note("BB", {очищен: threadId}); t.status = "idle"; return {}; },
        unarchive: async ({threadId}: any) => { find(threadId); this.archived.delete(threadId); this.note("BB", {"из архива": threadId}); return {}; },
        stop: async ({threadId}: any) => { const t = find(threadId); this.note("BB", {стоп: threadId}); if (t.turn) this.halt(threadId, "manual-stop"); },
        send: (a: any) => this.sending ? this.sending(a, give) : give(a),
        // As BB 0.52: the thread's last turn, when it failed, goes on with its people and its words.
        retry: async ({threadId, sendAt}: any) => { const t = find(threadId); this.note("BB", {продолжить: threadId}); if (this.noRetry || t.turn) throw Error("no_failed_turn"); if (!(sendAt > Date.now())) throw Error("without a time BB sends it past the bridge's check of whose words it carries"); await this.carryOn(threadId, sendAt); },
        queue: {list: async ({threadId}: any) => { const t = find(threadId); return structuredClone([...t.queue.map(q => ({id: q.id, state: "waiting", content: q.input, payload: {kind: "inline"}})), ...(t.repeats ?? [])]); }},
        queuedMessages: {list: async ({threadId}: any) => (await this.reading?.("queue", threadId), 0) || [...find(threadId).queue.map(q => ({id: q.id, input: q.input, content: q.input, payload: {kind: "input"}})), ...structuredClone(find(threadId).repeats ?? [])],
          delete: async ({threadId, queuedMessageId}: any) => { const t = find(threadId), had = t.repeats?.length ?? 0, at = t.queue.findIndex(q => q.id === queuedMessageId); if (at >= 0) return void t.queue.splice(at, 1); t.repeats = (t.repeats ?? []).filter(r => r.id !== queuedMessageId); if (t.repeats.length === had) throw Error("queued message not found"); }, setGroupBoundary: async () => {}},
        events: {list: async (q: any) => {
          if (q.threadId === this.unread) throw Error("503");
          if (q.types?.join() === "client/turn/requested") await this.reading?.("requests", q.threadId);
          if (q.order === "desc") await this.looking?.(q.threadId);
          let rows = find(q.threadId).events.filter(e => (q.afterSeq === undefined || e.seq > Number(q.afterSeq)) && (q.beforeSeq === undefined || e.seq < Number(q.beforeSeq)) && (!q.types || q.types.includes(e.type)));
          if (q.order === "desc") rows = [...rows].reverse();
          return structuredClone(rows.slice(0, Number(q.limit ?? 100)));
        }},
        interactions: {
          list: async ({threadId}: any) => (await this.asking?.("questions", threadId), find(threadId)) && structuredClone(this.interactions.filter(i => i.threadId === threadId && i.status === "pending")),
          get: async ({interactionId}: any) => structuredClone(this.interactions.find(i => i.id === interactionId)),
          resolve: async (a: any) => settle(a.interactionId, a.resolution), respond: async (a: any) => {
            settle(a.interactionId, {kind: "request_answer", value: a.value});
            const row = this.interactions.find(i => i.id === a.interactionId), t = this.threads.get(row.threadId)!;
            // Codex: its plugin passes the answer on as one message; it joins the running turn or begins one. The machine away — it is gone.
            if (!row.origin || this.machine !== "connected" || this.loseAnswer) return;
            const q = row.payload.data.questions[0], said = a.value.answers["question-1"];
            const input = [{type: "text", mentions: [], text: `> ${q.title}\n\n${[...said.selected.map((v: string) => q.options[Number(v.slice(7)) - 1]), ...(said.freeText ? [said.freeText] : [])].join("\n")}`}];
            if (!t.turn) return void this.turn(t, input, {originPluginId: "provider-codex", initiator: "user"});
            const request = `request-${++this.n}`;
            this.event(t, "client/turn/requested", {requestId: request, target: {kind: "steer"}, input, originPluginId: "provider-codex", initiator: "user"});
            this.event(t, "turn/input/accepted", {clientRequestId: request}, t.turn);
          }, cancel: async (a: any) => settle(a.interactionId, "отменён"),
        },
      },
    };
  }
}
