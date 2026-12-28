import {asksOf, cardFailed, changeAsk, clean, showCard, turnCard, WHO_MAY, type AccessAsk, type Asked, type CardSource, type Decision} from "../access-card";
import type {Store, Telegram} from "../model";
import type {AccessOutcome} from "../strangers";
import type {Channel, ChannelEvent, Colleague, Place} from "./channel";

/**
 * С175: access of people of a channel who are not in Telegram. The request, the card of the owner and the words are the same as for
 * people of Telegram's groups (access-card.ts, strangers.ts); here is what a channel adds: its staff, by whom an account is
 * checked, a department or all staff opened at once, and the answer to what was written before the access was opened.
 * The decision is kept by the channel's account. Of what was written only the numbers of the messages are kept: after
 * «Открыть» they are read from the channel. Every record is the channel's own part of the store; only the owner decides.
 */
type By = "person" | "all" | `d:${string}`;
type Opened = {name: string; at: number; by: By; /** When the channel last confirmed that this is still a colleague. */ checked: number};
type Rule = {name: string; at: number};
type Written = {place: Place; id: string};
type Ask = AccessAsk & {position?: string; departments: {id: string; name: string}[]; written: Written[];
  /** While the channel has not said who this is. */ next?: number; first?: number; /** What the person has heard about it. */ told?: AccessOutcome};
/** Opened, not answered yet. update — the message is given to the agent and this is its number. */
type Waiting = {account: string; name: string; place: Place; ids: string[]; at: number; update?: number; given?: number; next?: number};
/** Screens of the owner's card about many people at once. */
type Many = {step: "departments"} | {step: "counting" | "sure"; of: string; name: string; count?: number; failed?: true};

const DAY = 86400_000, HOUR = 3600_000, KEEP = 30 * DAY, FRESH = 60_000, RETRY = 60_000, SILENT = 5 * 60_000, PART = "portal:";
/** People in one question to the channel, saved requests being answered at once, messages of one person kept. */
const PORTION = 50, AT_ONCE = 2, WRITTEN = 50;
/** A card is not changed more often: twenty people in a minute make one list, not twenty edits. */
const EDIT_GAP = 5000;
const SHOWN = 30, MENU = 12;
const EXPIRED_LINE = "Не получилось ответить на вашу просьбу. Напишите, пожалуйста, ещё раз.";
const LOST_LINE = "Доступ открыт. Напишите, пожалуйста, вашу просьбу ещё раз.";

const people = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? "человек" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "человека" : "человек"}`;
const partOf = (base: Store, channel: string): Pick<Store, "get" | "put" | "del" | "list" | "atomic"> => {
  const prefix = `channel:${channel}:${PART}`;
  return {get: k => base.get(prefix + k), put: (k, v) => base.put(prefix + k, v), del: k => base.del(prefix + k), atomic: fn => base.atomic(fn),
    list: <T>(p: string) => base.list<T>(prefix + p).map(r => ({key: r.key.slice(prefix.length), value: r.value}))};
};
type Part = ReturnType<typeof partOf>;
const ASKS = "ask:";
const rules = (part: Part) => part.list<Rule>("rule:").map(r => ({of: r.key.slice(5), ...r.value}));
const opened = (part: Part) => part.list<Opened>("open:").map(r => ({id: r.key.slice(5), ...r.value}));
const asks = (part: Part) => asksOf<Ask>({store: part, asks: ASKS});
const denied = (part: Part) => asks(part).filter(a => a.state === "denied");
/** The rule that lets this colleague in; «all» is the last, so that closing a department is seen in the list. */
const ruleFor = (part: Part, who: Colleague): By | undefined => who.external ? undefined :
  who.departments.map(d => `d:${d.id}` as const).find(d => part.get("rule:" + d)) ?? (part.get("rule:all") ? "all" : undefined);

/** For the owner's list of who may give tasks: what is open in the channels and how to take it back. */
export function channelAccess(base: Store) {
  return (base.get<string[]>("channel:registry") ?? []).map(channel => {
    const part = partOf(base, channel);
    return {channel, title: part.get<string>("title") ?? channel, rules: rules(part), people: opened(part).sort((a, b) => Number(a.by !== "person") - Number(b.by !== "person")), denied: denied(part)};
  }).filter(c => c.rules.length || c.people.length || c.denied.length);
}
const ruleName = (r: {of: string; name: string}) => r.of === "all" ? "все сотрудники" : `отдел «${r.name}»`;
/** The part of that list about channels: lines and buttons. A press is «rs:ar:<channel>:<x|o>:<whom>», see changeChannelAccess. */
export function channelAccessRows(base: Store) {
  const lines: string[] = [], notes: string[] = [], buttons: {text: string; callback_data: string}[][] = [];
  const button = (text: string, data: string) => { data = "rs:ar:" + data; if (Buffer.byteLength(data) <= 64) buttons.push([{text: clean(text, 60), callback_data: data}]); };
  for (const c of channelAccess(base)) {
    for (const r of c.rules) { lines.push(`• ${ruleName(r)} (${c.title}), кроме внешних`); button(`✖ ${ruleName(r)} (${c.title})`, `${c.channel}:x:rule:${r.of}`); }
    for (const p of c.people.slice(0, SHOWN)) {
      lines.push(`• ${p.name} (${c.title}${p.by === "person" ? "" : p.by === "all" ? ", как все сотрудники" : ", по отделу"})`);
      button(`✖ ${p.name} (${c.title})`, `${c.channel}:x:open:${p.id}`);
    }
    if (c.people.length > SHOWN) lines.push(`• и ещё ${c.people.length - SHOWN} (${c.title})`);
    if (c.denied.length) lines.push(`Не открыто (${c.title}): ${c.denied.slice(0, SHOWN).map(p => p.name).join(", ")}`);
    for (const p of c.denied.slice(0, MENU)) button(`➕ ${p.name} (${c.title})`, `${c.channel}:o:${ASKS}${p.id}`);
    if (c.people.length || c.rules.length) notes.push(`${c.title}: мои общие правила эти люди не меняют, а кто вошёл по отделу или вместе со всеми, ещё и не решает по просьбам остальных.`);
  }
  return {lines, notes, buttons};
}
/** What a button of that list does; the caller has made sure that it is the owner who presses. */
export function changeChannelAccess(base: Store, press: string) {
  const [, channel, act, kind, id] = /^([a-z][a-z0-9]{1,15}):([xo]):(rule:|open:|ask:)(.{1,60})$/.exec(press) ?? [];
  if (!channel) return;
  const part = partOf(base, channel), now = Date.now();
  base.atomic(() => {
    if (act === "x" && kind === "rule:") { part.del("rule:" + id); for (const p of opened(part)) if (p.by === id) part.del("open:" + p.id); }
    if (act === "x" && kind === "open:") { const row = part.get<Opened>("open:" + id); part.del("open:" + id); if (row) deny(part, id, row.name, now); }
    if (act === "o" && kind === ASKS) { const ask = part.get<Ask>(ASKS + id); if (ask?.state === "denied") open(part, id, ask.name, "person", now, 0); }
  });
}

function open(part: Part, id: string, name: string, by: By, now: number, checked = now) {
  part.put("open:" + id, {name, at: now, by, checked} satisfies Opened);
  const ask = part.get<Ask>(ASKS + id);
  if (!ask) return;
  // Each place gets its own answer; several messages in one place are one request.
  const places = new Map<string, Waiting>();
  for (const w of ask.written) {
    const row = places.get(w.place.chat) ?? {account: id, name, place: w.place, ids: [], at: now};
    row.ids.push(w.id); places.set(w.place.chat, row);
  }
  for (const row of places.values()) wait(part, row);
  part.del(ASKS + id);
}
function wait(part: Part, row: Waiting) {
  const n = (part.get<number>("wait-last") ?? 0) + 1;
  part.put("wait-last", n); part.put(`wait:${String(n).padStart(9, "0")}`, row);
}
/** Kept until the owner takes it back: a rule for everybody must not let in one whom they refused. */
function deny(part: Part, id: string, name: string, now: number) {
  part.put(ASKS + id, {at: now, name, departments: [], written: [], state: "denied"} satisfies Ask);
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
  say: (account: string, place: Place, text: string, replyTo?: string) => Promise<unknown>;
  /** Tells the person in one line what came of their request; how often is decided there. */
  line: (account: string, written: Written, at: number, outcome: AccessOutcome, external?: true) => void;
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
  /** In force are those the channel has confirmed within a day; the others come back when it answers again. */
  people() { return opened(this.part).filter(p => this.now() - p.checked <= DAY).map(p => ({id: p.id, name: p.name, ...(p.by !== "person" && {limited: true as const})})); }
  /** Someone without access wrote or called the agent. Only the number of the message is noted; the rest is done in step(). */
  arrive(account: string, written: Written, at: number) {
    const now = this.now(), {part} = this;
    // The channel may repeat an event after a break.
    const taken = `taken:${written.place.chat}:${written.id}`;
    if (now - at > DAY || account === this.d.owner || account === this.d.self || part.get(taken)) return;
    part.put(taken, now);
    const ask = part.get<Ask>(ASKS + account), has = part.get<Opened>("open:" + account);
    // Let in a moment ago, and the adapter has not heard of it yet.
    if (has) { if (!this.hold(account, written)) wait(part, {account, name: has.name, place: written.place, ids: [written.id], at: now}); this.d.wake(); return; }
    if (ask?.state === "denied") { this.d.line(account, written, at, "denied"); return; }
    if (ask) {
      if (ask.written.length < WRITTEN) part.put(ASKS + account, {...ask, written: [...ask.written, written]} satisfies Ask);
      if (ask.told) this.d.line(account, written, at, ask.told);
      return;
    }
    part.put(ASKS + account, {at, name: "", departments: [], written: [written], state: "asking", first: now} satisfies Ask);
    this.d.wake();
  }
  /** What is written while the first request still waits for its turn goes with it: one answer, and in order. */
  hold(account: string, written: Written) {
    const row = this.part.list<Waiting>("wait:").find(r => r.value.account === account && r.value.place.chat === written.place.chat && r.value.update === undefined);
    if (row && !row.value.ids.includes(written.id)) this.part.put(row.key, {...row.value, ids: [...row.value.ids, written.id].slice(-WRITTEN)} satisfies Waiting);
    return !!row;
  }
  /** A message already taken from the common intake waits here until the channel says who this is: it is nowhere else, so nothing may skip it. */
  putAside(account: string, written: Written) {
    if (!this.hold(account, written)) wait(this.part, {account, name: this.part.get<Opened>("open:" + account)?.name ?? "", place: written.place, ids: [written.id], at: this.now()});
    this.d.wake();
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
      for (const part of [this.recognize, this.render, this.release, this.recheck])
        try { await part.call(this); } catch (error) { this.d.log(`access: ${clean((error as Error)?.message ?? error, 200)}`); }
    })().finally(() => { this.stepping = undefined; });
  }
  /** Who the new ones are: a colleague under a rule is let in, any other gets into the list, an outsider does not. */
  private async recognize() {
    const now = this.now(), fresh = asks(this.part).filter(a => a.state === "asking" && !a.name && (a.next ?? 0) <= now).slice(0, PORTION);
    if (!fresh.length) return;
    let found: Colleague[];
    try { found = await this.staff({ids: fresh.map(a => a.id)}); }
    catch {
      // Not known who they are: nothing is opened and nothing is promised, they wait.
      for (const {id} of fresh) {
        const ask = this.part.get<Ask>(ASKS + id)!, silent = now - (ask.first ?? now);
        if (silent > DAY) { this.part.del(ASKS + id); continue; }
        const tell = silent >= SILENT && !ask.told;
        changeAsk<Ask>(this.source(), id, {next: now + RETRY, ...(tell && {told: "unasked"})});
        if (tell) this.d.line(id, ask.written[0], ask.at, "unasked");
      }
      return;
    }
    const outsiders: {id: string; written: Written; at: number}[] = [];
    this.d.base.atomic(() => {
      for (const {id} of fresh) {
        const ask = this.part.get<Ask>(ASKS + id), who = found.find(p => p.id === id);
        if (ask?.state !== "asking" || ask.name) continue;
        if (!who || who.external) { this.part.del(ASKS + id); outsiders.push({id, written: ask.written[0], at: ask.at}); continue; }
        const name = clean(who.name) || "Сотрудник " + id, by = ruleFor(this.part, who);
        if (by) { open(this.part, id, name, by, this.now()); continue; }
        this.part.put(ASKS + id, {at: ask.at, written: ask.written, state: "asking", name, ...(ask.told && {told: ask.told}), ...(clean(who.position) && {position: clean(who.position)}),
          departments: who.departments.slice(0, 10).map(d => ({id: d.id, name: clean(d.name) || d.id}))} satisfies Ask);
      }
    });
    for (const o of outsiders) this.d.line(o.id, o.written, o.at, "unasked", true);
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
        if (now - w.at > DAY) { this.part.del(key); await this.d.say(w.account, w.place, EXPIRED_LINE, w.place.direct ? undefined : w.ids.at(-1)).catch(() => {}); } else this.part.put(key, {...w, next: now + RETRY} satisfies Waiting);
        continue;
      }
      // Taken away while it was being read.
      if (!this.part.get("open:" + w.account)) { this.part.del(key); continue; }
      const update = event && this.d.give(event);
      if (update !== undefined) { this.part.put(key, {...w, update, given: this.now()} satisfies Waiting); this.d.wake(); continue; }
      this.part.del(key);
      if (!event) await this.d.say(w.account, w.place, LOST_LINE).catch(() => {});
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
    for (const a of asks(this.part)) if (a.state !== "denied" && now - a.at > KEEP) this.part.del(ASKS + a.id);   // a refusal has no term
    for (const {key, value} of this.part.list<number>("taken:")) if (now - value > 2 * DAY) this.part.del(key);
  }

  // ---- the card in Telegram ----
  /** The card, and then the words: «запрос отправлен» is said only when it has been. */
  private async render() {
    const source = this.source(), now = this.now(), decider = this.d.telegram()?.owner;
    if (decider !== undefined) await showCard(source, decider, now);
    const failed = decider === undefined || cardFailed(source, decider);
    for (const a of asks(this.part)) {
      const told = a.state === "pending" ? "asked" : a.state === "asking" && a.name && failed ? "unasked" : undefined;
      if (!told || told === a.told) continue;
      changeAsk<Ask>(source, a.id, {told});
      if (a.written.length) this.d.line(a.id, a.written[0], a.at, told);
    }
  }
  /** What is the channel's own in the card. */
  source(): CardSource<Ask> {
    const {part} = this, title = this.d.channel.title, names = (list: Ask[]) => list.map(a => a.name).join(", ");
    const line = (a: Ask) => [a.name, a.position, a.departments[0]?.name].filter(Boolean).join(", ");
    return {
      id: `channel:${this.d.channel.name}`, store: part, asks: ASKS, card: () => "card", mine: () => true, gap: EDIT_GAP, line,
      tg: () => this.d.telegram()?.tg ?? (async () => { throw Error("not_connected"); }),
      about: a => `${line(a)} обращается ко мне в ${title}`,
      offers: (list, _, one) => [[{text: one ? "Открыть" : `Открыть всем из списка (${list.length})`, act: "o"}],
        ...(list.some(a => a.departments.length) ? [[{text: "Открыть отделу…", act: "m", wide: true as const}]] : []), [{text: "Всем сотрудникам…", act: "e", wide: true}]],
      own: (of: Many) => this.many(of),
      may: async user => user === this.d.telegram()?.owner,
      open: (act, arg, list, _, view) => this.decide(act, arg, list, view?.kind === "own" ? view.of as Many : undefined),
      refuse: list => {
        const now = this.now(), last = list.map(a => ({id: a.id, written: a.written.at(-1)}));
        for (const a of list) deny(part, a.id, a.name, now);
        return {said: "Не открываю", done: `Не открыто: ${names(list)}.`, then: async () => { for (const a of last) if (a.written) this.d.line(a.id, a.written, now, "denied"); }};
      },
      footer: () => WHO_MAY,
    };
  }
  private many(view: Many) {
    const title = this.d.channel.title;
    if (view.step === "departments") {
      const all = new Map(asks(this.part).filter(a => a.state === "pending").flatMap(a => a.departments.slice(0, 1)).map(d => [d.id, d.name]));
      return {lines: ["Какому отделу открыть доступ ко мне? Перед открытием покажу, сколько там людей."], offers: [...all].slice(0, MENU).map(([id, name]) => [{text: name, act: "d", arg: id}])};
    }
    if (view.step === "counting") return {lines: [`Считаю, сколько это людей: ${view.of === "all" ? "все сотрудники" : `отдел «${view.name}»`}…`], offers: []};
    if (view.failed || !view.count) return {lines: [view.failed ? `${title} сейчас не говорит, сколько это людей. Попробуйте чуть позже.` : "Сотрудников здесь нет."], offers: []};
    return {lines: [view.of === "all" ? `Открыть доступ ко мне всем сотрудникам (${title}): ${people(view.count)}?` : `Открыть доступ ко мне отделу «${view.name}» вместе с его подотделами (${title}): ${people(view.count)}?`, "",
      "Они смогут поручать мне и спрашивать о рабочих данных, которые мне доступны. Подтверждать чужие просьбы, открывать доступ и менять мои правила они не смогут. Внешних это не касается. Новые сотрудники получат доступ сами, уволенные его потеряют.",
      ...(denied(this.part).length ? ["Кому вы отказали, останутся без доступа."] : [])], offers: [[{text: `Да, открыть: ${people(view.count)}`, act: "y"}]]};
  }
  private decide(act: string, arg: string | undefined, list: Asked<Ask>[], view: Many | undefined): Decision | undefined {
    const {part} = this, now = this.now();
    if (act === "o" && list.length) {
      for (const a of list) open(part, a.id, a.name, "person", now, 0);
      return {said: "Открыто", done: `Открыто: ${list.map(a => a.name).join(", ")}.`, then: async () => this.d.wake()};
    }
    if (act === "m") return {said: "", view: {kind: "own", of: {step: "departments"} satisfies Many}};
    if (act === "e" || act === "d" && arg) {
      const of = act === "e" ? "all" : arg!, name = act === "e" ? "" : list.flatMap(a => a.departments).find(d => d.id === arg)?.name ?? arg!;
      const counting: Many = {step: "counting", of, name};
      return {said: "Считаю", view: {kind: "own", of: counting}, then: async () => { void this.count(counting); }};   // beside everything: a big company takes a while
    }
    if (act === "y" && view?.step === "sure" && view.count) {
      const {of, name} = view, by: By = of === "all" ? "all" : `d:${of}`;
      part.put("rule:" + by, {name, at: now} satisfies Rule);
      // A department with those under it: each person carries all the departments above theirs.
      for (const a of asks(part)) if (a.state !== "denied" && a.name && (of === "all" || a.departments.some(d => d.id === of))) open(part, a.id, a.name, by, now, 0);
      return {said: "Открыто", done: `Открыто: ${ruleName({of: by, name})}, ${people(view.count)}.`, then: async () => this.d.wake()};
    }
    return undefined;
  }
  private async count(counting: Extract<Many, {of: string}>) {
    const {of, name} = counting, owner = this.d.telegram()?.owner;
    const found = await this.staff(of === "all" ? {} : {department: of}).then(all => ({count: all.filter(p => !p.external && p.id !== this.d.owner && p.id !== this.d.self).length}), () => ({failed: true as const}));
    if (owner !== undefined) await turnCard(this.source(), owner, counting, {step: "sure", of, name, ...found} satisfies Many, this.now()).catch(() => {});
  }
}
