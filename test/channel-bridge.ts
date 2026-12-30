// The whole plugin with a scripted agent behind BB and training channels: what the tests of channels run.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, realpathSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFakePluginHost} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import type {Store} from "../model";
import {fakeGuard} from "./fake-guard";
import {TrainingChannel} from "./training-channel";
import {type ChannelEvent} from "../channels/channel";

export const OWNER = 7, BOT = 5;
export function memory(rows = new Map<string, string>()): Store {
  return {get: k => rows.has(k) ? JSON.parse(rows.get(k)!) : undefined, put: (k, v) => { rows.set(k, JSON.stringify(v)); }, del: k => { rows.delete(k); },
    list: p => [...rows.keys()].filter(k => k.startsWith(p)).sort().map(key => ({key, value: JSON.parse(rows.get(key)!)})), atomic: fn => fn()} as Store;
}
export const until = async (ready: () => unknown, what: string, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (await ready()) return;
  assert.fail("не дождались: " + what + "\n" + trouble());
};
let trouble = () => "";
export type Turn = {thread: string; words: string; hidden: string; files: string[]};
/** The bridge installed with Telegram's owner 7 and agent 5, a scripted agent behind BB, and channels by the setting. */
export async function bridge(channels: TrainingChannel[], setting: object[], agent: (t: Turn) => string = () => "Готово.") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "channels-")));
  const events = new Map<string, any[]>(), turns: Turn[] = [], spawned: any[] = [], telegram: {method: string; body: any}[] = [];
  const home = process.env.HOME, projects = [{id: "proj_owner", sources: [{hostId: "host_files", path: join(dir, "work")}]}];
  // The guest guard of the platform, as its installer registers it: without it no folder of a conversation is made.
  const path = process.env.PATH, guard = fakeGuard(dir); process.env.PATH = guard.path;
  process.env.HOME = join(dir, "home");
  const parents = new Map<string, string>(), unspawned = {on: false, refused: 0}, slow = {ms: 0}, projectOf = new Map<string, string>(), broken = new Set<string>(), lost = new Set<string>(), asked: string[] = [];
  /** Threads with a turn going on, those the bridge has stopped, and the folder of a thread when it is not the owner's. */
  const active = new Set<string>(), stopped: string[] = [], folderOf = new Map<string, string>();
  let seq = 0, made = 0;
  /** What the agent asks by BB's own means in its next turn, and what BB was told: the turn waits for it. */
  const native = {ask: undefined as any, rows: [] as any[], told: [] as any[]};
  /** A thread's turn that goes on until the test ends it; what is sent meanwhile joins it. */
  const running = new Map<string, string>();
  const told = async (a: any) => {
    const row = native.rows.find(i => i.id === a.interactionId); if (row?.status !== "pending") throw Error("not pending");
    row.status = "resolved"; native.told.push(a);
    event(row.threadId, "item/completed", {item: {type: "agentMessage", text: "Понял."}}, row.turnId); event(row.threadId, "turn/completed", {status: "completed"}, row.turnId);
  };
  const event = (thread: string, type: string, data: any, turn: string) =>
    events.set(thread, [...(events.get(thread) ?? []), {type, data, seq: ++seq, createdAt: Date.now(), scope: {kind: "turn", turnId: turn}}]);
  const shape = (threadId: string) => ({id: threadId, title: threadId, projectId: projectOf.get(threadId) ?? "proj_owner", visibility: "visible", environmentId: folderOf.get(threadId) ? "env-" + threadId : "env", providerId: "codex", status: active.has(threadId) ? "active" : "idle",
        parentThreadId: parents.get(threadId) ?? null});
  const sdk = {
    threads: {
      get: async ({threadId}: any) => lost.has(threadId) ? Promise.reject(Object.assign(Error("Thread not found"), {code: "thread_not_found"})) : (asked.push(threadId), slow.ms && await new Promise(r => setTimeout(r, slow.ms)), broken.has(threadId)) ? Promise.reject(Error("no answer")) : shape(threadId),
      spawn: async (q: any) => { if (unspawned.on) { unspawned.refused++; throw Error("BB does not answer"); } spawned.push(q); const id = "thr_new" + ++made; projectOf.set(id, q.projectId); return {id, projectId: q.projectId}; },
      events: {list: async (q: any) => {
        let rows = (events.get(q.threadId) ?? []).filter(e => (q.afterSeq === undefined || e.seq > Number(q.afterSeq)) && (q.beforeSeq === undefined || e.seq < Number(q.beforeSeq)) && (!q.types || q.types.includes(e.type)));
        if (q.order === "desc") rows = [...rows].reverse();
        return rows.slice(0, Number(q.limit ?? 100));
      }},
      send: async (q: any) => {
        const text = (v: string) => q.input.filter((b: any) => b.type === "text" && (b.visibility === "agent-only" ? "agent" : "all") === v).map((b: any) => b.text).join("\n");
        const turn: Turn = {thread: q.threadId, words: text("all"), hidden: text("agent"), files: q.input.filter((b: any) => b.type !== "text").map((b: any) => JSON.stringify(b))};
        turns.push(turn);
        const n = ++seq, into = running.get(q.threadId);
        event(q.threadId, "client/turn/requested", {requestId: "req" + n, originPluginId: "telegram-projects", initiator: "agent", input: q.input}, "turn" + n);
        if (into !== undefined) {
          if (!into) { running.set(q.threadId, "turn" + n); active.add(q.threadId); event(q.threadId, "turn/started", {}, "turn" + n); }
          event(q.threadId, "turn/input/accepted", {clientRequestId: "req" + n}, into || "turn" + n); return {};
        }
        if (native.ask) event(q.threadId, "turn/started", {}, "turn" + n);
        event(q.threadId, "turn/input/accepted", {clientRequestId: "req" + n}, "turn" + n);
        if (native.ask) { native.rows.push({id: "ask-" + n, threadId: q.threadId, turnId: "turn" + n, status: "pending", createdAt: Date.now(), payload: native.ask}); native.ask = undefined; return {}; }
        event(q.threadId, "item/completed", {item: {type: "agentMessage", text: agent(turn)}}, "turn" + n);
        event(q.threadId, "turn/completed", {status: "completed"}, "turn" + n);
        return {};
      },
      experimental_listDescendants: async ({threadIds}: any) => ({threads: threadIds.map((threadId: string) => ({threadId, descendantIds: [...parents].filter(([, p]) => p === threadId).map(([id]) => id)}))}),
      list: async ({threadIds}: any) => (threadIds ?? []).filter((id: string) => !broken.has(id)).map(shape),
      stop: async ({threadId}: any) => { stopped.push(threadId); active.delete(threadId); },
      interactions: {list: async ({threadId}: any) => native.rows.filter(i => i.threadId === threadId && i.status === "pending"), get: async ({interactionId}: any) => native.rows.find(i => i.id === interactionId),
        resolve: told, respond: told, cancel: told},
    },
    environments: {get: async ({environmentId}: any) => ({id: environmentId, path: folderOf.get(String(environmentId).slice(4)) ?? dir, hostId: "host_files"})},
    projects: {get: async ({projectId}: any) => projects.find(p => p.id === projectId), list: async () => projects,
      create: async (q: any) => { const p = {id: "proj_new" + projects.length, name: q.name, sources: [q.source]}; projects.push(p); return p; }},
    plugins: {callRpc: async (q: any) => {
      const channel = channels.find(c => "plugin-" + c.name === q.pluginId);
      if (!channel || q.method !== "channelCall") throw Error("no such call");
      return q.outputSchema.parse(await channel.serve(q.input));
    }},
  };
  let {bb, harness} = createFakePluginHost({pluginId: "telegram-projects", settings: {enabled: true, chatEnabled: true, botToken: "123:fake-token",
    telegramInboxRoot: dir, telegramFileHostId: "host_files", conversationFoldersRoot: join(dir, "talks"), channels: setting.length ? JSON.stringify(setting) : ""}, sdk: sdk as any});
  const before = globalThis.fetch, pressed: any[] = []; const ingress: {controller: AbortController; done: Promise<unknown>}[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/getUpdates")) {
      const rest = pressed.filter(u => u.update_id >= (JSON.parse(String(init?.body ?? "{}")).offset ?? 0));
      if (!rest.length) await new Promise(resolve => setTimeout(resolve, 30));
      return Response.json({ok: true, result: rest});
    }
    if (String(url).endsWith("/getMe")) return Response.json({ok: true, result: {id: BOT, username: "sample_bot"}});
    telegram.push({method: String(url).split("/").at(-1)!, body: JSON.parse(String(init?.body ?? "{}"))});
    return Response.json({ok: true, result: {message_id: telegram.length, chat: {id: 1}}});
  };
  await plugin(bb);
  const db = {prepare: (sql: string) => bb.storage.database().prepare(sql)};
  const put = (key: string, value: unknown) => db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  const rows = () => Object.fromEntries((db.prepare("SELECT key,value FROM state").all() as {key: string; value: string}[]).map(r => [r.key, JSON.parse(r.value)]));
  put("owner:id", OWNER); put("bot:id", BOT); put("bot:username", "sample_bot"); put("rights:install-kind", "employee"); put("chat:binding:0", {projectId: "proj_owner", threadId: "thr_owner"});
  trouble = () => JSON.stringify([Object.entries(harness.inspection).filter(([k]) => /log/i.test(k)), Object.keys(rows()).filter(k => k.startsWith("channel:")), turns, spawned.length], null, 1).slice(0, 3000);
  const as = (c: TrainingChannel) => ({experimental_caller: {kind: "plugin" as const, pluginId: "plugin-" + c.name}});
  let service = harness.behavior.runService("channels"), watch = harness.behavior.runService("channel-guard");
  return {running, event, events, lost, active, stopped, folderOf, guard, native, slow, turns, spawned, telegram, projects, unspawned, rows, put, get harness() { return harness; }, hook: async (ctx: unknown) => (harness.inspection as any).registrations.hooks["message.dispatch"](ctx), dir, parents, broken, asked,
    /** The storage refuses to write records whose key ends so, until it is told to stop. */
    refuseWrites(end: string) {
      const when = `WHEN NEW.key LIKE '%${end}' BEGIN SELECT RAISE(ABORT, 'disk'); END`;
      db.prepare(`CREATE TRIGGER no_insert BEFORE INSERT ON state ${when}`).run(); db.prepare(`CREATE TRIGGER no_update BEFORE UPDATE ON state ${when}`).run();
      return () => { db.prepare("DROP TRIGGER no_insert").run(); db.prepare("DROP TRIGGER no_update").run(); };
    },
    async reload() { service.controller.abort(); watch.controller.abort(); await service.done; await watch.done; ({bb, harness} = await harness.lifecycle.reload(plugin as any) as any); service = harness.behavior.runService("channels"); watch = harness.behavior.runService("channel-guard"); },
    /** A press of a button in Telegram's private chat; by whom — the owner unless said otherwise. */
    async press(data: string, message: number, by = OWNER) {
      if (!ingress.length) {
        await harness.behavior.setSettings({installKind: "employee"});
        ingress.push(...["telegram-chat", "telegram-ingress"].map(name => harness.behavior.runService(name) as any));
      }
      pressed.push({update_id: pressed.length + 1, callback_query: {id: "cb" + pressed.length, from: {id: by, first_name: "Кто-то"}, data, message: {message_id: message, chat: {id: by, type: "private"}}}});
    },
    connect: (c: TrainingChannel) => harness.behavior.callRpc("channelConnect", {hello: c.hello(), self: {id: c.me.id, name: c.me.name}}, as(c)),
    give: (c: TrainingChannel, ...e: ChannelEvent[]) => harness.behavior.callRpc("channelEvents", {name: c.name, events: e}, as(c)),
    cli: (thread: string, ...argv: string[]) => harness.behavior.runCli(argv, {threadId: thread, projectId: "proj_owner"} as any),
    async close() { for (const one of ingress) one.controller.abort(); for (const one of ingress) await one.done; service.controller.abort(); watch.controller.abort(); await watch.done; await harness.lifecycle.dispose(); await service.done; globalThis.fetch = before; process.env.HOME = home; process.env.PATH = path; rmSync(dir, {recursive: true, force: true}); }};
}
export const open = (c: TrainingChannel, chats: string[] = [], owner = "7") => ({plugin: "plugin-" + c.name, owner, chats});
export const mention = (c: TrainingChannel) => ({mentions: [c.me.id]});
