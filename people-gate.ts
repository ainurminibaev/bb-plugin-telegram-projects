import {z} from "zod";
import type {Store} from "./model";

/**
 * С188: a new installation of an assistant serves its owner alone, in their private chat with the bot. Whether it is such
 * an installation the platform tells (peopleGate); told once, it is remembered for good — a platform that later says
 * otherwise, says nothing or is gone opens nothing. Where it was never told, everything is as before.
 *
 * Who may write to the bot at all is decided here and nowhere else: by the pair of a person and a chat.
 */
export const peopleClosedKey = "rights:people-closed";
const toldPrefix = "people-gate:told:";
const DAY = 24 * 3600_000;

export const peopleClosed = (store: Store) => store.get(peopleClosedKey) !== undefined;

export function mayWriteHere(store: Store, owner: number | undefined, chat: unknown, person: unknown) {
  if (!peopleClosed(store)) return true;
  // The owner is not known yet: they are recognised by the code they write in a private chat.
  if (owner === undefined) return typeof chat === "number" && chat > 0 && chat === person;
  return chat === owner && person === owner;
}

/** For the agent and the owner's screens: why a person is not added, a message is not sent. */
export const PEOPLE_CLOSED = "people_closed: эта установка отвечает только владельцу в его личном чате с ботом. Другим людям и в группы она не пишет, доступ им не выдаётся";
export const CHANNELS_CLOSED = "эта установка отвечает только владельцу в Telegram, другие каналы закрыты";
export const ADD_REFUSED = "Не добавил: пока я отвечаю только вам и только в этом чате. Доступ другим людям на этой установке не выдаётся, подробности — в README платформы.";
const OWNER_ONLY = "Этот бот отвечает только своему владельцу.";
const inGroup = (title: string) => `Я не отвечаю в группе «${title}» и не собираю её переписку: пока я работаю только с вами и только в этом чате. Подробности — в README платформы.`;

const gate = z.object({required: z.boolean(), state: z.string().optional(), missing: z.array(z.string()).optional(), unsure: z.array(z.string()).optional()});
export type PeopleGate = z.infer<typeof gate>;

/** Asks the platform and remembers. Nothing — it did not answer, does not know the question (an older one) or cannot be understood. */
export async function askPeopleGate(store: Store, call: (outputSchema: z.ZodType) => Promise<unknown>, log?: (line: string) => void, now = Date.now()): Promise<PeopleGate | undefined> {
  let failed: unknown;
  const said = gate.safeParse(await (async () => call(gate))().catch(error => { failed = error; }));   // a call that throws at once is no answer either
  if (!said.success) {
    log?.(`the platform did not say whether people are closed here, ${peopleClosed(store) ? "they stay closed" : "all is as before"}: ${String((failed as Error)?.message ?? "an answer that is not understood").slice(0, 160)}`);
    return undefined;
  }
  if (said.data.required && !peopleClosed(store)) store.put(peopleClosedKey, {at: now});
  return said.data;
}

/** `people-gate`: the installer waits for `required: true` before it shows the owner the code to connect the bot. Exit code 0 is
 * not enough: it is also given where nothing is closed (`required: false`). */
export async function peopleGateCommand(store: Store, ask: () => Promise<PeopleGate | undefined>) {
  const said = await ask(), closed = peopleClosed(store);
  if (!said && !closed) return {exitCode: 1, stderr: "people_gate_unknown: платформа не ответила, закрыты ли люди, неизвестно"};
  return {exitCode: 0, stdout: JSON.stringify({required: closed, people: closed ? "closed" : "as_before", platform: said ? "answered" : "no_answer"})};
}

type Say = (method: string, body: Record<string, unknown>) => Promise<unknown>;
/** Whose update it is and where. An update of a kind not known here belongs to nobody: it is not let in. */
function placeOf(update: any) {
  const kinds = ["message", "edited_message", "callback_query", "message_reaction", "my_chat_member"];
  const kind = kinds.find(k => update?.[k]), body = kind && update[kind];
  const chat = kind === "callback_query" ? body.message?.chat : body?.chat, person = kind === "message_reaction" ? body.user : body?.from;
  return {kind, body, chat, person: person?.id as number | undefined};
}

/**
 * At the very head of the intake, before the archive: true — the update is not for this installation, nothing of it is
 * kept or answered. The owner learns the reason in their own chat, a stranger gets one neutral line a day, a group nothing.
 */
export function closedUpdate(store: Store, owner: number | undefined, update: any, tg: (chat: number) => Say, now = Date.now()) {
  if (!peopleClosed(store)) return false;
  const {kind, body, chat, person} = placeOf(update);
  if (kind && mayWriteHere(store, owner, chat?.id, person)) return false;
  const once = (key: string) => {
    const at = store.get<number>(toldPrefix + key);
    if (at !== undefined && now - at < DAY) return false;
    for (const row of store.list<number>(toldPrefix)) if (now - row.value >= DAY) store.del(row.key);
    store.put(toldPrefix + key, now); return true;
  };
  // Waited for by nobody: a slow Telegram must not hold the owner's own messages behind it.
  const say = (to: number, method: string, body: Record<string, unknown>) => { void Promise.resolve().then(() => tg(to)(method, body)).catch(() => {}); };
  if (kind === "callback_query") { say(chat?.id ?? 0, "answerCallbackQuery", {callback_query_id: body.id, text: OWNER_ONLY}); return true; }
  if (chat?.id < 0 && owner !== undefined) {
    const joined = ["member", "administrator", "creator"], added = kind === "my_chat_member" &&
      joined.includes(body.new_chat_member?.status) && !joined.includes(body.old_chat_member?.status);
    // Every adding is an attempt of its own; the owner's messages in one group are told of once a day.
    if (added) store.put(toldPrefix + chat.id, now);
    if (added || kind === "message" && person === owner && once(String(chat.id)))
      say(owner, "sendMessage", {chat_id: owner, text: inGroup(String(chat.title ?? chat.id).slice(0, 100))});
    return true;
  }
  if (kind === "message" && chat?.type === "private" && person !== undefined && !body.from?.is_bot && once(String(person)))
    say(chat.id, "sendMessage", {chat_id: chat.id, text: OWNER_ONLY});
  return true;
}
