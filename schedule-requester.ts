import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";

export const automationIdPattern = /^auto_[a-zA-Z0-9_-]{1,120}$/;
type EventApi = BbPluginApi["sdk"]["threads"]["events"];

export async function activeTurn(events: EventApi, threadId: string, signal?: AbortSignal) {
  const rows = await events.list({threadId, order:"desc", limit:"2", types:["turn/started", "turn/completed"], signal});
  const [event, previous] = rows;
  if (event?.type !== "turn/started" || event.scope.kind !== "turn") return undefined;
  return {id: event.scope.turnId, at: event.createdAt, afterSeq: previous?.type === "turn/completed" ? previous.seq : undefined};
}

type Requested = {originPluginId?: unknown; automationId?: unknown; metadata?: {automationId?: unknown}; input?: {type?: string; text?: string}[]};

/** Legacy BB provides the ID only in its own first text item. Never inspect agent output or ordinary user requests. */
export function automationOfRequest(data: Requested): string | undefined {
  if (data.originPluginId !== "automations") return undefined;
  const structured = data.automationId ?? data.metadata?.automationId;
  if (structured !== undefined) return typeof structured === "string" && automationIdPattern.test(structured) ? structured : undefined;
  const first = data.input?.[0];
  return first?.type === "text" && typeof first.text === "string" ?
    /^\[bb automation due:(auto_[a-zA-Z0-9_-]{1,120})\](?:\r?\n|$)/.exec(first.text)?.[1] : undefined;
}

/** Correlate with the first BB input accepted into this exact turn, not the most recently queued request. */
export async function startingRequest(events: EventApi, threadId: string,
  turn: NonNullable<Awaited<ReturnType<typeof activeTurn>>>, signal?: AbortSignal) {
  return (await startingEvent(events, threadId, turn, signal))?.data;
}
/** The same with when it was asked. */
export async function startingEvent(events: EventApi, threadId: string,
  turn: NonNullable<Awaited<ReturnType<typeof activeTurn>>>, signal?: AbortSignal) {
  const accepted = await events.list({threadId, order:"asc", limit:"100", types:["turn/input/accepted"], signal,
    ...(turn.afterSeq !== undefined && {afterSeq:String(turn.afterSeq)})});
  const first = accepted.find(e => e.type === "turn/input/accepted" && e.scope.kind === "turn" && e.scope.turnId === turn.id);
  if (first?.type !== "turn/input/accepted") return undefined;
  let before = first.seq;
  for (let page = 0; page < 4; page++) {
    const requests = await events.list({threadId, order:"desc", limit:"100", beforeSeq:String(before),
      types:["client/turn/requested"], signal});
    const request = requests.find(e => e.type === "client/turn/requested" && e.seq < before
      && e.data.requestId === first.data.clientRequestId);
    if (request?.type === "client/turn/requested") return {data: request.data, at: request.createdAt};
    if (requests.length < 100 || requests.at(-1)!.seq >= before) return undefined;
    before = requests.at(-1)!.seq;
  }
  return undefined;
}

/**
 * Every request accepted into this very turn, read from BB itself: the bridge's own record of a turn lags behind it.
 * Empty — the provider began the turn on its own (a finished background command); undefined — BB cannot tell all of them.
 */
export async function requestsOfTurn(events: EventApi, threadId: string,
  turn: NonNullable<Awaited<ReturnType<typeof activeTurn>>>, signal?: AbortSignal) {
  const ids = new Set<string>();
  let after = turn.afterSeq, last = 0;
  for (let page = 0; ; page++) {
    if (page === 10) return undefined;
    const rows = await events.list({threadId, order:"asc", limit:"100", types:["turn/input/accepted"], signal,
      ...(after !== undefined && {afterSeq:String(after)})});
    for (const e of rows) if (e.type === "turn/input/accepted" && e.scope.kind === "turn" && e.scope.turnId === turn.id) {
      if (!e.data.clientRequestId) return undefined;
      ids.add(e.data.clientRequestId); last = e.seq;
    }
    if (rows.length < 100) break;
    after = rows.at(-1)!.seq;
  }
  const found = new Map<string, Extract<Awaited<ReturnType<EventApi["list"]>>[number], {type:"client/turn/requested"}>["data"]>();
  if (!ids.size) {
    // A request handed over but not accepted by any turn yet may be the one that began this turn.
    const [request] = await events.list({threadId, order:"desc", limit:"1", types:["client/turn/requested"], signal});
    if (request?.type !== "client/turn/requested") return [];
    const accepted = await events.list({threadId, order:"asc", limit:"100", types:["turn/input/accepted"], afterSeq:String(request.seq), signal});
    return accepted.some(e => e.type === "turn/input/accepted" && e.data.clientRequestId === request.data.requestId) ? [] : undefined;
  }
  let before = last;
  for (let page = 0; page < 6 && found.size < ids.size; page++) {
    const rows = await events.list({threadId, order:"desc", limit:"100", beforeSeq:String(before), types:["client/turn/requested"], signal});
    for (const e of rows) if (e.type === "client/turn/requested" && ids.has(e.data.requestId)) found.set(e.data.requestId, e.data);
    if (rows.length < 100 || rows.at(-1)!.seq >= before) break;
    before = rows.at(-1)!.seq;
  }
  return found.size === ids.size ? [...ids].map(id => found.get(id)!) : undefined;
}

export async function automationStartingTurn(events: EventApi, threadId: string,
  turn: NonNullable<Awaited<ReturnType<typeof activeTurn>>>, signal?: AbortSignal) {
  const request = await startingRequest(events, threadId, turn, signal);
  return request?.originPluginId === "automations" ? {id: automationOfRequest(request)} : undefined;
}

export const agentScheduleRecord = z.object({
  id:z.string(), projectId:z.string(), createdByThreadId:z.string().nullable(), createdAt:z.number(),
  execution:z.object({mode:z.literal("agent"), targetThreadId:z.string()}), enabled:z.boolean().optional(),
  trigger:z.object({triggerType:z.string(), runAt:z.number().optional().catch(undefined)}).optional().catch(undefined),
});

/**
 * BB's persisted record proves the ID targets this exact conversation and lies in the thread's own project — or in the
 * one the bridge itself recorded when it moved the schedule here with its conversation (С141). Any other project's
 * schedule aimed at this thread is not this conversation's.
 */
export async function automationInThread(sdk: Pick<BbPluginApi["sdk"],"threads"|"plugins">,
  threadId: string, automationId: string, signal?: AbortSignal, movedFrom?: string, subthreads = false) {
  if (!automationIdPattern.test(automationId)) return undefined;
  try {
    const thread = await sdk.threads.get({threadId, signal});
    // С147: a schedule may be aimed at the conversation's own subthread, when the caller asks for that too.
    const mine = async (target: string) => target === threadId || (subthreads &&
      (await sdk.threads.get({threadId: target, signal}).catch(() => undefined) as {parentThreadId?: string|null}|undefined)?.parentThreadId === threadId);
    for (const projectId of new Set([thread.projectId, movedFrom])) {
      if (!projectId) continue;
      const schedule = await sdk.plugins.callRpc({pluginId:"automations", method:"automations_get",
        input:{projectId, automationId}, outputSchema:agentScheduleRecord, signal}).catch(() => undefined);
      if (schedule?.id === automationId && schedule.projectId === projectId && await mine(schedule.execution.targetThreadId)) return schedule;
    }
    return undefined;
  } catch { return undefined; }
}
