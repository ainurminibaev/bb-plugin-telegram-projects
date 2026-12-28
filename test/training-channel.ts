// A channel for tests: chats in memory, an adapter behind the same calls a real one answers. Nothing of it is known to the bridge.
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {serveChannel} from "../channels/remote";
import {NO_TOPIC, type Capabilities, type Channel, type ChannelEvent, type Colleague, type Person, type Place, type Receipt, type Said} from "../channels/channel";

export const PLAIN: Capabilities = {buttons: false, edit: true, remove: true, reactions: false, cleanRemove: false,
  numericIds: true, maxTextLength: 2000, maxFileBytes: 1000};
export class TrainingChannel implements Channel {
  sent: {op: string; chat: string; id?: string; text?: string; html?: string; file?: string; replyTo?: string; buttons?: string[]}[] = [];
  files = new Map<string, string>();
  members = new Map<string, string[]>();
  answer: (op: string) => Receipt | Promise<Receipt> | undefined = () => undefined;
  private last = 5000;
  constructor(readonly name = "training", readonly title = "Учебный", readonly capabilities: Capabilities = PLAIN, readonly me: Person = {id: "77", name: "Агент"}) {}
  self = async () => this.me;
  private async done(op: string, place: Place, more: object): Promise<Receipt> {
    const other = await this.answer(op);
    if (other) return other;
    const id = String(++this.last);
    this.sent.push({op, chat: place.chat, id, ...more});
    return {ok: true, id};
  }
  send: Channel["send"] = o => this.done("send", o.place, {text: o.body?.text, ...(o.body?.html && {html: o.body.html}), ...(o.file && {file: o.file.name}), ...(o.replyTo && {replyTo: o.replyTo}),
    ...(o.buttons?.length && {buttons: o.buttons.flat().map(b => b.text)})});
  edit: Channel["edit"] = o => this.done("edit", o.place, {text: o.body?.text, of: o.id});
  remove: Channel["remove"] = o => this.done("remove", o.place, {of: o.id});
  react: Channel["react"] = async () => ({ok: false, code: "unsupported", reason: "no reactions"});
  working = async () => {};
  fetch: Channel["fetch"] = async o => {
    const text = this.files.get(o.ref);
    if (text === undefined) return {refused: "missing"};
    if (text.length > o.maxBytes) return {refused: "too_large"};
    const path = join(o.dir, "file"); writeFileSync(path, text);
    return {path, size: text.length};
  };
  /** Who is in a chat besides the agent; not named — the messenger does not answer. */
  crowd = new Map<string, Person[] | "gone">(); past = new Map<string, Said[]>();
  people: Channel["people"] = async o => { const all = this.crowd.get(o.place.chat); if (!all) throw Error("no answer"); return all === "gone" ? {gone: true} : {people: [this.me, ...all]}; };
  /** The staff of the organization; undefined — it does not answer. Requests that wait are read here by their numbers. */
  colleagues?: Colleague[] = []; kept = new Map<string, ChannelEvent>(); asked: object[] = [];
  staff: Channel["staff"] = async o => { this.asked.push(o); if (!this.colleagues) throw Error("no answer"); return {people: this.colleagues.filter(p => (!o.ids || o.ids.includes(p.id)) && (!o.department || p.departments.some(d => d.id === o.department)))}; };
  message: Channel["message"] = async o => { const event = this.kept.get(o.id); return event?.type === "message" ? {event} : {refused: "missing"}; };
  history: Channel["history"] = async o => ({messages: (this.past.get(o.place.chat) ?? []).filter(m => !o.before || Number(m.id) < Number(o.before)).slice(-o.limit)});
  member: Channel["member"] = async o => (this.members.get(o.place.chat) ?? []).includes(o.person);
  /** What the adapter's plugin registers as `channelCall`. JSON both ways, as between two plugins. */
  serve = async (request: unknown) => JSON.parse(JSON.stringify(await serveChannel(this)(JSON.parse(JSON.stringify(request)))));
  hello() { return {name: this.name, title: this.title, capabilities: this.capabilities}; }
}
let messages = 100;
export const said = (from: string, chat: string, text: string, more: Partial<Extract<ChannelEvent, {type: "message"}>> = {}): ChannelEvent =>
  ({type: "message", place: {chat, topic: NO_TOPIC, ...(from === chat && {direct: true as const})}, id: String(++messages), at: Date.now() + 2000,
    from: {id: from, name: "Человек " + from}, text, ...(from !== chat && {title: "Стройка"}), ...more});
