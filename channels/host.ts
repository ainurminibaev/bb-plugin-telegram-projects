import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import type {Store} from "../model";
import {messageTopic} from "../ingress";
import {type Channel, type ChannelEvent, NO_TOPIC, type Person, type Place} from "./channel";
import {asideNow, INTAKE_TRIES, messengerAway, putAside, tidyAside} from "../intake";
import {ChannelPort} from "./port";
import {ChannelAccess, type AccessDeps} from "./access";
import {channelThreadKey} from "./scope";
import {answerStranger, tidyStrangers, type AccessOutcome} from "../strangers";
import {refusedCall} from "../access-ask";
import {type Guard, UNSURE} from "./guard";
import {forgetResults, MeetingResults, resultsOf, tidyResults, type ResultsDeps} from "./results";
import {accessList, installKind} from "../rights";

/** The bridge's setting «channels»: which plugins may be channels and what of each is open. Empty — no other channel. */
const channelSetting = z.object({
  plugin: z.string().min(1).max(100),
  /** The owner's account in this channel. Without it nothing is served. */
  owner: z.string().min(1).max(100),
  /** Chats served besides the owner's private one, by the channel's id; everything else is dropped unread. */
  chats: z.array(z.string().min(1).max(100)).max(500).default([]),
  /** Whose account of the channel is whose Telegram account in the list of access. Never guessed: no entry — an outsider. */
  /** Read row by row in linkedPeople: a slip in one closes neither the channel nor the others. */
  people: z.unknown().optional(),
  /**
   * «mention» — besides the named chats, one where the agent is a member is opened by its mention from a person with access;
   * who else is in the chat then decides which data the agent brings there, in the named ones too.
   */
  open: z.enum(["named", "mention"]).default("named"),
  /** With «mention», a chat with people of other organizations, or one whose people could not be learnt: only this chat, or for people with access everything. */
  outsiders: z.enum(["chat", "insiders"]).default("chat"),
  /** Whether a person who is not served gets one polite line a day in the private chat (strangers.ts). */
  strangers: z.boolean().default(false),
  /** The folder where this channel's conversations get theirs, if the installation has none for conversations. */
  folders: z.string().min(1).max(500).optional(),
}).strict();
export type ChannelSetting = z.infer<typeof channelSetting> & {
  /**
   * The bridge's setting «channelAccessAsk»: of a colleague without access the owner is asked with a card in Telegram, and what
   * they decide opens the channel's own accounts, departments or all staff (access.ts). Off — nothing opened so is in force.
   */
  ask?: true;
  /** The bridge's setting «channelSeekMentions»: with «mention», the agent is found also where the messenger tells it nothing of its mention (С174). */
  seek?: true;
  /** The bridge's setting «channelMeetingResults»: with «mention», the agent writes once about the results the messenger has made of a meeting (С173). */
  results?: true};
/** How the search for mentions goes: how many places wait for it, and whether it rests now. */
export type Seeking = {waiting: number; resting: boolean};
/** `broken` — plugins whose entry cannot be read, «*» when it is not clear whose: they go on as they were, and `error` is shown. */
export type ChannelSettings = {list: ChannelSetting[]; broken: string[]; error?: string};
export function readChannelSettings(raw: unknown, ask = false, seek = false, results = false): ChannelSettings {
  const text = String(raw ?? "").trim();
  if (!text) return {list: [], broken: []};
  let rows: unknown;
  try { rows = JSON.parse(text); } catch { /* told below */ }
  if (!Array.isArray(rows) || rows.length > 10) return {list: [], broken: ["*"], error: "настройка каналов не читается: нужен список JSON"};
  const out: ChannelSettings = {list: [], broken: []}, wrong: string[] = [];
  for (const row of rows) {
    const read = channelSetting.safeParse(row), plugin = typeof row?.plugin === "string" && row.plugin ? row.plugin : "*";
    if (read.success && !out.list.some(s => s.plugin === plugin)) { out.list.push({...read.data, ...(ask && {ask: true as const}), ...(seek && read.data.open === "mention" && {seek: true as const}), ...(results && read.data.open === "mention" && {results: true as const})}); continue; }
    if (!read.success) out.broken.push(plugin);
    wrong.push(`${plugin}: ${read.success ? "указан дважды, действует первая запись" : read.error.issues.map(i => `${i.path.join(".") || "запись"} — ${i.message}`).join("; ")}`);
  }
  if (wrong.length) out.error = ("настройка каналов: " + wrong.join(" | ")).slice(0, 500);
  return out;
}

const linkedPerson = z.object({account: z.union([z.string().min(1).max(100), z.number().int().positive()]), person: z.number().int().positive()});
/** The entries that name one person and one account; `wrong` — what is off with the rest, which then link nobody. */
export function linkedPeople(setting: ChannelSetting, numeric: boolean, telegramOwner?: number) {
  const wrong: string[] = [], links = new Map<string, number>(), rows: {account: string; person: number}[] = [];
  const said = setting.people === undefined ? [] : Array.isArray(setting.people) ? setting.people.slice(0, 500) : (wrong.push("people — нужен список"), []);
  said.forEach((row, i) => {
    const read = linkedPerson.safeParse(row);
    if (read.success) rows.push({...read.data, account: String(read.data.account)}); else wrong.push(`запись ${i + 1} — нужны account и person числом`);
  });
  // Bitrix counts people with numbers, though its chats are not numbers: the owner's account shows it.
  numeric ||= /^\d+$/.test(setting.owner);
  if (Array.isArray(setting.people) && setting.people.length > said.length) wrong.push(`записей больше ${said.length}, остальные не читаются`);
  // Counted over the rows that cannot be read too: a slip in one of two must not make the other right.
  const twice = (key: "account" | "person") => new Set((Array.isArray(setting.people) ? setting.people : []).map(r => r?.[key]).filter(v => v !== undefined && v !== null)
    .map(v => String(v).trim()).filter((one, i, all) => all.indexOf(one) !== i));
  const accounts = twice("account"), persons = twice("person");
  for (const {account, person} of rows) {
    const why = numeric && !/^[1-9]\d{0,14}$/.test(account) ? "номер неверный" : accounts.has(account) ? "записан дважды" : persons.has(String(person)) ? `человек ${person} записан дважды` :
      account === setting.owner || person === telegramOwner ? "владелец указывается отдельно" : undefined;
    if (why) wrong.push(`${account} — ${why}`); else links.set(account, person);
  }
  return {links, wrong: [...new Set(wrong)]};
}

export type HostDeps = {
  base: Store; spool: string;
  /** One pass of the common part: give what waits to the agents, send what is ready. */
  work: (port: ChannelPort, signal: AbortSignal) => Promise<void>;
  /** The common handlers of buttons and of answers to questions; true — the update was theirs. */
  answers: (port: ChannelPort, update: Record<string, any>, signal: AbortSignal) => Promise<boolean>;
  /** Why no conversation can be made with the settings as they are now, in words for people; nothing — it can. */
  trouble?: (folders: string | undefined) => Promise<string | undefined>;
  /** Why the conversations of a channel must not run at all now: nothing holds their guests back. */
  unguarded?: () => Promise<string | undefined>;
  /** Makes the conversation of a place that has none yet. */
  open: (port: ChannelPort, c: {chatId: number; topicId: number; title: string; privateChat: boolean; senderId: number; date: number}, signal: AbortSignal) => Promise<boolean>;
  record: (port: ChannelPort, update: Record<string, any>) => void;
  erase?: (bot: number, chat: number, message: number) => void;
  /** The owner in Telegram, to be asked about access; nothing — not connected now. */
  telegram?: AccessDeps["telegram"];
  /** What the results of meetings are read with; nothing — they are not. */
  results?: ResultsDeps;
  log: (line: string) => void;
  /** How often a channel without news looks at its running work. */
  idleMs?: number;
};
/** What a group's people were found to be for one message; nothing yet — the messenger is still asked. waited — the message waits for it. */
type Look = {there?: boolean; error?: unknown; waited?: boolean};
type Live = {looks: Map<string, Look>; /** What of the setting has no effect, though the channel works. */ note: () => string | undefined; port: ChannelPort; access?: ChannelAccess; results?: MeetingResults; /** Is in Telegram's list of access now. */ listed: (account: string) => boolean; setting: ChannelSetting; channel: Channel; self: Person; key: string; wake: () => void; stop: AbortController; done: Promise<void>; error?: string; wrong?: string;
  /** Nothing new can be begun until the setting is corrected; looked at now and then. */ trouble?: string; looked?: number;
  /** The channel stands still, the made conversations too: their messages wait. null — not looked at yet. */ unguarded: string | null | undefined; looking?: Promise<void>};
/** What has not gone in yet and when it is tried again. */
type Tries = {n: number; first: number; next: number};
/** This person called the agent from this chat, where it is not. */
const outsideKey = (chat: string, account: string) => `outside:${chat}:${account}`;
const HOUR = 3600_000, NOT_CONNECTED_MS = 15 * 60_000;

/** Runs every connected channel in a loop of its own: a channel that hangs or fails holds nobody else, Telegram least of all. */
export class ChannelHost {
  private live = new Map<string, Live>();
  constructor(private d: HostDeps) {}
  port(name: string) { return this.live.get(name)?.port; }
  /** Why this channel must not be given anything now: its adapter collects nothing for it, what is on the way waits there. */
  async unready(name: string) {
    const l = this.live.get(name);
    if (l?.unguarded === null) await this.look(l);
    return typeof l?.unguarded === "string" ? l.unguarded : undefined;
  }
  /** The channel's port for what its conversations ask: none while the channel stands still. */
  serving(name: string) { const l = this.live.get(name); return typeof l?.unguarded === "string" ? undefined : l?.port; }
  /**
   * The accounts these people have in the channel. `here` — they are counted by the channel itself, otherwise by Telegram. Nothing —
   * somebody has no account there, is a guest of another organization or the agent itself, or the channel is not connected.
   */
  accounts(name: string, people: number[], here: boolean): string[] | undefined {
    const l = this.live.get(name), base = this.d.base, found = new Set<string>();
    if (!l) return undefined;
    const {links} = linkedPeople(l.setting, l.channel.capabilities.numericIds, base.get<number>("owner:id"));
    for (const person of people) {
      let account: string | undefined;
      if (here) { try { account = person === l.port.bot ? undefined : l.port.account(person); } catch { /* never named there */ } }
      else account = person === base.get<number>("owner:id") ? l.setting.owner : [...links].find(([, one]) => one === person)?.[0];
      if (!account || account === l.self.id || l.port.guest(account)) return undefined;
      found.add(account);
    }
    return found.size ? [...found] : undefined;
  }
  ports() { return [...this.live.values()].map(l => l.port); }
  /** For people: what is connected, what is wrong now, and which messages could not be handled. */
  list() {
    const live = [...this.live.values()].map(l => ({name: l.port.name, title: l.port.title, seek: l.setting.seek && this.sought.get(l.port.name), error: l.wrong ?? l.unguarded ?? l.trouble ?? [...this.spoiled.values()].find(s => s.name === l.port.name)?.why ?? l.error ?? l.note() ?? null, aside: asideNow(l.port.store)}));
    const refused = [...this.refused].filter(([name]) => !this.live.has(name)).map(([name, r]) => ({name, title: name, seek: undefined, error: r.error as string | null, aside: []}));
    const shown = [...live, ...refused];
    // A mistake in the entry of a channel that is not connected has no other line to be seen in.
    return this.settingError && !shown.some(l => l.error === this.settingError) ? [...shown, {name: "", title: "", seek: undefined, error: this.settingError, aside: []}] : shown;
  }
  /** The setting a plugin works by now; it stays in force while its new one cannot be read. */
  settingOf(plugin: string) { return [...this.live.values()].find(l => l.setting.plugin === plugin)?.setting; }
  /** Conversations whose own folder switches the guard off: they stand still alone, and it is seen where channels are. */
  private spoiled = new Map<string, {name: string; why: string}>();
  spoil(name: string, folder: string, why?: string) {
    if (!why) { this.spoiled.delete(folder); return; }
    if (this.spoiled.get(folder)?.why !== why) this.d.log(`${name}: ${why}`);
    this.spoiled.set(folder, {name, why});
  }
  /** What the adapter said last of its search. */
  private sought = new Map<string, Seeking>();
  seeking(name: string, now?: Seeking) { if (now) this.sought.set(name, now); else this.sought.delete(name); }
  private refused = new Map<string, {plugin: string; error: string}>();
  private settingError?: string;
  /** Loops that were told to stop and may still be ending their last pass. */
  private ending = new Map<string, Promise<void>>();

  connect(setting: ChannelSetting, channel: Channel, self: Person) {
    const key = JSON.stringify([setting, channel.title, channel.capabilities, self]);
    const now = this.live.get(channel.name);
    const chats = new Set(setting.chats);
    // Checked before anything is stopped: a wrong number leaves the channel as it was.
    const odd = channel.capabilities.numericIds ? [setting.owner, ...setting.chats].filter(id => !/^[1-9]\d{0,14}$/.test(id)) : [];
    if (odd.includes(setting.owner)) {
      const said = `channel_setting_invalid: номер владельца «${setting.owner}» в канале ${channel.name} неверный`;
      if (now) now.wrong = said; else this.refused.set(channel.name, {plugin: setting.plugin, error: said});
      throw Error(said);
    }
    this.refused.delete(channel.name);
    const base = this.d.base, linked = linkedPeople(setting, channel.capabilities.numericIds, base.get<number>("owner:id"));
    const wrong = odd.length ? `неверные номера чатов: ${odd.join(", ")}` : undefined;
    if (now?.key === key) { now.wrong = wrong; return now.port; }
    // Private chats of people are an employee's; an assistant works in private for the owner alone, as in Telegram.
    const privately = () => installKind(base) === "employee";
    const asks = () => !!setting.ask && privately();
    const port: ChannelPort = new ChannelPort({channel, base: this.d.base, self, owner: setting.owner, spool: this.d.spool, log: this.d.log, folders: setting.folders, erase: this.d.erase,
      open: (place: Place) => place.direct ? place.chat === setting.owner || privately() && port.people().some(p => p.id === place.chat) : chats.has(place.chat) || setting.open === "mention" && port.opened(place.chat),
      ...(setting.open === "mention" && {outsiders: setting.outsiders, opens: (person: string) => person === setting.owner || privately() && port.people().some(p => p.id === person)}),
      // Looked up at every step: access taken away in Telegram is gone here too, and nothing of it is kept in the channel.
      people: () => {
        const bot = base.get<number>("bot:id"), access = bot === undefined ? [] : accessList(base, bot);
        const known = access.flatMap(p => [...linked.links].filter(([, person]) => person === p.id).map(([id]) => ({id, name: p.name})));
        return asks() ? [...known, ...accounts.people().filter(p => !known.some(one => one.id === p.id)).map(p => ({...p, channel: true as const}))] : known;
      }});
    const listed = (account: string) => { const person = linked.links.get(account), bot = base.get<number>("bot:id"); return person !== undefined && bot !== undefined && accessList(base, bot).some(p => p.id === person); };
    const about = (account: string, w: {place: Place; id: string}, at: number) => ({type: "stranger" as const, place: w.place, id: w.id, at, from: {id: account}});
    const accounts = new ChannelAccess({base, channel, self: self.id, owner: setting.owner, telegram: () => this.d.telegram?.(),
      give: event => port.run(() => port.again(event)), busy: update => port.busy(update), wake: () => live.wake(), log: said => this.tell(`${channel.name}: ${said}`),
      say: (account, place, text, replyTo) => { const at = this.answersIn(port, place, account); return channel.send({place: at, body: {text}, ...(replyTo && at === place && {replyTo})}); },
      line: (account, w, at, outcome, external) => { const e = about(account, w, at); void this.polite(live, external ? {...e, from: {...e.from, external}} : e, outcome); }});
    now?.stop.abort();
    const note = () => {
      const guests = port.linked().filter(p => !port.people().some(one => one.id === p.id)).map(p => p.id);
      return [linked.wrong.length && `связь людей не действует: ${linked.wrong.join("; ").slice(0, 300)}`,
        asks() && accounts.trouble, guests.length && `связаны, но канал считает их гостями: ${guests.join(", ").slice(0, 100)}`].filter(Boolean).join(" | ") || undefined;
    };
    const live: Live = {looks: new Map(), ...(asks() && {access: accounts}), ...(setting.results && this.d.results && {results: new MeetingResults(port, channel, {...this.d.results, still: () => this.live.get(channel.name) === live, log: said => this.tell(`${channel.name}: ${said}`)})}), listed, note, wrong, unguarded: null, port, setting, channel, self, key, wake: () => {}, stop: new AbortController(), done: Promise.resolve()};
    resultsOf(port.store, `${self.id}:${setting.owner}`);
    if (!live.results) forgetResults(port.store);
    this.live.set(channel.name, live);
    // The former loop ends its pass first: two at once could send one answer twice.
    live.done = (now?.done ?? this.ending.get(channel.name) ?? Promise.resolve()).then(() => this.loop(live));
    return port;
  }
  /** The settings in force: a plugin taken out of them is closed, a changed owner or list of chats applies at once. */
  keep(settings: ChannelSettings) {
    this.settingError = settings.error;
    for (const [name, r] of [...this.refused]) if (!settings.list.some(s => s.plugin === r.plugin) && !settings.broken.length) this.refused.delete(name);
    for (const [name, l] of [...this.live]) {
      const setting = settings.list.find(s => s.plugin === l.setting.plugin);
      if (setting) {
        try { this.connect(setting, l.channel, l.self); }
        catch (error) { this.tell(`${name}: ${(error as Error).message}`); }
      }
      else if (settings.broken.some(p => p === "*" || p === l.setting.plugin)) l.wrong = settings.error;
      else { this.close(name, l); forgetResults(l.port.store); }
    }
    if (settings.error) this.tell(settings.error);
    if (Date.now() - this.tidied > 600_000) tidyResults(this.d.base, this.tidied = Date.now());
  }
  private tidied = 0;
  private close(name: string, l: Live) {
    l.stop.abort(); this.live.delete(name);
    const done = l.done.finally(() => { if (this.ending.get(name) === done) this.ending.delete(name); });
    this.ending.set(name, done);
  }
  receive(name: string, events: ChannelEvent[]) {
    const l = this.live.get(name);
    if (!l) throw Error("channel_not_connected");
    if (typeof l.unguarded === "string") throw Error("channel_not_ready: " + l.unguarded);
    const strangers = events.filter(e => e.type === "stranger");
    l.port.run(() => {
      l.port.receive(events.filter(e => e.type !== "stranger" && e.type !== "results"));
      for (const e of events) if (e.type === "results") l.results?.accept(e); else if (e.type === "delete") l.results?.gone(e.place, e.id);
    });
    l.wake();
    for (const e of strangers) if (e.place.direct ? l.setting.strangers || l.access : l.setting.open === "mention") void this.stranger(l, e);
  }
  /**
   * Where a person without access is answered. Called from a chat the agent is not in, it writes nothing there — the first
   * word would make it a member at an outsider's wish — but in private.
   */
  private answersIn(port: ChannelPort, place: Place, account: string): Place {
    return !place.direct && port.store.get(outsideKey(place.chat, account)) ? {chat: account, topic: NO_TOPIC, direct: true} : place;
  }
  /** Past the port on purpose: this place is closed for everything else. Nobody waits for it: a failure is only told. */
  private async stranger(l: Live, e: Extract<ChannelEvent, {type: "stranger"}>) {
    if (e.place.direct && e.place.chat !== e.from.id || e.from.id === l.setting.owner || e.from.id === l.self.id) return;
    if (!e.place.direct) { const key = outsideKey(e.place.chat, e.from.id); if (e.outside) l.port.store.put(key, Date.now()); else if (l.port.store.get(key)) l.port.store.del(key); }
    // Has access, yet did not open the chat: the adapter's list was old, or this is an assistant, whose groups the owner opens.
    if (!e.place.direct && l.listed(e.from.id) && l.port.people().some(p => p.id === e.from.id)) return;
    if (l.access && !e.from.bot && !e.from.external && !l.listed(e.from.id)) return l.access.arrive(e.from.id, {place: e.place, id: e.id}, e.at);
    await this.polite(l, e);
  }
  /** The words are the same as in Telegram; how often they are said is decided there too. */
  private async polite(l: Live, e: Extract<ChannelEvent, {type: "stranger"}>, outcome: AccessOutcome = "unasked") {
    try {
      const place = this.answersIn(l.port, e.place, e.from.id), inTask = place !== e.place;
      if (inTask && e.from.external) return;   // the agent is never the first to write to a person of another organization
      await l.port.run(() => answerStranger(l.port.store, {person: e.from.id, place: place.chat, bot: e.from.bot, at: e.at, now: Date.now(), outcome, inTask},
        async text => {
          // Not in this chat itself: nothing is said, and the hour is not spent.
          const found = place.direct ? undefined : await l.port.peopleOf(place);
          return found && "gone" in found ? {ok: false} : l.channel.send({place, body: {text}, ...(!place.direct && {replyTo: e.id})});
        }));
    } catch (error) { this.tell(`${l.port.name}: line to a stranger: ${String((error as Error)?.message ?? error).slice(0, 200)}`); }
  }
  /** С136 in a channel: who may not call the agent in a chat it serves is told so, and nothing of the message is passed on. */
  private refuse(l: Live, update: Record<string, any>) {
    const {port} = l, owner = port.ownerId(), call = owner && refusedCall(port.store, port.bot, owner, update, Date.now());
    if (!call) return;
    const at = Number(update.message.date) * 1000;
    const account = port.account(call.person), written = {place: port.placeOf(call.chat), id: port.messageId(call.message)};
    if (l.access) return l.access.arrive(account, written, at);
    void this.polite(l, {type: "stranger", place: written.place, id: written.id, at, from: {id: account}});
  }
  /**
   * Who is in the group, asked for one message; undefined — no answer yet, the loop is woken when it comes. An answer serves
   * only the connection that asked, and only once; one that could not be written is a failure, and the message is tried again.
   */
  private async whoIsThere(l: Live, key: string, chat: number): Promise<boolean | undefined> {
    let look = l.looks.get(key);
    if (!look) {
      const mine: Look = look = {};
      l.looks.set(key, mine);
      const asked = l.port.run(() => l.port.lookAtPeople(chat, () => this.live.get(l.port.name) === l))
        .then(there => { mine.there = there; }, error => { mine.error = error ?? Error("people_not_kept"); }).then(() => { if (mine.waited) l.wake(); });
      await Promise.race([asked, new Promise(resolve => setTimeout(resolve, 200).unref?.())]);
    }
    if (look.error === undefined && look.there === undefined) { look.waited = true; return undefined; }
    l.looks.delete(key);
    if (look.error !== undefined) throw look.error;
    return look.there;
  }
  /** When the people of a group were last looked at; a message that calls the agent always looks anew. */
  private lookedAt = new Map<string, number>();
  /** Once for a thread: the owner learns that its schedules do not run any more. */
  scheduleRefused(name: string, thread: string, title: string) {
    const port = this.port(name), owner = port?.ownerId(), key = "conversation:schedule-refused:" + thread;
    if (!port || !owner || port.store.get(key)) return;
    port.store.put(key, Date.now());
    void port.run(() => port.transport(owner)("sendMessage", {chat_id: owner, text: `Расписание в разговоре «${title}» не запущено: этот чат закрыт в настройках моста.`}))
      .catch(error => this.tell(`${name}: ${String((error as Error)?.message ?? error).slice(0, 200)}`));
  }
  /** Who keeps the access of a channel's own accounts, for the buttons in Telegram. */
  access(name?: string) { return [...this.live.values()].flatMap(l => l.access && (name === undefined || l.port.name === name) ? [l.access] : []); }
  wake() { for (const l of this.live.values()) l.wake(); }
  stop() { for (const [name, l] of [...this.live]) this.close(name, l); }

  private async loop(l: Live) {
    const signal = l.stop.signal;
    let tidied = 0;
    signal.addEventListener("abort", () => l.wake(), {once: true});
    while (!signal.aborted) {
      let woken = false;
      const pause = new Promise<void>(resolve => { l.wake = () => { woken = true; resolve(); }; });
      try {
        await this.look(l);
        if (l.unguarded === undefined) {
          void l.port.run(() => l.results?.step());
          void l.access?.step();   // beside the pass: a slow answer about people holds nobody's messages
          await l.port.run(() => this.pass(l.port, signal, l.trouble));
        }
        l.error = undefined;
      } catch (error) {
        if (signal.aborted) return;
        const said = String((error as Error)?.message ?? error).slice(0, 200);
        if (said !== l.error) this.d.log(`${l.port.name}: ${said}`);
        l.error = said;
      }
      // Cleaning may wait an hour more; the channel may not stop for it.
      if (Date.now() - tidied > 3600_000) try { tidied = Date.now(); l.port.tidy(); l.results?.tidy(); tidyStrangers(l.port.store, tidied); tidyAside(l.port.store, tidied); }
      catch (error) { this.tell(`${l.port.name}: cleaning: ${String((error as Error)?.message ?? error).slice(0, 200)}`); }
      if (woken) continue;
      const timer = setTimeout(l.wake, this.d.idleMs ?? 2000);
      await pause;
      clearTimeout(timer);
    }
  }
  /** A mistake that keeps new conversations from being made is seen at once, not when the first message has waited its hour. */
  private look(l: Live): Promise<void> {
    return l.looking ??= this.lookNow(l).finally(() => { l.looking = undefined; });
  }
  private async lookNow(l: Live) {
    const unguarded = await (async () => this.d.unguarded?.())().catch(() => "не удалось проверить защиту разговоров с гостями");
    if (unguarded && unguarded !== l.unguarded) this.d.log(`${l.port.name}: ${unguarded}`);
    l.unguarded = unguarded;
    if (unguarded || !l.trouble && Date.now() - (l.looked ?? 0) < 60_000) return;
    l.looked = Date.now();
    const trouble = await this.d.trouble?.(l.setting.folders);
    if (trouble && trouble !== l.trouble) this.d.log(`${l.port.name}: ${trouble}`);
    l.trouble = trouble;
  }
  /**
   * What came in, then the work. A message that cannot go in now holds only its own conversation, where the order matters.
   * One that breaks its handling is put aside after a few tries; one without a conversation — after an hour.
   */
  async pass(port: ChannelPort, signal: AbortSignal, trouble?: string) {
    const held = new Set<string>();
    for (const {key, value: update} of port.inbox()) {
      if (signal.aborted) return;
      const m = update.message ?? update.edited_message ?? update.callback_query?.message, place = `${m?.chat.id}:${m?.message_thread_id ?? 0}`;
      const before = port.store.get<Tries>("tries:" + key), now = Date.now();
      if (held.has(place)) continue;
      if (before && before.next > now) { held.add(place); continue; }
      let why = "разговор для сообщения не создан", patient = true;
      try {
        const taken = await this.take(port, key, update, signal, trouble);
        // Not the message's fault: it waits until the setting is corrected, however long that takes.
        if (taken === "setting") { held.add(place); continue; }
        if (taken) { port.store.del(key); port.store.del("tries:" + key); continue; }
      } catch (error) { why = String((error as Error)?.message ?? error).slice(0, 200); patient = messengerAway(error); }
      if (signal.aborted) return;
      const n = (before?.n ?? 0) + 1, first = before?.first ?? now;
      if (n >= INTAKE_TRIES && (!patient || now - first > HOUR)) {
        putAside(port.store, update.update_id, update, why);
        port.store.del(key); port.store.del("tries:" + key);
        this.d.log(`${port.name}: message ${update.update_id} put aside: ${why}`);
        continue;
      }
      port.store.put("tries:" + key, {n, first, next: now + Math.min(60_000, 1000 * 2 ** n)} satisfies Tries);
      this.tell(`${port.name}: message ${update.update_id}: ${why}`);
      held.add(place);
    }
    await this.d.work(port, signal);
  }
  /** Makes the conversation; why it could not is told once. */
  private async open(port: ChannelPort, c: Parameters<HostDeps["open"]>[1], signal: AbortSignal) {
    try { return await this.d.open(port, c, signal); }
    catch (error) {
      if (!signal.aborted) this.tell(`${port.name}: ${c.title}: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
      return false;
    }
  }
  private tell(said: string) { if (this.told.has(said)) return; if (this.told.size > 200) this.told.clear(); this.told.add(said); this.d.log(said); }
  private told = new Set<string>();
  private async take(port: ChannelPort, key: string, update: Record<string, any>, signal: AbortSignal, trouble?: string) {
    const m = update.message, chat = (m ?? update.edited_message ?? update.callback_query?.message)?.chat.id;
    const own = this.live.get(port.name), access = own?.port === port ? own.access : undefined;
    const from = (update.message ?? update.edited_message ?? update.callback_query)?.from?.id, account = access && from ? port.account(from) : "";
    if (access?.has(account) && !own!.listed(account)) {
      const still = await access.quick(account), written = m && {place: port.placeOf(chat, messageTopic(m)), id: port.messageId(m.message_id)};
      // The channel does not say yet whether this is still a colleague. In a private chat only they wait for it; in a group the
      // message is put aside and given later, or the owner and everybody else there would wait too.
      if (still === undefined && chat > 0) return "setting" as const;
      if (still === undefined) { if (written && calls(m, port.bot)) access.putAside(account, written); return true; }
      if (!still) { if (written) access.arrive(account, written, Number(m.date) * 1000); return true; }
      if (written && access.hold(account, written)) return true;
    }
    if (port.closed(chat)) {   // closed since it came
      // Their access ended meanwhile: they hear the same as anyone without it, not silence.
      if (access && m && chat > 0 && account && !own!.listed(account)) access.arrive(account, {place: port.placeOf(chat), id: port.messageId(m.message_id)}, Number(m.date) * 1000);
      return true;
    }
    const l = this.live.get(port.name), mentions = !!port.o.opens && chat < 0;
    if (mentions && m) {
      if (!l || l.port !== port) return "setting" as const;   // switched off or replaced meanwhile: the message is the next one's
      if (trouble && !port.bound(update) && calls(m, port.bot)) return "setting" as const;
      const at = `${port.name}:${chat}`, one = `${at}:${update.update_id}`;
      if (calls(m, port.bot) || Date.now() - (this.lookedAt.get(at) ?? 0) > 60_000 || l.looks.has(one)) {
        const there = await this.whoIsThere(l, one, chat);
        if (there === undefined || this.live.get(port.name) !== l) return "setting" as const;   // this chat alone waits, the others go on
        if (this.lookedAt.size > 5000) this.lookedAt.clear();
        this.lookedAt.set(at, Date.now());
        if (!there) return true;
      }
    }
    if (update.message || update.edited_message) this.d.record(port, update);
    if (await this.d.answers(port, update, signal)) return true;
    if (update.callback_query) return true;
    if (m && !port.bound(update)) {
      const direct = m.chat.type === "private";
      if (!direct && !calls(m, port.bot)) return true;   // nobody asked the agent in this chat yet
      if (!direct) port.store.put(`visibility:${port.bot}:group:${m.chat.id}`, {chat: m.chat.id, title: m.chat.title ?? "чат", event: update.update_id, administrator: false});
      if (trouble) return "setting" as const;
      const made = await this.open(port, {chatId: m.chat.id, topicId: messageTopic(m), privateChat: direct, senderId: m.from.id, date: m.date,
        title: `${port.title}: ${direct ? "личка " + m.from.first_name : m.chat.title ?? "чат"}`}, signal);
      if (!made) return false;
    }
    if (l && mentions && m) this.refuse(l, update);
    if (port.store.get(key)) port.accept(update);   // deleted by its author meanwhile — nothing to give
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
export function scopedEntries(bb: BbPluginApi, host: () => ChannelHost | undefined, base: () => Store, unguarded: Guard = async () => undefined, patrolMs = 5000): BbPluginApi {
  const known = new Map<string, string | null>();
  // Asked of the store, not of the live channels: a conversation of a channel that is off now must not become Telegram's.
  const used = () => (base().get<string[]>("channel:registry") ?? []).length > 0;
  /**
   * The channel of the conversation a thread belongs to, by itself or through the threads above it; nothing — Telegram's
   * or nobody's. When that cannot be found out the entry is refused: another channel's rights are never a fallback.
   */
  async function channelOf(thread: string, parent?: string | null): Promise<{name: string; root: string} | undefined> {
    if (parent !== undefined) known.set(thread, parent);
    const passed = new Set([thread]);
    for (let at = thread; ;) {
      const name = base().get<string>(channelThreadKey(at));
      if (name) return {name, root: at};
      if (base().get(`group:thread:${at}`) || base().list<{threadId?: string}>("chat:binding:").some(r => r.value.threadId === at)) return undefined;
      let above = known.get(at);
      if (above === undefined) {
        const row = await bb.sdk.threads.get({threadId: at}).catch(() => undefined) as {parentThreadId?: string | null} | undefined;
        if (!row) throw Error("channel_unknown: не удалось узнать, из какого разговора эта команда; повтори через минуту");
        if (known.size > 5000) known.clear();
        known.set(at, above = row.parentThreadId ?? null);
      }
      if (!above) return undefined;
      if (passed.has(above) || passed.size > 200) throw Error("channel_unknown: не удалось узнать, из какого разговора эта команда");
      passed.add(above); at = above;
    }
  }
  const within = async <T>(thread: string | undefined, run: () => T | Promise<T>, parent?: string | null): Promise<T> => {
    const from = thread && used() ? await channelOf(thread, parent) : undefined;
    if (!from) return run();
    const port = host()?.serving(from.name);
    // The channel is not connected now: its conversation must not fall through to Telegram's rights and chats.
    if (!port) throw Error("channel_not_connected: канал этого разговора сейчас не подключён, повтори позже");
    if (!port.serves(from.root)) throw Object.assign(Error("channel_chat_closed: чат этого разговора закрыт в настройках моста"), {channel: from.name});
    return port.run(run);
  };
  const folders = new Map<string, string>();
  /** Where the agent of a thread works; nothing — BB has not made the place yet. */
  async function folderOf(thread: string, environment?: string | null): Promise<string | undefined> {
    const id = environment !== undefined ? environment : (await bb.sdk.threads.get({threadId: thread}) as {environmentId?: string | null}).environmentId;
    if (!id) return undefined;
    if (!folders.has(id)) {
      const path = (await bb.sdk.environments.get({environmentId: id}) as {path?: string | null}).path;
      if (!path) return undefined;
      if (folders.size > 5000) folders.clear();
      folders.set(id, path);
    }
    return folders.get(id);
  }
  async function guarded(from: {name: string; root: string}, thread: string, environment?: string | null) {
    const folder = await folderOf(thread, environment) ?? (thread === from.root ? undefined : await folderOf(from.root)), why = await unguarded(folder);
    if (folder && why !== UNSURE) host()?.spoil(from.name, folder, why && !await unguarded() ? why : undefined);
    return why;
  }
  /**
   * Connected or not, no turn of a channel's thread begins without a guard that knows whose conversation it is. BB decides
   * on turns one at a time, everybody's: the check goes on by itself, and the turn is asked about again.
   */
  const held = async (thread: string | undefined, parent?: string | null, environment?: string | null) => {
    const from = thread ? await channelOf(thread, parent) : undefined;
    if (!from) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const why = await Promise.race([guarded(from, thread!, environment).catch(() => UNSURE), new Promise<string>(resolve => { timer = setTimeout(resolve, 1500, UNSURE); })]).finally(() => clearTimeout(timer));
    return why && {action: "wait" as const, reason: why, sendAt: Date.now() + (why === UNSURE ? 3000 : 15_000)};
  };
  /**
   * The guard is read anew at every tool of a running turn, so a turn begun behind a good one may lose it: such turns are
   * stopped, in every conversation of a channel and its subthreads. One failure to ask is not a reason yet.
   */
  const unsure = new Map<string, number>();
  async function patrol(signal: AbortSignal) {
    const roots = base().list("channel:thread:").map(r => r.key.slice("channel:thread:".length)), root = new Map(roots.map(id => [id, id]));
    for (let n = 0; n < roots.length; n += 200)
      for (const tree of (await bb.sdk.threads.experimental_listDescendants({threadIds: roots.slice(n, n + 200), includeHidden: true, signal})).threads) for (const id of tree.descendantIds) if (!root.has(id)) root.set(id, tree.threadId);
    const all = [...root.keys()];
    for (let n = 0; n < all.length; n += 100) for (const row of await bb.sdk.threads.list({threadIds: all.slice(n, n + 100), includeHidden: true, limit: 100, signal}) as {id: string; status?: string; environmentId?: string | null}[]) {
      if (row.status !== "active") { unsure.delete(row.id); continue; }
      const top = root.get(row.id)!, why = await guarded({name: base().get<string>(channelThreadKey(top))!, root: top}, row.id, row.environmentId).catch(() => UNSURE);
      const times = why === UNSURE ? (unsure.get(row.id) ?? 0) + 1 : 0;
      if (times) unsure.set(row.id, times); else unsure.delete(row.id);
      if (!why || times && times < 4 || signal.aborted) continue;
      unsure.delete(row.id);
      bb.log.warn(`Channel: a running turn is stopped, ${row.id}: ${why}`);
      await bb.sdk.threads.stop({threadId: row.id}).catch(error => bb.log.warn(`Channel: ${row.id} is not stopped: ${String((error as Error)?.message ?? error).slice(0, 200)}`));
    }
  }
  bb.background.service("channel-guard", {async start(signal: AbortSignal) {
    while (!signal.aborted) {
      if (used()) await patrol(signal).catch(error => { if (!signal.aborted) bb.log.warn(`Channel: running turns are not looked at: ${String((error as Error)?.message ?? error).slice(0, 200)}`); });
      await new Promise<void>(resolve => { const done = () => { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); }, t = setTimeout(done, patrolMs); signal.addEventListener("abort", done, {once: true}); });
    }
  }});
  const refusal = (error: unknown) => /^channel_(not_connected|chat_closed|unknown)\b/.exec(String((error as Error)?.message))?.[1];
  const unknownSince = new Map<string, number>();
  // A proxy of its own object: the plugin API may be frozen, and a frozen property cannot be shown as another one.
  const over = <T extends object>(target: T, changes: Partial<Record<keyof T, unknown>>): T => new Proxy({} as T, {
    has: (_, key) => key in target,
    get: (_, key) => { const value = key in changes ? changes[key as keyof T] : (target as any)[key]; return typeof value === "function" && !(key in changes) ? value.bind(target) : value; }});
  return over(bb, {
    sdk: bb.sdk,   // as it is: it may be callable, and a bound copy would lose its parts
    cli: over(bb.cli, {register: (o: any) => bb.cli.register({...o, run: (argv: string[], ctx: any) => within(ctx?.threadId, () => o.run(argv, ctx))
      .catch((error: Error) => { if (refusal(error)) return {exitCode: 1, stderr: error.message}; throw error; })})}),
    agents: over(bb.agents, {registerTool: (o: any) => bb.agents.registerTool({...o, execute: (args: unknown, ctx: any) => within(ctx?.threadId, () => o.execute(args, ctx))})}),
    rpc: over(bb.rpc, {register: (contract: any, handlers: any, ...rest: any[]) => (bb.rpc.register as any)(contract, Object.fromEntries(Object.entries(handlers).map(([name, fn]) =>
      [name, typeof fn !== "function" ? fn : (input: any, ctx: unknown) => typeof input?.threadId === "string" ? within(input.threadId, () => (fn as any)(input, ctx)) : (fn as any)(input, ctx)])), ...rest)}),
    // BB names the thread's parent itself, so an ordinary dispatch asks it nothing. When the origin cannot be found out the
    // message waits a little in BB's queue. A turn of a channel or a chat that is off goes on: its tools and commands refuse.
    // A schedule there does not start at all: nobody would ask for its work.
    experimental_hooks: over(bb.experimental_hooks, {on: (event: any, fn: any, ...rest: any[]) => (bb.experimental_hooks.on as any)(event, (ctx: any) =>
      used() ? held(ctx?.thread?.id, ctx?.thread?.parentThreadId, ctx?.thread?.environmentId).then(wait => wait ?? within(ctx?.thread?.id, () => fn(ctx), ctx?.thread?.parentThreadId)).then(answer => { unknownSince.delete(ctx?.thread?.id); return answer; }, async (error: Error) => {
        const why = refusal(error), id = String(ctx?.thread?.id), scheduled = ctx?.originPluginId === "automations";
        if (!why) throw error;
        if (why !== "unknown" && !scheduled) return {action: "proceed"};
        if (why === "chat_closed") {
          host()?.scheduleRefused((error as {channel?: string}).channel!, id, String(ctx.thread?.title ?? id));
          return {action: "reject", message: "The chat of this conversation is closed; its schedules do not run."};
        }
        if (unknownSince.size > 1000) unknownSince.clear();
        if (!unknownSince.has(id)) unknownSince.set(id, Date.now());
        // The adapter comes back seconds after a restart; a channel that was switched off does not come back.
        if (why === "not_connected") {
          if (Date.now() - unknownSince.get(id)! <= NOT_CONNECTED_MS) return {action: "wait", reason: "Канал этого разговора сейчас не подключён", sendAt: Date.now() + 15_000};
          unknownSince.delete(id);
          return {action: "reject", message: "The channel of this conversation is not connected; its schedules do not run."};
        }
        // A person's message goes on after a while: the bridge's tools and commands refuse there by themselves. A schedule
        // has nobody behind it to see what went wrong.
        const waited = Date.now() - unknownSince.get(id)!;
        if (scheduled && waited > NOT_CONNECTED_MS) { unknownSince.delete(id); return {action: "reject", message: "It is not known which conversation this thread belongs to; its schedule does not run."}; }
        return waited > 120_000 && !scheduled && !await unguarded() ? {action: "proceed"} : {action: "wait", reason: "Выясняю, из какого разговора этот тред", sendAt: Date.now() + 10_000};
      }) : fn(ctx), ...rest)}),
  });
}
