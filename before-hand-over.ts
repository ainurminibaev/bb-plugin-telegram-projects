/**
 * The owner's message that has not reached BB yet: a step before the hand-over failed. No turn can have begun from it,
 * so it may go again; whether it should depends on where it failed, never on the words of the error.
 */
import { threadMissing } from "./archived-thread";
import { cleanWhy, whyWords } from "./lost-session";

const failed = new WeakSet<object>();
const faces = new WeakMap<object, object>();
/** The same SDK, except that an error of its calls is remembered as BB's. Errors pass unchanged. */
export function markCalls<T extends object>(sdk: T): T {
  const known = faces.get(sdk);
  if (known) return known as T;
  const note = (e: unknown): never => { if (typeof e === "object" && e) failed.add(e); throw e; };
  const shown = (value: unknown, of?: object) => typeof value === "function" ? call(value, of) : typeof value === "object" && value ? markCalls(value) : value;
  const calls = new WeakMap<Function, unknown>();
  // A part of the SDK may be both called and looked into. The targets are empty: a frozen SDK would not let its own properties be shown otherwise.
  const call = (value: Function, of?: object) => {
    const kept = calls.get(value);
    if (kept) return kept;
    const face = new Proxy(() => {}, {
      has: (_, key) => key in value,
      get: (_, key) => shown((value as any)[key], value),
      apply: (_, _this, args) => {
        const given: any = Reflect.apply(value, of, args);
        return typeof given?.then === "function" ? given.then((x: unknown) => x, note) : given;
      },
    });
    calls.set(value, face);
    return face;
  };
  const face = typeof sdk === "function" ? call(sdk) : new Proxy({}, {has: (_, key) => key in sdk, get: (_, key) => shown((sdk as any)[key], sdk)});
  faces.set(sdk, face as object);
  return face as T;
}
/** An error of BB's that is not at hand any more, as it was. */
export const fromBb = (why: string, status?: number) => { const e = Object.assign(Error(why), status ? {status} : {}); failed.add(e); return e; };
/** The call to BB failed, not the bridge's own code. An answer BB gave but the bridge could not read is the bridge's own. */
export const bbFailed = (e: unknown) => typeof e === "object" && !!e && failed.has(e) && (e as Error).name !== "ZodError";

export type NotHanded = {kind: "later"; why: string} | {kind: "never"; why: string} | {kind: "own"; why: string};
/** What the person can do about it, by the bridge's own words for the failure. */
const NEVER: Record<string, string> = {
  thread_archived: "разговор этого чата закрыт. Выбери другой или начни новый в /menu и отправь сообщение ещё раз",
  thread_not_available: "разговор этого чата здесь больше недоступен. Выбери другой или начни новый в /menu и отправь сообщение ещё раз",
  batch_binding_changed: "пока сообщение готовилось, в теме выбрали другой разговор. Если оно нужно в новом, отправь его ещё раз",
  attachment_binding_changed: "пока сообщение готовилось, в теме выбрали другой разговор. Если оно нужно в новом, отправь его ещё раз",
  profile_target_changed: "настройки выбранного агента изменились. Выбери агента заново в /menu и отправь сообщение ещё раз",
  project_source_missing: "на выбранной машине нет папки проекта. Выбери другую в /menu и отправь сообщение ещё раз",
  section_missing: "выбранной папки больше нет. Выбери другую в /menu и отправь сообщение ещё раз",
};
export const PROJECT_GONE = "проекта этого чата больше нет. Выбери другой в /menu и отправь сообщение ещё раз";
export const THREAD_GONE = "разговор этого чата удалён. Начни новый в /menu и отправь сообщение ещё раз";
export const OWN_FAULT = "ошибка в самом мосте, три попытки не помогли. Отправь сообщение ещё раз или начни новый разговор в /menu";
/** Tries of a message the bridge itself fails on. */
export const OWN_TRIES = 3;
/** The file did not come from Telegram or was not written. */
export const FILE_NOT_SAVED = "file_not_saved";
export const ownFault = (why: string) => why === FILE_NOT_SAVED ? "файл не сохранился, три попытки не помогли. Отправь его ещё раз чуть позже" : OWN_FAULT;
/** The bridge's own words for a failure that says everything by itself. */
export const passes = (e: unknown) => ((e as Error)?.message ?? "") in NEVER;
/** Whether the thread or the project themselves are gone is asked of BB only when it answered «not found». */
export async function notHanded(e: unknown, gone: () => Promise<"thread" | "project" | undefined>): Promise<NotHanded> {
  const why = String((e as Error)?.message ?? e);
  if (!bbFailed(e)) {
    if (why === "host_offline") return {kind: "later", why: "машина этого чата не на связи"};
    return why in NEVER ? {kind: "never", why: NEVER[why]} : {kind: "own", why: cleanWhy(why)};
  }
  const status = Number((e as {status?: number}).status) || 0;
  if (status === 404 || threadMissing(e)) {
    const what = await gone();
    if (what) return {kind: "never", why: what === "thread" ? THREAD_GONE : PROJECT_GONE};
  } else if (status >= 400 && status < 500 && ![408, 409, 429].includes(status)) return {kind: "never", why: whyWords(why) + ". Измени сообщение или начни новый разговор в /menu"};
  return {kind: "later", why: status ? whyWords(why) : "агенты сейчас не отвечают"};
}

/** The call may do better later: BB did not say «no» to what was asked of it. */
export const passing = (e: unknown) => {
  const status = Number((e as {status?: number})?.status) || 0;
  return bbFailed(e) && (!status || status >= 500 || [408, 409, 429].includes(status));
};

/** A question of the agent that a message was given to as an answer. */
export type Asked = {
  threadId: string; interactionId: string; revision: string; turnId?: string; route?: any;
  /** By a reply to it, not by words while it was the only one open. */ reply?: true;
  /** What BB was asked to take, and since when; `cancel` — to close it. */ answer?: unknown; at?: number;
};
/** BB is still taking an answer to the question. */
export class Settling extends Error {}
/** A file waits until the agent's question is answered. */
export class Behind extends Error {}
/** An answer BB takes longer is not waited for: whether it got there is not known. */
export const SETTLING = 10 * 60_000;
const plain = (v: any): any => Array.isArray(v) ? v.map(plain) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, plain(v[k])]).filter(([, x]) => x !== undefined && x !== null && x !== "")) : v;
/** The whole answer, field by field; an empty field and none are the same. */
export const sameAnswer = (a: unknown, b: unknown) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));
/** Was the question closed with this very answer? Of a plugin's question BB keeps only that it was answered, not the words: undefined — BB does not tell. */
export const closedWith = (resolution: unknown, answer: unknown) =>
  (resolution as {kind?: unknown} | undefined)?.kind === "plugin_submitted" ? undefined : sameAnswer(resolution, answer);
export const closedNote = (title: string, answered: boolean) => `[Служебно: эти слова человек писал в ответ на твой вопрос${title}, но вопрос уже закрыт${
  answered ? " другим ответом" : ""}. Ответом или разрешением они не считаются, прими их как сведения.]`;
export const maybeNote = (title: string, closed = false) => `[Служебно: возможно, ты уже получил эти слова как ответ на вопрос${title}.${
  closed ? " Вопрос уже закрыт, этими ли словами — BB не сообщает." : ""} Сначала проверь, что уже сделано; второй раз не выполняй.]`;

/** The person wrote it long before the agent reads it: «tomorrow» and «in an hour» count from then. */
export const LONG_WAIT = 5 * 60_000;
export function writtenNote(sentAt: number | undefined, now: number, zone: string) {
  if (sentAt === undefined || now - sentAt * 1000 <= LONG_WAIT) return "";
  return `Сообщение написано ${when(sentAt * 1000, zone)}, передано тебе только сейчас. «Сегодня», «завтра», «через час» в нём считай от времени написания.`;
}
export const when = (ms: number, zone: string) => new Intl.DateTimeFormat("ru-RU",
  {timeZone: zone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"}).format(ms).replace(",", " в");
