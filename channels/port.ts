import {mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {acceptGroupUpdate, contextMediaPrefix, type GroupTopicPolicy} from "../ingress";
import {historyPrefix} from "../topic-search";
import {fastDecideEnabledKey} from "../fast-decide";
import {accessModeKey, agentChainLimitKey, installKindKey} from "../rights";
import {leadsByDefaultKey} from "../topic-mode";
import {windowCharsKey, windowSinceLastKey} from "../turn-window";
import {withoutDeleted} from "../deleted";
import {PartlySent, TelegramFailure, type Store, type Telegram} from "../model";
import {plainFromHtml} from "../outbound-message";
import {sentMessages} from "../adapters";
import {splitHtml} from "./html";
import {channelThreadKey, inChannel, type ChannelScope} from "./scope";
import {NO_TOPIC, type Button, type Channel, type ChannelEvent, type OutgoingFile, type OutgoingText, type Person, type Place, type Receipt, type Refusal} from "./channel";

/**
 * The layer between a channel's adapter and the bridge's common part (С138). The common part — who may ask, what may be
 * shown in a chat, questions, repeats, memory — runs for every channel as it is: this file gives it a store, an intake
 * and a transport in the very form it already works with, and turns its requests into the channel's own calls.
 *
 * Every channel has its own part of the store, so equal numbers of chats and people in two channels never meet.
 */

/** Settings of the whole installation, read from Telegram's part and never written by a channel. No people, chats or rights. */
const SHARED = new Set([installKindKey, accessModeKey, agentChainLimitKey, leadsByDefaultKey, windowSinceLastKey, windowCharsKey, fastDecideEnabledKey]);
/** The project and thread of the owner's own chat: where conversations are made, and what no other place may take. */
const OWNER_CHAT = "chat:binding:";
/** Who has access to the agent. One list for all messengers, Telegram's: a channel only knows whose accounts those people have. */
const ACCESS = /^rights:\d+:access$/;
/** Bots of Telegram start far below; people of a channel are numbered far below too. */
const BOT_BASE = 9_000_000_000_000_000;
/** A message its author deleted. */
const goneKey = (chat: number, message: number) => `gone:${chat}:${message}`;
const SEEN_MS = 8 * 86400_000, CHOICE_MS = 7 * 86400_000;
const partOf = (name: string) => `channel:${name}:`;

/**
 * `closed` — chats taken out of the settings. The common part does not find their conversations, as if access had been
 * taken away: what waits is not given to the agent, ready answers and results of schedules do not go. Nothing is erased.
 */
export function channelStore(base: Store, channel: Pick<Channel, "name" | "title">, closed: (chat: number) => boolean = () => false, folders?: string,
  access: () => {id: number; name: string}[] = () => []): Store {
  const prefix = partOf(channel.name);
  // Telegram's queue goes strictly in order, so whatever is below this mark was handled. Here conversations overtake each other.
  const hidden = (key: string) => { if (key === "ingress:offset") return true; const chat = /^(?:group:policy|visibility:\d+:group):(-?\d+)/.exec(key)?.[1]; return chat !== undefined && closed(Number(chat)); };
  const at = (key: string) => SHARED.has(key) || key.startsWith(OWNER_CHAT) ? key : prefix + key;
  return {
    channel: {name: channel.name, title: channel.title, ownerChat: "conversation", ...(folders && {folders}),
      deleted: (chat, message) => base.get(partOf(channel.name) + goneKey(chat, message)) !== undefined},
    get: <T>(key: string) => hidden(key) ? undefined : ACCESS.test(key) ? access() as T : base.get<T>(at(key)),
    put(key, value) {
      if (at(key) === key || ACCESS.test(key)) throw Error("channel_setting_read_only");
      // A thread and a project serve one channel. The common part of Telegram sees them as taken, with no place behind the
      // record: there such a thread has no rights, no chat and no archive.
      if (key.startsWith("group:thread:")) {
        const taken = base.get<string>(key), own = "channel:" + channel.name;
        if (taken && taken !== own) throw Error("thread_belongs_to_other_channel");
        base.put(channelThreadKey(key.slice("group:thread:".length)), channel.name);
        base.put(key, own);
      }
      if (key.startsWith("group:project:")) base.put(key, true);
      base.put(prefix + key, value);
    },
    del: key => { if (at(key) === key) throw Error("channel_setting_read_only"); base.del(prefix + key); },
    list: <T>(p: string) => p.startsWith(OWNER_CHAT) ? base.list<T>(p) : base.list<T>(prefix + p).map(r => ({key: r.key.slice(prefix.length), value: r.value})).filter(r => !hidden(r.key)),
    atomic: fn => base.atomic(fn),
    ...(base.atomicBusyExact && {atomicBusyExact: (fn: () => void) => base.atomicBusyExact!(fn)}),
  };
}

const CODE: Record<Refusal, string> = {rights: "telegram_rights", forbidden: "telegram_403", format: "telegram_400", rate: "telegram_429",
  missing: "telegram_400", unsupported: "channel_unsupported", too_large: "telegram_413", failed: "telegram_400", unavailable: "telegram_429"};
type Choices = {options: Button[]; at: number};

export type PortOptions = {
  channel: Channel; base: Store; self: Person; owner?: string;
  /** Which places are served at all. Asked before anything of an event is stored. */
  open: (place: Place, from?: Person) => boolean;
  /** The channel's accounts of people who have access to the agent at this moment. */
  people?: () => {id: string; name: string}[];
  /** A directory only this process writes to: files on their way to the channel and from it. */
  spool: string;
  log?: (line: string) => void;
  /** Where this channel's conversations get their folders; otherwise — where the installation keeps them. */
  folders?: string;
  /** A message was deleted by its author: nothing of it stays for the search. */
  erase?: (bot: number, chat: number, message: number) => void;
};

export class ChannelPort implements ChannelScope {
  readonly name: string;
  readonly store: Store;
  readonly bot: number;
  constructor(readonly o: PortOptions) {
    const {channel, base} = o;
    this.name = channel.name;
    this.store = channelStore(base, channel, chat => this.closed(chat), o.folders,
      () => this.people().map(p => ({id: this.number("person", p.id), name: p.name})));
    base.atomic(() => {
      const known = base.get<string[]>("channel:registry") ?? [];
      if (!known.includes(this.name)) base.put("channel:registry", [...known, this.name]);
    });
    this.bot = BOT_BASE + base.get<string[]>("channel:registry")!.indexOf(this.name);
    this.store.put("bot:id", this.bot);
    this.store.put("bot:username", "agent-" + this.name);
    if (o.owner) this.store.put("owner:id", this.number("person", o.owner)); else this.store.del("owner:id");
    // The conversations stay when the owner's number is corrected; with the former one the intake would refuse them all.
    const owner = this.ownerId(), policies = partOf(this.name) + "group:policy:";
    if (owner) for (const {key, value} of base.list<GroupTopicPolicy>(policies)) if (value.ownerId !== undefined && value.ownerId !== owner) base.put(key, {...value, ownerId: owner});
  }
  get title() { return this.o.channel.title; }
  /** Accounts written down for people with access. */
  linked() { return (this.o.people?.() ?? []).filter(p => p.id !== this.o.self.id); }
  /** Colleagues with access. An account the channel calls a guest of another organization is an outsider, whoever wrote it down. */
  people() { return this.linked().filter(p => !this.guest(p.id)); }
  private guest(id: string) { return !!this.o.base.get(partOf(this.name) + "guest:" + id); }
  /** Is this chat out of the settings now? One the channel never named is closed too. */
  closed(chat: number) { try { return !this.o.open(this.placeOf(chat)); } catch { return true; } }
  /** Whether the conversation this thread leads is served. */
  serves(thread: string) { const policy = this.store.get<string>("group:thread:" + thread); return !!policy && !!this.store.get(policy); }
  ownerId() { return this.store.get<number>("owner:id"); }
  run<T>(fn: () => T): T { return inChannel(this, fn); }

  // ---- numbers: the common part counts people, chats and messages with whole numbers ----
  private number(kind: "person" | "chat" | "message" | "thread", id: string): number {
    if (kind === "person" && id === this.o.self.id) return this.bot;
    if (this.o.channel.capabilities.numericIds) {
      const n = Number(id);
      if (!/^\d{1,15}$/.test(id) || n < 1) throw Error("channel_id_not_numeric");
      return n;
    }
    const key = `id:${kind}:${id}`;
    let n = this.store.get<number>(key);
    if (n === undefined) this.store.atomic(() => {
      n = (this.store.get<number>(`id-last:${kind}`) ?? 0) + 1;
      this.store.put(`id-last:${kind}`, n); this.store.put(key, n); this.store.put(`id-of:${kind}:${n}`, id);
    });
    return n!;
  }
  private id(kind: "person" | "chat" | "message" | "thread", n: number): string {
    if (kind === "person" && n === this.bot) return this.o.self.id;
    const id = this.o.channel.capabilities.numericIds ? String(n) : this.store.get<string>(`id-of:${kind}:${n}`);
    if (!id) throw new TelegramFailure("telegram_400");
    return id;
  }
  /** A private chat has the person's number, a group a negative one — as the common part tells them apart. */
  address(place: Place) {
    return {chat: place.direct ? this.number("person", place.chat) : -this.number("chat", place.chat),
      topic: place.topic === NO_TOPIC ? 0 : this.number("thread", place.topic)};
  }
  placeOf(chat: number, topic = 0): Place {
    return {chat: chat > 0 ? this.id("person", chat) : this.id("chat", -chat), topic: topic > 0 ? this.id("thread", topic) : NO_TOPIC, ...(chat > 0 && {direct: true as const})};
  }

  // ---- in ----
  /**
   * An event of the channel in the form the common intake reads. The same message twice gives nothing: a channel may
   * repeat events after a break. Returns undefined for what is closed, repeated or the agent's own.
   */
  update(event: ChannelEvent): Record<string, any> | undefined {
    const from = "from" in event ? event.from : undefined;
    // An author without a card comes without a name: whose guest that is, is not known.
    if (from?.name && this.guest(from.id) !== !!from.external) from.external ? this.store.put("guest:" + from.id, true) : this.store.del("guest:" + from.id);
    if (!this.o.open(event.place, from) || from?.id === this.o.self.id) return undefined;
    const {chat, topic} = this.address(event.place);
    const where = {id: chat, type: event.place.direct ? "private" : "supergroup", ...("title" in event && event.title && {title: event.title})};
    const thread = topic ? {is_topic_message: true, message_thread_id: topic} : {};
    const who = (p: Person) => ({id: this.number("person", p.id), is_bot: p.bot === true, first_name: p.name ?? "участник"});
    const next = () => { const n = (this.store.get<number>("update-last") ?? 0) + 1; this.store.put("update-last", n); return n; };
    if (event.type === "member" || event.type === "stranger") return undefined;   // the common intake has nothing of them
    if (event.type === "delete") { this.once(`message:${chat}:${this.number("message", event.id)}`); this.forget(chat, topic, this.number("message", event.id)); return undefined; }
    if (event.type === "button") return this.once(`button:${event.id}`) ? this.press(next(), event.id, who(event.from), where, thread, this.number("message", event.messageId), event.data) : undefined;
    const message = {message_id: this.number("message", event.id), date: Math.floor(event.at / 1000), chat: where, from: who(event.from), ...thread};
    if (event.type === "edit") return {update_id: next(), edited_message: {...message, text: event.text}};
    if (!this.once(`message:${chat}:${message.message_id}`)) return undefined;
    const chosen = this.chosen(event, chat);
    if (chosen) return this.press(next(), "n" + event.id, who(event.from), where, thread, chosen.message, chosen.data);
    const [file, ...more] = event.attachments ?? [];
    // Mentions are given by account, not by the words of the text.
    const entities = (event.mentions ?? []).map(id => ({type: "text_mention", offset: 0, length: 0, user: {id: this.number("person", id)}}));
    const reply = event.replyTo && {message_id: this.number("message", event.replyTo.id), chat: where, ...thread, date: message.date,
      ...(event.replyTo.from && {from: {id: this.number("person", event.replyTo.from), is_bot: event.replyTo.from === this.o.self.id}}), text: event.replyTo.text ?? ""};
    return {update_id: next(), message: {...message,
      ...(file ? {caption: event.text, ...(entities.length && {caption_entities: entities}), ...attached(file)} : {text: event.text, ...(entities.length && {entities})}),
      ...(more.length && {channel_more: more.map(attached)}),
      ...(reply && {reply_to_message: reply}),
      ...(event.forwardedFrom !== undefined && {forward_origin: {type: "hidden_user", sender_user_name: event.forwardedFrom || "неизвестный", date: message.date}})}};
  }
  private once(key: string) {
    if (this.store.get("seen:" + key)) return false;
    this.store.put("seen:" + key, Date.now());
    return true;
  }
  private presses = new Map<string, {chat: number; message: number; at: number}>();
  private saidAt = new Map<number, number>();
  private press(update_id: number, id: string, from: object, chat: {id: number}, thread: object, message: number, data: string) {
    if (this.presses.size > 200) this.presses.clear();
    this.presses.set(`${this.name}:${id}`, {chat: chat.id, message, at: Date.now()});
    return {update_id, callback_query: {id: `${this.name}:${id}`, data, from, message: {message_id: message, chat, ...thread, date: Math.floor(Date.now() / 1000)}}};
  }
  /** Where the channel has no buttons their options are numbered in the text: the number or the words are the press. */
  private chosen(event: Extract<ChannelEvent, {type: "message"}>, chat: number) {
    if (this.o.channel.capabilities.buttons) return undefined;
    const last = this.store.get<number>("choices-last:" + chat);
    const message = event.replyTo ? this.number("message", event.replyTo.id) : event.place.direct ? last : undefined;
    const offered = message === undefined ? undefined : this.store.get<Choices>(`choices:${chat}:${message}`);
    if (!offered || Date.now() - offered.at > CHOICE_MS) return undefined;
    const said = event.text.trim().replace(/[.!)]+$/, "").toLowerCase();
    const option = /^\d{1,2}$/.test(said) ? offered.options[Number(said) - 1] : offered.options.find(o => o.text.trim().toLowerCase() === said);
    // «1» in passing must not allow a command: a permission is given only by a reply to its request.
    if (!event.replyTo && /^na:[yn]:/.test(option?.data ?? "")) return undefined;
    return option && {message: message!, data: option.data};
  }
  /** A deleted message leaves the lines the agent gets with its next turn, and both queues if it was not given yet. */
  private forget(chat: number, topic: number, message: number) {
    for (const {key, value} of this.inbox()) {
      const m = value.message ?? value.edited_message;
      if (m?.chat.id === chat && m.message_id === message) this.store.del(key);
    }
    const key = `group:context:${chat}:${topic}`;
    const lines = this.store.get<{id: number}[]>(key);
    if (lines?.some(l => l.id === message)) this.store.put(key, lines.filter(l => l.id !== message));
    this.store.del(`${historyPrefix(chat, topic)}${message}`);
    this.store.del(contextMediaPrefix(this.bot, chat, topic) + message);
    this.store.del(`reply:quote:${chat}:${message}`);
    // The worker may hold a question in its hands right now: it looks at this mark before it gives it away.
    this.store.put(goneKey(chat, message), Date.now());
    for (const {key: job, value} of this.store.list<{state?: string; route?: {chatId: number; topicId: number; messageId: number; text: string; click?: true}}>(`group:in:${this.bot}:`)) {
      const route = value.route;
      if (value.state !== "pending" || route?.chatId !== chat || route.topicId !== topic) continue;
      if (route.messageId === message && !route.click) { this.store.del(job); continue; }
      const left = withoutDeleted(route, id => id === message);
      if (left !== route) this.store.put(job, {...value, route: left});
    }
    this.o.erase?.(this.bot, chat, message);
  }
  /** Events are on disk before the adapter is told they were taken: a crash loses nothing and repeats nothing. */
  receive(events: ChannelEvent[]) {
    this.store.atomic(() => {
      for (const event of events) {
        let update: Record<string, any> | undefined;
        // An event with an impossible number would be refused forever and hold those after it.
        try { update = this.update(event); } catch (error) { if ((error as Error).message !== "channel_id_not_numeric") throw error; this.o.log?.(`${this.name}: event with a wrong id skipped`); }
        if (update) this.store.put(`inbox:${String(update.update_id).padStart(12, "0")}`, update);
      }
    });
  }
  inbox() { return this.store.list<Record<string, any>>("inbox:"); }
  /** Gives a message to the common intake; false — nobody serves this place yet. */
  accept(update: Record<string, any>): boolean {
    const taken = acceptGroupUpdate(this.store, update, this.ownerId(), this.bot, true);
    const more = update.message?.channel_more as Record<string, any>[] | undefined;
    if (taken && more?.length) {
      const key = `group:in:${this.bot}:${update.update_id}`;
      const job = this.store.get<{route: {examples?: object[]}}>(key);
      if (job?.route.examples) this.store.put(key, {...job, route: {...job.route, examples: [...job.route.examples,
        ...more.map((m, i) => example(m, -(update.message.message_id * 100 + i)))]}});
    }
    return taken;
  }
  bound(update: Record<string, any>) {
    const m = update.message ?? update.edited_message ?? update.callback_query?.message;
    return !!m && !!this.store.get<GroupTopicPolicy>(`group:policy:${m.chat.id}:${m.message_thread_id ?? 0}`);
  }
  /** Old marks of seen events and of offered choices; called now and then. */
  tidy(now = Date.now()) {
    try {
      for (const dir of readdirSync(this.o.spool)) if (dir.startsWith(this.name + "-") && now - statSync(join(this.o.spool, dir)).mtimeMs > 3600_000)
        rmSync(join(this.o.spool, dir), {recursive: true, force: true});
    } catch { /* no spool yet */ }
    for (const prefix of ["seen:", "gone:"]) for (const {key, value} of this.store.list<number>(prefix)) if (now - value > SEEN_MS) this.store.del(key);
    for (const {key, value} of this.store.list<number>("keyed:")) if (now - value > CHOICE_MS) this.store.del(key);
    for (const {key, value} of this.store.list<Choices>("choices:")) if (now - value.at > CHOICE_MS) this.store.del(key);
    for (const prefix of ["group:recent-files:", "group:context-media:"])
      for (const {key, value} of this.store.list<{expiresAt?: number}>(prefix)) if ((value.expiresAt ?? 0) <= now) this.store.del(key);
  }

  // ---- out ----
  transport = (chat: number): Telegram => async <T>(method: string, body: Record<string, any>): Promise<T> => {
    if (body.chat_id !== undefined && String(body.chat_id) !== String(chat) && method !== "getFile") throw Error("telegram_chat_mismatch");
    return await this.request(chat, method, body) as T;
  };
  private async request(chat: number, method: string, body: Record<string, any>): Promise<unknown> {
    const {channel} = this.o, can = channel.capabilities;
    if (method === "getFile") {
      const dir = this.folder();
      const got = await channel.fetch({ref: String(body.file_id), name: "file", dir, maxBytes: can.maxFileBytes});
      if ("refused" in got) throw new TelegramFailure(got.refused === "too_large" ? "telegram_413" : "telegram_400");
      return {file_id: body.file_id, file_path: got.path, file_size: got.size};
    }
    if (method === "answerCallbackQuery") {
      // Telegram shows these words over the chat to the one who pressed. Here they are a reply under the question, unless
      // the common part has already said something there.
      const press = this.presses.get(String(body.callback_query_id));
      this.presses.delete(String(body.callback_query_id));
      if (body.text && press && (this.saidAt.get(press.chat) ?? 0) < press.at)
        await this.request(press.chat, "sendMessage", {text: body.text, reply_parameters: {message_id: press.message}});
      return true;
    }
    if (this.closed(chat)) throw Object.assign(new TelegramFailure("telegram_403"), {message: `channel_chat_closed: этот чат в канале «${this.title}» закрыт в настройках моста`});
    const place = this.placeOf(chat, Number(body.message_thread_id ?? 0));
    if (method === "getChatMember") {
      const here = Number(body.user_id) === this.bot || await channel.member({place, person: this.id("person", Number(body.user_id))});
      return {status: here ? "member" : "left", user: {id: Number(body.user_id), is_bot: Number(body.user_id) === this.bot}};
    }
    if (method === "sendChatAction") { await channel.working({place}); return true; }
    const ref = () => ({place, id: this.id("message", Number(body.message_id))});
    if (method === "deleteMessage") { this.need(can.remove, "удаление сообщения"); this.done(await channel.remove(ref())); return true; }
    if (method === "setMessageReaction") { this.need(can.reactions, "реакция"); this.done(await channel.react({...ref(), emoji: body.reaction?.[0]?.emoji ?? null})); return true; }
    const buttons = keyboard(body.reply_markup);
    if (method === "editMessageReplyMarkup") {
      if (!can.buttons) { this.offer(chat, Number(body.message_id), buttons); return true; }
      this.need(can.edit, "правка сообщения"); this.done(await channel.edit({...ref(), buttons})); return true;
    }
    if (method === "editMessageText" || method === "editMessageCaption") {
      this.need(can.edit, "правка сообщения");
      // As in Telegram, an edit that names no buttons takes them away.
      const parts = this.words(body, buttons), keyed = `keyed:${chat}:${body.message_id}`;
      if (parts.length > 1) throw new TelegramFailure("telegram_400");
      this.done(await channel.edit({...ref(), body: parts[0], ...(can.buttons && (body.reply_markup || this.store.get(keyed)) && {buttons})}));
      if (!buttons.length) this.store.del(keyed); else if (can.buttons) this.store.put(keyed, Date.now());
      return this.message(chat, Number(body.message_id), body);
    }
    const replyTo = body.reply_parameters ? this.id("message", Number(body.reply_parameters.message_id)) : undefined;
    if (method === "sendMessage") {
      const parts = this.words(body, buttons);
      if (!parts.length) throw new TelegramFailure("telegram_400");
      let last = 0;
      for (const [i, part] of parts.entries())
        last = this.done(await channel.send({place, body: part, ...(i === 0 && replyTo && {replyTo}), ...(i === parts.length - 1 && can.buttons && buttons.length && {buttons})}), i);
      if (!can.buttons) this.offer(chat, last, buttons); else if (buttons.length) this.store.put(`keyed:${chat}:${last}`, Date.now());
      return this.message(chat, last, body);
    }
    if (method === "sendDocument" || method === "sendPhoto") return this.file(chat, place, body, method === "sendPhoto" ? "photo" : "document", replyTo);
    if (method === "sendMediaGroup") {
      const sent: unknown[] = [];
      for (const [i, m] of (body.media as {type: "photo" | "document"; media: string; caption?: string}[]).entries()) {
        const field = m.media.replace("attach://", "");
        // One message each: once the first went, a failure of the next must not start the whole set again.
        sent.push({...await this.file(chat, place, {...body, caption: m.caption, parse_mode: undefined, [m.type]: body[field], [m.type + "_filename"]: body[field + "_filename"],
          ...(i > 0 && {reply_parameters: undefined})}, m.type, i === 0 ? replyTo : undefined, i), media_group_id: "channel"});
      }
      return sent;
    }
    throw this.unsupported(method);
  }
  private unsupported(what: string) {
    this.o.log?.(`${this.name}: not available: ${what}`);
    return Object.assign(new TelegramFailure("channel_unsupported"), {message: `channel_unsupported: в канале «${this.title}» этого действия нет (${what}); сделай иначе или скажи об этом человеку`});
  }
  private need(can: boolean, what: string) { if (!can) throw this.unsupported(what); }
  private done(r: Receipt, went = 0): number {
    if (r.ok) return this.number("message", r.id);
    this.o.log?.(`${this.name}: ${r.unknown ? "unconfirmed" : r.code}: ${r.reason.slice(0, 200)}`);
    if (r.unknown) throw new TelegramFailure("telegram_network", 30, true);
    if (went) throw new PartlySent(went);
    throw new TelegramFailure(CODE[r.code], r.retryAfter ?? 30);
  }
  /** The text of one request as the channel's messages: split by its limit, with numbered options where it has no buttons. */
  private words(body: Record<string, any>, buttons: Button[][]): OutgoingText[] {
    const raw = String(body.text ?? body.caption ?? "");
    const options = this.o.channel.capabilities.buttons ? [] : buttons.flat();
    const tail = options.length ? "\n\n" + options.map((b, i) => `${i + 1} — ${b.text}`).join("\n") + "\nОтветьте номером на это сообщение." : "";
    const formatted = body.parse_mode === "HTML";
    const html = (formatted ? raw : escape(raw)) + escape(tail);
    return splitHtml(html, this.o.channel.capabilities.maxTextLength).map(part => ({text: plainFromHtml(part), ...(formatted && {html: part})}));
  }
  private offer(chat: number, message: number, buttons: Button[][]) {
    const key = `choices:${chat}:${message}`, options = buttons.flat();
    if (!options.length) { this.store.del(key); return; }
    this.store.put(key, {options, at: Date.now()} satisfies Choices);
    this.store.put("choices-last:" + chat, message);
  }
  private async file(chat: number, place: Place, body: Record<string, any>, kind: "photo" | "document", replyTo: string | undefined, went = 0) {
    const data = body[kind] as Blob, name = String(body[kind + "_filename"] || "file");
    if (data.size > this.o.channel.capabilities.maxFileBytes) this.done({ok: false, code: "too_large", reason: `${data.size} bytes`}, went);
    const dir = this.folder();
    try {
      const file: OutgoingFile = {path: join(dir, name.replace(/[/\\]/g, "_")), name, image: kind === "photo"};
      writeFileSync(file.path, Buffer.from(await data.arrayBuffer()), {mode: 0o600});
      const parts = body.caption ? this.words(body, []) : [];
      if (parts.length > 1) throw new TelegramFailure("telegram_400");
      const id = this.done(await this.o.channel.send({place, file, ...(parts[0] && {body: parts[0]}), ...(replyTo && {replyTo})}), went);
      return this.message(chat, id, body, kind === "photo" ? {photo: [{file_id: `sent:${id}`}]} : {document: {file_id: `sent:${id}`, file_name: name, file_size: data.size}});
    } finally { rmSync(dir, {recursive: true, force: true}); }
  }
  /** A fetched file is copied where it belongs; its copy on the way goes with its folder. */
  forgetFile(path: string) { const dir = dirname(path); if (dirname(dir) === this.o.spool) rmSync(dir, {recursive: true, force: true}); }
  private folder() { mkdirSync(this.o.spool, {recursive: true, mode: 0o700}); return mkdtempSync(join(this.o.spool, this.name + "-")); }
  /** What was sent, as the common part expects it back; the archive keeps it like any message of the agent. */
  private message(chat: number, id: number, body: Record<string, any>, extra: object = {}) {
    this.saidAt.set(chat, Date.now());
    const plain = body.text ?? body.caption, words = plain === undefined ? undefined : body.parse_mode === "HTML" ? plainFromHtml(String(plain)) : String(plain);
    const title = this.store.get<{title?: string}>(`visibility:${this.bot}:group:${chat}`)?.title;
    const sent = {message_id: id, date: Math.floor(Date.now() / 1000), chat: {id: chat, type: chat > 0 ? "private" : "supergroup", ...(title && {title})},
      from: {id: this.bot, is_bot: true, first_name: this.o.self.name ?? "агент"},
      ...(body.message_thread_id && {is_topic_message: true, message_thread_id: body.message_thread_id}),
      ...(body.reply_parameters && {reply_to_message: {message_id: body.reply_parameters.message_id}}),
      ...(words !== undefined && (body.text !== undefined ? {text: words} : {caption: words})), ...extra};
    this.run(() => { try { sentMessages.observe?.(sent); } catch { /* the archive never blocks delivery */ } });
    return sent;
  }
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function keyboard(markup: any): Button[][] {
  return (markup?.inline_keyboard ?? []).map((row: any[]) => row.filter(b => typeof b?.callback_data === "string").map(b => ({text: String(b.text), data: b.callback_data}))).filter((r: Button[]) => r.length);
}
function attached(a: NonNullable<Extract<ChannelEvent, {type: "message"}>["attachments"]>[number]): Record<string, any> {
  const size = a.size ?? 0;
  if (a.kind === "voice") return {voice: {file_id: a.ref, mime_type: a.mime ?? "audio/ogg", file_size: size, duration: a.seconds ?? 0}};
  if (a.kind === "image") return {photo: [{file_id: a.ref, width: 1, height: 1, file_size: size}]};
  return {document: {file_id: a.ref, file_name: a.name ?? "file", mime_type: a.mime ?? "application/octet-stream", file_size: size}};
}
function example(m: Record<string, any>, messageId: number) {
  const image = m.photo?.[0], file = m.document ?? m.voice ?? image;
  return {fileId: file.file_id, name: file.file_name ?? (image ? `photo${messageId}.jpg` : "file"), size: file.file_size ?? 0, messageId,
    ...(image ? {image: true as const} : {document: true as const})};
}
