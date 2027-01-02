import {PROMISE_NOTE_MARKER} from "./promise-labels";
import {joinRepeat} from "./repeat-people";
import {turnAuthorKey} from "./delete-command";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import type { Store } from "./model";
import { messengerName } from "./channels/scope";

export type ReplyRoute = { kind: "bb" } | {
  kind: "telegram"; chatId: number; topicId: number; updateId: number; messageId?: number; forwardedOnly?: true;
};
const ownerResultInstructions = () => "\nIf your final answer includes the completed result of a delegated BB turn, append " +
  "one Markdown comment on its own line for each such result: <!-- bb-telegram-child-result:CHILD_THREAD_ID:CHILD_TURN_ID -->. " +
  "Use the exact turn ID from the child's BB event log. Omit this comment for launch acknowledgements, " +
  "progress updates, or results you did not include. The bridge removes the comment from " + messengerName() + "." +
  "\nEvery message you write goes to " + messengerName() + ": never restate errors or service replies of commands (bb …, bridge calls), " +
  "and do not post notes to yourself as separate messages. If you promised to come back with a result, write the result " +
  "for the same request too, with the same answer label if you answered with one." +
  "\nEarlier " + messengerName() + " messages and files: run `bb telegram-projects search-history [words] [--author A] [--from D] [--to D] [--last N] [--files] [--file CHAT:MESSAGE]` instead of asking to resend; what was said over a period — `search-history --short --chat C --from D`, without words." +
  "\nTo write to a group topic or a person with access: `bb telegram-projects send ([--chat GROUP] [--topic TOPIC] | --person PERSON) --text … [--ask]`; names may be partial, the group may be omitted for a topic. " +
  "`bb telegram-projects send --targets` lists the groups, topics and people you may write to; ask only when a name stays ambiguous. With --ask their answer comes back to the owner. " +
  "Whose request a question to the owner is about is never guessed: name it with `--request <message number in this chat>`, or `--asked-by \"<who>\"` when it did not come from this chat; unsure — neither." +
  "\nForum topics by request (create, rename, close, reopen, delete): `bb telegram-projects topic …`; see its usage.";

export type ChildResult = {threadId: string; turnId: string};

// Service markers of the bridge as an agent may really write them: numbers left empty, extra fields or spaces, in the
// middle of a line, the comment never closed (23.12: «<!-- bb-telegram-child-result:: -->» stayed in the owner's message).
const serviceComment = String.raw`<!--?(?:(?!--?>)[\s\S]){0,200}?\bbb-telegram-(?:(?!--?>)[^\n]|\n(?=[ \t]*[^\n]{0,200}--?>)){0,300}(?:--?>|(?=\n|$))`;
const bareChildResult = String.raw`\bbb-telegram-child-result(?:(?:[ \t]*:[ \t]*[\w-]*){2,}|:[\w-]+)`;
const serviceBracket = String.raw`\[[ \t]*(?:bb-telegram-|\/?[ \t]*telegram-answer\b)[^\]\n]*\]`;
const serviceMarker = new RegExp([serviceComment, serviceBracket, bareChildResult].join("|"), "g");
const markerAlone = new RegExp(`^[ \\t]*\`(?:${[serviceComment, serviceBracket, bareChildResult].join("|")})\`[ \\t]*$`);
const mayHoldMarker = /bb-telegram-|telegram-answer/;

/** The text outside code (fenced blocks and inline code) goes through `outside`; code stays exactly as written. */
function outsideCode(text: string, outside: (part: string) => string) {
  const code = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))|(`+)(?!`)[^\n]*?[^`\n]\2(?!`)/gm;
  let result = "", from = 0;
  for (const m of text.matchAll(code)) {
    result += outside(text.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return result + outside(text.slice(from));
}

/**
 * Which delegated results the text says it includes. `broken` — markers that do not name one exactly: the words left in
 * each (a thread or a turn), maybe none. Markers inside code are examples, not claims.
 */
export function splitChildResultClaims(text: string) {
  const claims: ChildResult[] = [], broken: string[][] = [];
  if (!text.includes("bb-telegram-child-result")) return {body: text.trim(), claims, broken};
  outsideCode(text, part => {
    for (const [marker] of part.matchAll(new RegExp(`${serviceComment}|${bareChildResult}`, "g"))) {
      const at = marker.indexOf("bb-telegram-child-result");
      if (at < 0) continue;
      const fields = marker.slice(at + "bb-telegram-child-result".length).replace(/--?>$/, "").split(":").slice(1).map(f => f.trim());
      if (fields.length === 2 && fields.every(f => /^[\w-]+$/.test(f))) claims.push({threadId: fields[0], turnId: fields[1]});
      else broken.push(fields.filter(f => /^[\w-]+$/.test(f)));
    }
    return part;
  });
  return {body: stripTelegramMarkers(text).trim(), claims, broken};
}

// Telegram accepts both plain text and formatted replies. Keep the exact
// claim parser above separate: display-only variants cannot acknowledge work.
export type BusyAnswer = {label: string; body: string};
const busyBlock = /\[telegram-answer:([a-f0-9]{8}|[a-f0-9-]{36})\][ \t]*(?:\r?\n)?((?:(?!\[\/?telegram-answer[\]:])[\s\S])*?)(?:\r?\n)?[ \t]*\[\/telegram-answer\]/g;
const strayBusyMarker = /\[\/?telegram-answer(?::[a-f0-9-]+)?\]/g;
/** One agent message may hold answers to messages that joined the turn and the turn's own answer, in any order
 * (Claude Code gives all text after the last tool as one message). Every closed block
 * [telegram-answer:L]…[/telegram-answer] is the answer to the message labelled L; the text outside the blocks,
 * without stray markers, is the ordinary answer of the turn. An unclosed or broken block loses nothing: its
 * text stays in `rest` — a lost answer is worse than a double one. */
export function splitBusyAnswers(text: string): {answers: BusyAnswer[]; rest: string} {
  const answers: BusyAnswer[] = [];
  // A message with no marker at all is left exactly as written.
  if (!/\[\/?telegram-answer/.test(text)) return {answers, rest: text};
  const outside = text.replace(busyBlock, (_, label: string, body: string) => {
    if (body.trim()) answers.push({label, body: body.trim()});
    return "\n";
  });
  const rest = outside.replace(strayBusyMarker, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  return {answers, rest};
}
/** The agreed word for «say nothing» with only invisible characters around it (seen 23.12: `NO_REPLY&ZeroWidthSpace;`).
 *  The alternatives must not overlap (`\s` already holds U+FEFF): a character that matches twice doubles the time. */
const silentWord = /^(?:[\s\u200b-\u200d\u2060]|&ZeroWidthSpace;|&#(?:8203|x200[bB]);)*NO_REPLY(?:[\s\u200b-\u200d\u2060]|&ZeroWidthSpace;|&#(?:8203|x200[bB]);)*$/;

/** The text above a last line that holds only the agreed word; undefined — there is no such line. Code and quotes are text. */
function aboveSilentWord(text: string) {
  const lines = text.split("\n");
  let at = lines.length - 1;
  while (at >= 0 && !stripTelegramMarkers(lines[at]).trim()) at--;
  if (at <= 0 || /^(?: {4}|\t)/.test(lines[at]) || !silentWord.test(stripTelegramMarkers(lines[at]))) return undefined;
  let fence = "";
  for (const line of lines.slice(0, at)) {
    const mark = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) fence = !fence ? mark : mark[0] === fence[0] && mark.length >= fence.length ? "" : fence;
  }
  return fence ? undefined : lines.filter((_, i) => i !== at).join("\n").trimEnd();
}
/**
 * A last message that ends with the agreed word on a line of its own. The turn has already written to this very place by
 * command (`sentHere`): the agent says that there is nothing to add, and all of it stays in the thread. It has not: the
 * words above go without that line, a lost answer is worse than an extra one.
 */
export function answerOf(text: string, sentHere: boolean): string {
  let rest = text;
  for (let above = aboveSilentWord(rest); above !== undefined; above = aboveSilentWord(rest)) {
    if (sentHere) return "NO_REPLY";
    rest = above;
  }
  return rest === text || stripTelegramMarkers(rest).trim() ? rest : "NO_REPLY";
}

/** Removes every service marker of the bridge, a broken one too. Ordinary comments and code stay; without markers the text is untouched. */
export function stripTelegramMarkers(text: string) {
  if (silentWord.test(text)) return "NO_REPLY";
  if (!mayHoldMarker.test(text)) return text;
  // A marker put into inline code on a line of its own is still the marker, not an example.
  const lines = text.split("\n");
  let fence = "";
  const kept = lines.filter(line => {
    const mark = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) fence = !fence ? mark : mark[0] === fence[0] && mark.length >= fence.length ? "" : fence;
    return !!fence || !!mark || !markerAlone.test(line.replace(/\r$/, ""));
  }).join("\n");
  return outsideCode(kept, part => {
    const cut = "\u0000";
    const marked = part.replace(serviceMarker, cut);
    if (marked === part) return part;
    return marked
      .replace(/^[ \t]*(?:\u0000[ \t]*)+(?:\r?\n|$(?![\s\S]))/gm, "")   // a line of markers only goes whole
      .replace(/[ \t]*(?:\u0000[ \t]*)+(?=\r?\n|$(?![\s\S]))/g, "")        // at the end of a line
      .replace(/^(?:\u0000[ \t]*)+/gm, "")
      .replace(/([ \t]*)(?:\u0000[ \t]*)+/g, (_, before: string) => before ? " " : "");
  });
}

export function routeMarker(id:string, owner = false) {
    return {type: "text" as const, visibility: "agent-only" as const, mentions: [],
      text: "[bb-telegram-reply-route:" + id + "]\nTransport metadata only; do not quote this marker in the answer." +
        (owner ? ownerResultInstructions() : "")};
}
type TurnRoutes = { requestIds: string[]; ambiguous: boolean; /** Where in the thread's events each was accepted. */ at?: Record<string, number> };
type Ingress = {threadId: string | null; route: ReplyRoute; requestId?: string; delegatedBy?: string; reportKey?: string; joins?: string; by?: number; aside?: true; again?: string; about?: true};
const personIn = ({route, delegatedBy, reportKey}: Ingress) =>
  route.kind === "telegram" && route.updateId > 0 && route.messageId && !delegatedBy && !reportKey ? route : undefined;
type FinalClaim = { route: ReplyRoute; outboxKey: string; writtenAt?: number; native?: boolean };
type Outcome = {status: string; route?: ReplyRoute; consumedBy: string | null; completedAt?: number; parent?: string};
type Report = ChildResult & {
  parent: string; status: string; route: Extract<ReplyRoute, {kind:"telegram"}>; mixed?: boolean;
};
type Disposition = "wait" | "delivered" | undefined;

// This ledger requires a proven native request ID. It never guesses from the
// most recent message, text equality, a binding, or the currently active UI.
type ChildEnd = {threadId: string; status: string; turnId?: string | null};
export type ChildNotice = {initiator?: string; systemMessageKind?: string;
  systemMessageSubject?: {kind: string; threadId?: string; outcomes?: readonly ChildEnd[]} | null};
/** What BB tells of the thread's own subthreads in this request; undefined — it tells of something else. */
export function childEnds(data: ChildNotice): readonly ChildEnd[] | undefined {
  const subject = data.systemMessageSubject;
  if (data.initiator !== "system" || !data.systemMessageKind?.startsWith("child-") ||
      (subject?.kind !== "thread" && subject?.kind !== "thread-batch")) return undefined;
  return subject.outcomes ?? (subject.kind === "thread" ? [{threadId: subject.threadId!,
    status: data.systemMessageKind === "child-completed" ? "completed" : data.systemMessageKind === "child-failed" ? "failed" : "interrupted"}] : []);
}
/**
 * The owner's tasks whose subthreads a word of BB tells of, found once (ended-task.ts): only where the words go, the rights of the turn stay.
 * No `routes` — looked for and not certain. `since` — what the agent sends here by command from then on is part of this work.
 * `note` — not BB's word but the bridge's: it asks about a last message that did not go.
 */
export type Ended = {routes: TelegramRoute[]; ends: ChildResult[]; since: number; note?: true};
type TelegramRoute = Extract<ReplyRoute, {kind: "telegram"}>;
type Word = {route: ReplyRoute; child?: ChildResult; ended?: Ended};
/** One address for several tasks of one chat: of different messages the answer goes under none. */
const together = (routes: readonly TelegramRoute[]): TelegramRoute => {
  const last = routes.at(-1)!;
  return routes.every(one => one.messageId === last.messageId) ? last : {...last, messageId: undefined};
};
/** BB does not say which run it tells of: whose task it was cannot be told. */
const runUnknown = (ends: readonly ChildEnd[]) => !ends.length || ends.some(end => !end.turnId);
/** BB's word about a subthread that gives a turn no address, of whatever kind; asked by the delivery and by the note to the agent. */
export const childNoticeUnplaced = (data: ChildNotice) =>
  data.initiator === "system" && !!data.systemMessageKind?.startsWith("child-") && runUnknown(childEnds(data) ?? []);

export class ReplyRoutes {
  constructor(private readonly store: Store) {}
  sameTask(a: ReplyRoute | undefined, b: ReplyRoute | undefined) {
    return a?.kind === "telegram" && b?.kind === "telegram" &&
      a.chatId === b.chatId && a.topicId === b.topicId && a.updateId === b.updateId;
  }
  private cancellationKey(route: Extract<ReplyRoute, {kind:"telegram"}>) {
    return "reply:cancelled:" + JSON.stringify([route.chatId, route.topicId, route.updateId]);
  }
  cancel(route: Extract<ReplyRoute, {kind:"telegram"}>) {
    this.store.put(this.cancellationKey(route), true);
  }
  cancelled(route?: ReplyRoute) {
    return route?.kind === "telegram" && this.store.get<boolean>(this.cancellationKey(route)) === true;
  }
  private requestKey(threadId: string, requestId: string) {
    return "reply:request:" + JSON.stringify([threadId, requestId]);
  }
  private turnKey(threadId: string, turnId: string) {
    return "reply:turn:" + JSON.stringify([threadId, turnId]);
  }
  ingress(threadId: string | null, route: Extract<ReplyRoute, {kind: "telegram"}>, delegatedBy?: string, reportKey?: string, originalDigest?:string, id = randomUUID()) {
    this.store.put("reply:ingress:" + id, {threadId, route, delegatedBy, reportKey,...(originalDigest && {originalDigest})});
    return routeMarker(id, !delegatedBy && !reportKey);
  }
  /**
   * `joins` — the turn this message is meant to join; `by` — who wrote it; `aside` — it was not said to the agent;
   * `about` — the bridge's own words about a message given before: only its address is borrowed;
   * `again` — the first request of a turn that is over: this one asks about it, and speaks for everyone whose words were there.
   */
  markIngress(marker: {text: string}, more: {joins?: string; by?: number; aside?: true; again?: string; about?: true}) {
    const key = "reply:ingress:" + this.markerId([{type: "text", visibility: "agent-only", ...marker}]);
    this.store.put(key, {...this.store.get<object>(key)!, ...more});
  }
  private markerId(input: readonly {type: string; text?: string; visibility?: string}[]) {
    const ids = input.flatMap(block => {
      if (block.type !== "text" || block.visibility !== "agent-only") return [];
      const id = /^\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(block.text ?? "")?.[1];
      return id && (block.text === routeMarker(id).text || block.text === routeMarker(id, true).text) ? [id] : [];
    });
    return ids.length === 1 ? ids[0] : undefined;
  }
  /** The turn this message was given to join; undefined — none, or it is not the bridge's message. */
  joins(threadId: string, input: readonly {type: string; text?: string; visibility?: string}[]) {
    const token = this.markerId(input);
    const ingress = token ? this.store.get<{threadId: string; route: ReplyRoute; joins?: string}>("reply:ingress:" + token) : undefined;
    return ingress?.threadId === threadId && !this.cancelled(ingress.route) ? ingress.joins : undefined;
  }
  /** Where the message of a person that made this request came from; undefined — no person's message made it. */
  personRoute(threadId: string, data: {requestId: string; input?: readonly {type: string; text?: string; visibility?: string}[]}) {
    const token = this.markerId(data.input ?? []);
    const ingress = token ? this.store.get<Ingress>("reply:ingress:" + token) : undefined;
    if (ingress) return ingress.threadId === threadId ? personIn(ingress) : undefined;
    const kept = this.store.get<{person?: true}>(this.givenKey(threadId, data.requestId))?.person && this.routeOf(threadId, data.requestId);
    return kept && kept.kind === "telegram" ? kept : undefined;
  }
  /** The person's message whose words this very request carries; undefined also for the bridge's question or note about a message given before. */
  carriedRoute(threadId: string, data: Parameters<ReplyRoutes["personRoute"]>[1]) {
    const token = this.markerId(data.input ?? []);
    const row = (token && this.store.get<Ingress>("reply:ingress:" + token)) || this.store.get<{again?: string; about?: true}>(this.givenKey(threadId, data.requestId));
    return row?.again || row?.about ? undefined : this.personRoute(threadId, data);
  }
  /** The request this one goes on with: BB's own repeat, or the bridge's question about a turn that is over. */
  goesOnWith(threadId: string, data: {requestId: string; retryOfRequestId?: string | null; input?: readonly {type: string; text?: string; visibility?: string}[]}): string | undefined {
    if (data.retryOfRequestId) return data.retryOfRequestId;
    const token = this.markerId(data.input ?? []), ingress = token ? this.store.get<Ingress>("reply:ingress:" + token) : undefined;
    return (ingress?.threadId === threadId ? ingress.again : undefined) ?? this.store.get<{again?: string}>(this.givenKey(threadId, data.requestId))?.again;
  }
  private givenKey(threadId: string, requestId: string) { return "reply:given:" + JSON.stringify([threadId, requestId]); }
  delegatedIngress(parentThreadId: string, token: string, childThreadId: string | null) {
    if (!/^[a-f0-9-]{36}$/.test(token)) throw Error("invalid_parent_route_token");
    const parent = this.store.get<{threadId: string; route: ReplyRoute; requestId?: string}>("reply:ingress:" + token);
    if (!parent || parent.threadId !== parentThreadId || !parent.requestId || parent.route.kind !== "telegram")
      throw Error("unproven_parent_request");
    const accepted = this.store.get<ReplyRoute>(this.requestKey(parentThreadId, parent.requestId));
    if (this.cancelled(parent.route) || !this.sameTask(accepted, parent.route)) throw Error("parent_route_conflict");
    return this.ingress(childThreadId, parent.route, parentThreadId);
  }
  assertCurrentDelegation(parentThreadId: string, token: string, currentRequestId: string) {
    const parent = this.store.get<{threadId: string; route: ReplyRoute}>("reply:ingress:" + token);
    const current = this.store.get<ReplyRoute>(this.requestKey(parentThreadId,currentRequestId));
    if (!parent || parent.threadId !== parentThreadId || !this.sameTask(parent.route,current))
      // Said so the agent acts, not narrates: the code stays first (callers and tests match it).
      throw Error("route_token_does_not_match_current_request: маркер маршрута от прежнего сообщения — возьми маркер "+
        "[bb-telegram-reply-route:…] из последнего сообщения этого разговора и повтори вызов. Это служебное: человеку не пиши.");
  }
  /** A Codex question of this turn went to the owner; its answer arrives as the next turn. */
  questionAsked(threadId: string, turnId: string) {
    this.store.put(this.questionKey(threadId), {turnId});
  }
  questionAnswered(threadId: string, turnId: string) {
    const asked = this.store.get<{turnId: string}>(this.questionKey(threadId));
    if (asked?.turnId === turnId) this.store.put(this.questionKey(threadId), {turnId, answered: true});
  }
  private questionKey(threadId: string) { return "reply:question-turn:" + threadId; }
  complete(threadId: string, turnId: string, status: string, completedAt?: number) {
    const route = this.destination(threadId, turnId);
    // A turn that ends waiting for the owner's answer is not the result: the turn after the answer is.
    const waiting = this.store.get<{turnId: string}>(this.questionKey(threadId))?.turnId === turnId;
    // Retain BB outcomes too: an ambiguous reused worker must never inherit
    // an older Telegram task just because only that task has a destination.
    const key = "reply:outcome:" + JSON.stringify([threadId, turnId]);
    if (this.store.get(key)) return;
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    const owners = turn ? this.owningRequests(threadId, turn) : [];
    const parents = owners.map(id => this.parentOf(threadId, id));
    const delegatedBy = parents[0] && parents.every(id => id === parents[0]) ? parents[0] : undefined;
    // A delegated turn that mixed separate submissions has no single exact
    // destination. It is still reported to its coordinator, explicitly marked,
    // so the coordinator answers the owner instead of the result being lost.
    const first = turn?.requestIds.length ? this.store.get<ReplyRoute>(this.requestKey(threadId, turn.requestIds[0])) : undefined;
    const mixedParent = turn?.ambiguous ? this.parentOf(threadId, turn.requestIds[0]) : undefined;
    const mixed = !route && mixedParent && first?.kind === "telegram" && !this.cancelled(first) &&
      owners.every(id => {
        const r = this.store.get<ReplyRoute>(this.requestKey(threadId, id));
        return r?.kind !== "telegram" || (r.chatId === first.chatId && r.topicId === first.topicId);
      }) ? first : undefined;
    this.store.atomic(() => {
      this.store.put(key, {threadId, turnId, status, route, consumedBy: null, completedAt, parent: delegatedBy ?? mixedParent});
      if (waiting) return;
      if (route?.kind === "telegram" && delegatedBy)
        this.store.put("reply:pending-child:" + JSON.stringify([delegatedBy,threadId,turnId]),
          {parent:delegatedBy, threadId, turnId, status, route});
      else if (mixed && mixedParent)
        this.store.put("reply:pending-child:" + JSON.stringify([mixedParent,threadId,turnId]),
          {parent:mixedParent, threadId, turnId, status, route:mixed, mixed:true});
    });
  }
  private claimPrefix(parent: string, child: ChildResult) {
    return "reply:final-claim:" + JSON.stringify([parent, child.threadId, child.turnId]).slice(0, -1) + ",";
  }
  claimFinal(parent: string, turnId: string, claims: readonly ChildResult[], final: FinalClaim) {
    for (const child of claims)
      this.store.put(this.claimPrefix(parent, child) + JSON.stringify(turnId) + "]", final);
  }
  /** A final that names its results by broken markers: which results it meant is worked out in `disposition`. */
  claimBroken(parent: string, turnId: string, broken: readonly string[][], final: FinalClaim) {
    if (broken.length) this.store.put("reply:broken-claim:" + JSON.stringify([parent, turnId]), {...final, broken});
  }
  /**
   * Finals whose broken marker can only mean this result: half a marker names its thread or turn; markers with nothing
   * left cover the waiting results when there are at least as many. Otherwise it is unclear which one was given, and the
   * agent is asked: a result told twice is better than a lost one.
   */
  private brokenClaims(report: Report): FinalClaim[] {
    const doneBefore = (r: ChildResult, at: number) => {
      const o = this.store.get<Outcome>("reply:outcome:" + JSON.stringify([r.threadId, r.turnId]));
      return o?.status === "completed" && o.completedAt !== undefined && o.completedAt <= at;
    };
    const parentPrefix = JSON.stringify([report.parent]).slice(0, -1) + ",";
    return this.store.list<FinalClaim & {broken: string[][]}>("reply:broken-claim:" + parentPrefix).map(r => r.value).filter(final => {
      if (final.writtenAt === undefined || !doneBefore(report, final.writtenAt)) return false;
      const names = (r: ChildResult) => final.broken.some(b => b.includes(r.threadId) || b.includes(r.turnId));
      if (names(report)) return true;
      const waiting = [...this.store.list<Report>("reply:pending-child:" + parentPrefix),
        ...this.store.list<Report & {state: string}>("reply:child-report:" + parentPrefix).filter(r => r.value.state === "reserved")]
        .map(r => r.value).filter(r => this.sameTask(r.route, report.route) && doneBefore(r, final.writtenAt!) && !names(r) &&
          !this.store.list<FinalClaim>(this.claimPrefix(r.parent, r)).some(({value}) => value.outboxKey === final.outboxKey));
      return final.broken.filter(b => !b.length).length >= waiting.length;
    });
  }
  finalDelivered(outboxKey: string) {
    this.store.put("reply:final-delivered:" + outboxKey, true);
  }
  private disposition(report: Report, activeRoute?: ReplyRoute): Disposition {
    if (report.mixed) return;
    const outcome = this.store.get<Outcome>("reply:outcome:" + JSON.stringify([report.threadId, report.turnId]));
    let waiting = this.sameTask(activeRoute, report.route);
    for (const value of [...this.store.list<FinalClaim>(this.claimPrefix(report.parent, report)).map(r => r.value), ...this.brokenClaims(report)]) {
      if (!this.sameTask(value.route, report.route)) continue;
      if (!value.native && (outcome?.status !== "completed" || outcome.completedAt === undefined ||
          value.writtenAt === undefined || value.writtenAt < outcome.completedAt)) continue;
      if (this.store.get("reply:final-delivered:" + value.outboxKey)) return "delivered";
      const outbox = this.store.get<{sentId?: number}>(value.outboxKey);
      if (outbox && !outbox.sentId) waiting = true;
    }
    return waiting ? "wait" : undefined;
  }
  reserveChildReports(parent: string, chatId: number, topicId: number, activeRoute?: ReplyRoute) {
    const parentPrefix = JSON.stringify([parent]).slice(0,-1) + ",";
    for (const {key,value} of this.store.list<Report>("reply:pending-child:" + parentPrefix)) {
      if (value.route.chatId !== chatId || value.route.topicId !== topicId) continue;
      const outcomeKey = "reply:outcome:" + JSON.stringify([value.threadId,value.turnId]);
      const row = this.store.get<Outcome>(outcomeKey);
      if (this.cancelled(value.route)) {
        this.store.del(key);
        continue;
      }
      if (!row || row.consumedBy !== null) continue;
      const disposition = this.disposition(value, activeRoute);
      if (disposition === "wait") continue;
      if (disposition === "delivered") {
        this.store.atomic(() => {
          this.store.put(outcomeKey, {...row, consumedBy: "parent-final"});
          this.store.del(key);
        });
        continue;
      }
      this.store.atomic(() => {
        const reportKey = "reply:child-report:" + JSON.stringify([parent,value.threadId,value.turnId]);
        const marker = this.ingress(parent,value.route,undefined,reportKey);
        this.store.put(outcomeKey,{...row,consumedBy:reportKey});
        this.store.put(reportKey,{...value,marker,state:"reserved"});
        this.store.del(key);
      });
    }
    return this.store.list<Report & {marker:ReturnType<ReplyRoutes["ingress"]>;state:string; startedAt?:number}>("reply:child-report:" + parentPrefix)
      .filter(({value}) => !this.cancelled(value.route) && value.route.chatId === chatId && value.route.topicId === topicId &&
        (value.state === "reserved" || (["submitting","submitted","uncertain"].includes(value.state) &&
          value.startedAt !== undefined && Date.now() - value.startedAt > 60_000)))
      .filter(({key,value}) => {
        if (value.state !== "reserved") return true;
        const disposition = this.disposition(value, activeRoute);
        if (disposition === "delivered") this.store.del(key);
        return disposition === undefined;
      });
  }
  retryBelongsToTurn(threadId: string, turnId: string, originalRequestId: string) {
    if (this.requestIds(threadId, turnId).includes(originalRequestId)) return true;
    return this.sameTask(this.destination(threadId, turnId),
      this.store.get<ReplyRoute>(this.requestKey(threadId, originalRequestId)));
  }
  inheritOutcomes(threadId: string, requestId: string, outcomes: readonly ChildEnd[]) {
    if (new Set(outcomes.map(o => o.threadId)).size !== outcomes.length) return false;
    // Stock BB can omit the run ID even for a delayed or pre-turn notice.
    // A single unconsumed ledger row does not identify that notice.
    if (runUnknown(outcomes)) return false;
    const consumer = threadId + ":" + requestId;
    const rows: {key: string; value: Outcome}[] = [];
    for (const outcome of outcomes) {
      const key = "reply:outcome:" + JSON.stringify([outcome.threadId, outcome.turnId]);
      const value = this.store.get<Outcome>(key);
      if (!value || value.status !== outcome.status ||
          (value.consumedBy !== null && value.consumedBy !== consumer)) return false;
      rows.push({key, value});
    }
    const route = rows[0].value.route;
    if (!route || rows.some(row => route.kind === "bb" ? row.value.route?.kind !== "bb" : !this.sameTask(route, row.value.route))) return false;
    const children = outcomes.map(o => ({threadId: o.threadId, turnId: o.turnId!}));
    const pendingKeys = children.map(child => "reply:pending-child:" +
      JSON.stringify([threadId, child.threadId, child.turnId]));
    const reports = pendingKeys.map(key => this.store.get<Report>(key));
    const delegated = route.kind === "telegram" && (reports.some(Boolean) || rows.some(row => row.value.parent));
    const nativeOwnerKeys = rows.map(row => "reply:native-owner:" + row.key);
    if (delegated && children.some((_, i) => {
      const report = reports[i];
      const owner = this.store.get<string>(nativeOwnerKeys[i]);
      return !report || rows[i].value.consumedBy !== null || (owner && owner !== consumer) ||
        this.disposition(report) !== undefined;
    })) return false;
    this.store.atomic(() => {
      this.record(threadId, requestId, route);
      // Keep a Telegram outcome pending until this notification's final reaches
      // Telegram. A notification steered into the owner's turn is not consent
      // to cover that outcome in the owner's answer.
      if (delegated) {
        for (const key of nativeOwnerKeys) this.store.put(key, consumer);
        this.store.put(this.nativeOutcomesKey(threadId, requestId), children);
        return;
      }
      for (const [i,row] of rows.entries()) {
        this.store.put(row.key, {...row.value, consumedBy: consumer});
        this.store.del("reply:pending-child:" + JSON.stringify([threadId,outcomes[i].threadId,outcomes[i].turnId]));
      }
    });
    return true;
  }
  private nativeOutcomesKey(threadId: string, requestId: string) {
    return "reply:native-outcomes:" + JSON.stringify([threadId, requestId]);
  }
  nativeOutcomes(threadId: string, turnId: string) {
    const requestId = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId))?.requestIds[0];
    return requestId ? this.store.get<ChildResult[]>(this.nativeOutcomesKey(threadId, requestId)) ?? [] : [];
  }
  /** The same for every notice taken into the turn before its last message was written. */
  outcomesBefore(threadId: string, turnId: string, seq: number) {
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    return (turn?.requestIds ?? []).filter(id => (turn!.at?.[id] ?? Infinity) < seq)
      .flatMap(id => this.store.get<ChildResult[]>(this.nativeOutcomesKey(threadId, id)) ?? []);
  }
  bindIngress(marker: {text: string}, threadId: string) {
    const id = /^\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(marker.text)?.[1];
    if (!id) throw Error("invalid_ingress_marker");
    const key = "reply:ingress:" + id;
    const row = this.store.get<{threadId: string | null; route: ReplyRoute}>(key);
    if (!row || (row.threadId !== null && row.threadId !== threadId)) throw Error("ingress_thread_conflict");
    this.store.put(key, {...row, threadId});
  }
  requested(threadId: string, data: {
    requestId: string; originPluginId?: string; retryOfRequestId?: string;
    initiator?: string; systemMessageKind?: string; senderThreadId?: string | null;
    input?: readonly {type: string; text?: string; visibility?: string}[];
  }) {
    if (data.retryOfRequestId) {
      this.store.put(this.repeatKey(threadId, data.requestId), data.retryOfRequestId);
      return this.retry(threadId, data.requestId, data.retryOfRequestId);
    }
    // Codex delivers the owner's answer to its question as a new turn: that turn continues the asking task.
    const asked = this.store.get<{turnId: string; answered?: true}>(this.questionKey(threadId));
    if (asked?.answered && data.originPluginId === "provider-codex" && data.initiator === "user") {
      this.store.del(this.questionKey(threadId));
      const first = this.store.get<TurnRoutes>(this.turnKey(threadId, asked.turnId))?.requestIds[0];
      if (first && this.retry(threadId, data.requestId, first)) return true;
    }
    if (data.originPluginId !== "telegram-projects") {
      this.record(threadId, data.requestId, {kind: "bb"});
      if (data.initiator === "system" && data.systemMessageKind?.startsWith("child-"))
        this.unroutedNotice(threadId, data.requestId, data.systemMessageKind);
      else if (data.initiator === "agent" && data.senderThreadId)
        this.store.put(this.auxiliaryKey(threadId, data.requestId), {kind: "agent", senderThreadId: data.senderThreadId});
      // С48: a person typing in BB into a thread busy with a Telegram task adds to it; the task keeps its destination.
      else if (data.initiator === "user" && !data.senderThreadId && !data.originPluginId)
        this.store.put(this.auxiliaryKey(threadId, data.requestId), {kind: "bb-user"});
      return true;
    }
    const token = this.markerId(data.input ?? []);
    if (!token) {
      // The bridge's own note about promised answers joins a running turn; it is nobody's task and must not take the
      // turn's answer away from the person who asked.
      if (data.input?.some(part => part.type === "text" && part.text?.startsWith(PROMISE_NOTE_MARKER)))
        this.unroutedNotice(threadId, data.requestId);
      return false;
    }
    const ingress = this.store.get<Ingress>("reply:ingress:" + token);
    if (!ingress || ingress.threadId !== threadId ||
        (ingress.requestId && ingress.requestId !== data.requestId)) return false;
    this.record(threadId, data.requestId, ingress.route);
    this.store.put("reply:ingress:" + token, {...ingress, requestId: data.requestId});
    this.store.put(this.givenKey(threadId, data.requestId), {...(personIn(ingress) && {person: true}), ...(ingress.joins && {joins: ingress.joins}), ...(ingress.by && {by: ingress.by}), ...(ingress.aside && {aside: true}), ...(ingress.again && {again: ingress.again}), ...(ingress.about && {about: true}), ...(ingress.reportKey && {report: ingress.reportKey})});
    // A persisted native request proves BB accepted the submission even if the
    // original SDK response was lost. Replaying this event is idempotent.
    if (ingress.reportKey) this.store.del(ingress.reportKey);
    const parent = ingress.delegatedBy;
    if (parent) this.store.put("reply:request-parent:" + this.requestKey(threadId,data.requestId),parent);
    return true;
  }
  record(threadId: string, requestId: string, route: ReplyRoute) {
    const key = this.requestKey(threadId, requestId);
    const previous = this.store.get<ReplyRoute>(key);
    if (previous && JSON.stringify(previous) !== JSON.stringify(route))
      throw Error("reply_route_conflict");
    this.store.put(key, route);
  }
  private repeatKey(threadId: string, requestId: string) {
    return "reply:repeat-of:" + JSON.stringify([threadId, requestId]);
  }
  /** The first request of the chain BB repeats with this one; undefined — it repeats nothing. */
  repeatOf(threadId: string, requestId: string) { return this.store.get<string>(this.repeatKey(threadId, requestId)); }
  private joinedKey(threadId: string, requestId: string) {
    return "reply:joined-to:" + JSON.stringify([threadId, requestId]);
  }
  private takenKey(threadId: string, requestId: string) {
    return "reply:taken-into:" + JSON.stringify([threadId, requestId]);
  }
  /** This request joined the turn that one began. */
  joined(threadId: string, requestId: string, start: string) { this.store.put(this.joinedKey(threadId, requestId), start); }
  /** The request that began the turn this one joined; itself when it began its own. */
  startOf(threadId: string, requestId: string) { return this.store.get<string>(this.joinedKey(threadId, requestId)) ?? requestId; }
  /** The request that began the work this one belongs to, through every turn that broke and was repeated. */
  private workOf(threadId: string, requestId: string) {
    let id = this.startOf(threadId, requestId);
    for (let i = 0, of; i < 50 && (of = this.repeatOf(threadId, id)); i++) id = this.startOf(threadId, of);
    return id;
  }
  private carriedKey(threadId: string, requestId: string) {
    return "reply:carried-by:" + JSON.stringify([threadId, requestId]);
  }
  /** This message had joined a turn that failed: the turns that repeat it carry the message, its answer label too. */
  carry(threadId: string, requestId: string, original: string) { this.store.put(this.carriedKey(threadId, requestId), original); }
  /** The request BB made of this submission; undefined — BB has not begun it. */
  requestOf(token: string) { return this.store.get<{requestId?: string}>("reply:ingress:" + token)?.requestId; }
  retry(threadId: string, requestId: string, originalRequestId: string) {
    // BB names the last request asked of the thread, also one that only joined the broken turn: the repeat goes on with
    // that turn, and its answer goes where the turn's own would have gone.
    const start = this.startOf(threadId, originalRequestId), from = this.routeOf(threadId, start) ? start : originalRequestId;
    const original = this.store.get<ReplyRoute>(this.requestKey(threadId, from));
    if (!original) return false;
    this.record(threadId, requestId, original);
    const parent = this.store.get<string>("reply:request-parent:" + this.requestKey(threadId,from));
    if (parent) this.store.put("reply:request-parent:" + this.requestKey(threadId,requestId),parent);
    return true;
  }
  markForwardedTurn(threadId:string,turnId:string) {
    this.store.put("reply:turn-forwarded:"+JSON.stringify([threadId,turnId]),true);
  }
  hasForwardedInput(threadId:string,turnId:string|undefined) {
    if (!turnId) return false;
    const route=this.destination(threadId,turnId);
    return (route?.kind==="telegram" && route.forwardedOnly===true) ||
      this.store.get<boolean>("reply:turn-forwarded:"+JSON.stringify([threadId,turnId]))===true;
  }
  accept(threadId: string, turnId: string, requestId: string, seq?: number) {
    const key = this.turnKey(threadId, turnId);
    const turn = this.store.get<TurnRoutes>(key) ?? {requestIds: [], ambiguous: false};
    if (!turn.requestIds.includes(requestId)) turn.requestIds.push(requestId);
    if (seq !== undefined) turn.at = {...turn.at, [requestId]: seq};
    // In the very turn it was given to: a message that found the turn over begins its own.
    if (this.store.get<{joins?: string}>(this.givenKey(threadId, requestId))?.joins === turnId)
      this.store.put(this.auxiliaryKey(threadId, requestId), {kind: "joined"});
    if (turn.requestIds[0] !== requestId) this.joined(threadId, requestId, turn.requestIds[0]);
    const accepted=this.routeOf(threadId,requestId);
    if (accepted?.kind==="telegram" && accepted.forwardedOnly) this.markForwardedTurn(threadId,turnId);
    // Before the turn is known by its request: whoever finds the turn finds everyone in it.
    const original=this.store.get<string>(this.repeatKey(threadId,requestId));
    // The repeat carries the whole broken turn, and with it the mark of forwarded words, whichever request BB named: its
    // address is the first one's, and a notice that joined last has none.
    const broken=original ? this.store.get<string>(this.takenKey(threadId,original)) : undefined;
    if (broken && this.hasForwardedInput(threadId,broken)) this.markForwardedTurn(threadId,turnId);
    // The only request of a turn that repeats nothing says it with its own address.
    if (original || turn.requestIds[0] !== requestId) for (const id of [turn.requestIds[0],requestId]) this.store.put(this.takenKey(threadId,id),turnId);
    const again=original ?? this.store.get<{again?: string}>(this.givenKey(threadId,requestId))?.again;
    if (again && joinRepeat(this.store,threadId,turnId,again,accepted?.kind==="telegram" && "updateId" in accepted ?
      this.store.get<number>(turnAuthorKey(threadId,Number(accepted.updateId))) : undefined)?.forwarded) this.markForwardedTurn(threadId,turnId);
    const owners = this.owningRequests(threadId, turn);
    const routes = owners.map(id => this.store.get<ReplyRoute>(this.requestKey(threadId, id)));
    // Child notifications can continue the exact same task. Different updates
    // in the same topic are still different tasks and cannot be merged safely.
    const first = routes[0];
    turn.ambiguous ||= routes.some(r => !r || !first ||
      (first.kind === "bb" ? r.kind !== "bb" : !this.sameTask(first, r)));
    this.store.put(key, turn);
  }
  /** A notice about the thread's own child that carries no Telegram task. */
  unroutedNotice(threadId: string, requestId: string, about?: string) {
    this.store.put(this.auxiliaryKey(threadId, requestId), {kind: "child-notice", ...(about && {about})});
  }
  /** The kind of BB's word about a subthread that began the work this request goes on with and gave it no address. */
  begunByNotice(threadId: string, requestId: string) {
    return this.store.get<{about?: string}>(this.auxiliaryKey(threadId, this.workOf(threadId, requestId)))?.about;
  }
  private auxiliaryKey(threadId: string, requestId: string) {
    return "reply:auxiliary:" + JSON.stringify([threadId, requestId]);
  }
  /** The subthread's turn whose result the bridge asked for with this request, or with the one it repeats. */
  reportAsked(threadId: string, requestId: string | undefined): ChildResult | undefined {
    const key = requestId && this.store.get<{report?: string}>(this.givenKey(threadId, this.workOf(threadId, requestId)))?.report;
    if (!key) return undefined;
    const [, child, turnId] = JSON.parse(key.slice("reply:child-report:".length)) as string[];
    return {threadId: child, turnId};
  }
  private wordKey(parent: string, child: ChildResult) { return "reply:child-answered:" + JSON.stringify([parent, child.threadId, child.turnId]); }
  /** An answer to what the subthread wrote in this turn of its own goes to the chat as this outbox row. */
  wordAnswered(parent: string, child: ChildResult, answer: {outboxKey: string; words: string}) {
    const key = this.wordKey(parent, child);
    this.store.put(key, [...(this.store.get<(typeof answer)[]>(key) ?? []).filter(one => one.outboxKey !== answer.outboxKey), answer].slice(-5));
  }
  sameAsWord(parent: string, child: ChildResult, words: string) {
    return (this.store.get<{outboxKey: string; words: string}[]>(this.wordKey(parent, child)) ?? [])
      .some(one => one.words === words && (this.store.get<{sentId?: number}>(one.outboxKey)?.sentId ?? 0) > 0);
  }
  /** The thread that handed this task over through the bridge: the bridge itself asks it for the result (reserveChildReports). */
  handedOverBy(threadId: string, data: {requestId: string; input?: readonly {type: string; text?: string; visibility?: string}[]}) {
    const token = this.markerId(data.input ?? []), ingress = token ? this.store.get<Ingress>("reply:ingress:" + token) : undefined;
    return (ingress?.threadId === threadId ? ingress.delegatedBy : undefined) ?? this.parentOf(threadId, data.requestId);
  }
  private parentOf(threadId: string, requestId: string) {
    return this.store.get<string>("reply:request-parent:" + this.requestKey(threadId, requestId));
  }
  // Requests that decide a turn's destination. A notice about the worker's own
  // children, or a BB message from the coordinator that delegated this turn,
  // steered into an already started turn continues that same task. It must not
  // make the turn ambiguous: its first request still identifies the destination.
  private owningRequests(threadId: string, turn: TurnRoutes) {
    const delegatedBy = turn.requestIds.length ? this.parentOf(threadId, turn.requestIds[0]) : undefined;
    // С142: a subthread's word began the turn, and BB tells in it of the end of the same task: one answer for both.
    const word = this.spokenBy(threadId, turn.requestIds[0]);
    return turn.requestIds.filter((id, i) => {
      if (i === 0) return true;
      if (word && this.sameTask(word.route, this.routeOf(threadId, id))) return false;
      const aux = this.store.get<{kind: string; senderThreadId?: string}>(this.auxiliaryKey(threadId, id));
      // "busy-reply" — how a message that joined was kept before the one common way (turn-entry.ts).
      if (aux?.kind === "joined" || aux?.kind === "busy-reply") {
        const primary = this.routeOf(threadId, turn.requestIds[0]);
        const incoming = this.routeOf(threadId, id);
        // The turn keeps the place it was begun from, and with it its rights.
        if (primary?.kind === "bb" || (primary?.kind === "telegram" && incoming?.kind === "telegram" &&
            primary.chatId === incoming.chatId && primary.topicId === incoming.topicId)) return false;
      }
      // С48: another thread's message steered into a Telegram task is answered to that thread;
      // the task's result still goes where the task came from.
      const primaryRoute = this.routeOf(threadId, turn.requestIds[0]);
      // Anything else that is not a Telegram message (a plugin's service notice such as the limit guard, a schedule,
      // a person typing in BB) steered into a running Telegram task adds to it and never takes its answer away:
      // otherwise the turn turns ambiguous, the task never sees its end, and the message is submitted again later.
      if (primaryRoute?.kind === "telegram" && this.routeOf(threadId, id)?.kind === "bb" && aux?.kind !== "agent") return false;
      return !(aux?.kind === "child-notice" ||
        (aux?.kind === "bb-user" && primaryRoute?.kind === "telegram") ||
        (aux?.kind === "agent" && ((delegatedBy && aux.senderThreadId === delegatedBy) || primaryRoute?.kind === "telegram")));
    });
  }
  canJoinNativeAgent(threadId:string,senderThreadId:string,
    history:Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>) {
    const events=[...history].sort((a,b)=>b.seq-a.seq);
    const started=events.find(event=>event.type==="turn/started");
    const boundary=events.find(event=>event.type==="turn/completed");
    if (started?.scope.kind!=="turn" || (boundary && boundary.seq>started.seq) ||
        (!boundary && events.length>=100)) return false;

    const turnId=started.scope.turnId;
    const requests=new Map(events.flatMap(event=>event.type==="client/turn/requested" ?
      [[event.data.requestId,event] as const] : []));
    const acceptedIds=new Set(events.flatMap(event=>event.type==="turn/input/accepted" ?
      [event.data.clientRequestId] : []));
    const active=events.flatMap(event=>event.type==="turn/input/accepted" &&
      event.scope.kind==="turn" && event.scope.turnId===turnId ? [event.data.clientRequestId] : []).reverse();
    for (const event of requests.values()) {
      // Let the provider finish accepting any earlier input before joining.
      const target=event.data.target;
      if (event.seq>(boundary?.seq??0) && !acceptedIds.has(event.data.requestId) &&
          (target.kind==="new-turn" || ("expectedTurnId" in target && target.expectedTurnId===turnId))) return false;
    }

    const turn=this.store.get<TurnRoutes>(this.turnKey(threadId,turnId));
    if (turn?.ambiguous) return false;
    const primary=active[0];
    const delegated=primary && this.parentOf(threadId,primary)===senderThreadId &&
      this.destination(threadId,turnId)?.kind==="telegram";
    for (const id of active) {
      const request=requests.get(id)?.data;
      if (!request) return false;
      if (request.originPluginId) {
        if (delegated && id===primary) continue;
        // С48: any other thread may join a running Telegram task as a service message; it does not own the answer.
        if (id===primary && request.originPluginId==="telegram-projects" && turn?.requestIds.includes(id) &&
            this.routeOf(threadId,id)?.kind==="telegram") continue;
        // An addressed Telegram check-in already proven auxiliary leaves the
        // BB or delegated turn's exact original destination intact.
        if (!turn || !turn.requestIds.includes(id) || this.owningRequests(threadId,turn).includes(id)) return false;
      } else if (request.initiator==="agent" && request.senderThreadId!==senderThreadId) {
        return false;
      }
    }
    return true;
  }
  /** Запросы, из которых состоит ход (первый — исходное сообщение). */
  requestIds(threadId: string, turnId: string) {
    return this.store.get<TurnRoutes>(this.turnKey(threadId, turnId))?.requestIds ?? [];
  }
  /**
   * The messages a turn answers, in the order they came into it: from the place it was begun in, not withdrawn, said to the
   * agent (a remark counts only from the one who began the turn). `before` — only those that were in it by then. A repeat goes on with the
   * messages of the turn that broke.
   */
  askedIn(threadId: string, turnId: string, before?: number): Extract<ReplyRoute, {kind: "telegram"}>[] {
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId)), first = turn?.requestIds[0];
    const place = first && this.routeOf(threadId, first);
    if (!turn || turn.ambiguous || !place || place.kind !== "telegram") return [];
    const original = this.repeatOf(threadId, first), broken = original && this.store.get<string>(this.takenKey(threadId, original));
    const given = (id: string) => this.store.get<{by?: number; aside?: true}>(this.givenKey(threadId, id));
    return turn.requestIds.flatMap((id, i) => {
      if (i === 0 && broken && broken !== turnId) return this.askedIn(threadId, broken);
      const route = this.routeOf(threadId, id), mark = given(id);
      return route?.kind !== "telegram" || !route.messageId || this.cancelled(route) || route.chatId !== place.chatId || route.topicId !== place.topicId ||
        i > 0 && (before !== undefined && (turn.at?.[id] ?? 0) > before || mark?.aside && mark.by !== given(first)?.by) ? [] : [route];
    });
  }
  routeOf(threadId: string, requestId: string) {
    return this.store.get<ReplyRoute>(this.requestKey(threadId, requestId));
  }
  /** The route of a turn whose request the owner cancelled with the stop button. */
  stoppedRoute(threadId: string, turnId: string): ReplyRoute | undefined {
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    if (!turn || turn.ambiguous || !turn.requestIds.length) return undefined;
    const route = this.store.get<ReplyRoute>(this.requestKey(threadId, turn.requestIds[0]));
    return this.cancelled(route) ? route : undefined;
  }
  /** Where the answer to this request goes, also before the turn was read here; undefined when the bridge has no route. */
  requestedRoute(threadId: string, data: {requestId: string; originPluginId?: string; input?: readonly {type: string; text?: string; visibility?: string}[]}) {
    const known = this.routeOf(threadId, data.requestId);
    if (known || data.originPluginId !== "telegram-projects") return known;
    const token = this.markerId(data.input ?? []);
    const ingress = token ? this.store.get<{threadId: string; route: ReplyRoute}>("reply:ingress:" + token) : undefined;
    return ingress?.threadId === threadId ? ingress.route : undefined;
  }
  /** The person's message that began a turn which lost its address: its last message goes nowhere. */
  lostTask(threadId: string, turnId: string) {
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    const route = turn?.ambiguous ? this.store.get<ReplyRoute>(this.requestKey(threadId, turn.requestIds[0])) : undefined;
    return route?.kind === "telegram" && route.messageId && !this.cancelled(route) ? route : undefined;
  }
  destination(threadId: string, turnId: string): ReplyRoute | undefined {
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    if (!turn || turn.ambiguous || !turn.requestIds.length) return undefined;
    const route = this.store.get<ReplyRoute>(this.requestKey(threadId, turn.requestIds[0]));
    return this.cancelled(route) ? undefined : route;
  }
  /**
   * Where the turn's words go: its destination, or, when the message that began it was withdrawn, the latest of those left in it.
   * Only for what the agent says; the rights of the turn stay with `destination`.
   */
  outlet(threadId: string, turnId: string): ReplyRoute | undefined {
    const to = this.destination(threadId, turnId);
    const first = this.requestIds(threadId, turnId)[0];
    // An answer the bridge itself brought has no address of its own: the turn has no destination, only this way out.
    if (to?.kind === "bb" || !to && first && !this.routeOf(threadId, first)) {
      const word = this.spokenBy(threadId, first);
      if (word && !word.ended) return word.route;
      const ended = this.endedIn(threadId, turnId);
      if (ended) return together(ended.routes);
    }
    if (to?.kind === "bb") return to;
    return to ?? (this.stoppedRoute(threadId, turnId) && this.askedIn(threadId, turnId).at(-1));
  }
  private childWordsKey(threadId: string, requestId: string) { return "reply:child-words:" + JSON.stringify([threadId, requestId]); }
  /** С142: this message was written by the thread's own subthread while it worked on the task with this address; without `child` — a
   * person's answer to the question asked in that task. */
  spoken(threadId: string, requestId: string, by: Word) { this.store.put(this.childWordsKey(threadId, requestId), by); }
  /** What was found for this word of BB, also that there is nothing certain; undefined — not looked for yet. */
  endedOf(threadId: string, requestId: string) { return this.store.get<Word>(this.childWordsKey(threadId, requestId))?.ended; }
  ended(threadId: string, requestId: string, ended: Ended) {
    this.spoken(threadId, requestId, {route: ended.routes.length ? together(ended.routes) : {kind: "bb"}, ended});
  }
  /** The tasks a turn begun by BB's word about subthreads speaks of: those of every such word it took. */
  endedIn(threadId: string, turnId: string): Ended | undefined {
    const ids = this.requestIds(threadId, turnId), word = this.spokenBy(threadId, ids[0]);
    if (!ids.length || !word?.ended && this.store.get<{kind: string}>(this.auxiliaryKey(threadId, this.workOf(threadId, ids[0])))?.kind !== "child-notice") return;
    const all = ids.flatMap(id => this.spokenBy(threadId, id)?.ended ?? []);
    return all.length ? {routes: all.flatMap(one => one.routes), ends: all.flatMap(one => one.ends), since: Math.min(...all.map(one => one.since)),
      ...(word?.ended?.note && {note: true as const})} : undefined;
  }
  /** The subthread's message or the answer this request brought, also through the repeats of a broken turn; nothing for a cancelled task. */
  spokenBy(threadId: string, requestId: string | undefined): Word | undefined {
    // BB may name for the repeat a request that only joined the broken turn: the work is that of the one that began it.
    const before = (id: string) => { const original = this.repeatOf(threadId, id); return original && this.startOf(threadId, original); };
    for (let id = requestId, left = 20; id && left > 0; id = before(id), left--) {
      const by = this.store.get<Word>(this.childWordsKey(threadId, id));
      if (by?.ended) {
        const routes = by.ended.routes.filter(one => !this.cancelled(one));
        return routes.length ? {...by, route: together(routes), ended: {...by.ended, routes}} : undefined;
      }
      if (by) return this.cancelled(by.route) ? undefined : by;
    }
  }
}
