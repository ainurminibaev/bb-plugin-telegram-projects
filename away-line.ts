import type {BbPluginApi} from "@get-bb/plugin-sdk";
import type {Store} from "./model";

/**
 * BB takes a message for a thread whose machine is away and keeps it until the machine is back; the person sees nothing of it.
 * After five minutes the chat hears once per outage that the message is taken and waits. No time is promised.
 */
export type Given = {token: string; threadId: string; chat: number; topic: number; message?: number; update: number; at: number;
  /** The chat has a line about this message already. */ told?: true; lookAt?: number};
const PREFIX = "chat:given:", AWAY_MS = 5 * 60_000, LOOK_MS = 30_000, DAY_MS = 86_400_000;
const outageKey = (threadId: string) => "chat:machine-away:" + threadId;
export const AWAY = "Сообщение принято и ждёт: машина, на которой работает агент, не на связи. Оно уйдёт агенту само, когда связь вернётся.";
export const messageGiven = (store: Store, row: Given) => store.put(PREFIX + row.update, row);
/** The person hears of this outage by another line. */
export const outageTold = (store: Store, threadId: string) => store.put(outageKey(threadId), {at: Date.now()});

type Sdk = Pick<BbPluginApi["sdk"], "threads" | "hosts" | "environments">;
/** Known to be away; not known is not away. */
async function away(sdk: Sdk, threadId: string, signal: AbortSignal) {
  const {environmentId} = await sdk.threads.get({threadId, signal});
  const hostId = environmentId && (await sdk.environments.get({environmentId, signal})).hostId;
  return !!hostId && (await sdk.hosts.get({hostId, signal})).status !== "connected";
}
export async function tellAway(d: {store: Store; sdk: Sdk; signal: AbortSignal;
  /** The message is still with the bridge, which says itself what becomes of it. */ ours: (row: Given) => boolean; tell: (row: Given) => void}) {
  const {store, sdk, signal} = d, now = Date.now(), seen = new Map<string, boolean | undefined>();
  const look = async (threadId: string) => {
    if (!seen.has(threadId)) seen.set(threadId, await away(sdk, threadId, signal).catch(() => undefined));
    return seen.get(threadId);
  };
  for (const {key, value: row} of store.list<Given>(PREFIX)) {
    if (now - row.at > DAY_MS || store.get<{requestId?: string}>("reply:ingress:" + row.token)?.requestId) { store.del(key); continue; }
    if (now - row.at < AWAY_MS || now < (row.lookAt ?? 0) || d.ours(row)) continue;
    store.put(key, {...row, lookAt: now + LOOK_MS});
    if (!await look(row.threadId) || store.get(outageKey(row.threadId))) continue;
    outageTold(store, row.threadId);
    if (!row.told) d.tell(row);
  }
  // The outage is over when the machine is seen there: the next one is told of anew.
  for (const {key} of store.list(outageKey(""))) if (await look(key.slice(outageKey("").length)) === false) store.del(key);
}

/** BB could not make the thread ready for its first message and began no turn: which failure it was, by its place in the history. An old one, met after an update, is left. */
export async function startFailed(sdk: Sdk, threadId: string, signal: AbortSignal) {
  const [last] = await sdk.threads.events.list({threadId, order: "desc", limit: "1", types: ["system/error", "turn/started"], signal}) as unknown as {type: string; seq: number; createdAt: number; data: {code?: string; message?: string; detail?: string}}[];
  if (last?.type !== "system/error" || last.data.code !== "thread_provisioning_failed" || Date.now() - last.createdAt > 3600_000) return undefined;
  return {seq: last.seq, away: /not connected|disconnected|offline/i.test(`${last.data.message ?? ""} ${last.data.detail ?? ""}`)};
}
export const NOT_BEGUN_AWAY = "Агент не начал работу: его машина была не на связи. Сообщение сохранилось. Когда связь вернётся, напиши сюда что-нибудь, и агент увидит всё сразу.";
export const NOT_BEGUN = "Агент не начал работу: не удалось подготовить для него рабочее место. Сообщение сохранилось. Напиши сюда ещё раз, и агент увидит всё сразу.";
