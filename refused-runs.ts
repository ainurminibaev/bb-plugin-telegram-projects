import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { conversationOfThread } from "./archive-access";
import type { Store } from "./model";
import { keptWhy, leftAsIs, lostIn, mayBeginAnew, noteRefusal, refusal, successor, whyWords } from "./lost-session";
import { answerOfRequest } from "./owner-ask";
import { startRefused } from "./schedule-delivery";
import { automationOfRequest } from "./schedule-requester";

/**
 * What BB refused before any turn when no person's message was refused: a schedule's run in a chat where people are
 * silent, or a person's answer to a question of the thread. Nobody would write there and so bring the thread back.
 * A lost session is recovered as for a message. The run itself: BB repeats one of a recurring schedule twice, after half
 * a minute and after a minute; it never repeats a one-off one, and a recurring one it has given up is repeated here once.
 */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** How long a recovery, or BB's own repeats, are waited for. */
const WAIT_MS = 10 * MIN, AGAIN_MS = 30_000;
/** BB's own tries of a recurring run: the first and two repeats. */
const BB_TRIES = 3;

type Failed = { at: number };
type Seen = { seq: number; at: number };
type Run = { thread: string; request: string; at: number; why: string; tries: number;
  /** Repeated here. */ ran?: number; /** Refused after that too. */ again?: true; /** The owner or the curator knows. */ told?: number };
type Answer = { thread: string; seq: number; request: string; why: string; /** Given again; no news of a refusal since. */ given?: number };
const failedPrefix = "thread:failed:", runPrefix = "schedule:refused:", answerPrefix = "ask:refused-answer:";
const seenKey = (thread: string) => "thread:refusals-seen:" + thread;

/** BB says a thread failed (thread.failed): why, is read in the next pass. */
export function threadFailed(store: Store, threadId: string, at = Date.now()) {
  if (conversationOfThread(store, threadId)) store.put(failedPrefix + threadId, { at } satisfies Failed);
}

const schedule = z.object({ id: z.string(), projectId: z.string(), name: z.string().optional(), enabled: z.boolean().optional(),
  lastRunAt: z.number().nullish(), nextRunAt: z.number().nullish(), lastRunStatus: z.string().nullish(), execution: z.object({ targetThreadId: z.string().nullish() }).passthrough().optional(),
  trigger: z.object({ triggerType: z.string() }).passthrough().optional() }).passthrough();
type Schedule = z.infer<typeof schedule>;

export type RefusedDeps = {
  store: Store; sdk: Pick<BbPluginApi["sdk"], "threads" | "plugins">; signal: AbortSignal;
  /** The conversation of a lost session goes on. False: not now. */ recover: (threadId: string, at: number) => Promise<boolean>;
  /**
   * Who keeps the place: the owner, or a group's curator; only the owner is given BB's own words. Of another person's
   * private chat the owner learns the number of a schedule and no more, its name goes to that person. False: nobody got it.
   */
  tell: (threadId: string, text: (to: { owner: boolean; foreign?: boolean }) => string) => Promise<boolean>;
  log: (line: string) => void; now?: () => number;
};

const started = new WeakSet<Store>();
/** A run refused while the bridge was off: BB's list of schedules still says so. Once after a start. */
async function missed(d: RefusedDeps, now: number) {
  if (started.has(d.store)) return;
  const all = await d.sdk.plugins.callRpc({ pluginId: "automations", method: "automations_overview", input: null, signal: d.signal,
    outputSchema: z.object({ automations: z.array(z.object({ automation: z.unknown() }).passthrough()) }).passthrough() }).catch(() => undefined);
  if (!all) return;
  started.add(d.store);
  for (const row of all.automations) {
    const s = schedule.safeParse(row.automation).data, thread = s?.execution?.targetThreadId;
    if (thread && s.lastRunStatus === "failed" && now - (s.lastRunAt ?? 0) < HOUR && !d.store.get(failedPrefix + thread)) threadFailed(d.store, thread, now);
  }
}

/** Whether there is anything to look at: without it the pass of the chats is not held up. */
export const anyRefused = (store: Store) => !started.has(store) || [failedPrefix, runPrefix, answerPrefix].some(prefix => store.list(prefix).length > 0);

export async function refusedRuns(d: RefusedDeps) {
  const now = d.now?.() ?? Date.now();
  await missed(d, now);
  for (const { key, value } of d.store.list<Failed>(failedPrefix)) {
    if (d.signal.aborted) return;
    try { if (await read(d, key.slice(failedPrefix.length), value, now)) d.store.del(key); }
    catch (error) {
      if (d.signal.aborted) return;
      if (now - value.at > HOUR) d.store.del(key);   // the thread is gone, or BB does not answer about it
    }
  }
  for (const { key, value } of d.store.list<Run>(runPrefix)) {
    if (d.signal.aborted) return;
    await repeatRun(d, key, value, now).catch(() => { if (now - value.at > DAY) d.store.del(key); });
  }
  for (const { key, value } of d.store.list<Answer>(answerPrefix)) {
    if (d.signal.aborted) return;
    await repeatAnswer(d, key, value, now).catch(() => { if (now - value.given! > DAY) d.store.del(key); });
  }
}

/** Why the thread failed. True: nothing is left to do for the thread itself. */
async function read(d: RefusedDeps, thread: string, failed: Failed, now: number) {
  const { store } = d, seen = store.get<Seen>(seenKey(thread));
  const events = await d.sdk.threads.events.list({ threadId: thread, order: "desc", limit: "20", types: ["client/turn/rejected", "turn/input/accepted"], signal: d.signal });
  for (const e of [...events].reverse()) {
    if (e.type !== "client/turn/rejected" || e.seq <= (seen?.seq ?? 0) || now - e.createdAt > HOUR) continue;
    const asked = (await d.sdk.threads.events.list({ threadId: thread, order: "desc", limit: "50", beforeSeq: String(e.seq), types: ["client/turn/requested"], signal: d.signal }))
      .find(one => one.type === "client/turn/requested" && one.data.requestId === e.data.requestId);
    if (asked?.type === "client/turn/requested") note(d, thread, asked, { requestId: e.data.requestId, at: e.createdAt, why: keptWhy(e.data.message) });
    store.put(seenKey(thread), { seq: e.seq, at: now } satisfies Seen);
  }
  const last = events[0];
  if (last?.type !== "client/turn/rejected" || !lostIn(store, thread, last.data.message)) return true;
  if (successor(store, thread) !== thread) return true;
  if ((refusal(store, thread)?.next ?? 0) > now) return now - failed.at > HOUR;
  if (await d.recover(thread, last.createdAt)) return true;
  noteRefusal(store, thread, last.data.message, !mayBeginAnew(store, thread), now);
  return now - failed.at > HOUR;
}

function note(d: RefusedDeps, thread: string, asked: { seq: number; data: any }, e: { requestId: string; at: number; why: string }) {
  const { store } = d, automation = automationOfRequest(asked.data);
  if (automation) {
    startRefused(store, thread, automation);
    const was = store.get<Run>(runPrefix + automation), same = was && e.at - was.at < HOUR ? was : undefined;
    d.log(`the run of ${automation} was not taken by ${thread}`);
    store.put(runPrefix + automation, { thread, request: e.requestId, at: e.at, why: e.why, tries: (same?.tries ?? 0) + 1,
      ...(same?.ran && { ran: same.ran, again: true as const }), ...(was?.told && { told: was.told }) } satisfies Run);
    return;
  }
  // The owner's own chat gives answers again by itself (chat.ts).
  if (conversationOfThread(store, thread)?.kind === "owner" || !answerOfRequest(store, thread, asked.data)) return;
  const marker = (asked.data.input as { text?: string }[]).map(part => /^\[bb-telegram-answer:([a-f0-9-]{36})\]/.exec(part.text ?? "")?.[1]).find(Boolean);
  noteRefusal(store, thread, e.why);
  store.put(answerPrefix + marker, { thread, seq: asked.seq, request: e.requestId, why: e.why } satisfies Answer);
}

async function repeatRun(d: RefusedDeps, key: string, row: Run, now: number) {
  const { store } = d, id = key.slice(runPrefix.length);
  if (row.told) { if (now - row.told > DAY) store.del(key); return; }
  const thread = successor(store, row.thread), late = now - row.at > WAIT_MS;
  const lost = lostIn(store, thread, row.why), curing = lost && thread === row.thread && !!store.get(failedPrefix + thread);
  if (curing && !late) return;
  if (row.ran && !row.again && !curing) { if (now - row.ran > WAIT_MS) store.del(key); return; }   // the repeat went
  const list = await d.sdk.plugins.callRpc({ pluginId: "automations", method: "automations_list", input: { targetThreadId: thread }, outputSchema: z.array(schedule), signal: d.signal });
  const found: Schedule | undefined = list.find(s => s.id === id);
  if (!found) { if (late) store.del(key); return; }   // deleted, or still on its way to the new thread
  const once = found.trigger?.triggerType === "once";
  if (!once && found.enabled === false) return void store.del(key);   // paused meanwhile
  // BB switches a one-off schedule off as it fires: one that is on was set anew, for another time.
  if (once && (found.enabled || (found.nextRunAt ?? 0) > now)) return void store.del(key);
  const over = curing || !!row.again || !once && !lost && row.tries >= BB_TRIES;
  if (over) {
    const told = await d.tell(thread, ({ owner, foreign }) => `Расписание ${foreign || !found.name ? id : `«${found.name}»`} не запустилось: ${whyWords(row.why, owner, leftAsIs(store, thread))}.` +
      (!once ? " Следующий запуск — в своё время." : " Оно разовое и само больше не запустится" + (foreign ? "." : ": если это ещё нужно, попросите меня сделать сейчас.")));
    if (told || now - row.at > DAY) store.put(key, { ...row, told: now } satisfies Run);
    return;
  }
  if (!once && row.tries < BB_TRIES) { if (late) store.del(key); return; }   // BB repeats it by itself
  if (now - row.at < AGAIN_MS && !lost) return;
  // Asked again after an unclear answer, BB gives back the run it began by this key.
  await d.sdk.plugins.callRpc({ pluginId: "automations", method: "automations_run", input: { projectId: found.projectId, automationId: id, idempotencyKey: "refused:" + row.request },
    outputSchema: z.unknown(), signal: d.signal });
  store.put(key, { ...row, ran: now } satisfies Run);
  d.log(`${id} is run once more in ${thread}`);
}

async function repeatAnswer(d: RefusedDeps, key: string, row: Answer, now: number) {
  const { store } = d, thread = successor(store, row.thread);
  if (row.given) { if (now - row.given > WAIT_MS) store.del(key); return; }
  if (lostIn(store, row.thread, row.why) && thread === row.thread && store.get(failedPrefix + thread) || (refusal(store, thread)?.next ?? 0) > now) return;
  const [asked] = await d.sdk.threads.events.list({ threadId: row.thread, afterSeq: String(row.seq - 1), limit: "1", types: ["client/turn/requested"], signal: d.signal });
  if (asked?.type !== "client/turn/requested" || asked.data.requestId !== row.request) return void store.del(key);
  // Refused again, it comes back as a new refusal with the same mark.
  store.put(key, { ...row, given: now } satisfies Answer);
  await d.sdk.threads.send({ threadId: thread, mode: "queue-if-active", input: asked.data.input as never });
}
