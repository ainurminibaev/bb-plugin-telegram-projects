import type {ChannelEvent} from "../channels/channel";
import type {Kept} from "./bitrix";
import {type Portal, PortalError} from "./portal";

/** Once in so long — the tasks changed since the last look. */
const SWEEP_MS = 180_000;
/** A look begins a little before the last one: a comment is found by the portal's search not at the very moment it is written. */
const LAP_MS = 120_000;
/** The channel stood still for longer — what is older is not looked for. */
const OLDEST_MS = 3 * 86400_000;
/** One request with so many searches, not more often than this, and so many seconds of the portal's work in ten minutes of its 420. */
const BATCH = 50, BATCH_MS = 10_000, WINDOW_MS = 600_000, BUDGET_S = 150;
const TRIES = 5, LATER_MS = 300_000, FAILED_MS = 30_000, GIVEN = 500, PAGE = 50;
const LIMITS = new Set(["QUERY_LIMIT_EXCEEDED", "OPERATION_TIME_LIMIT"]);
/** This task's chat will not be read later either. */
const NEVER = new Set(["ACCESS_ERROR", "ACCESS_DENIED", "CHAT_NOT_FOUND", "CHAT_ID_EMPTY", "DIALOG_NOT_FOUND"]);

/** A changed task whose chat is still to be searched, from this time on. n — how many times it did not succeed. */
type Waiting = {chat: string; from: number; n?: number};
export type Found = {task: string; chat: string; id: string};
/** Keeps a row, unless the account was changed meanwhile: then nothing of the former one stays. */
export type Write = (key: string, value: unknown) => Promise<void>;
const stamp = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, "+00:00");
const list = (v: unknown) => [v ?? []].flat().map(String);

/**
 * С174: mentions of the agent in the tasks it is not in — the portal tells it nothing of those. The portal itself picks the
 * tasks that changed and, in the chat of each, the messages with the agent's number; no other words come here. What is
 * kept is numbers and times only. A task leaves the queue when what was found in it is with the bridge, so a restart goes
 * on from the same place, and a repeated search does no harm.
 */
export class Seeker {
  /** Task → the key of its row; the key begins with the time, so the keys in order are the queue. */
  private queue?: Map<string, string>;
  private spent: {at: number; s: number}[] = [];
  private rest = 0; private searched = 0; private turn = 0;
  constructor(private portal: Portal, private kept: Kept, private d: {me: () => Promise<string>; log: (line: string) => void; now?: () => number;
    /** The message for the bridge, or nothing: whose words these are is decided there, not by the search. */
    called: (found: Found, write: Write) => Promise<ChannelEvent | undefined>}) {}
  private now = () => (this.d.now ?? Date.now)();
  state = () => ({waiting: this.queue?.size ?? 0, resting: this.now() < this.rest});

  /** Another account: what is on the way for the former one is written nowhere. */
  async forget() {
    this.turn++; this.queue = undefined; this.spent = []; this.rest = this.searched = 0;
    for (const key of await this.kept.list("seek:")) await this.kept.delete(key);
  }
  /** Switched off: on again, it begins anew from that minute. */
  async off() { if (this.queue || await this.kept.get("seek:since") !== undefined) await this.forget(); }

  async step(give: (events: ChannelEvent[]) => Promise<void>) {
    const now = this.now(), turn = this.turn, mine = () => { if (turn !== this.turn) throw new PortalError("webhook_changed", false); };
    const write: Write = async (key, value) => { mine(); await this.kept.set(key, value); if (turn !== this.turn) { await this.kept.delete(key); mine(); } };
    if (now < this.rest) return;
    try {
      this.queue ??= new Map((await this.kept.list("seek:wait:")).map(key => [key.slice(key.lastIndexOf(":") + 1), key]));
      const since = await this.kept.get<number>("seek:since");
      if (since === undefined) await write("seek:since", now);
      else if (now - since >= SWEEP_MS) await this.sweep(since, now, mine, write);
      this.spent = this.spent.filter(x => now - x.at < WINDOW_MS);
      if (now - this.searched >= BATCH_MS && this.spent.reduce((sum, x) => sum + x.s, 0) < BUDGET_S) await this.search(now, give, mine, write);
    } catch (error) {
      const code = error instanceof PortalError ? error.code : "";
      this.rest = this.now() + (LIMITS.has(code) ? ((error as PortalError).retryAfter ?? 300) * 1000 : FAILED_MS);
      throw error;
    }
  }
  /** In the order of the tasks' numbers: a task changed while the list is read moves nothing in it and is seen the next time. */
  private async sweep(since: number, now: number, mine: () => void, write: Write) {
    const from = Math.max(since, now - OLDEST_MS) - LAP_MS, me = await this.d.me();
    for (let last = 0; ;) {
      const {tasks = []} = await this.portal.call<{tasks?: any[]}>("tasks.task.list", {order: {ID: "asc"}, filter: {">ACTIVITY_DATE": stamp(from), ">ID": last},
        select: ["ID", "CHAT_ID", "ACTIVITY_DATE", "CREATED_BY", "RESPONSIBLE_ID", "ACCOMPLICES", "AUDITORS"]});
      mine();
      const next = Math.max(last, ...tasks.map(t => Number(t.id)).filter(Number.isSafeInteger));
      for (const t of tasks) {
        const task = String(t.id), chat = String(t.chatId ?? ""), at = Date.parse(t.activityDate);
        // The events of the tasks the agent is in come by themselves; the filter is the portal's business and is checked.
        if (!/^[1-9]\d{0,14}$/.test(task) || !/^[1-9]\d{0,14}$/.test(chat) || at < from || [t.createdBy, t.responsibleId, ...list(t.accomplices), ...list(t.auditors)].map(String).includes(me)) continue;
        // One that waits already keeps its earlier time.
        if (!this.queue!.has(task)) await this.put(write, task, {chat, from}, Number.isFinite(at) ? Math.min(at, now) : now);
      }
      if (tasks.length < PAGE || next === last) break;
      last = next;
    }
    await write("seek:since", now);
  }
  private async put(write: Write, task: string, w: Waiting, due: number) {
    const key = `seek:wait:${String(due).padStart(14, "0")}:${task}`, before = this.queue!.get(task);
    await write(key, w); this.queue!.set(task, key);
    if (before && before !== key) await this.kept.delete(before);
  }
  private async done(task: string) { const key = this.queue!.get(task); this.queue!.delete(task); if (key) await this.kept.delete(key); }

  private async search(now: number, give: (events: ChannelEvent[]) => Promise<void>, mine: () => void, write: Write) {
    const due = [...this.queue!].filter(([, key]) => Number(key.split(":")[2]) <= now).sort((a, b) => a[1] < b[1] ? -1 : 1).slice(0, BATCH);
    if (!due.length) return;
    const rows = (await Promise.all(due.map(async ([task, key]) => ({task, w: await this.kept.get<Waiting>(key)})))).filter((r): r is {task: string; w: Waiting} => !!r.w), me = await this.d.me();
    this.searched = now;
    const begun = Date.now();
    const got = await this.portal.call<{result?: any; result_error?: any; result_time?: any}>("batch", {halt: 0, cmd: Object.fromEntries(rows.map(({task, w}) => ["t" + task,
      `im.dialog.messages.search?CHAT_ID=${w.chat}&SEARCH_MESSAGE=${encodeURIComponent("USER=" + me)}&DATE_FROM=${encodeURIComponent(stamp(w.from))}&ORDER[ID]=ASC&LIMIT=${PAGE}`]))});
    mine();
    const times = Object.values(got.result_time ?? {}).map((t: any) => Number(t?.duration)).filter(Number.isFinite);
    this.spent.push({at: now, s: times.length ? times.reduce((a, b) => a + b, 0) : (Date.now() - begun) / 1000});
    const given = new Set(await this.kept.get<string[]>("seek:given") ?? []), events: ChannelEvent[] = [], over: (() => Promise<void>)[] = [];
    let limit: PortalError | undefined, lost = 0;
    for (const {task, w} of rows) {
      const error = got.result_error?.["t" + task]?.error, found = got.result?.["t" + task]?.messages;
      if (error && LIMITS.has(String(error))) { limit = new PortalError(String(error), false, error === "QUERY_LIMIT_EXCEEDED" ? 2 : 300); continue; }
      if (error && NEVER.has(String(error))) { over.push(() => this.done(task)); continue; }
      if (error || !Array.isArray(found)) {   // one that never succeeds holds nobody
        const n = (w.n ?? 0) + 1;
        if (n >= TRIES) { lost++; over.push(() => this.done(task)); } else over.push(() => this.put(write, task, {...w, n}, now + LATER_MS));
        continue;
      }
      for (const m of found) {
        const id = String(m.id);
        if (given.has(id) || m.isSystem || m.forward || !(Number(m.authorId ?? m.author_id) > 0) || !String(m.text ?? "").toUpperCase().includes("[USER=" + me)) continue;
        const event = await this.d.called({task, chat: w.chat, id}, write);
        given.add(id);
        if (event) events.push(event);
      }
      const last = Date.parse(found.at(-1)?.date);
      // As many as one answer holds: the rest is asked for from the last of them.
      if (found.length >= PAGE && last > w.from) over.push(() => this.put(write, task, {chat: w.chat, from: last}, now)); else over.push(() => this.done(task));
    }
    mine();
    for (let i = 0; i < events.length; i += 100) await give(events.slice(i, i + 100));
    mine();
    if (events.length) await write("seek:given", [...given].slice(-GIVEN));
    for (const run of over) { mine(); await run(); }
    if (lost) this.d.log(`${lost} tasks could not be searched for mentions`);
    if (limit) throw limit;
  }
}
