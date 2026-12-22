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
    if (request?.type === "client/turn/requested") return request.data;
    if (requests.length < 100 || requests.at(-1)!.seq >= before) return undefined;
    before = requests.at(-1)!.seq;
  }
  return undefined;
}

export async function automationStartingTurn(events: EventApi, threadId: string,
  turn: NonNullable<Awaited<ReturnType<typeof activeTurn>>>, signal?: AbortSignal) {
  const request = await startingRequest(events, threadId, turn, signal);
  return request?.originPluginId === "automations" ? {id: automationOfRequest(request)} : undefined;
}

export const agentScheduleRecord = z.object({
  id:z.string(), projectId:z.string(), createdByThreadId:z.string().nullable(), createdAt:z.number(),
  execution:z.object({mode:z.literal("agent"), targetThreadId:z.string()}),
});

/**
 * BB's persisted record proves the ID targets this exact conversation. It usually lies in the thread's own project; a
 * schedule that followed its conversation from another project (С141) stays stored there and is found by its target.
 */
export async function automationInThread(sdk: Pick<BbPluginApi["sdk"],"threads"|"plugins">,
  threadId: string, automationId: string, signal?: AbortSignal) {
  if (!automationIdPattern.test(automationId)) return undefined;
  try {
    const thread = await sdk.threads.get({threadId, signal});
    if (!thread.projectId) return undefined;
    const own = await sdk.plugins.callRpc({pluginId:"automations", method:"automations_get",
      input:{projectId:thread.projectId, automationId}, outputSchema:agentScheduleRecord, signal})
      .then(s => s.projectId === thread.projectId ? s : undefined, () => undefined);
    const schedule = own ?? agentScheduleRecord.parse((await sdk.plugins.callRpc({pluginId:"automations", method:"automations_list",
      input:{targetThreadId:threadId}, outputSchema:z.array(z.object({id:z.string().optional()}).passthrough()), signal}))
      .find(row => row.id === automationId));
    return schedule.id === automationId && schedule.execution.targetThreadId === threadId ? schedule : undefined;
  } catch { return undefined; }
}
