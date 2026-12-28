import {randomInt} from "node:crypto";
import {readFile, stat, writeFile} from "node:fs/promises";
import {join} from "node:path";
import type {Attachment, Button, Capabilities, Channel, ChannelEvent, Colleague, Person, Place, Receipt, Refusal} from "../channels/channel";
import {NO_TOPIC} from "../channels/channel";
import {z} from "zod";
import {wire} from "../channels/wire";
import {fromBb, MESSAGE_MAX, ownWords, plain, toBb} from "./bbcode";
import {Portal, PortalError} from "./portal";
import {isResults, Results} from "./results";
import {type Found, Seeker, type Write} from "./seek";

const {channelEvent} = wire(z);

/** What the adapter keeps between restarts. */
export type Kept = {get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void>; delete(key: string): Promise<void>; list(prefix?: string): Promise<string[]>};
/** What is open, as the bridge answered: the private chats of the owner and of people with access, and the named chats; strangers — whether to say that one wrote; mention — whether a mention opens one more chat; seek — whether mentions are looked for in the tasks the agent is not in; results — whether the results of a meeting are given. */
export type Open = {owner: string; chats: string[]; people?: string[]; strangers?: boolean; mention?: true; seek?: true; results?: true};
/** The chat of a task the agent was called in and is not in yet. */
type Away = {task: string; at: number};
type Pressable = {chat: string; message?: string; options: Record<string, string>; at: number};

const REFUSED: Record<string, Refusal> = {ACCESS_DENIED: "rights", ACCESS_ERROR: "rights", insufficient_scope: "rights", NO_AUTH_FOUND: "rights", INVALID_CREDENTIALS: "rights",
  CHAT_NOT_FOUND: "missing", CHAT_ID: "missing", CHAT_ID_EMPTY: "missing", USER_NOT_FOUND: "missing", CANCELED: "rights", message_too_long: "format", buttons_with_file: "unsupported", no_local_file: "missing", MESSAGE_EMPTY: "format", BITRIX_REST_V3_EXCEPTION_ACCESSDENIEDEXCEPTION: "rights", DIALOG_NOT_FOUND: "missing", MESSAGE_NOT_FOUND: "missing", MESSAGE_ID_ERROR: "missing", CANT_EDIT_MESSAGE: "forbidden", CANT_DELETE_MESSAGE: "forbidden",
  FILE_TOO_LARGE: "too_large", QUERY_LIMIT_EXCEEDED: "rate", OPERATION_TIME_LIMIT: "rate", webhook_not_set: "unavailable", webhook_changed: "unavailable", settings_failed: "unavailable", storage_failed: "unavailable", stopped: "unavailable", network: "unavailable", timeout: "unavailable"};
/** What the portal makes chats for, in people's words; of any other kind the agent hears the portal's own name. */
const KINDS: Record<string, string> = {TASKS_TASK: "задача", TASKS: "задача", SONET_GROUP: "проект", CALENDAR: "встреча", CRM: "карточка CRM", MAIL: "письмо"};
/** Accounts that are not of the portal's people, whatever their kind says. */
const NOT_OURS = new Set(["email", "im_guest", "imconnector", "replica", "call"]);
const BUTTONS_MS = 7 * 86400_000, LIKES = new Set(["👍", "❤", "❤️"]);
const TRANSIENT = new Set(["network", "timeout", "QUERY_LIMIT_EXCEEDED", "OPERATION_TIME_LIMIT", "webhook_not_set", "webhook_changed", "settings_failed", "stopped"]);
/** It may go otherwise in a while; a failure of the portal itself has various names, but always comes with a 5xx. */
const passing = (error: PortalError) => error.left || TRANSIENT.has(error.code) || /^http_5/.test(error.code);
/** How many times a portion of events is taken anew for the sake of its files' names. */
const FILE_WAITS = 3;
/** A chat the agent was called in and did not enter is forgotten after so long. */
const AWAY_MS = 30 * 86400_000;
/** The portal gives people and departments by so many, whatever is asked. */
const PAGE = 50;

/**
 * Bitrix24, where the agent is an ordinary user of the portal. The portal collects the user's events itself; the adapter
 * takes them, gives the bridge those of open places and only then confirms. Events of all other chats of this user are
 * dropped here: not given, not kept and not written to the log; only a mention of the agent there may open the chat.
 */
export class BitrixChannel implements Channel {
  readonly name = "bitrix"; readonly title = "Битрикс24";
  readonly capabilities: Capabilities = {buttons: true, edit: true, remove: true, reactions: true, cleanRemove: false, maxTextLength: 18_000, maxFileBytes: 50_000_000, numericIds: false};
  private me?: Person;
  private kept: Kept;
  private seeker: Seeker; private results: Results; private open?: Open;
  /** Grows with every change of the account: an answer on the way for the former one is not the new one's. */
  private turn = 0;
  constructor(private portal: Portal, kept: Kept, private log: (line: string) => void = () => {}, private test: {now?: () => number; waitMs?: number} = {}) {
    // A failure of the storage must not look like an event that cannot be read: that one is skipped, this one is waited out.
    const sure = <A extends unknown[], R>(run: (...a: A) => Promise<R>) => async (...a: A) => { try { return await run(...a); } catch { throw new PortalError("storage_failed", true); } };
    this.kept = {get: sure(kept.get) as Kept["get"], set: sure(kept.set), delete: sure(kept.delete), list: sure(kept.list)};
    this.seeker = new Seeker(portal, this.kept, {me: async () => (await this.self()).id, log, now: test.now, called: (found, write) => this.found(found, write)});
    this.results = new Results(portal, this.kept, {me: async () => (await this.self()).id, people: place => this.people({place}), passing, log, now: test.now});
  }

  async self(): Promise<Person> {
    if (this.me) return this.me;
    const turn = this.turn, user = await this.portal.call<{ID: string; NAME?: string; LAST_NAME?: string}>("user.current");
    if (turn !== this.turn) throw new PortalError("webhook_changed", false);
    return this.me = {id: String(user.ID), name: [user.NAME, user.LAST_NAME].filter(Boolean).join(" ") || "Агент"};
  }

  // ---- in ----
  /** Takes one portion of events. give — the bridge; it must have them on disk before the portal is told. */
  async take(open: Open, give: (events: ChannelEvent[]) => Promise<void>): Promise<boolean> {
    const offset = await this.kept.get<number>("offset");
    const got = await this.portal.call<{events: any[]; nextOffset: number; hasMore: boolean}>("im.v2.Event.get", {limit: 100, ...(offset && {offset})});
    const events: ChannelEvent[] = [];
    this.nameless = false;
    for (const raw of got.events) {
      let event: ChannelEvent | undefined;
      try { event = await this.event(raw, open); }
      catch (error) { if (error instanceof PortalError) throw error; this.log(`event ${raw?.eventId} of type ${raw?.type} skipped: not readable`); continue; }
      // One event the bridge would refuse must not hold those after it.
      if (event && !channelEvent.safeParse(event).success) { this.log(`event ${raw.eventId} of type ${raw.type} skipped: wrong form`); continue; }
      if (event) events.push(event);
    }
    if (events.length) await give(events);
    // The next request with this number confirms the portion.
    if (got.nextOffset) await this.kept.set("offset", got.nextOffset);
    this.waits = 0;
    return got.hasMore;
  }
  /** Safe to repeat: what was collected stays. */
  subscribe = () => this.portal.call("im.v2.Event.subscribe", {}, "write");
  /** Another account or portal: nothing known of the former one is true for it. A foreign number would delete its events unread. */
  async forget() { this.turn++; this.me = undefined; this.tasksSeen.clear(); this.about.clear(); await this.seeker.forget(); await this.results.forget(); for (const key of ["offset", ...await this.kept.list("away:"), ...await this.kept.list("opened:"), ...await this.kept.list("buttons:"), ...await this.kept.list("keys-of:"), ...await this.kept.list("taken-away:")]) await this.kept.delete(key); }
  /** Of the chats the bridge calls opened by a mention — those opened under this account: on another portal the same number is another chat. */
  async stillOpen(chats: string[]) {
    const mine = new Set((await this.kept.list("opened:")).map(key => key.slice("opened:".length)));
    return chats.filter(chat => mine.has(chat));
  }
  /** Stops the collecting; what was collected is deleted by the portal. */
  async unsubscribe() { await this.portal.call("im.v2.Event.unsubscribe", {}, "write"); await this.kept.delete("offset"); }

  async event(raw: any, open: Open): Promise<ChannelEvent | undefined> {
    const data = raw?.data ?? {}, chat = data.chat, message = data.message;
    if (!chat?.id) return undefined;
    const direct = chat.type === "private", id = direct ? String(chat.dialogId) : "chat" + chat.id;
    if (direct && id !== open.owner && !open.people?.includes(id)) return open.strangers ? this.stranger(raw, id) : undefined;
    // Whether the chat is open or not: these words are nobody's message, and they go by a way of their own.
    if (open.results && !direct && chat.entityType === "CALENDAR" && /^ONIMV2MESSAGE(ADD|UPDATE)$/.test(raw.type) && isResults(message, data.user)) { await this.results.seen(id, message); return undefined; }
    if (!direct && !open.chats.includes(id)) {
      const by = open.mention && raw.type === "ONIMV2MESSAGEADD" ? await this.calledBy(data) : undefined;
      if (!by) return undefined;
      if (by.external || by.id !== open.owner && !open.people?.includes(by.id))
        return {type: "stranger", place: {chat: id, topic: NO_TOPIC}, id: String(message.id), at: Date.parse(message.date ?? raw.date) || Date.now(), from: {id: by.id}};
      await this.kept.set("opened:" + id, true);
      open.chats = [...open.chats, id];   // until the bridge is asked again: what comes after the mention is of an open chat already
    }
    const place: Place = {chat: id, topic: NO_TOPIC, ...(direct && {direct: true as const})}, title = direct || !chat.name ? {} : {title: String(chat.name).slice(0, 255)};
    const at = Date.parse(message?.date ?? raw.date) || Date.now(), me = (await this.self()).id;
    if (raw.type === "ONIMV2MESSAGEDELETE") {
      if (!/^\d{1,20}$/.test(String(data.messageId))) return undefined;
      await this.unkey(String(data.messageId));   // a question of the agent too: whoever deleted it, its buttons are dead
      return {type: "delete", place, id: String(data.messageId)};
    }
    if (raw.type === "ONIMV2JOINCHAT") return data.user?.id ? {type: "member", place, ...title, id: String(raw.eventId), at, person: person(data.user), joined: true} : undefined;
    if (!message || message.isSystem || !message.authorId) return undefined;
    if (String(message.authorId) === me) { await this.own(id, message); return undefined; }
    const from = person(String(data.user?.id) === String(message.authorId) ? data.user : {id: message.authorId}), said = fromBb(String(message.text ?? ""));
    if (raw.type === "ONIMV2MESSAGEUPDATE") return {type: "edit", place, id: String(message.id), at, from, text: said.text};
    if (raw.type !== "ONIMV2MESSAGEADD") return undefined;
    const pressed = message.forward ? undefined : await this.pressed(id, said.text);
    if (pressed) return {type: "button", place, id: String(message.id), messageId: pressed.message, from, data: pressed.data};
    const replied = message.params?.REPLY_ID && String(message.params.REPLY_ID);
    const original = replied && (data.additionalMessages ?? []).find((m: any) => String(m.id) === replied);
    const files = [message.params?.FILE_ID ?? []].flat().map(String);
    const type = String(chat.entityType ?? "").slice(0, 200), of = String(chat.entityId ?? "").slice(0, 200);
    return {type: "message", place, ...title, ...(open.mention && !direct && type && of && {about: {type, id: of, ...(KINDS[type] && {kind: KINDS[type]})}}), id: String(message.id), at, from, text: said.text,
      ...(files.length && {attachments: await this.files(id, String(message.id), files)}),
      ...(replied && {replyTo: {id: replied, ...(original?.authorId && {from: String(original.authorId)}), ...(original?.text && {text: fromBb(String(original.text)).text})}}),
      ...(message.forward && {forwardedFrom: ""}),
      ...(said.mentions.length && {mentions: said.mentions.slice(0, 200)}),
      ...(open.mention && !direct && said.mentions.includes(me) && !callsMe(message, me) && {onlyQuoted: true as const})};
  }
  /** Who mentions the agent in this message in words of their own; nobody when it is a program or the portal gives no card of the author. */
  private async calledBy({message, user}: any): Promise<Person | undefined> {
    if (!message?.authorId || message.isSystem || message.forward || String(user?.id) !== String(message.authorId) || user.connector) return undefined;
    const me = (await this.self()).id, by = person(user);
    return by.bot || by.id === me || !by.name || !callsMe(message, me) ? undefined : by;
  }
  /** That somebody else wrote, never what. Only a person the portal is sure of: a program or an open line would answer back. */
  private stranger(raw: any, id: string): ChannelEvent | undefined {
    const {message, user} = raw.data, by = String(message?.authorId ?? "");
    if (raw.type !== "ONIMV2MESSAGEADD" || message?.isSystem || by !== id || String(user?.id) !== by) return undefined;
    if (user.bot || user.connector || !["user", "extranet"].includes(user.type)) return undefined;
    return {type: "stranger", place: {chat: id, topic: NO_TOPIC, direct: true}, id: String(message.id), at: Date.parse(message.date ?? raw.date) || Date.now(), from: {id}};
  }
  // ---- mentions in the tasks the agent is not in ----
  /** One small step of the search; without the bridge's word it stops and forgets where it was. */
  async seek(open: Open, give: (events: ChannelEvent[]) => Promise<void>) {
    if (!open.seek || !open.mention) return this.seeker.off();
    this.open = open;
    await this.seeker.step(give);
  }
  seeking = () => this.seeker.state();
  /** The results of meetings that have waited long enough. */
  meetings = (open: Open, give: (events: ChannelEvent[]) => Promise<void>) => open.results ? this.results.step(give) : this.results.off();
  /** The same rules as for an event: a colleague with access opens the chat, of any other colleague only the number is told, a guest calls nobody. */
  private async found({task, chat: number, id}: Found, write: Write): Promise<ChannelEvent | undefined> {
    const chat = "chat" + number, place: Place = {chat, topic: NO_TOPIC}, me = (await this.self()).id, open = this.open!;
    if (await this.inside(chat)) return undefined;   // its events come by themselves
    const {task: about} = await this.portal.call<{task?: any}>("tasks.task.get", {taskId: Number(task), select: ["ID", "TITLE"]});
    const event = await this.read({place, id}, {type: "TASKS_TASK", id: task, ...(about?.title && {title: String(about.title)})}).catch(error => {
      if (error instanceof PortalError && !passing(error)) return undefined;
      throw error;
    });
    if (!event || event.onlyQuoted || event.forwardedFrom !== undefined || !event.mentions?.includes(me) || !event.from.name || event.from.bot || event.from.external || event.from.id === me) return undefined;
    await write("away:" + chat, {task, at: Date.now()} satisfies Away);
    if (event.from.id !== open.owner && !open.people?.includes(event.from.id)) return {type: "stranger", place, id, at: event.at, from: {id: event.from.id}, outside: true};
    await write("opened:" + chat, true);
    if (!open.chats.includes(chat)) open.chats = [...open.chats, chat];
    return event;
  }
  private async inside(chat: string) {
    const me = (await this.self()).id;
    for await (const users of this.users(chat)) if (users.some(u => String(u.id) === me)) return true;
    return false;
  }
  /** Which task it is, while the agent is still not in its chat. It is entered only when a colleague has opened it: for anyone else not a word is written there. */
  private async awayFrom(chat: string): Promise<Away | undefined> {
    const away = await this.kept.get<Away>("away:" + chat);
    if (!away) return undefined;
    if (await this.inside(chat)) { await this.kept.delete("away:" + chat); return undefined; }
    if (!await this.kept.get("opened:" + chat)) throw new PortalError("ACCESS_DENIED", false);
    return away;
  }
  /**
   * The first words in such a task: the portal's other call writes them and makes the agent an observer, but does not tell
   * the message's number. Not found afterwards — it is sent all the same, so never «not done».
   */
  private async enter(chat: string, task: string, text: string): Promise<string> {
    const me = (await this.before(() => this.self())).id, latest = () => this.portal.call<{messages?: any[]}>("im.dialog.messages.search", {CHAT_ID: Number(chat.slice(4)), ORDER: {ID: "DESC"}, LIMIT: 20});
    const last = Math.max(0, ...((await this.before(latest)).messages ?? []).map(m => Number(m.id)));
    // The mark is of one entering: taken out of the task later, the agent comes back only when it is called again.
    const entered = () => this.kept.delete("away:" + chat);
    await this.portal.call("tasks.task.chat.message.send", {fields: {taskId: Number(task), text}}, "write", 3).catch(async error => {
      if (!(error instanceof PortalError) || error.left) await entered();
      throw error;
    });
    await entered().catch(() => {});
    const start = (said: unknown) => fromBb(String(said ?? "")).text.trim().slice(0, 50);
    for (let n = 0; n < 4; n++) {
      if (n) await new Promise(resolve => setTimeout(resolve, this.test.waitMs ?? 1000));
      const own = ((await latest().catch(() => undefined))?.messages ?? []).filter(m => Number(m.id) > last && !m.isSystem && String(m.authorId ?? m.author_id) === me);
      const sent = own.find(m => start(m.text) === start(text)) ?? own[0];
      if (sent) return String(sent.id);
    }
    throw new PortalError("number_not_told", true);
  }

  /** Counted for the whole portion, not for a message: many files in it must not hold the queue longer than one. */
  private waits = 0; private nameless = false;
  /** An event has only the numbers of its files; their names and kinds come with the message itself. */
  private async files(chat: string, message: string, ids: string[]): Promise<Attachment[]> {
    let found: {files?: any[]} | undefined;
    if (!this.nameless) try { found = await this.portal.call<{files?: any[]}>("im.dialog.messages.get", {DIALOG_ID: chat, FIRST_ID: Number(message) - 1, LIMIT: 1}); }
    catch (error) {
      // A short failure is waited out, or a voice note would stay a nameless file; a lasting one does not hold the queue.
      if (error instanceof PortalError && passing(error)) {
        if (this.waits < FILE_WAITS) { this.waits++; throw error; }
        this.nameless = true;   // the rest of this portion is not asked about either
      }
    }
    return this.attached(chat, ids, found?.files);
  }
  private attached(chat: string, ids: string[], files?: any[]): Attachment[] {
    return ids.slice(0, 20).map(id => {
      const f = files?.find(x => String(x.id) === id), ext = String(f?.extension ?? "").toLowerCase();
      const kind = f?.isVoiceNote ? "voice" : f?.type === "image" || f?.image ? "image" : f?.type === "video" ? "video" : "file";
      return {kind, ref: `${chat}:${id}`, name: String(f?.name ?? "файл").slice(0, 255), ...(Number.isSafeInteger(f?.size) && {size: f.size}),
        ...(kind === "voice" && {mime: ext === "ogg" ? "audio/ogg" : ext === "webm" ? "audio/webm" : "audio/mpeg"})};
    });
  }

  // ---- buttons: a press is an ordinary message of the one who pressed, tied to the question by the code in it ----
  private async keyboard(chat: string, buttons: Button[][], message?: string) {
    let code: string;
    do code = String(randomInt(100_000, 1_000_000)); while (await this.kept.get("buttons:" + code));
    const options: Record<string, string> = {};
    const rows = buttons.map(row => row.map(b => {
      const label = b.text.replace(/[\[\]]/g, "").trim() || "•";
      let said = `${label} · ${code}`;
      for (let n = 2; options[said] !== undefined; n++) said = `${label} (${n}) · ${code}`;
      options[said] = b.data;
      return {TEXT: label, ACTION: "SEND", ACTION_VALUE: said, DISPLAY: "LINE"};
    }));
    // Kept before it is sent: if the answer to the sending is lost, the number is learnt from the message itself (own()).
    await this.kept.set("buttons:" + code, {chat, options, at: Date.now()} satisfies Pressable);
    if (message) await this.bind(code, message);
    return {code, BUTTONS: rows.flatMap((row, i) => i ? [{TYPE: "NEWLINE"}, ...row] : row)};
  }
  /** More than one, while it is unknown which buttons the message has: an edit's answer was lost. */
  private codes = async (message: string) => await this.kept.get<string[]>("keys-of:" + message) ?? [];
  private async bind(code: string, message: string) {
    const known = await this.kept.get<Pressable>("buttons:" + code);
    if (!known || known.message) return;
    await this.kept.set("keys-of:" + message, [...await this.codes(message), code]);
    await this.kept.set("buttons:" + code, {...known, message});
  }
  /** The agent's own message seen in the queue: its buttons get the number of their question. */
  private async own(chat: string, message: any) {
    const said = [message.params?.KEYBOARD ?? []].flat().find((b: any) => typeof b?.ACTION_VALUE === "string")?.ACTION_VALUE;
    const code = / · (\d{6})$/.exec(said ?? "")?.[1], known = code && await this.kept.get<Pressable>("buttons:" + code);
    if (known && known.chat === chat && !known.message) await this.bind(code, String(message.id));
  }
  /** The message has no buttons any more, or only those of the code named. */
  private async unkey(message: string, but?: string) {
    for (const code of await this.codes(message)) if (code !== but) await this.drop(code);
    if (!but) await this.kept.delete("taken-away:" + message);
  }
  private async drop(code: string) {
    const message = (await this.kept.get<Pressable>("buttons:" + code))?.message;
    await this.kept.delete("buttons:" + code);
    if (!message) return;
    const left = (await this.codes(message)).filter(c => c !== code);
    if (left.length) return this.kept.set("keys-of:" + message, left);
    await this.kept.delete("keys-of:" + message); await this.kept.delete("taken-away:" + message);
  }
  /** A failure before the request: certainly nothing was sent. */
  private async before<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (error) { throw error instanceof PortalError ? new PortalError(error.code, false) : error; }
  }
  /** Buttons go away with the request. Noted before it, so a restart in the middle leaves them dead; only a certain refusal keeps them. */
  private async takingAway(message: string, request: () => Promise<unknown>) {
    const noted = await this.before(async () => {
      if (!(await this.codes(message)).length || await this.kept.get("taken-away:" + message)) return false;   // an earlier note is not ours to withdraw
      await this.kept.set("taken-away:" + message, true); return true;
    });
    try { await request(); }
    catch (error) {
      if (error instanceof PortalError && !error.left && REFUSED[error.code] !== "missing") { if (noted) await this.kept.delete("taken-away:" + message); }
      else await this.unkey(message);
      throw error;
    }
    await this.unkey(message);
  }
  private async pressed(chat: string, said: string) {
    const code = / · (\d{6})$/.exec(said)?.[1];
    const known = code && await this.kept.get<Pressable>("buttons:" + code);
    return known && known.message && known.chat === chat && Object.hasOwn(known.options, said) && !await this.kept.get("taken-away:" + known.message) ? {message: known.message, data: known.options[said]} : undefined;
  }
  async tidy(now = Date.now()) {
    for (const key of await this.kept.list("buttons:")) {
      const known = await this.kept.get<Pressable>(key);
      if (now - (known?.at ?? 0) > BUTTONS_MS) await this.drop(key.slice("buttons:".length));
    }
    for (const key of await this.kept.list("away:")) if (now - ((await this.kept.get<Away>(key))?.at ?? 0) > AWAY_MS) await this.kept.delete(key);
  }

  // ---- out ----
  private async done(run: () => Promise<string>): Promise<Receipt> {
    try { return {ok: true, id: await run()}; }
    catch (error) {
      if (!(error instanceof PortalError)) return {ok: false, unknown: true, reason: "adapter_error"};
      if (error.left) return {ok: false, unknown: true, reason: error.code};
      return {ok: false, code: REFUSED[error.code] ?? "failed", reason: error.code, ...(error.retryAfter && {retryAfter: error.retryAfter})};
    }
  }
  private words(body: {html?: string; text: string} | undefined) {
    const words = body ? body.html ? toBb(body.html) : plain(body.text) : "";
    // «format»: the bridge gives the same words again without marks, which is shorter.
    if (words.length > MESSAGE_MAX) throw new PortalError("message_too_long", false);
    return words;
  }
  /** The portal's upload knows neither an answer nor buttons: a file goes without the answer mark, with buttons it is refused. */
  private async upload(o: Parameters<Channel["send"]>[0], words: string) {
    if (o.buttons?.length) throw new PortalError("buttons_with_file", false);
    const size = await stat(o.file!.path).then(s => s.size, () => undefined);
    if (size === undefined) throw new PortalError("no_local_file", false);
    if (size > this.capabilities.maxFileBytes) throw new PortalError("FILE_TOO_LARGE", false);
    const content = (await readFile(o.file!.path)).toString("base64");
    const sent = await this.portal.call<{messageId: number}>("im.v2.File.upload", {dialogId: o.place.chat, fields: {name: o.file!.name, content, ...(words && {message: words})}}, "upload");
    return String(sent.messageId);
  }
  /** The buttons of what certainly did not go are not kept; of what may have gone they are. */
  private async gone(error: unknown, code?: string): Promise<never> {
    if (code && error instanceof PortalError && !error.left) await this.drop(code);
    throw error;
  }
  send: Channel["send"] = o => this.done(async () => {
    const words = this.words(o.body), away = o.place.direct ? undefined : await this.before(() => this.awayFrom(o.place.chat));
    if (away) {
      if (o.file && o.buttons?.length) throw new PortalError("buttons_with_file", false);
      const id = await this.enter(o.place.chat, away.task, o.file ? "Отправляю файл." : words);
      if (o.buttons?.length) {   // that call knows no buttons: they are put on the message that is there now
        const put = await this.edit({place: o.place, id, body: o.body, buttons: o.buttons});
        if (!put.ok) this.log("buttons were not put on the first message in a task: " + put.reason);
      }
      if (!o.file) return id;
    }
    if (o.file) return this.upload(o, words);
    const keys = o.buttons?.length ? await this.before(() => this.keyboard(o.place.chat, o.buttons!)) : undefined;
    const add = (reply: boolean) => this.portal.call<number>("im.message.add", {DIALOG_ID: o.place.chat, MESSAGE: words, ...(reply && {REPLY_ID: Number(o.replyTo)}), ...(keys && {KEYBOARD: {BUTTONS: keys.BUTTONS}})}, "write");
    const id = String(await add(!!o.replyTo).catch(error => {
      // The message answered to is gone: the portal refused before sending, so the answer goes on its own.
      if (o.replyTo && error instanceof PortalError && !error.left && /^REPLY_/.test(error.code)) return add(false);
      throw error;
    }).catch(error => this.gone(error, keys?.code)));
    if (keys) await this.bind(keys.code, id).catch(() => {});   // it is sent; the number will be learnt from the queue
    return id;
  });
  edit: Channel["edit"] = o => this.done(async () => {
    const words = this.words(o.body);
    if (o.body && !words.trim()) throw new PortalError("MESSAGE_EMPTY", false);   // for the portal an empty text is a deletion
    const keys = o.buttons?.length ? await this.before(async () => {
      // A taking away broken by a restart is finished first, or its note would kill the new buttons.
      if (await this.kept.get("taken-away:" + o.id)) await this.unkey(o.id);
      return this.keyboard(o.place.chat, o.buttons!, o.id);
    }) : undefined;
    const update = () => this.portal.call("im.message.update", {MESSAGE_ID: Number(o.id), ...(o.body && {MESSAGE: words}), ...(o.buttons && {KEYBOARD: keys ? {BUTTONS: keys.BUTTONS} : "N"})}, "write");
    if (o.buttons && !keys) await this.takingAway(o.id, update); else await update().catch(error => this.gone(error, keys?.code));
    if (keys) await this.unkey(o.id, keys.code);
    return o.id;
  });
  remove: Channel["remove"] = o => this.done(async () => {
    await this.takingAway(o.id, () => this.portal.call("im.message.delete", {MESSAGE_ID: Number(o.id)}, "write"));
    return o.id;
  });
  /** The portal's old call has one reaction, «like». Another one is refused, not replaced by it. */
  react: Channel["react"] = async o => o.emoji !== null && !LIKES.has(o.emoji) ? {ok: false, code: "unsupported", reason: "only_like"} :
    this.done(async () => { await this.portal.call("im.message.like", {MESSAGE_ID: Number(o.id), ACTION: o.emoji === null ? "minus" : "plus"}, "write")
      .catch(error => { if ((error as PortalError).code !== "WITHOUT_CHANGES") throw error; }); return o.id; });
  async working(o: {place: Place}) { await this.portal.call("im.dialog.writing", {DIALOG_ID: o.place.chat}, "write").catch(() => {}); }
  fetch: Channel["fetch"] = async o => {
    const [chat, file] = o.ref.split(":");
    try {
      const {downloadUrl} = await this.portal.call<{downloadUrl: string}>("im.v2.File.download", {dialogId: chat, fileId: Number(file)});
      const bytes = await this.portal.download(downloadUrl, o.maxBytes);
      if (bytes === "too_large") return {refused: "too_large"};
      const path = join(o.dir, "file");   // its own name is known to the bridge
      await writeFile(path, bytes, {mode: 0o600});
      return {path, size: bytes.length};
    } catch (error) {
      if (!(error instanceof PortalError) || passing(error)) throw error;
      this.log("a file was not taken: " + error.code);
      return {refused: "missing"};
    }
  };
  member: Channel["member"] = async o => {
    if (o.place.direct) return o.place.chat === o.person;
    for await (const users of this.users(o.place.chat)) if (users.some(u => String(u.id) === o.person)) return true;
    return false;
  };
  private async *users(chat: string): AsyncGenerator<any[], boolean> {
    for (let last = 0, page = 0; page < 100; page++) {
      const users = await this.portal.call<{id: number}[]>("im.dialog.users.list", {DIALOG_ID: chat, LIMIT: 200, LAST_ID: last});
      yield users;
      const next = Math.max(last, ...users.map(u => Number(u.id)));
      if (next === last) return true;   // to the empty page: how many the portal gives at once is its own business
      last = next;
    }
    return false;
  }
  people: Channel["people"] = async o => {
    if (o.place.direct) throw new PortalError("not_a_group", false);
    const people: Person[] = [], pages = this.users(o.place.chat);
    try {
      for (let page = await pages.next(); ; page = await pages.next()) {
        if (page.done) { if (!page.value) throw new PortalError("too_many_people", false); break; }
        people.push(...page.value.map(person));
      }
    } catch (error) {
      if (error instanceof PortalError && ["ACCESS_ERROR", "CHAT_NOT_FOUND", "DIALOG_NOT_FOUND"].includes(error.code)) return {gone: true};
      throw error;
    }
    // The chat of a task can be read by one who is not in it.
    const me = (await this.self()).id;
    const away = await this.kept.get<Away>("away:" + o.place.chat), here = people.some(p => p.id === me);
    if (away && here) await this.kept.delete("away:" + o.place.chat);
    if (!away && !here) return {gone: true};
    const task = away?.task ?? await this.taskOf(o.place.chat);
    if (task) await this.onlyColleagues(task, people);
    return {people};
  };
  /** What a chat was made for never changes. */
  private about = new Map<string, string | undefined>();
  private async taskOf(chat: string) {
    if (!this.about.has(chat)) {
      const c = await this.portal.call<any>("im.dialog.get", {DIALOG_ID: chat});
      if (this.about.size > 5000) this.about.clear();
      this.about.set(chat, c?.entity_type === "TASKS_TASK" ? String(c.entity_id) : undefined);
    }
    return this.about.get(chat);
  }
  private tasksSeen = new Map<string, {at: number; roles: string[]; inner: boolean}>();
  /**
   * A task is seen by more people than its chat shows: by those of its project too. A project open to outsiders, one not
   * known, or somebody of the task absent from its chat makes its people «not learnt». Asked for again after five minutes.
   */
  private async onlyColleagues(task: string, people: Person[]) {
    let seen = this.tasksSeen.get(task);
    const now = (this.test.now ?? Date.now)();
    if (!seen || now - seen.at > 300_000) {
      const {task: t} = await this.portal.call<{task?: any}>("tasks.task.get", {taskId: Number(task), select: ["ID", "GROUP_ID", "CREATED_BY", "RESPONSIBLE_ID", "ACCOMPLICES", "AUDITORS"]});
      const group = Number(t?.groupId ?? NaN), roles = [t?.createdBy, t?.responsibleId, ...[t?.accomplices ?? []].flat(), ...[t?.auditors ?? []].flat()].map(String);
      const inner = group === 0 || group > 0 && (await this.portal.call<any[]>("sonet_group.get", {FILTER: {ID: group}})).find(g => Number(g.ID) === group)?.IS_EXTRANET === "N";
      if (this.tasksSeen.size > 5000) this.tasksSeen.clear();
      this.tasksSeen.set(task, seen = {at: now, roles, inner});
    }
    if (!seen.inner || seen.roles.some(id => !people.some(p => p.id === id))) throw new PortalError("task_people_unknown", false);
  }
  /** Departments change rarely: asked for again after five minutes. */
  private tree?: {at: number; of: Map<string, {name: string; parent?: string}>};
  private async departments() {
    if (this.tree && Date.now() - this.tree.at < 300_000) return this.tree.of;
    const of = new Map<string, {name: string; parent?: string}>();
    for (let start = 0; ; start += PAGE) {
      const rows = await this.portal.call<any[]>("department.get", {sort: "ID", order: "ASC", start});
      for (const d of rows) of.set(String(d.ID), {name: String(d.NAME ?? "").slice(0, 200), ...(Number(d.PARENT) > 0 && {parent: String(d.PARENT)})});
      if (rows.length < PAGE) break;
      if (of.size > 5000) throw new PortalError("too_many_departments", false);
    }
    this.tree = {at: Date.now(), of};
    return of;
  }
  /** Only who the portal plainly calls its working employee, in a department: a guest, a dismissed one, a program and an unknown kind are not. */
  staff: Channel["staff"] = async o => {
    const tree = await this.departments(), me = (await this.self()).id;
    const above = (id: string) => { const path: string[] = []; for (let at: string | undefined = id; at && tree.has(at) && !path.includes(at); at = tree.get(at)!.parent) path.push(at); return path; };
    const ids = o.ids?.filter(id => /^[1-9]\d{0,14}$/.test(id));
    if (ids && !ids.length) return {people: []};
    const inside = o.department === undefined ? undefined : [...tree.keys()].filter(id => above(id).includes(o.department!));
    if (inside && !inside.length) return {people: []};
    const people = new Map<string, Colleague>();
    for (let start = 0; ; start += PAGE) {
      const rows = await this.portal.call<any[]>("user.get", {sort: "ID", order: "ASC", start,
        filter: {ACTIVE: true, USER_TYPE: "employee", ...(ids && {ID: ids.map(Number)}), ...(inside && {UF_DEPARTMENT: inside.map(Number)})}});
      for (const u of rows) {
        const id = String(u.ID), own = [u.UF_DEPARTMENT ?? []].flat().map(String).filter(d => Number(d) > 0);
        // The filter is the portal's business; what is let in is checked here.
        if (u.ACTIVE !== true || u.USER_TYPE !== "employee" || !own.length || id === me || ids && !ids.includes(id)) continue;
        const departments = [...new Set([...own, ...own.flatMap(above)])].slice(0, 50).map(d => ({id: d, name: tree.get(d)?.name || d}));
        if (inside && !departments.some(d => d.id === o.department)) continue;
        people.set(id, {id, name: ([u.NAME, u.LAST_NAME].filter(Boolean).join(" ") || "Сотрудник " + id).slice(0, 200), ...(u.WORK_POSITION && {position: String(u.WORK_POSITION).slice(0, 200)}), departments});
      }
      if (rows.length < PAGE) break;
      if (start > 20_000) throw new PortalError("too_many_people", false);
    }
    return {people: [...people.values()]};
  };
  /** Read by its number for one who was let in after writing it. A mention in it opens the chat, as its event would have. */
  message: Channel["message"] = async o => {
    try {
      const away = o.place.direct ? undefined : await this.kept.get<Away>("away:" + o.place.chat);
      const event = await this.read(o, away && {type: "TASKS_TASK", id: away.task});
      if (!event) return {refused: "missing"};
      if (!o.place.direct && event.mentions?.includes((await this.self()).id) && !event.onlyQuoted) await this.kept.set("opened:" + o.place.chat, true);
      return {event};
    } catch (error) {
      if (error instanceof PortalError && !passing(error)) { this.log("a waiting request was not given: " + error.code); return {refused: "missing"}; }
      throw error;
    }
  };
  /** known — what the chat is about, when it is known already. */
  private async read(o: {place: Place; id: string}, known?: {type: string; id: string; title?: string}): Promise<Extract<ChannelEvent, {type: "message"}> | undefined> {
    const got = await this.portal.call<{messages?: any[]; users?: any[]; files?: any[]}>("im.dialog.messages.get", {DIALOG_ID: o.place.chat, FIRST_ID: Number(o.id) - 1, LIMIT: 1});
    const m = got.messages?.find(x => String(x.id) === o.id), by = m && got.users?.find(u => String(u.id) === String(m.author_id)), me = (await this.self()).id;
    if (!m || !by || !(Number(m.author_id) > 0) || m.params?.IS_DELETED === "Y") return undefined;
    const said = fromBb(String(m.text ?? "")), calls = callsMe({text: m.text ?? ""}, me), files = [m.params?.FILE_ID ?? []].flat().map(String), replied = m.params?.REPLY_ID && String(m.params.REPLY_ID);
    const chat = o.place.direct ? undefined : known ? {name: known.title, entity_type: known.type, entity_id: known.id} : await this.portal.call<any>("im.dialog.get", {DIALOG_ID: o.place.chat});
    const type = String(chat?.entity_type ?? "").slice(0, 200), of = String(chat?.entity_id ?? "").slice(0, 200);
    return {type: "message", place: o.place, ...(chat?.name && {title: String(chat.name).slice(0, 255)}), ...(type && of && {about: {type, id: of, ...(KINDS[type] && {kind: KINDS[type]})}}),
      id: o.id, at: Date.parse(m.date) || Date.now(), from: person(by), text: said.text, ...(files.length && {attachments: this.attached(o.place.chat, files, got.files)}),
      ...(replied && {replyTo: {id: replied}}), ...((m.forward || m.params?.FORWARD_ID) && {forwardedFrom: ""}), ...(said.mentions.length && {mentions: said.mentions.slice(0, 200)}),
      ...(!o.place.direct && said.mentions.includes(me) && !calls && {onlyQuoted: true as const})};
  }
  /** Always before a message named: without it the portal begins with what this account has not read, however old. */
  history: Channel["history"] = async o => {
    if (!o.before) return {refused: "unsupported"};
    try {
      const got = await this.portal.call<{messages?: any[]; users?: any[]; files?: any[]}>("im.dialog.messages.get", {DIALOG_ID: o.place.chat, LAST_ID: Number(o.before), LIMIT: Math.min(o.limit, 50)});
      const users = new Map((got.users ?? []).map(u => [String(u.id), person(u)])), names = new Map((got.files ?? []).map(f => [String(f.id), String(f.name ?? "файл").slice(0, 255)]));
      return {messages: (got.messages ?? []).filter(m => Number(m.author_id) > 0 && m.params?.IS_DELETED !== "Y" && Number(m.id) < Number(o.before)).sort((a, b) => b.id - a.id).slice(0, o.limit).reverse().map(m => {
        const files = [m.params?.FILE_ID ?? []].flat().map(id => names.get(String(id)) ?? "файл").slice(0, 50);
        return {id: String(m.id), at: Date.parse(m.date) || 0, from: users.get(String(m.author_id)) ?? {id: String(m.author_id), external: true as const}, text: fromBb(String(m.text ?? "")).text.slice(0, 100_000), ...(files.length && {files})};
      })};
    } catch (error) {
      if (error instanceof PortalError && !passing(error)) { this.log("earlier messages were not given: " + error.code); return {refused: "missing"}; }
      throw error;
    }
  };
}
/** Whether the author mentions the agent in words of their own. */
const callsMe = (message: any, me: string) => fromBb(ownWords(String(message.text ?? ""))).mentions.includes(me);
/** Whoever is not plainly a colleague is marked as external: a guest must never pass for one, an unknown kind neither. Without a name — the portal gave no card. */
const person = (u: any): Person => ({id: String(u.id), ...((u.name || u.type) && {name: String(u.name || "без имени").slice(0, 200)}), ...((u.bot || u.type === "bot") && {bot: true as const}),
  ...((u.extranet || u.connector || !["user", "bot"].includes(u.type) || u.type === "user" && !u.bot && (u.internal_account === false || NOT_OURS.has(u.externalAuthId ?? u.external_auth_id))) && {external: true as const})});
