import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import type {Store} from "../model";
import {messageTopic} from "../ingress";
import type {Channel, ChannelEvent, Person, Place} from "./channel";
import {ChannelPort, channelThreadKey} from "./port";
import {channelScope} from "./scope";

/** The bridge's setting «channels»: which plugins may be channels and what of each is open. Empty — no other channel. */
export const channelSettings = z.array(z.object({
  plugin: z.string().min(1).max(100),
  /** The owner's account in this channel. Without it nothing is served. */
  owner: z.string().min(1).max(100),
  /** Chats served besides the owner's private one, by the channel's id; everything else is dropped unread. */
  chats: z.array(z.string().min(1).max(100)).max(500).default([]),
  command: z.string().regex(/^bb [a-z0-9-]+$/).optional(),
}).strict()).max(10);
export type ChannelSetting = z.infer<typeof channelSettings>[number];
export function readChannelSettings(raw: unknown): ChannelSetting[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  try { return channelSettings.parse(JSON.parse(text)); } catch { return []; }   // unreadable is closed, not open
}

export type HostDeps = {
  base: Store; spool: string;
  /** One pass of the common part: give what waits to the agents, send what is ready. */
  work: (port: ChannelPort, signal: AbortSignal) => Promise<void>;
  /** The common handlers of buttons and of answers to questions; true — the update was theirs. */
  answers: (port: ChannelPort, update: Record<string, any>, signal: AbortSignal) => Promise<boolean>;
  /** Makes the conversation of a place that has none yet. */
  open: (port: ChannelPort, c: {chatId: number; topicId: number; title: string; privateChat: boolean; senderId: number; date: number}, signal: AbortSignal) => Promise<boolean>;
  record: (port: ChannelPort, update: Record<string, any>) => void;
  log: (line: string) => void;
  /** How often a channel without news looks at its running work. */
  idleMs?: number;
};
type Live = {port: ChannelPort; setting: ChannelSetting; channel: Channel; self: Person; key: string; wake: () => void; stop: AbortController; done: Promise<void>; error?: string};

/** Runs every connected channel in a loop of its own: a channel that hangs or fails holds nobody else, Telegram least of all. */
export class ChannelHost {
  private live = new Map<string, Live>();
  constructor(private d: HostDeps) {}
  port(name: string) { return this.live.get(name)?.port; }
  list() { return [...this.live.values()].map(l => ({name: l.port.name, title: l.port.title, error: l.error ?? null})); }

  connect(setting: ChannelSetting, channel: Channel, self: Person) {
    const key = JSON.stringify([setting, channel.title, channel.capabilities, self]);
    const now = this.live.get(channel.name);
    if (now?.key === key) return now.port;
    now?.stop.abort();
    const chats = new Set(setting.chats);
    const port = new ChannelPort({channel, base: this.d.base, self, owner: setting.owner, command: setting.command, spool: this.d.spool, log: this.d.log,
      open: (place: Place) => place.direct ? place.chat === setting.owner : chats.has(place.chat)});
    const live: Live = {port, setting, channel, self, key, wake: () => {}, stop: new AbortController(), done: Promise.resolve()};
    this.live.set(channel.name, live);
    // The former loop ends its pass first: two at once could send one answer twice.
    live.done = (now?.done ?? Promise.resolve()).then(() => this.loop(live));
    return port;
  }
  /** The settings in force: a plugin taken out of them is closed, a changed owner or list of chats applies at once. */
  keep(settings: ChannelSetting[]) {
    for (const [name, l] of [...this.live]) {
      const setting = settings.find(s => s.plugin === l.setting.plugin);
      if (setting) this.connect(setting, l.channel, l.self);
      else { l.stop.abort(); this.live.delete(name); }
    }
  }
  receive(name: string, events: ChannelEvent[]) {
    const l = this.live.get(name);
    if (!l) throw Error("channel_not_connected");
    l.port.run(() => l.port.receive(events));
    l.wake();
  }
  wake() { for (const l of this.live.values()) l.wake(); }
  stop() { for (const l of this.live.values()) l.stop.abort(); this.live.clear(); }

  private async loop(l: Live) {
    const signal = l.stop.signal;
    let tidied = 0;
    while (!signal.aborted) {
      let woken = false;
      const pause = new Promise<void>(resolve => { l.wake = () => { woken = true; resolve(); }; signal.addEventListener("abort", () => resolve(), {once: true}); });
      try {
        await l.port.run(() => this.pass(l.port, signal));
        l.error = undefined;
      } catch (error) {
        if (signal.aborted) return;
        const said = String((error as Error)?.message ?? error).slice(0, 200);
        if (said !== l.error) this.d.log(`${l.port.name}: ${said}`);
        l.error = said;
      }
      if (Date.now() - tidied > 3600_000) { tidied = Date.now(); l.port.tidy(); }
      if (woken) continue;
      const timer = setTimeout(l.wake, this.d.idleMs ?? 2000);
      await pause;
      clearTimeout(timer);
    }
  }
  /** What came in, in its order; then the work. A message that cannot be placed now stays first and is tried again. */
  async pass(port: ChannelPort, signal: AbortSignal) {
    for (const {key, value: update} of port.inbox()) {
      if (signal.aborted) return;
      if (!await this.take(port, update, signal)) break;
      port.store.del(key);
    }
    await this.d.work(port, signal);
  }
  /** A conversation that could not be made is told once and tried again; it does not stop the pass. */
  private async open(port: ChannelPort, c: Parameters<HostDeps["open"]>[1], signal: AbortSignal) {
    try { return await this.d.open(port, c, signal); }
    catch (error) {
      if (signal.aborted) return false;
      const said = `${port.name}: ${c.title}: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      if (!this.told.has(said)) { if (this.told.size > 200) this.told.clear(); this.told.add(said); this.d.log(said); }
      return false;
    }
  }
  private told = new Set<string>();
  private async take(port: ChannelPort, update: Record<string, any>, signal: AbortSignal) {
    const m = update.message;
    if (update.message || update.edited_message) this.d.record(port, update);
    if (await this.d.answers(port, update, signal)) return true;
    if (update.callback_query) return true;
    if (m && !port.bound(update)) {
      const direct = m.chat.type === "private";
      if (!direct && !calls(m, port.bot)) return true;   // nobody asked the agent in this chat yet
      if (!direct) port.store.put(`visibility:${port.bot}:group:${m.chat.id}`, {chat: m.chat.id, title: m.chat.title ?? "чат", event: update.update_id, administrator: false});
      const made = await this.open(port, {chatId: m.chat.id, topicId: messageTopic(m), privateChat: direct, senderId: m.from.id, date: m.date,
        title: `${port.title}: ${direct ? "личка " + m.from.first_name : m.chat.title ?? "чат"}`}, signal);
      if (!made) return Date.now() / 1000 - m.date > 3600;   // an hour without a conversation: let the others through
    }
    port.accept(update);
    return true;
  }
}
const calls = (m: Record<string, any>, bot: number) => m.reply_to_message?.from?.id === bot ||
  [...(m.entities ?? []), ...(m.caption_entities ?? [])].some((e: any) => e.type === "text_mention" && e.user?.id === bot);

/**
 * The plugin's own entries — its commands, tools, calls and the dispatch hook — asked from a conversation of a channel
 * run in that channel's scope; so a command given there can only see and write that channel. Any other caller, and every
 * caller while no channel is connected, goes straight through.
 */
export function scopedEntries(bb: BbPluginApi, host: () => ChannelHost | undefined, base: () => Store): BbPluginApi {
  const known = new Map<string, string | null>();
  // Asked of the store, not of the live channels: a conversation of a channel that is off now must not become Telegram's.
  const used = () => (base().get<string[]>("channel:registry") ?? []).length > 0;
  async function channelOf(thread: string | undefined) {
    if (!thread || !used()) return undefined;
    let at: string | undefined = thread;
    for (let depth = 0; at && depth < 10; depth++) {
      const own: string | undefined = base().get<string>(channelThreadKey(at));
      if (own) return own;
      if (base().get(`group:thread:${at}`)) return undefined;   // a conversation of Telegram
      let parent = known.get(at);
      if (parent === undefined) {
        const thread = await bb.sdk.threads.get({threadId: at}).catch(() => undefined) as {parentThreadId?: string | null} | undefined;
        if (!thread) return undefined;   // not remembered: the next call asks again
        known.set(at, parent = thread.parentThreadId ?? null);
      }
      if (known.size > 5000) known.clear();
      at = parent ?? undefined;
    }
    return undefined;
  }
  const within = async <T>(thread: string | undefined, run: (port?: ChannelPort) => T | Promise<T>): Promise<T> => {
    const name = await channelOf(thread);
    if (!name) return run();
    const port = host()?.port(name);
    // The channel is not connected now: its conversation must not fall through to Telegram's rights and chats.
    if (!port) throw Error("channel_not_connected: канал этого разговора сейчас не подключён, повтори позже");
    return port.run(() => run(port));
  };
  // A proxy of its own object: the plugin API may be frozen, and a frozen property cannot be shown as another one.
  const over = <T extends object>(target: T, changes: Partial<Record<keyof T, unknown>>): T => new Proxy({} as T, {
    has: (_, key) => key in target,
    get: (_, key) => { const value = key in changes ? changes[key as keyof T] : (target as any)[key]; return typeof value === "function" && !(key in changes) ? value.bind(target) : value; }});
  const sdk = new Proxy({} as BbPluginApi["sdk"], {has: (_, key) => key in bb.sdk,
    get: (_, key) => key === "threads" ? (channelScope()?.agentSdk(bb.sdk) ?? bb.sdk).threads : (bb.sdk as any)[key]});
  return over(bb, {
    sdk,
    cli: over(bb.cli, {register: (o: any) => bb.cli.register({...o, run: (argv: string[], ctx: any) => within(ctx?.threadId, async port => {
      const out = await o.run(argv, ctx);
      const named = (s: unknown) => typeof s === "string" ? s.replaceAll("bb telegram-projects", port!.store.channel!.command) : s;
      return port && out && typeof out === "object" ? {...out, stdout: named(out.stdout), stderr: named(out.stderr)} : out;
    }).catch((error: Error) => { if (/^channel_not_connected/.test(error?.message)) return {exitCode: 1, stderr: error.message}; throw error; })})}),
    agents: over(bb.agents, {registerTool: (o: any) => bb.agents.registerTool({...o, execute: (args: unknown, ctx: any) => within(ctx?.threadId, () => o.execute(args, ctx))})}),
    rpc: over(bb.rpc, {register: (contract: any, handlers: any, ...rest: any[]) => (bb.rpc.register as any)(contract, Object.fromEntries(Object.entries(handlers).map(([name, fn]) =>
      [name, typeof fn !== "function" ? fn : (input: any, ctx: unknown) => typeof input?.threadId === "string" && used() ? within(input.threadId, () => (fn as any)(input, ctx)) : (fn as any)(input, ctx)])), ...rest)}),
    // A turn of a channel that is off now goes on as BB has it: its tools and commands refuse on their own.
    experimental_hooks: over(bb.experimental_hooks, {on: (event: any, fn: any, ...rest: any[]) => (bb.experimental_hooks.on as any)(event, (ctx: any) =>
      used() ? within(ctx?.thread?.id, () => fn(ctx)).catch((error: Error) => { if (/^channel_not_connected/.test(error?.message)) return {action: "proceed"}; throw error; }) : fn(ctx), ...rest)}),
  });
}
