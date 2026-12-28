import {randomBytes} from "node:crypto";
import type {Store, Telegram} from "../model";
import type {Channel, ChannelEvent, Colleague, Place} from "./channel";

/**
 * С175: access of people of a channel who are not in Telegram. Who has none and calls the agent hears that the curator is
 * being asked; the owner gets one card in Telegram, a list when there are several people. The decision is kept by the
 * channel's account, for one person, for a department or for all staff. Of what was written only the numbers of the
 * messages are kept: after «Открыть» they are read from the channel and answered.
 * Every record is the channel's own part of the store; only the owner decides.
 */
type By = "person" | "all" | `d:${string}`;
type Opened = {name: string; at: number; by: By; /** When the channel last confirmed that this is still a colleague. */ checked: number};
type Rule = {name: string; at: number};
type Written = {place: Place; id: string};
type Ask = {at: number; name: string; position?: string; departments: {id: string; name: string}[]; written: Written[];
  /** new — the channel has not said yet who this is. */
  state: "new" | "pending" | "denied"; next?: number; first?: number};
/** Opened, not answered yet. update — the message is given to the agent and this is its number. */
type Waiting = {account: string; name: string; place: Place; ids: string[]; at: number; update?: number; given?: number; next?: number};
type View = {kind: "list"} | {kind: "one"; account: string} | {kind: "departments"} | {kind: "counting" | "sure"; of: string; name: string; count?: number; failed?: true};
type Card = {nonce: string; rev: number; message?: number; sent?: number; view: View; dirty: boolean; /** Someone is in the list since the owner was last notified. */ added?: true;
  edited?: number; next?: number; done: string[]};

const DAY = 86400_000, HOUR = 3600_000, KEEP = 30 * DAY, FRESH = 60_000, RETRY = 60_000, PART = "portal:";
/** People in one question to the channel, saved requests being answered at once, messages of one person kept. */
const PORTION = 50, AT_ONCE = 2, WRITTEN = 10;
/** A card is not changed more often: twenty people in a minute make one list, not twenty edits. */
const EDIT_GAP = 5000;
const SHOWN = 30, MENU = 12;
export const ASKING_LINE = "Здравствуйте! Спрашиваю у куратора, можно ли мне взять вашу просьбу. Отвечу здесь.";
export const DENIED_LINE = "Спасибо за обращение. Взять вашу просьбу не могу: доступ ко мне для вас не открыт.";
const LOST_LINE = "Доступ открыт. Напишите, пожалуйста, вашу просьбу ещё раз.";

const clean = (v: unknown, max = 64) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
const people = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? "человек" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "человека" : "человек"}`;
const partOf = (base: Store, channel: string): Pick<Store, "get" | "put" | "del" | "list" | "atomic"> => {
  const prefix = `channel:${channel}:${PART}`;
  return {get: k => base.get(prefix + k), put: (k, v) => base.put(prefix + k, v), del: k => base.del(prefix + k), atomic: fn => base.atomic(fn),
    list: <T>(p: string) => base.list<T>(prefix + p).map(r => ({key: r.key.slice(prefix.length), value: r.value}))};
};
type Part = ReturnType<typeof partOf>;
const rules = (part: Part) => part.list<Rule>("rule:").map(r => ({of: r.key.slice(5), ...r.value}));
const opened = (part: Part) => part.list<Opened>("open:").map(r => ({id: r.key.slice(5), ...r.value}));
const asks = (part: Part, state?: Ask["state"]) => part.list<Ask>("ask:").map(r => ({id: r.key.slice(4), ...r.value})).filter(a => !state || a.state === state).sort((a, b) => a.at - b.at);
/** The rule that lets this colleague in; «all» is the last, so that closing a department is seen in the list. */
const ruleFor = (part: Part, who: Colleague): By | undefined => who.external ? undefined :
  who.departments.map(d => `d:${d.id}` as const).find(d => part.get("rule:" + d)) ?? (part.get("rule:all") ? "all" : undefined);

/** For the owner's list of who may give tasks: what is open in the channels and how to take it back. */
export function channelAccess(base: Store) {
  return (base.get<string[]>("channel:registry") ?? []).map(channel => {
    const part = partOf(base, channel);
    return {channel, title: part.get<string>("title") ?? channel, rules: rules(part), people: opened(part).filter(p => p.by === "person"), denied: asks(part, "denied")};
  }).filter(c => c.rules.length || c.people.length || c.denied.length);
}
const ruleName = (r: {of: string; name: string}) => r.of === "all" ? "все сотрудники" : `отдел «${r.name}»`;
/** The part of that list about channels: lines and buttons. */
export function channelAccessRows(base: Store) {
  const lines: string[] = [], buttons: {text: string; callback_data: string}[][] = [];
  const button = (text: string, data: string) => { if (Buffer.byteLength(data) <= 64) buttons.push([{text: clean(text, 60), callback_data: data}]); };
  for (const c of channelAccess(base)) {
    for (const r of c.rules) { lines.push(`• ${ruleName(r)} (${c.title}), кроме внешних`); button(`✖ ${ruleName(r)} (${c.title})`, `pl:r:${c.channel}:${r.of}`); }
    for (const p of c.people.slice(0, SHOWN)) { lines.push(`• ${p.name} (${c.title})`); button(`✖ ${p.name} (${c.title})`, `pl:p:${c.channel}:${p.id}`); }
    if (c.people.length > SHOWN) lines.push(`• и ещё ${c.people.length - SHOWN} (${c.title})`);
    if (c.denied.length) lines.push(`Не открыто (${c.title}): ${c.denied.slice(0, SHOWN).map(p => p.name).join(", ")}`);
    for (const p of c.denied.slice(0, MENU)) button(`➕ ${p.name} (${c.title})`, `pl:o:${c.channel}:${p.id}`);
  }
  return {lines, buttons};
}

function open(part: Part, id: string, name: string, by: By, now: number, checked = now) {
  part.put("open:" + id, {name, at: now, by, checked} satisfies Opened);
  const ask = part.get<Ask>("ask:" + id);
  if (!ask) return;
  // Each place gets its own answer; several messages in one place are one request.
  const places = new Map<string, Waiting>();
  for (const w of ask.written) {
    const row = places.get(w.place.chat) ?? {account: id, name, place: w.place, ids: [], at: now};
    row.ids.push(w.id); places.set(w.place.chat, row);
  }
  for (const row of places.values()) wait(part, row);
  part.del("ask:" + id);
}
function wait(part: Part, row: Waiting) {
  const n = (part.get<number>("wait-last") ?? 0) + 1;
  part.put("wait-last", n); part.put(`wait:${String(n).padStart(9, "0")}`, row);
}
function deny(part: Part, id: string, name: string, now: number, ask?: Ask) {
  part.put("ask:" + id, {at: now, name, departments: [], written: [], state: "denied", ...(ask?.position && {position: ask.position})} satisfies Ask);
}

export type AccessDeps = {
  base: Store; channel: Channel; self: string; owner: string;
  /** The owner in Telegram; nothing — not known now, the card waits. */
  telegram: () => {owner: number; tg: Telegram} | undefined;
  /** Gives a message to the common intake as a new one; its number there, or nothing when it was not taken. */
  give: (event: Extract<ChannelEvent, {type: "message"}>) => number | undefined;
  /** Whether the agent is still busy with the message of this number. */
  busy: (update: number) => boolean;
  /** A line in the channel under the message named. */
  say: (place: Place, text: string, replyTo?: string) => Promise<unknown>;
  /** What an outsider or a program hears: nobody is asked about them. */
  outsider: (account: string, written: Written, at: number) => void;
  /** One polite line a day. */
  refused: (account: string, written: Written, at: number) => void;
  wake: () => void; log: (line: string) => void; now?: () => number;
};

export class ChannelAccess {
  private part: Part;
  private stepping?: Promise<void>;
  private tidied = 0;
  /** Why the channel does not say who is who; shown in the state. */
  trouble?: string;
  constructor(private d: AccessDeps) {
    this.part = partOf(d.base, d.channel.name);
    const of = `${d.self}:${d.owner}`;
    d.base.atomic(() => {
      // Under another account or owner the same numbers are other people.
      if ((this.part.get<string>("of") ?? of) !== of) for (const p of ["open:", "rule:", "ask:", "wait:", "taken:", "card"]) for (const {key} of this.part.list(p)) this.part.del(key);
      if (this.part.get("of") !== of) this.part.put("of", of);
      if (this.part.get("title") !== d.channel.title) this.part.put("title", d.channel.title);
    });
  }
  private now() { return this.d.now?.() ?? Date.now(); }
  people() { return opened(this.part).map(p => ({id: p.id, name: p.name})); }
  private card() { return this.part.get<Card>("card"); }
  /** The card shows something else from now on; buttons of what it showed before are dead at once. */
  private show(view: View = {kind: "list"}, more: Partial<Card> = {}) {
    const c = this.card();
    if (c) this.part.put("card", {...c, ...more, view, rev: c.rev + 1, dirty: true, added: undefined, next: undefined} satisfies Card);
  }

  /** Someone without access wrote or called the agent. Only the number of the message is noted; the rest is done in step(). */
  arrive(account: string, written: Written, at: number) {
    const now = this.now(), {part} = this;
    // The channel may repeat an event after a break.
    const taken = `taken:${written.place.chat}:${written.id}`;
    if (now - at > DAY || account === this.d.owner || account === this.d.self || part.get(taken)) return;
    part.put(taken, now);
    const ask = part.get<Ask>("ask:" + account), has = part.get<Opened>("open:" + account);
    // Let in a moment ago, and the adapter has not heard of it yet.
    if (has) { if (!this.hold(account, written)) wait(part, {account, name: has.name, place: written.place, ids: [written.id], at: now}); this.d.wake(); return; }
    if (ask?.state === "denied") { this.d.refused(account, written, at); return; }
    if (ask) { if (ask.written.length < WRITTEN) part.put("ask:" + account, {...ask, written: [...ask.written, written]} satisfies Ask); return; }
    part.put("ask:" + account, {at, name: "", departments: [], written: [written], state: "new", first: now} satisfies Ask);
    this.d.wake();
  }
  /** What is written while the first request still waits for its turn goes with it: one answer, and in order. */
  hold(account: string, written: Written) {
    const row = this.part.list<Waiting>("wait:").find(r => r.value.account === account && r.value.place.chat === written.place.chat && r.value.update === undefined);
    if (row && !row.value.ids.includes(written.id)) this.part.put(row.key, {...row.value, ids: [...row.value.ids, written.id].slice(-WRITTEN)} satisfies Waiting);
    return !!row;
  }
  /**
   * Whether this account still has its access, asked of the channel at the moment of the call. undefined — the channel does
   * not say: the message waits, access is not given on trust.
   */
  async still(account: string): Promise<boolean | undefined> {
    const row = this.part.get<Opened>("open:" + account);
    if (!row) return false;
    if (this.now() - row.checked < FRESH) return true;
    await this.check([account]).catch(() => {});
    const after = this.part.get<Opened>("open:" + account);
    return !after ? false : this.now() - after.checked < FRESH ? true : undefined;
  }
  has(account: string) { return !!this.part.get("open:" + account); }
  private asking = new Map<string, {until: number}>();
  /** still() for the channel's loop, which waits for nobody: no answer at once — it is woken when there is one. */
  async quick(account: string): Promise<boolean | undefined> {
    const row = this.part.get<Opened>("open:" + account), before = this.asking.get(account);
    if (row && this.now() - row.checked < FRESH) return true;
    if (before && before.until > this.now()) return undefined;
    if (this.asking.size > 1000) this.asking.clear();
    this.asking.set(account, {until: this.now() + 2 * RETRY});
    const asked = this.still(account).then(answer => {
      // Not learnt: asked again in a while, not at every step.
      if (answer === undefined) this.asking.set(account, {until: this.now() + 15_000}); else { this.asking.delete(account); this.d.wake(); }
      return answer;
    });
    return Promise.race([asked, new Promise<undefined>(resolve => { setTimeout(() => resolve(undefined), 200).unref?.(); })]);
  }
  /** Compares opened accounts with the channel's staff: who left it, became external or left the opened department is closed. */
  private async check(ids: string[]) {
    const found = await this.staff({ids}), now = this.now();
    this.d.base.atomic(() => {
      for (const id of ids) {
        const row = this.part.get<Opened>("open:" + id), who = found.find(p => p.id === id);
        if (!row) continue;
        const by = !who || who.external ? undefined : row.by === "person" ? row.by : ruleFor(this.part, who);
        if (!by) this.part.del("open:" + id); else this.part.put("open:" + id, {...row, by, name: clean(who!.name) || row.name, checked: now} satisfies Opened);
      }
    });
  }
  private async staff(o: {ids?: string[]; department?: string}) {
    try { const {people} = await this.d.channel.staff(o); this.trouble = undefined; return people; }
    catch (error) {
      const said = `не удаётся узнать людей: ${clean((error as Error)?.message ?? error, 200)}`;
      if (said !== this.trouble) this.d.log(said);
      this.trouble = said; throw error;
    }
  }

  // ---- the work, beside the channel's loop: a slow channel or Telegram holds nobody's messages ----
  step(): Promise<void> {
    return this.stepping ??= (async () => {
      for (const part of [this.recognize, this.release, this.recheck, this.render])
        try { await part.call(this); } catch (error) { this.d.log(`access: ${clean((error as Error)?.message ?? error, 200)}`); }
    })().finally(() => { this.stepping = undefined; });
  }
  /** Who the new ones are: a colleague under a rule is let in, any other gets into the list, an outsider does not. */
  private async recognize() {
    const now = this.now(), fresh = asks(this.part, "new").filter(a => (a.next ?? 0) <= now).slice(0, PORTION);
    if (!fresh.length) return;
    let found: Colleague[];
    try { found = await this.staff({ids: fresh.map(a => a.id)}); }
    catch {
      // Not known who they are: nothing is opened and nothing is promised, they wait.
      for (const {id, ...ask} of fresh) if (now - (ask.first ?? now) > DAY) this.part.del("ask:" + id); else this.part.put("ask:" + id, {...ask, next: now + RETRY} satisfies Ask);
      return;
    }
    const asked: {id: string; written: Written}[] = [], outsiders: {id: string; written: Written; at: number}[] = [];
    this.d.base.atomic(() => {
      for (const {id} of fresh) {
        const ask = this.part.get<Ask>("ask:" + id), who = found.find(p => p.id === id);
        if (ask?.state !== "new") continue;
        if (!who || who.external) { this.part.del("ask:" + id); outsiders.push({id, written: ask.written[0], at: ask.at}); continue; }
        const name = clean(who.name) || "Сотрудник " + id, by = ruleFor(this.part, who);
        if (by) { open(this.part, id, name, by, this.now()); continue; }
        this.part.put("ask:" + id, {at: ask.at, written: ask.written, state: "pending", name, ...(clean(who.position) && {position: clean(who.position)}),
          departments: who.departments.slice(0, 10).map(d => ({id: d.id, name: clean(d.name) || d.id}))} satisfies Ask);
        asked.push({id, written: ask.written[0]});
      }
      if (asked.length) this.added();
    });
    for (const o of outsiders) this.d.outsider(o.id, o.written, o.at);
    await Promise.allSettled(asked.map(a => this.d.say(a.written.place, ASKING_LINE, a.written.place.direct ? undefined : a.written.id)));
  }
  private added() {
    const c = this.card();
    if (!c) this.part.put("card", {nonce: randomBytes(6).toString("hex"), rev: 1, view: {kind: "list"}, dirty: true, added: true, done: []} satisfies Card);
    // While the owner looks at something else in the card it is left alone: the list is shown anew after it.
    else this.part.put("card", {...c, added: true, ...(c.view.kind === "list" && {dirty: true, rev: c.rev + 1})} satisfies Card);
  }
  /** The saved requests of those let in go to the agent in turn, a few at a time: many opened at once do not all begin together. */
  private async release() {
    const rows = () => this.part.list<Waiting>("wait:");
    for (const {key, value} of rows()) if (value.update !== undefined && (!this.d.busy(value.update) || this.now() - value.given! > HOUR)) this.part.del(key);
    for (const {key, value: w} of rows()) {
      if (rows().filter(r => r.value.update !== undefined).length >= AT_ONCE) return;
      const now = this.now();
      if (w.update !== undefined || (w.next ?? 0) > now) continue;
      const allowed = await this.still(w.account);
      if (allowed === false) { this.part.del(key); continue; }
      let event: Extract<ChannelEvent, {type: "message"}> | undefined;
      try {
        if (allowed === undefined) throw Error("not known");
        event = await this.request(w);
      } catch {
        if (now - w.at > DAY) this.part.del(key); else this.part.put(key, {...w, next: now + RETRY} satisfies Waiting);
        continue;
      }
      // Taken away while it was being read.
      if (!this.part.get("open:" + w.account)) { this.part.del(key); continue; }
      const update = event && this.d.give(event);
      if (update !== undefined) { this.part.put(key, {...w, update, given: this.now()} satisfies Waiting); this.d.wake(); continue; }
      this.part.del(key);
      if (!event) await this.d.say(w.place, LOST_LINE).catch(() => {});
    }
  }
  /** Several messages of one person in one place are one request: the words together, under the last of them. */
  private async request(w: Waiting) {
    const got: Extract<ChannelEvent, {type: "message"}>[] = [];
    for (const id of w.ids) {
      const one = await this.d.channel.message({place: w.place, id});
      if ("event" in one && one.event.from.id === w.account && one.event.place.chat === w.place.chat) got.push(one.event);
    }
    const last = got.at(-1);
    if (!last || got.length === 1) return last;
    const attachments = got.flatMap(e => e.attachments ?? []).slice(0, 20), mentions = [...new Set(got.flatMap(e => e.mentions ?? []))].slice(0, 200);
    const {onlyQuoted: _, ...rest} = last;
    return {...rest, text: got.map(e => e.text).filter(Boolean).join("\n").slice(0, 100_000), ...(attachments.length && {attachments}), ...(mentions.length && {mentions}),
      ...(got.every(e => e.onlyQuoted) && {onlyQuoted: true as const})};
  }
  /** Once an hour everybody let in is compared with the staff: schedules of one who left must not go on. */
  private async recheck() {
    const now = this.now(), old = opened(this.part).filter(p => now - p.checked > HOUR).slice(0, PORTION);
    if (old.length && now - (this.part.get<number>("rechecked") ?? 0) > RETRY) { this.part.put("rechecked", now); await this.check(old.map(p => p.id)); }
    if (now - this.tidied < HOUR) return;
    this.tidied = now;
    for (const a of asks(this.part)) if (now - a.at > KEEP) this.part.del("ask:" + a.id);
    for (const {key, value} of this.part.list<number>("taken:")) if (now - value > 2 * DAY) this.part.del(key);
  }

  // ---- the card in Telegram ----
  private async render() {
    let c = this.card();
    const now = this.now(), to = this.d.telegram();
    if (!c || !to || (c.next ?? 0) > now) return;
    const waiting = asks(this.part, "pending");
    // An edited message rings no bell: people who came long after the card are told of by a new one.
    const again = c.message !== undefined && !!c.added && waiting.length > 0 && now - (c.sent ?? 0) > HOUR && now - (c.edited ?? 0) > 60_000;
    if (!c.dirty && !again) return;
    if (c.message !== undefined && !again && now - (c.edited ?? 0) < EDIT_GAP && c.view.kind === "list" && c.added) return;
    if (again && c.view.kind !== "list") this.part.put("card", c = {...c, view: {kind: "list"}, rev: c.rev + 1});
    const screen = this.screen(c, waiting);
    const sending = () => to.tg("sendMessage", {chat_id: to.owner, ...screen}) as Promise<{message_id: number}>;
    let message = c.message;
    try {
      if (c.message !== undefined && !again) {
        try { await to.tg("editMessageText", {chat_id: to.owner, message_id: c.message, ...screen}); }
        catch (error) { if (!/telegram_400/.test(String((error as {code?: string})?.code))) throw error; message = (await sending()).message_id; }
      } else {
        message = (await sending()).message_id;
        if (c.message !== undefined) await to.tg("editMessageReplyMarkup", {chat_id: to.owner, message_id: c.message, reply_markup: {inline_keyboard: []}}).catch(() => {});
      }
    } catch (error) { const cur = this.card(); if (cur) this.part.put("card", {...cur, next: now + RETRY}); throw error; }
    const cur = this.card();
    if (!cur || cur.nonce !== c.nonce) return;
    const sent = message !== c.message ? this.now() : c.sent;
    const same = cur.rev === c.rev;
    // Everything is decided: the next person begins a new card.
    if (same && !waiting.length && c.view.kind === "list") { this.part.del("card"); return; }
    this.part.put("card", {...cur, message, sent, edited: this.now(), dirty: !same, next: undefined, ...(message !== c.message && same && {added: undefined})} satisfies Card);
  }
  private screen(c: Card, waiting: ReturnType<typeof asks>) {
    const key = (act: string) => `pa:${c.nonce}:${c.rev}:${act}`, title = this.d.channel.title;
    const button = (text: string, act: string) => { const data = key(act); return Buffer.byteLength(data) > 64 ? [] : [{text: clean(text, 60), callback_data: data}]; };
    const about = (a: Ask) => [a.name, a.position, a.departments[0]?.name].filter(Boolean).join(", ");
    const screen = (lines: string[], rows: {text: string; callback_data: string}[][]) => ({text: lines.join("\n").slice(0, 4000), reply_markup: {inline_keyboard: rows.filter(r => r.length)}});
    const back = button("‹ Назад", "l"), {view} = c;
    if (view.kind === "counting") return screen([`Считаю, сколько это людей: ${view.of === "all" ? "все сотрудники" : `отдел «${view.name}»`}…`], [back]);
    if (view.kind === "sure") {
      if (view.failed || !view.count) return screen([view.failed ? `${title} сейчас не говорит, сколько это людей. Попробуйте чуть позже.` : "В этом отделе нет сотрудников."], [back]);
      const denied = asks(this.part, "denied").length;
      return screen([view.of === "all" ? `Открыть доступ ко мне всем сотрудникам (${title}): ${people(view.count)}?` : `Открыть доступ ко мне отделу «${view.name}» вместе с его подотделами (${title}): ${people(view.count)}?`, "",
        "Они смогут поручать мне, как люди из вашего списка доступа. Внешних это не касается. Новые сотрудники получат доступ сами, уволенные его потеряют.",
        ...(denied ? ["Кому вы отказали, останутся без доступа."] : [])], [button(`Да, открыть: ${people(view.count)}`, "y"), back]);
    }
    if (view.kind === "departments") {
      const all = new Map(waiting.flatMap(a => a.departments.slice(0, 1)).map(d => [d.id, d.name]));
      return screen(["Какому отделу открыть доступ ко мне? Перед открытием покажу, сколько там людей."], [...[...all].slice(0, MENU).map(([id, name]) => button(name, "d:" + id)), back]);
    }
    const one = view.kind === "one" ? waiting.find(a => a.id === view.account) ?? waiting[0] : waiting.length === 1 ? waiting[0] : undefined;
    const done = c.done.slice(-SHOWN);
    if (one) return screen([...(waiting.length > 1 ? [`Осталось решить: ${people(waiting.length)}.`, ""] : done.length ? [...done, ""] : []),
      `${about(one)} обращается ко мне в ${title}, но доступа ко мне пока нет. Открыть?`],
      [[...button("Открыть", "o:" + one.id), ...button("Не открывать", "n:" + one.id)],
        ...(waiting.length > 1 ? [back] : [button("Открыть отделу…", one.departments.length ? "m" : "l"), button("Всем сотрудникам…", "e")])]);
    if (waiting.length) return screen([`В ${title} ко мне обращаются люди без доступа: ${waiting.length}.`, "", ...waiting.slice(0, SHOWN).map(a => "• " + about(a)),
      ...(waiting.length > SHOWN ? [`• и ещё ${waiting.length - SHOWN}`] : []), "", "Открыть им доступ ко мне?", ...(done.length ? ["", ...done] : [])],
      [button(`Открыть всем из списка (${waiting.length})`, "a"), button("Решить по одному", "s"), button("Открыть отделу…", "m"), button("Всем сотрудникам…", "e"), button(`Не открывать никому из списка (${waiting.length})`, "x")]);
    return screen([...(done.length ? done : ["Решать больше нечего."]), "", "Изменить это можно в списке «Кто может мне поручать»."], [[{text: "👥 Кто может мне поручать", callback_data: "rs:a"}]]);
  }
  /** A press on the card. The words for the notice, or nothing when the card is not this channel's. */
  press(nonce: string, rev: number, act: string, arg: string | undefined, message: number): string | undefined {
    const c = this.card(), {part} = this, now = this.now();
    if (!c || c.nonce !== nonce) return undefined;
    // What is on the screen is not what there is now: nothing is decided by it.
    if (c.rev !== rev || c.message !== message) { this.part.put("card", {...c, dirty: true, added: undefined}); this.d.wake(); return "Список изменился, посмотрите ещё раз."; }
    const waiting = asks(part, "pending"), one = waiting.find(a => a.id === arg);
    const next = (): View => c.view.kind === "one" && waiting.length > 1 ? {kind: "one", account: waiting.find(a => a.id !== arg)!.id} : {kind: "list"};
    let said = "";
    this.d.base.atomic(() => {
      const note = (line: string, view: View = {kind: "list"}) => this.show(view, {done: [...c.done, line].slice(-SHOWN)});
      if (act === "o" && one) { open(part, one.id, one.name, "person", now, 0); note(`Открыто: ${one.name}.`, next()); said = "Открыто"; }
      else if (act === "n" && one) { this.refuse(one, now); note(`Не открыто: ${one.name}.`, next()); said = "Не открываю"; }
      else if (act === "a" && waiting.length) { for (const a of waiting) open(part, a.id, a.name, "person", now, 0); note(`Открыто: ${waiting.map(a => a.name).join(", ")}.`); said = `Открыто: ${waiting.length}`; }
      else if (act === "x" && waiting.length) { for (const a of waiting) this.refuse(a, now); note(`Не открыто: ${waiting.map(a => a.name).join(", ")}.`); said = "Не открываю"; }
      else if (act === "s" && waiting.length) this.show({kind: "one", account: waiting[0].id});
      else if (act === "m") this.show({kind: "departments"});
      else if (act === "e") { this.count("all", ""); said = "Считаю"; }
      else if (act === "d" && arg) { this.count(arg, waiting.flatMap(a => a.departments).find(d => d.id === arg)?.name ?? arg); said = "Считаю"; }
      else if (act === "y" && c.view.kind === "sure" && c.view.count) {
        const {of, name} = c.view, by: By = of === "all" ? "all" : `d:${of}`;
        part.put("rule:" + by, {name, at: now} satisfies Rule);
        // A department with those under it: each person carries all the departments above theirs.
        for (const a of waiting) if (of === "all" || a.departments.some(d => d.id === of)) open(part, a.id, a.name, by, now, 0);
        note(`Открыто: ${ruleName({of: by, name})}, ${people(c.view.count)}.`); said = "Открыто";
      }
      else this.show();
    });
    this.d.wake();
    return said;
  }
  private refuse(a: ReturnType<typeof asks>[number], now: number) {
    deny(this.part, a.id, a.name, now, a);
    const w = a.written.at(-1);
    if (w) void this.d.say(w.place, DENIED_LINE, w.place.direct ? undefined : w.id).catch(() => {});
  }
  /** Beside everything: counting a big company takes a while. */
  private count(of: string, name: string) {
    this.show({kind: "counting", of, name});
    const rev = this.card()?.rev;
    const show = (more: object) => { if (this.card()?.rev === rev) { this.show({kind: "sure", of, name, ...more}); this.d.wake(); } };
    void this.staff(of === "all" ? {} : {department: of}).then(all => show({count: all.filter(p => !p.external && p.id !== this.d.owner && p.id !== this.d.self).length}), () => show({failed: true}))
      .catch(error => this.d.log(clean((error as Error)?.message, 200)));
  }
}

type Callback = {id: string; from?: {id?: number}; data?: string; message?: {message_id: number; chat?: {id?: number}}};
/** Buttons of the card and of the owner's list. True — the update was one of them. Only the owner, only in their own chat with the agent. */
export async function handleChannelAccess(o: {base: Store; owner: number; tg: Telegram; live: (channel?: string) => ChannelAccess[]; list: () => object}, update: any): Promise<boolean> {
  const cb = update?.callback_query as Callback | undefined, data = String(cb?.data ?? "");
  const card = /^pa:([a-f0-9]{12}):(\d{1,9}):([a-z])(?::(.{1,100}))?$/.exec(data), listed = /^pl:([rpo]):([a-z][a-z0-9]{1,15}):(.{1,100})$/.exec(data);
  if (!cb || !card && !listed) return false;
  const answer = (text: string) => o.tg("answerCallbackQuery", {callback_query_id: cb.id, ...(text && {text})}).then(() => {}, () => {});
  if (cb.from?.id !== o.owner || cb.message?.chat?.id !== o.owner) { await answer("Это решает владелец."); return true; }
  if (card) {
    for (const access of o.live()) {
      const said = access.press(card[1], Number(card[2]), card[3], card[4], cb.message.message_id);
      if (said !== undefined) { await answer(said); return true; }
    }
    await answer(o.live().length ? "Эта просьба уже не действует." : "Этот мессенджер сейчас не подключён."); return true;
  }
  const [, act, channel, id] = listed!, part = partOf(o.base, channel), now = Date.now();
  o.base.atomic(() => {
    if (act === "r") { part.del("rule:" + id); for (const p of opened(part)) if (p.by === id) part.del("open:" + p.id); }
    if (act === "p") { const row = part.get<Opened>("open:" + id); part.del("open:" + id); if (row) deny(part, id, row.name, now); }
    if (act === "o") { const ask = part.get<Ask>("ask:" + id); if (ask?.state === "denied") open(part, id, ask.name, "person", now, 0); }
  });
  for (const access of o.live(channel)) void access.step().catch(() => {});
  await o.tg("editMessageText", {chat_id: o.owner, message_id: cb.message.message_id, ...o.list()}).catch(() => {});
  await answer(act === "o" ? "Открыто" : "Доступ снят");
  return true;
}
