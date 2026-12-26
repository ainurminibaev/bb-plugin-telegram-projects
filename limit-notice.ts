import type {BbPluginApi} from "@get-bb/plugin-sdk";
import type {Store, Telegram} from "./model";

/** What a person hears when the turn failed for any other reason. */
export const TURN_FAILED = "Не получилось сделать — повторите или уточните, пожалуйста.";
type Sdk = Pick<BbPluginApi["sdk"], "threads" | "environments" | "system">;
type Told = {at: number; /** When the limit opens; absent when it is not known. */ until?: number};
const toldKey = (bot: number) => `limit:told:${bot}`;
const DAY = 86400_000;

/** Did this turn end because the model's limit is used up? BB names the reason itself. */
async function hitLimit(sdk: Sdk, threadId: string, turnId: string, signal?: AbortSignal) {
  const rows = await sdk.threads.events.list({threadId, order: "desc", limit: "20", types: ["provider/error"], signal});
  return rows.some(e => e.type === "provider/error" && e.scope.kind === "turn" && e.scope.turnId === turnId && e.data.errorInfo?.category === "rate-limit");
}

/** When the used-up window opens, as the provider says; the latest one when several are used up. */
async function opensAt(sdk: Sdk, threadId: string, now: number) {
  const thread = await sdk.threads.get({threadId}) as {providerId: string; environmentId: string | null};
  if (!thread.environmentId) return undefined;
  const {hostId} = await sdk.environments.get({environmentId: thread.environmentId}) as {hostId: string};
  const limits = await sdk.system.usageLimits({hostId, refresh: true, signal: AbortSignal.timeout(8_000)}) as unknown as
    Record<string, {status?: string; windows?: {usedPercent?: number; resetsAt?: string | null}[]}>;
  const times = (limits[thread.providerId]?.windows ?? []).filter(w => (w.usedPercent ?? 0) >= 100).map(w => Date.parse(w.resetsAt ?? "")).filter(t => t > now);
  return times.length ? Math.max(...times) : undefined;
}

const when = (at: number) => new Date(Math.ceil(at / 60_000) * 60_000)
  .toLocaleString("ru-RU", {timeZone: "Europe/Moscow", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit"}) + " МСК";

/**
 * The words for a turn that failed. A used-up limit is said plainly, with the time it opens: asking again before that is
 * no use. The owner hears of it once for each limit, whoever ran into it.
 */
export async function failedTurnLine(d: {store: Store; sdk: Sdk; bot: number; owner: number; transport: (chat: number) => Telegram; signal?: AbortSignal; now?: () => number},
  threadId: string, turnId: string): Promise<string> {
  const now = (d.now ?? Date.now)();
  if (!await hitLimit(d.sdk, threadId, turnId, d.signal).catch(() => false)) return TURN_FAILED;
  const told = d.store.get<Told>(toldKey(d.bot)), running = told?.until !== undefined && told.until > now;
  const until = running ? told!.until : await opensAt(d.sdk, threadId, now).catch(() => undefined);
  if (!running && (until !== undefined || !told || now - told.at >= DAY)) {
    d.store.put(toldKey(d.bot), {at: now, ...(until !== undefined && {until})} satisfies Told);   // before the sending: people may fail together
    await d.transport(d.owner)("sendMessage", {chat_id: d.owner, text: "Кончился лимит модели, на которой я работаю. " +
      (until !== undefined ? `До ${when(until)} никому не отвечаю, и расписания с моими ходами не сработают.` : "Когда он откроется, пока не знаю; до этого никому не отвечаю, и расписания с моими ходами не сработают.")})
      .catch(() => { if (told) d.store.put(toldKey(d.bot), told); else d.store.del(toldKey(d.bot)); });
  }
  return until !== undefined ? `Кончился лимит модели, на которой я работаю. Смогу ответить после ${when(until)}: повторите, пожалуйста, просьбу тогда.`
    : "Кончился лимит модели, на которой я работаю. Когда он откроется, пока не знаю: повторите, пожалуйста, просьбу позже.";
}
