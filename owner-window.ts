import {createHash, randomInt, webcrypto} from "node:crypto";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import type {Store, Telegram} from "./model";

/**
 * What the owner types into a group's thread in BB itself. BB signs it with its account — and so it signs whatever is sent there by a
 * command on the server, at anyone's request: the signature tells nothing. So the window signs too, with a key that is made in the
 * owner's browser, cannot be taken out of it and is unknown to the server. The owner confirms each browser once, in Telegram, by the
 * code on its screen. No signature — nobody's words, as before.
 */
type Threads = BbPluginApi["sdk"]["threads"];
export type WindowDeps = {store: Store; bot: number; owner: number; threads: Pick<Threads, "events" | "get"> & {queuedMessages: Pick<Threads["queuedMessages"], "list">};
  signal?: AbortSignal};
type Key = {id: string; code: string; name: string; owner: number; state: "asked" | "confirmed" | "refused"; at: number};
type Input = readonly {type: string; text?: string; visibility?: string}[] | undefined;

const BROWSERS = ["Chrome", "Safari", "Firefox", "Edge", "BB"] as const, SYSTEMS = ["Mac", "Windows", "Linux", "iPhone", "iPad", "Android"] as const;
const publicKey = z.object({kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/)}).strict();
type PublicKey = z.infer<typeof publicKey>;
const thread = z.string().regex(/^thr_\w{1,60}$/);
export const windowInputs = {
  state: z.object({thread, key: publicKey.nullable()}).strict(),
  ask: z.object({key: publicKey, browser: z.enum(BROWSERS).nullable(), system: z.enum(SYSTEMS).nullable()}).strict(),
  said: z.object({thread, key: publicKey, at: z.number().int(), text: z.string().regex(/^[0-9a-f]{64}$/), files: z.number().int().min(0).max(100), signature: z.string().regex(/^[\w-]{86}$/)}).strict(),
};

const ASK_MS = 10 * 60_000, FRESH_MS = 30_000, SKEW_MS = 86400_000, KEEP_MS = 45 * 86400_000, ASKS_PER_HOUR = 3;
const keyKey = (bot: number, id = "") => `window:key:${bot}:${id}`;
const sayKey = (id = "") => `window:said:${id}`;
const asksKey = (bot: number) => `window:asks:${bot}`;
const requestKey = (thread: string, request: string) => `window:by:${thread}:${request}`;
const rowKey = (row: string) => `window:row:${row}`;
const idOf = (key: PublicKey) => createHash("sha256").update(`${key.x}.${key.y}`).digest("hex").slice(0, 32);
/** The window and BB may lay out the same words with other spaces. The app counts it the same way (window-key.ts). */
const plain = (text: string) => text.replace(/\s+/gu, " ").trim();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** All that a message holds, hidden parts and files too. */
export const contentOf = (input: Input) => hash(JSON.stringify((input ?? []).map(one => Object.entries(one)
  .filter(([name, value]) => name !== "mentions" && value !== undefined && value !== null).sort(([x], [y]) => x < y ? -1 : 1))));
/** What the window signs: the words and how many files go with them. A part the person did not see is not theirs. */
const signs = (input: Input, {text, files}: {text: string; files: number}) => {
  const parts = input ?? [], words = parts.filter(one => one.type === "text");
  return !parts.some(one => one.visibility === "agent-only") && parts.length - words.length === files && hash(plain(words.map(one => one.text ?? "").join(" "))) === text;
};
export const signedText = (said: {thread: string; at: number; text: string; files: number}) => `bb-window\n${said.thread}\n${said.at}\n${said.text}\n${said.files}`;

type Mark = {by: number; at: number; key: string};
/** Signed while it waited in the queue. `left` — when BB sent it; `request` — the one request it became. */
type RowMark = Mark & {thread: string; content: string; left?: number; request?: string};
/** The owner typed this request in a window they confirmed. */
export const typedByOwner = (store: Store, thread: string, request: string) => store.get<Mark>(requestKey(thread, request))?.by;

/** BB's word that a waiting message has been sent, or taken out. Changed after it was signed, it is not the owner's any more. */
export function queueMoved(store: Store, row: {id: string; content: Input}, sent: boolean) {
  const mark = store.get<RowMark>(rowKey(row.id));
  if (!mark || mark.left) return;
  if (sent && mark.content === contentOf(row.content)) store.put(rowKey(row.id), {...mark, left: Date.now()} satisfies RowMark);
  else store.del(rowKey(row.id));
}
/** A request made of messages the owner signed while they waited: every one of them, each once. */
export function waitedByOwner(store: Store, bot: number, thread: string, data: {requestId: string; at: number; input?: Input; inputGroups?: Input[]}) {
  const marks = store.list<RowMark>(rowKey("")).filter(({value}) => value.thread === thread && value.left !== undefined && Math.abs(value.left - data.at) < FRESH_MS &&
    (!value.request || value.request === data.requestId) && store.get<Key>(keyKey(bot, value.key))?.state === "confirmed");
  const found = (data.inputGroups ?? [data.input]).map(one => { const at = marks.findIndex(({value}) => value.content === contentOf(one)); return at < 0 ? undefined : marks.splice(at, 1)[0]; });
  if (!found.length || !found.every(one => one && one.value.by === found[0]!.value.by)) return undefined;
  for (const one of found) if (!one!.value.request) store.put(one!.key, {...one!.value, request: data.requestId});
  return found[0]!.value.by;
}

function confirmed({store, bot, owner}: WindowDeps, key: PublicKey) {
  const known = store.get<Key>(keyKey(bot, idOf(key)));
  return known?.state === "confirmed" && known.owner === owner ? known : undefined;
}

export function windowState({store, bot, owner}: WindowDeps, key: PublicKey | null): {state: "new" | "asked" | "confirmed" | "refused"; code?: string} {
  const known = key ? store.get<Key>(keyKey(bot, idOf(key))) : undefined;
  if (!known || known.owner !== owner || known.state === "asked" && Date.now() - known.at > ASK_MS) return {state: "new"};
  return {state: known.state, ...(known.state === "asked" && {code: known.code})};
}

/** The question to the owner. Whoever asks from the server cannot see the owner's screen, and the owner sees no code of theirs. */
export async function askWindow(deps: WindowDeps & {tg: Telegram}, {key, browser, system}: z.infer<typeof windowInputs.ask>) {
  const {store, bot, owner, tg} = deps, now = Date.now(), id = idOf(key), known = windowState(deps, key);
  if (known.state === "asked" || known.state === "confirmed") return known;
  const recent = (store.get<number[]>(asksKey(bot)) ?? []).filter(at => now - at < 3600_000);
  if (recent.length >= ASKS_PER_HOUR) return {state: "new" as const, reason: "too_many"};
  const name = [browser, system].filter(Boolean).join(", ") || "неизвестный браузер", code = String(randomInt(1000, 10_000)), codes = new Set([code]);
  while (codes.size < 3) codes.add(String(randomInt(1000, 10_000)));
  const shown = [...codes].map(text => ({text, order: randomInt(1 << 30)})).sort((a, b) => a.order - b.order);
  store.put(keyKey(bot, id), {id, code, name, owner, state: "asked", at: now} satisfies Key);
  store.put(asksKey(bot), [...recent, now]);
  try {
    await tg("sendMessage", {chat_id: owner, text: `Вы сейчас открыли BB (${name}) и хотите писать агенту в тред группы?\n\nВыберите код, который видите на экране BB. ` +
      "После этого ваши слова из этого браузера пойдут с вашими правами. Если вы BB не открывали, нажмите «Это не я».",
      reply_markup: {inline_keyboard: [shown.map(({text}) => ({text, callback_data: `ow:${text}:${id}`})), [{text: "Это не я", callback_data: `ow:no:${id}`}]]}});
  } catch (error) { store.del(keyKey(bot, id)); store.put(asksKey(bot), recent); throw error; }
  return {state: "asked" as const, code};
}

const words = (known: Key) => known.state === "confirmed"
  ? {text: `Браузер подтверждён (${known.name}). То, что вы печатаете в BB в тредах групп, идёт с вашими правами.`,
    reply_markup: {inline_keyboard: [[{text: "Отозвать", callback_data: `ow:off:${known.id}`}]]}}
  : {text: `Браузер не подтверждён (${known.name}).`, reply_markup: {inline_keyboard: []}};

export async function acceptWindowCallback({store, bot, owner, tg}: Pick<WindowDeps, "store" | "bot" | "owner"> & {tg: Telegram}, update: any) {
  const cq = update?.callback_query, m = /^ow:(\d{4}|no|off):([0-9a-f]{32})$/.exec(cq?.data ?? "");
  if (!m) return false;
  const answer = (text?: string) => tg("answerCallbackQuery", {callback_query_id: cq.id, ...(text && {text})}).catch(() => {});
  if (cq.from?.id !== owner || cq.message?.chat?.id !== owner) { await answer(); return true; }
  const show = async (message: ReturnType<typeof words>) => {
    // Without this message there would be nothing to take the browser back with.
    const edited = await tg("editMessageText", {chat_id: owner, message_id: cq.message.message_id, ...message})
      .then(() => true, (error: unknown) => /message is not modified/i.test(String(error)));
    if (!edited && message.reply_markup.inline_keyboard.length) await tg("sendMessage", {chat_id: owner, ...message});
  };
  const known = store.get<Key>(keyKey(bot, m[2])), off = m[1] === "off";
  if (known?.owner === owner && known.state === "confirmed" && !off) { await answer("Уже подтверждено"); await show(words(known)); return true; }
  if (!known || known.owner !== owner || known.state !== (off ? "confirmed" : "asked") || !off && Date.now() - known.at > ASK_MS) {
    await answer("Этот вопрос уже закрыт.");
    await tg("editMessageReplyMarkup", {chat_id: owner, message_id: cq.message.message_id, reply_markup: {inline_keyboard: []}}).catch(() => {});
    return true;
  }
  const yes = m[1] === known.code, now: Key = {...known, state: yes ? "confirmed" : "refused", at: Date.now()};
  store.put(keyKey(bot, known.id), now);
  await answer(yes ? "Подтверждено" : off ? "Отозвано" : "Не подтверждено");
  await show(yes ? words(now) : {...words(now), text: off ? `Браузер отозван (${known.name}). Слова из него в тредах групп больше не считаются вашими.`
    : m[1] === "no" ? `Браузер не подтверждён (${known.name}). Если BB открывали не вы, этот вопрос вызвал кто-то со входом в BB или программа на его сервере.`
    : `Код не совпал, браузер не подтверждён (${known.name}).`});
  return true;
}

/** Every confirmed browser once more, each with its own «Отозвать»: for an owner who has lost those messages. */
export async function showWindows({store, bot, owner, tg}: Pick<WindowDeps, "store" | "bot" | "owner"> & {tg: Telegram}) {
  const known = store.list<Key>(keyKey(bot)).map(one => one.value).filter(one => one.owner === owner && one.state === "confirmed");
  for (const one of known) await tg("sendMessage", {chat_id: owner, ...words(one)});
  return known.length;
}

const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/** The window says: this was typed here just now. One signature names one request or one queued message, the one with these words. */
export async function acceptSaid(deps: WindowDeps, said: z.infer<typeof windowInputs.said>, guests: (thread: string) => Promise<boolean>): Promise<boolean> {
  const {store, owner, threads, signal} = deps, now = Date.now();
  if (!confirmed(deps, said.key) || Math.abs(now - said.at) > SKEW_MS) return false;
  const key = await webcrypto.subtle.importKey("jwk", said.key, {name: "ECDSA", namedCurve: "P-256"}, false, ["verify"]);
  if (!await webcrypto.subtle.verify({name: "ECDSA", hash: "SHA-256"}, key, Buffer.from(said.signature, "base64url"), Buffer.from(signedText(said)))) return false;
  if (!await guests(said.thread)) return false;
  // By what was signed: one key can sign the same words in more than one way.
  const once = sayKey(createHash("sha256").update(idOf(said.key) + "\n" + signedText(said)).digest("hex"));
  if (store.get(once)) return false;
  store.put(once, {at: now});
  for (const prefix of [sayKey(), "window:by:", "window:row:"])
    for (const {key: old, value} of store.list<{at: number}>(prefix)) if (now - value.at > KEEP_MS) store.del(old);
  const own = (row: {initiator?: string | null; senderThreadId?: string | null; originPluginId?: string | null}) =>
    row.initiator === "user" && !row.senderThreadId && !row.originPluginId;
  const mark = {by: owner, at: now, key: idOf(said.key)};
  for (const wait of [0, 300, 1200]) {
    if (wait) await pause(wait);
    const found: (() => void)[] = [];
    for (const row of await threads.events.list({threadId: said.thread, order: "desc", limit: "20", types: ["client/turn/requested"], signal})) {
      if (row.type !== "client/turn/requested" || row.createdAt < now - FRESH_MS) continue;
      const data = row.data as {requestId: string; input?: Input; initiator?: string; senderThreadId?: string | null; originPluginId?: string | null; retryOfRequestId?: string | null};
      if (!own(data) || data.retryOfRequestId || !signs(data.input, said) || store.get(requestKey(said.thread, data.requestId))) continue;
      if (store.list<RowMark>(rowKey("")).some(one => one.value.request === data.requestId)) continue;
      found.push(() => store.put(requestKey(said.thread, data.requestId), mark satisfies Mark));
    }
    for (const row of await threads.queuedMessages.list({threadId: said.thread, signal})) {
      if (row.createdAt < now - FRESH_MS || !own(row) || row.payload.kind !== "inline" || !signs(row.content, said) || store.get(rowKey(row.id))) continue;
      found.push(() => store.put(rowKey(row.id), {...mark, thread: said.thread, content: contentOf(row.content)} satisfies RowMark));
    }
    // Two alike at once: a command may have said the same, and which one is the owner's cannot be told.
    if (found.length) { if (found.length === 1) found[0](); return found.length === 1; }
  }
  return false;
}
