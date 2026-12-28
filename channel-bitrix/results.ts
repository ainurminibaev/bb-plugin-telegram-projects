import type {ChannelEvent, Person, Place} from "../channels/channel";
import {NO_TOPIC} from "../channels/channel";
import {fromBb} from "./bbcode";
import type {Kept} from "./bitrix";
import {type Portal, PortalError} from "./portal";

/** The results may come while the meeting still goes on, and again when it is over: they are given when nothing newer came for so long. */
const QUIET_MS = 15 * 60_000;
/** Who is in the chat was not learnt, or the portal refused: asked again so often and for so long. */
const LATER_MS = 5 * 60_000, UNSURE_MS = 3600_000;
/** Not given in a day — never. */
const OLDEST_MS = 86400_000;
/** One chat may be of a meeting that repeats every day; more than so many a day is a mistake of somebody's. */
const A_DAY = 3;
const LOOK_MS = 10_000, TEXT_MAX = 30_000;

/** Results of a meeting waiting to be given. at — when they came, due — when they are looked at. No words of them. */
type Waiting = {at: number; due: number; call?: string};
type Given = {id: string; at: number};

/** The portal's own program, by its card; never by the words. */
const program = (user: any, author: unknown) => !!user && String(user.id) === String(author) && (user.bot === true || user.type === "bot");
/** Whether the portal's program has written the results of a call here: its mark is among the parameters, which nobody writes by hand. */
export function isResults(message: any, user: any): boolean {
  return !message?.isSystem && !message?.forward && !message?.params?.FORWARD_ID && program(user, message?.authorId ?? message?.author_id) &&
    message.params?.COMPONENT_PARAMS?.SYNC_MESSAGE_TYPE === "SYNC_ANALYSIS" && Array.isArray(message.params.ATTACH);
}
/** The number of the call: a second analysis of the same one takes the place of the first. */
const callOf = (message: any) => /№\s*(\d{1,15})/.exec(fromBb(String(message.text ?? "")).text)?.[1];

/** Words without marks, links and calls to people: names stay as names. */
const words = (text: string) => fromBb(text.replace(/\[USER=\d+[^\]]*\]([\s\S]*?)\[\/USER\]/gi, "$1").replace(/\[URL=[^\]]*\]([\s\S]*?)\[\/URL\]/gi, "$1").replace(/\[URL\][\s\S]*?\[\/URL\]/gi, ""))
  .text.replace(/\bhttps?:\/\/\S+/gi, "").replace(/[ \t]+\n/g, "\n").trim();
/** A line of the portal itself: a button of its own page, or the small print at the end. */
const service = (text: string) => /\[URL=[^\]]*\/bitrix\/services\//i.test(text) || /^\s*\[I\][\s\S]*\[\/I\]\s*$/i.test(text) && /\[URL/i.test(text);

/**
 * The results as plain words. The message is a list of blocks: a person-like block with a name only is the heading of a
 * part, a wholly bold line the heading of a list; what the portal may add later and is not known here is left out.
 */
export function wordsOfResults(message: any): string {
  const out: string[] = [];
  for (const block of [message?.params?.ATTACH ?? []].flat().flatMap((a: any) => Array.isArray(a?.BLOCKS) ? a.BLOCKS : [])) {
    if (typeof block?.MESSAGE === "string") {
      if (service(block.MESSAGE)) continue;
      const said = words(block.MESSAGE);
      if (said) out.push(/^\s*\[B\][^\[]*\[\/B\]\s*$/i.test(block.MESSAGE) ? "\n" + said : said);
    } else if (Array.isArray(block?.USER)) for (const {NAME} of block.USER) { const said = words(String(NAME ?? "")); if (said) out.push("\n## " + said); }
    else if (Array.isArray(block?.GRID)) for (const {NAME, VALUE} of block.GRID) { const said = [NAME, VALUE].map(v => words(String(v ?? ""))).filter(Boolean).join(": "); if (said) out.push(said); }
  }
  return out.join("\n").trim().slice(0, TEXT_MAX);
}

export type ResultsDeps = {me: () => Promise<string>; people: (place: Place) => Promise<{people: Person[]} | {gone: true}>; passing: (error: PortalError) => boolean; log: (line: string) => void; now?: () => number};

/**
 * С173: the results of a meeting the portal's program has written into its chat. They call the agent though nobody has
 * mentioned it, so everything is asked of the portal again right before they are given: that the message is there and is the
 * program's, that the chat is of a meeting, that the agent is invited to it, that nobody in the chat is from outside. Kept
 * are numbers and times only; the words are read at the last moment.
 */
export class Results {
  private rows?: Map<string, Waiting>;
  private turn = 0; private looked = 0;
  constructor(private portal: Portal, private kept: Kept, private d: ResultsDeps) {}
  private now = () => (this.d.now ?? Date.now)();
  async forget() {
    this.turn++; this.rows = undefined; this.looked = 0;
    for (const key of [...await this.kept.list("results:"), ...await this.kept.list("results-given:")]) await this.kept.delete(key);
  }
  /** Switched off: what waits is not given when it is on again. */
  async off() { if (this.rows?.size !== 0) { for (const key of await this.kept.list("results:")) await this.kept.delete(key); this.rows = new Map(); } }
  private load = async () => this.rows ??= new Map(await Promise.all((await this.kept.list("results:")).map(async key => [key, await this.kept.get<Waiting>(key)] as const)).then(rows => rows.filter((r): r is [string, Waiting] => !!r[1])));
  private async put(key: string, w: Waiting) { await this.kept.set(key, w); this.rows!.set(key, w); }
  private async drop(key: string) { this.rows!.delete(key); await this.kept.delete(key); }

  /** Seen in the queue of events. A change of one already known brings nothing new. */
  async seen(chat: string, message: any) {
    const id = String(message.id), key = `results:${chat}:${id}`, call = callOf(message), rows = await this.load(), now = this.now();
    if (rows.has(key) || (await this.kept.get<Given[]>("results-given:" + chat) ?? []).some(g => g.id === id)) return;
    await this.put(key, {at: now, due: now + QUIET_MS, ...(call && {call})});
    for (const [other, w] of [...rows]) if (other !== key && call && w.call === call && other.startsWith(`results:${chat}:`)) await this.drop(other);
  }

  /** One small step of the loop beside the queue. */
  async step(give: (events: ChannelEvent[]) => Promise<void>) {
    const now = this.now(), turn = this.turn;
    if (now - this.looked < LOOK_MS) return;
    this.looked = now;
    for (const [key, w] of [...await this.load()].sort((a, b) => a[1].due - b[1].due)) {
      if (now - w.at > OLDEST_MS) { await this.drop(key); this.d.log("results of a meeting not given: too_old"); continue; }
      if (w.due > now) continue;
      const [, chat, id] = key.split(":");
      const given = (await this.kept.get<Given[]>("results-given:" + chat) ?? []).filter(g => now - g.at < 30 * OLDEST_MS);
      let event: ChannelEvent | string;
      try { event = given.filter(g => now - g.at < OLDEST_MS).length >= A_DAY ? "too_many" : await this.event(chat, id, w.at); }
      catch (error) {
        if (!(error instanceof PortalError)) throw error;
        if (turn !== this.turn) return;
        if (!this.d.passing(error) && now - w.at > QUIET_MS + UNSURE_MS) event = error.code;
        else { await this.put(key, {...w, due: now + LATER_MS}); continue; }
      }
      if (turn !== this.turn) return;
      if (typeof event === "string") { await this.drop(key); this.d.log("results of a meeting not given: " + event); continue; }
      await give([event]);   // the bridge takes one message once: broken after this, it is given again and does no harm
      if (turn !== this.turn) return;
      await this.kept.set("results-given:" + chat, [...given, {id, at: now}].slice(-100));
      await this.drop(key);
    }
  }
  /** The event, or why there is none. */
  private async event(chat: string, id: string, at: number): Promise<ChannelEvent | string> {
    const place: Place = {chat, topic: NO_TOPIC}, got = await this.portal.call<{messages?: any[]; users?: any[]}>("im.dialog.messages.get", {DIALOG_ID: chat, FIRST_ID: Number(id) - 1, LIMIT: 1});
    const m = got.messages?.find(x => String(x.id) === id), by = got.users?.find(u => String(u.id) === String(m?.author_id));
    if (!m || m.params?.IS_DELETED === "Y" || !isResults(m, by)) return "message_changed";
    const text = wordsOfResults(m);
    if (!text) return "nothing_in_them";
    const about = await this.portal.call<any>("im.dialog.get", {DIALOG_ID: chat}), of = String(about?.entity_id ?? "");
    if (about?.entity_type !== "CALENDAR" || !/^[1-9]\d{0,14}$/.test(of)) return "not_a_meeting";
    const meeting = await this.portal.call<any>("calendar.event.getbyid", {id: Number(of)}), me = await this.d.me();
    const mine = Array.isArray(meeting?.ATTENDEE_LIST) && meeting.ATTENDEE_LIST.find((a: any) => String(a?.id) === me);
    if (!mine || !["H", "Y", "Q"].includes(String(mine.status))) return "not_invited";
    const there = await this.d.people(place);
    if ("gone" in there) return "not_in_chat";
    if (there.people.some(p => p.external)) return "outsiders";
    return {type: "results", place, ...(about.name && {title: String(about.name).slice(0, 255)}), about: {type: "CALENDAR", id: of, kind: "встреча"}, id, at, from: {id: String(m.author_id), name: String(by.name || "Портал").slice(0, 200), bot: true}, text};
  }
}
