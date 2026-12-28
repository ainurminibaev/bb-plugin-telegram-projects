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
  "\nEarlier " + messengerName() + " messages and files: run `bb telegram-projects search-history [words] [--author A] [--from D] [--to D] [--last N] [--files] [--file CHAT:MESSAGE]` instead of asking to resend." +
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
/** The answer enclosed for one message that arrived while work was running, wherever it stands, or undefined. */
export function busyAnswerText(text: string, label: string) {
  const bodies = splitBusyAnswers(text).answers.filter(a => a.label === label).map(a => a.body);
  return bodies.length ? bodies.join("\n\n") : undefined;
}

/** Removes every service marker of the bridge, a broken one too. Ordinary comments and code stay; without markers the text is untouched. */
/** The agreed word for «say nothing» with only invisible characters around it (seen 23.12: `NO_REPLY&ZeroWidthSpace;`).
 *  The alternatives must not overlap (`\s` already holds U+FEFF): a character that matches twice doubles the time. */
const silentWord = /^(?:[\s\u200b-\u200d\u2060]|&ZeroWidthSpace;|&#(?:8203|x200[bB]);)*NO_REPLY(?:[\s\u200b-\u200d\u2060]|&ZeroWidthSpace;|&#(?:8203|x200[bB]);)*$/;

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
type TurnRoutes = { requestIds: string[]; ambiguous: boolean };
type FinalClaim = { route: ReplyRoute; outboxKey: string; writtenAt?: number; native?: boolean };
type Outcome = {status: string; route?: ReplyRoute; consumedBy: string | null; completedAt?: number; parent?: string};
type Report = ChildResult & {
  parent: string; status: string; route: Extract<ReplyRoute, {kind:"telegram"}>; mixed?: boolean;
};
type Disposition = "wait" | "delivered" | undefined;

// This ledger requires a proven native request ID. It never guesses from the
// most recent message, text equality, a binding, or the currently active UI.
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
  // The reply label is public in the native timeline and carries no permission
  // to delegate. The separate hidden ingress token proves the native request.
  labelledIngress(threadId: string, route: Extract<ReplyRoute, {kind: "telegram"}>, digest?: string) {
    const token = randomUUID();
    this.ingress(threadId, route, undefined, undefined, digest, token);
    const uuid = randomUUID();
    const short = uuid.slice(0, 8);
    const reserved = "reply:busy-selector:" + short;
    // Reserve before BB accepts the request, so concurrent pending inputs
    // cannot receive the same selector. Retain UUIDs as the collision fallback.
    let label: string = uuid;
    this.store.atomic(() => {
      if (!this.store.get(reserved)) {
        this.store.put(reserved, true);
        label = short;
      }
      this.store.put("reply:busy-ingress:" + token, label);
    });
    return {token,label};
  }
  busyIngress(threadId: string, route: Extract<ReplyRoute, {kind: "telegram"}>, digest?: string, sender?: string) {
    const {token,label}=this.labelledIngress(threadId,route,digest);
    return [routeMarker(token,true), {type: "text" as const, visibility: "agent-only" as const, mentions: [],
      text: (sender ? "This " + messengerName() + " message from " + sender + " in the group arrived while work was running. Answer it promptly. "
        : "This private " + messengerName() + " message arrived while work was running. Answer the owner's message promptly. ") +
        "Enclose the answer intended for this message in a block: a line exactly [telegram-answer:" + label + "], then the answer, " +
        "then [/telegram-answer] on a line of its own. The block may stand in a message of its own, or at the start or end of your " +
        "other answer: the bridge sends the enclosed text as the reply to this message, and everything outside the block as the answer " +
        "to the ongoing task. The enclosed answer goes only if the selector matches exactly. " +
        "Copy only the selector shown for this message. Never guess or reuse another message's selector."}];
  }
  private markerId(input: readonly {type: string; text?: string; visibility?: string}[]) {
    const ids = input.flatMap(block => {
      if (block.type !== "text" || block.visibility !== "agent-only") return [];
      const id = /^\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(block.text ?? "")?.[1];
      return id && (block.text === routeMarker(id).text || block.text === routeMarker(id, true).text) ? [id] : [];
    });
    return ids.length === 1 ? ids[0] : undefined;
  }
  /** П5: a follow-up of the same task, made by the bridge itself, may join the running turn. */
  markFollowUp(marker: {text?: string}) {
    const id = /^\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(marker.text ?? "")?.[1];
    if (id) this.store.put("reply:followup-ingress:" + id, true);
  }
  followUpInput(threadId: string, input: readonly {type: string; text?: string; visibility?: string}[]) {
    const token = this.markerId(input);
    if (!token || !this.store.get<boolean>("reply:followup-ingress:" + token)) return false;
    const ingress = this.store.get<{threadId: string; route: ReplyRoute}>("reply:ingress:" + token);
    return ingress?.threadId === threadId && !this.cancelled(ingress.route);
  }
  busyInput(threadId: string, input: readonly {type: string; text?: string; visibility?: string}[]) {
    const token = this.markerId(input);
    if (!token || !this.store.get<string>("reply:busy-ingress:" + token)) return false;
    const ingress = this.store.get<{threadId: string; route: ReplyRoute; requestId?: string}>("reply:ingress:" + token);
    return ingress?.threadId === threadId && !ingress.requestId && !this.cancelled(ingress.route);
  }
  busyAnswer(threadId: string, turnId: string, label: string) {
    const requestId = this.store.get<string>("reply:busy-answer:" + label);
    if (!requestId) return;
    const turn = this.store.get<TurnRoutes>(this.turnKey(threadId, turnId));
    const carriedBy = this.store.get<string>(this.carriedKey(threadId, requestId));
    if (!turn?.requestIds.some(id => id === requestId || (carriedBy && this.repeatOf(threadId, id) === carriedBy) ||
      // Its turn broke, and this one is the repeat: the label the agent was given stays good.
      (!!this.repeatOf(threadId, id) && this.workOf(threadId, id) === this.workOf(threadId, requestId)))) return;
    const route = this.routeOf(threadId, requestId);
    return route?.kind === "telegram" && !this.cancelled(route) ? route : undefined;
  }
  busyLabel(threadId: string, requestId: string) {
    const label = this.store.get<string>("reply:busy-source-label:" + this.requestKey(threadId,requestId));
    return label && this.store.get("reply:busy-answer:"+label) === requestId ? label : undefined;
  }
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
  inheritOutcomes(threadId: string, requestId: string, outcomes: readonly {threadId: string; status: string; turnId?: string | null}[]) {
    if (!outcomes.length || new Set(outcomes.map(o => o.threadId)).size !== outcomes.length) return false;
    // Stock BB can omit the run ID even for a delayed or pre-turn notice.
    // A single unconsumed ledger row does not identify that notice.
    if (outcomes.some(outcome => !outcome.turnId)) return false;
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
        this.unroutedNotice(threadId, data.requestId);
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
    const ingress = this.store.get<{threadId: string; route: ReplyRoute; requestId?: string; delegatedBy?: string; reportKey?: string}>("reply:ingress:" + token);
    if (!ingress || ingress.threadId !== threadId ||
        (ingress.requestId && ingress.requestId !== data.requestId)) return false;
    this.record(threadId, data.requestId, ingress.route);
    this.store.put("reply:ingress:" + token, {...ingress, requestId: data.requestId});
    const label = this.store.get<string>("reply:busy-ingress:" + token);
    if (label) {
      this.store.put("reply:busy-answer:" + label, data.requestId);
      this.store.put("reply:busy-source-label:" + this.requestKey(threadId,data.requestId),label);
      this.store.put(this.auxiliaryKey(threadId, data.requestId), {kind: "busy-reply"});
    }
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
  accept(threadId: string, turnId: string, requestId: string) {
    const key = this.turnKey(threadId, turnId);
    const turn = this.store.get<TurnRoutes>(key) ?? {requestIds: [], ambiguous: false};
    if (!turn.requestIds.includes(requestId)) turn.requestIds.push(requestId);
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
    if (original || turn.requestIds[0] !== requestId) this.store.put(this.takenKey(threadId,requestId),turnId);
    if (original && joinRepeat(this.store,threadId,turnId,original,accepted?.kind==="telegram" && "updateId" in accepted ?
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
  unroutedNotice(threadId: string, requestId: string) {
    this.store.put(this.auxiliaryKey(threadId, requestId), {kind: "child-notice"});
  }
  private auxiliaryKey(threadId: string, requestId: string) {
    return "reply:auxiliary:" + JSON.stringify([threadId, requestId]);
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
    return turn.requestIds.filter((id, i) => {
      if (i === 0) return true;
      const aux = this.store.get<{kind: string; senderThreadId?: string}>(this.auxiliaryKey(threadId, id));
      if (aux?.kind === "busy-reply") {
        const primary = this.routeOf(threadId, turn.requestIds[0]);
        const incoming = this.routeOf(threadId, id);
        // Only the addressed message is delivered to the owner. The original
        // turn keeps its own destination, including BB-only background work.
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
  /** Independent submissions, excluding busy replies and service inputs that joined the task. */
  taskRequestIds(threadId:string,turnId:string) {
    const turn=this.store.get<TurnRoutes>(this.turnKey(threadId,turnId));
    return turn ? this.owningRequests(threadId,turn) : [];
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
}
