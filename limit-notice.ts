import type {BbPluginApi} from "@get-bb/plugin-sdk";
import type {Store, Telegram} from "./model";

/** What a person hears when the turn failed for any other reason. */
export const TURN_FAILED = "Не получилось сделать — повторите или уточните, пожалуйста.";
type Sdk = Pick<BbPluginApi["sdk"], "threads" | "environments" | "system">;
type Told = {at: number; /** When the limit opens; absent when it is not known. */ until?: number};
type Place = {hostId: string; providerId: string};
const toldKey = (bot: number) => `limit:told:${bot}`;
const DAY = 86400_000;

/** Did this turn end because the model's limit is used up? BB names the reason itself. */
export async function hitLimit(sdk: Pick<Sdk, "threads">, threadId: string, turnId: string, signal?: AbortSignal) {
  const rows = await sdk.threads.events.list({threadId, order: "desc", limit: "20", types: ["provider/error"], signal});
  return rows.some(e => e.type === "provider/error" && e.scope.kind === "turn" && e.scope.turnId === turnId && e.data.errorInfo?.category === "rate-limit");
}

export const limitWindows = {
  async place(sdk: Sdk, threadId: string): Promise<Place | undefined> {
    const thread = await sdk.threads.get({threadId}) as {providerId: string; environmentId: string | null};
    if (!thread.environmentId) return undefined;
    return {hostId: (await sdk.environments.get({environmentId: thread.environmentId}) as {hostId: string}).hostId, providerId: thread.providerId};
  },
  /** When the used-up window opens, as the provider says; the latest one when several are used up. `known` — it told its numbers at all. */
  async read(sdk: Sdk, {hostId, providerId}: Place, now: number): Promise<{known: boolean; until?: number}> {
    const limits = await sdk.system.usageLimits({hostId, refresh: true, signal: AbortSignal.timeout(8_000)}) as unknown as
      Record<string, {status?: string; windows?: {usedPercent?: number; resetsAt?: string | null}[]}>;
    const windows = limits[providerId]?.windows ?? [], used = windows.filter(w => (w.usedPercent ?? 0) >= 100);
    const times = used.map(w => Date.parse(w.resetsAt ?? "")).filter(t => t > now);
    // Used up with no time named says neither when nor that it is open.
    return {known: windows.length > 0 && used.every(w => Date.parse(w.resetsAt ?? "") > 0), ...(times.length && {until: Math.max(...times)})};
  },
};
async function opensAt(sdk: Sdk, threadId: string, now: number) {
  const place = await limitWindows.place(sdk, threadId);
  return place && (await limitWindows.read(sdk, place, now)).until;
}

export const limitTime = (at: number) => new Date(Math.ceil(at / 60_000) * 60_000)
  .toLocaleString("ru-RU", {timeZone: "Europe/Moscow", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit"}) + " МСК";

type Deps = {store: Store; sdk: Sdk; bot: number; owner: number; transport: (chat: number) => Telegram; signal?: AbortSignal; now?: () => number};

/** The owner hears of a used-up limit once, whoever ran into it. Returns when it opens. `repeatAt` — when BB means to repeat the turn: used while the provider names no time. `cut` — when that turn was broken: before the time already told, it is the same closing. */
export async function tellOwnerLimit(d: Deps, threadId: string, carriedOn = false, repeatAt?: number, cut?: number): Promise<number | undefined> {
  const now = (d.now ?? Date.now)();
  const told = d.store.get<Told>(toldKey(d.bot)), running = told?.until !== undefined && (told.until > now || cut !== undefined && cut < told.until);
  const until = running ? told!.until : await opensAt(d.sdk, threadId, now).catch(() => undefined) ?? (repeatAt !== undefined && repeatAt > now ? repeatAt : undefined);
  if (!running && (until !== undefined || !told || now - told.at >= DAY)) {
    d.store.put(toldKey(d.bot), {at: now, ...(until !== undefined && {until})} satisfies Told);   // before the sending: people may fail together
    await d.transport(d.owner)("sendMessage", {chat_id: d.owner, text: "Кончился лимит модели, на которой я работаю. " +
      (until !== undefined ? `До ${limitTime(until)} никому не отвечаю, и расписания с моими ходами не сработают.` : "Когда он откроется, пока не знаю; до этого никому не отвечаю, и расписания с моими ходами не сработают.") +
      (carriedOn ? " Потом сам продолжу прерванное и отвечу на то, что пришло." : "")})
      .catch(() => { if (told) d.store.put(toldKey(d.bot), told); else d.store.del(toldKey(d.bot)); });
  }
  return until;
}

/**
 * The words for a turn that failed and is not repeated. A used-up limit is said plainly, with the time it opens: asking
 * again before that is no use.
 */
export async function failedTurnLine(d: Deps, threadId: string, turnId: string): Promise<string> {
  if (!await hitLimit(d.sdk, threadId, turnId, d.signal).catch(() => false)) return TURN_FAILED;
  const until = await tellOwnerLimit(d, threadId);
  return until !== undefined ? `Кончился лимит модели, на которой я работаю. Смогу ответить после ${limitTime(until)}: повторите, пожалуйста, просьбу тогда.`
    : "Кончился лимит модели, на которой я работаю. Когда он откроется, пока не знаю: повторите, пожалуйста, просьбу позже.";
}

/** С158: the work goes on by itself, and the person need not ask again. */
export const carriedOnLine = (at?: number) => "Кончился лимит модели, на которой я работаю. " +
  (at !== undefined ? `Продолжу сам примерно ${limitTime(at)}, возможно раньше` : "Продолжу сам, когда он откроется") + "; повторять просьбу не нужно.";
