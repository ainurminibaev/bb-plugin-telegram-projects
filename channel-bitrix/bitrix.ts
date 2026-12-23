import {randomInt} from "node:crypto";
import {readFile, writeFile} from "node:fs/promises";
import {basename, join} from "node:path";
import type {Attachment, Button, Capabilities, Channel, ChannelEvent, Person, Place, Receipt, Refusal} from "../channels/channel";
import {NO_TOPIC} from "../channels/channel";
import {fromBb, toBb} from "./bbcode";
import {Portal, PortalError} from "./portal";

/** What the adapter keeps between restarts. */
export type Kept = {get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void>; delete(key: string): Promise<void>; list(prefix?: string): Promise<string[]>};
/** What is open, as the bridge answered: the owner's private chat and the named chats. */
export type Open = {owner: string; chats: string[]};
type Pressable = {chat: string; message: string; options: Record<string, string>; at: number};

const REFUSED: Record<string, Refusal> = {ACCESS_DENIED: "rights", ACCESS_ERROR: "rights", insufficient_scope: "rights", NO_AUTH_FOUND: "rights", INVALID_CREDENTIALS: "rights",
  CHAT_NOT_FOUND: "missing", DIALOG_NOT_FOUND: "missing", MESSAGE_NOT_FOUND: "missing", MESSAGE_ID_ERROR: "missing", CANT_EDIT_MESSAGE: "forbidden", CANT_DELETE_MESSAGE: "forbidden",
  FILE_TOO_LARGE: "too_large", QUERY_LIMIT_EXCEEDED: "rate", OPERATION_TIME_LIMIT: "rate", webhook_not_set: "unavailable", network: "unavailable", timeout: "unavailable"};
const BUTTONS_MS = 7 * 86400_000, LIKES = new Set(["👍", "❤", "❤️", "🔥", "👌", "🙏", "🎉", "✅"]);

/**
 * Bitrix24, where the agent is an ordinary user of the portal. The portal collects the user's events itself; the adapter
 * takes them, gives the bridge those of open places and only then confirms. Events of all other chats of this user are
 * dropped here: not given, not kept and not written to the log.
 */
export class BitrixChannel implements Channel {
  readonly name = "bitrix"; readonly title = "Битрикс24";
  readonly capabilities: Capabilities = {buttons: true, edit: true, remove: true, reactions: true, cleanRemove: false, maxTextLength: 18_000, maxFileBytes: 100_000_000, numericIds: false};
  private me?: Person;
  constructor(private portal: Portal, private kept: Kept) {}

  async self(): Promise<Person> {
    if (this.me) return this.me;
    const user = await this.portal.call<{ID: string; NAME?: string; LAST_NAME?: string}>("user.current");
    return this.me = {id: String(user.ID), name: [user.NAME, user.LAST_NAME].filter(Boolean).join(" ") || "Агент"};
  }

  // ---- in ----
  /** Takes one portion of events. give — the bridge; it must have them on disk before the portal is told. */
  async take(open: Open, give: (events: ChannelEvent[]) => Promise<void>): Promise<boolean> {
    const offset = await this.kept.get<number>("offset");
    const got = await this.portal.call<{events: any[]; nextOffset: number; hasMore: boolean}>("im.v2.Event.get", {limit: 100, ...(offset && {offset})});
    const events: ChannelEvent[] = [];
    for (const raw of got.events) { const event = await this.event(raw, open); if (event) events.push(event); }
    if (events.length) await give(events);
    // The next request with this number confirms the portion.
    if (got.nextOffset) await this.kept.set("offset", got.nextOffset);
    return got.hasMore;
  }
  subscribe = () => this.portal.call("im.v2.Event.subscribe", {}, "write");
  /** Stops the collecting; what was collected is deleted by the portal. */
  async unsubscribe() { await this.portal.call("im.v2.Event.unsubscribe", {}, "write"); await this.kept.delete("offset"); }

  async event(raw: any, open: Open): Promise<ChannelEvent | undefined> {
    const data = raw?.data ?? {}, chat = data.chat, message = data.message;
    if (!chat?.id) return undefined;
    const direct = chat.type === "private", id = direct ? String(chat.dialogId) : "chat" + chat.id;
    if (direct ? id !== open.owner : !open.chats.includes(id)) return undefined;
    const place: Place = {chat: id, topic: NO_TOPIC, ...(direct && {direct: true as const})}, title = direct || !chat.name ? {} : {title: String(chat.name).slice(0, 255)};
    const at = Date.parse(message?.date ?? raw.date) || Date.now(), me = (await this.self()).id;
    if (raw.type === "ONIMV2MESSAGEDELETE") return data.messageId ? {type: "delete", place, id: String(data.messageId)} : undefined;
    if (raw.type === "ONIMV2JOINCHAT") return data.user?.id ? {type: "member", place, ...title, id: String(raw.eventId), at, person: person(data.user), joined: true} : undefined;
    if (!message || message.isSystem || !message.authorId || String(message.authorId) === me) return undefined;
    const from = person(data.user?.id ? data.user : {id: message.authorId}), said = fromBb(String(message.text ?? ""));
    if (raw.type === "ONIMV2MESSAGEUPDATE") return {type: "edit", place, id: String(message.id), at, from, text: said.text};
    if (raw.type !== "ONIMV2MESSAGEADD") return undefined;
    const pressed = await this.pressed(id, said.text);
    if (pressed) return {type: "button", place, id: String(message.id), messageId: pressed.message, from, data: pressed.data};
    const replied = message.params?.REPLY_ID && String(message.params.REPLY_ID);
    const original = replied && (data.additionalMessages ?? []).find((m: any) => String(m.id) === replied);
    const files = [message.params?.FILE_ID ?? []].flat().map(String);
    return {type: "message", place, ...title, id: String(message.id), at, from, text: said.text,
      ...(files.length && {attachments: await this.files(id, String(message.id), files)}),
      ...(replied && {replyTo: {id: replied, ...(original?.authorId && {from: String(original.authorId)}), ...(original?.text && {text: fromBb(String(original.text)).text})}}),
      ...(message.forward && {forwardedFrom: String(message.forward.userName ?? "").slice(0, 200)}),
      ...(said.mentions.length && {mentions: said.mentions})};
  }
  /** An event has only the numbers of its files; their names and kinds come with the message itself. */
  private async files(chat: string, message: string, ids: string[]): Promise<Attachment[]> {
    const found = await this.portal.call<{files?: any[]}>("im.dialog.messages.get", {DIALOG_ID: chat, FIRST_ID: Number(message) - 1, LIMIT: 1}).catch(() => undefined);
    return ids.slice(0, 20).map(id => {
      const f = found?.files?.find(x => String(x.id) === id), ext = String(f?.extension ?? "").toLowerCase();
      const kind = f?.isVoiceNote ? "voice" : f?.type === "image" || f?.image ? "image" : f?.type === "video" ? "video" : "file";
      return {kind, ref: `${chat}:${id}`, name: String(f?.name ?? "файл").slice(0, 255), ...(Number.isSafeInteger(f?.size) && {size: f.size}),
        ...(kind === "voice" && {mime: ext === "ogg" ? "audio/ogg" : ext === "webm" ? "audio/webm" : "audio/mpeg"})};
    });
  }

  // ---- buttons: a press is an ordinary message of the one who pressed, tied to the question by the code in it ----
  private async keyboard(buttons: Button[][]) {
    const code = String(randomInt(1000, 1_000_000)), options: Record<string, string> = {};
    const rows = buttons.map(row => row.map(b => { const said = `${b.text} · ${code}`; options[said] = b.data; return {TEXT: b.text, ACTION: "SEND", ACTION_VALUE: said, DISPLAY: "LINE"}; }));
    return {code, options, BUTTONS: rows.flatMap((row, i) => i ? [{TYPE: "NEWLINE"}, ...row] : row)};
  }
  private async pressed(chat: string, said: string) {
    const code = / · (\d{4,6})$/.exec(said)?.[1];
    const known = code && await this.kept.get<Pressable>("buttons:" + code);
    return known && known.chat === chat && known.options[said] !== undefined ? {message: known.message, data: known.options[said]} : undefined;
  }
  async tidy(now = Date.now()) {
    for (const key of await this.kept.list("buttons:")) if (now - ((await this.kept.get<Pressable>(key))?.at ?? 0) > BUTTONS_MS) await this.kept.delete(key);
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
  send: Channel["send"] = o => this.done(async () => {
    const words = o.body ? o.body.html ? toBb(o.body.html) : o.body.text : "", replyTo = o.replyTo && {REPLY_ID: Number(o.replyTo)};
    if (o.file) {
      const content = (await readFile(o.file.path)).toString("base64");
      const sent = await this.portal.call<any>("im.v2.File.upload", {dialogId: o.place.chat, fields: {name: o.file.name, content, ...(words && {message: words})}}, "write");
      return String(sent.messageId ?? "file" + sent.file?.id);
    }
    const keys = o.buttons?.length ? await this.keyboard(o.buttons) : undefined;
    const id = String(await this.portal.call<number>("im.message.add", {DIALOG_ID: o.place.chat, MESSAGE: words, ...replyTo, ...(keys && {KEYBOARD: {BUTTONS: keys.BUTTONS}})}, "write"));
    if (keys) await this.kept.set("buttons:" + keys.code, {chat: o.place.chat, message: id, options: keys.options, at: Date.now()} satisfies Pressable);
    return id;
  });
  edit: Channel["edit"] = o => this.done(async () => {
    const keys = o.buttons?.length ? await this.keyboard(o.buttons) : undefined;
    await this.portal.call("im.message.update", {MESSAGE_ID: Number(o.id), ...(o.body && {MESSAGE: o.body.html ? toBb(o.body.html) : o.body.text}),
      ...(o.buttons && {KEYBOARD: keys ? {BUTTONS: keys.BUTTONS} : "N"})}, "write");
    if (keys) await this.kept.set("buttons:" + keys.code, {chat: o.place.chat, message: o.id, options: keys.options, at: Date.now()} satisfies Pressable);
    return o.id;
  });
  remove: Channel["remove"] = o => this.done(async () => { await this.portal.call("im.message.delete", {MESSAGE_ID: Number(o.id)}, "write"); return o.id; });
  /** The portal's old call has one reaction, «like». Another one is refused, not replaced by it. */
  react: Channel["react"] = async o => o.emoji !== null && !LIKES.has(o.emoji) ? {ok: false, code: "unsupported", reason: "only_like"} :
    this.done(async () => { await this.portal.call("im.message.like", {MESSAGE_ID: Number(o.id), ACTION: o.emoji === null ? "minus" : "plus"}, "write"); return o.id; });
  async working(o: {place: Place}) { await this.portal.call("im.dialog.writing", {DIALOG_ID: o.place.chat}, "write").catch(() => {}); }
  fetch: Channel["fetch"] = async o => {
    const [chat, file] = o.ref.split(":");
    try {
      const {downloadUrl} = await this.portal.call<{downloadUrl: string}>("im.v2.File.download", {dialogId: chat, fileId: Number(file)});
      const bytes = await this.portal.download(downloadUrl, o.maxBytes);
      if (bytes === "too_large") return {refused: "too_large"};
      const path = join(o.dir, basename(o.name).replace(/^\.+/, "") || "file");
      await writeFile(path, bytes, {mode: 0o600});
      return {path, size: bytes.length};
    } catch { return {refused: "missing"}; }
  };
  member: Channel["member"] = async o => {
    if (o.place.direct) return o.place.chat === o.person;
    const users = await this.portal.call<{id: number}[]>("im.dialog.users.list", {DIALOG_ID: o.place.chat});
    return users.some(u => String(u.id) === o.person);
  };
}
/** A guest of another organization is marked at once: he never gets a colleague's rights. */
const person = (u: any): Person => ({id: String(u.id), ...(u.name && {name: String(u.name).slice(0, 200)}), ...(u.bot && {bot: true as const}),
  ...((u.extranet || u.connector || u.type === "extranet" || u.type === "collaber") && {external: true as const})});
