import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {closedWith} from "./before-hand-over";
import {codexAsyncQuestions} from "./codex-async-question";
import {threadMissing} from "./archived-thread";
import type {Store} from "./model";

/**
 * The answer to a Codex question reaches the agent as one message Codex's own plugin sends right after BB has taken the
 * answer; when the machine is away at that moment, the message is not sent again. The bridge looks a minute later whether
 * the thread was asked for a turn with that answer; if it was not and the machine is back, it gives the answer itself, once.
 * Only what a person answered through the bridge is looked after: not a permission, not an answer given in BB.
 */
export type GivenAnswer = {
  threadId: string; interactionId: string; turnId: string; value: unknown; title: string; answer: string;
  by: number; /** Their name, for the agent of a group. */ name?: string; /** What the answerer was trusted with then: no less is needed when the answer goes again. */ trust: number;
  chat: number; topic: number; message?: number; revision?: string; at: number;
  /** Since when the machine has been there without a break. */ upAt?: number; lookAt?: number;
  /** Given by the bridge: the mark of the message. Not given again whatever becomes of it. */ sent?: {token: string; at: number};
};
type Sdk = Pick<BbPluginApi["sdk"], "threads" | "hosts" | "environments">;
type Interaction = Parameters<typeof codexAsyncQuestions>[0];
export type AnswerCheck = {
  store: Store; sdk: Sdk; signal?: AbortSignal; now?: () => number;
  mine: (row: GivenAnswer) => boolean;
  /** May it still go to the agent: the same chat, thread and access. later — on pause; gone — there is nobody to tell either. */
  may: (row: GivenAnswer) => "yes" | "no" | "later" | "gone" | Promise<"yes" | "no" | "later" | "gone">;
  /**
   * Gives it as a message with the rights of the turn that asked. `mark` is called right before it leaves; one put into a queue
   * instead takes the row (`key`) away in the same write, so that a break between the two never gives the answer twice.
   */
  give: (row: GivenAnswer, words: string, mark: (token: string) => void, key: string) => Promise<"given" | "queued" | "later" | "no">;
  /** `unsure` — it was given by the bridge, and whether it got there is not known. */
  tell: (row: GivenAnswer, unsure: boolean) => void | Promise<void>;
};
const PREFIX = "codex-answer:", LOOK_MS = 15_000, WAIT_MS = 60_000, UNSURE_MS = 120_000, DAY_MS = 86_400_000;
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const quoted = (title: string) => title.trim().split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
/** What Codex's plugin itself would have written; `from` — who answered, when the message goes on with somebody else's request. */
export const answerWords = (row: Pick<GivenAnswer, "title" | "answer">, from?: string) =>
  `${quoted(row.title)}\n\n${from ? `Ответ от ${flat(from).slice(0, 80)}:\n` : ""}${row.answer.trim()}`;
export const NOT_REACHED = "До агента не дошёл ответ на вопрос", NOT_KNOWN = "Не знаю, дошёл ли до агента ответ на вопрос", ASK_AGAIN = "Если он ещё нужен, напишите его сообщением.";
export const notReached = (row: Pick<GivenAnswer, "title">, unsure: boolean, tr = (text: string) => text) =>
  `${tr(unsure ? NOT_KNOWN : NOT_REACHED)} «${flat(row.title).slice(0, 200)}». ${tr(ASK_AGAIN)}`;

/** BB has taken a person's answer. */
export function answerGiven(store: Store, question: Interaction, value: unknown,
  row: Omit<GivenAnswer, "interactionId" | "value" | "title" | "answer">) {
  const asked = codexAsyncQuestions(question), said = (value as any)?.answers?.["question-1"] as {selected?: string[]; freeText?: string} | undefined;
  if (asked?.length !== 1 || !said) return;
  const answer = [...(asked[0].options ?? []).filter((_, n) => said.selected?.includes("option-" + (n + 1))), ...(said.freeText?.trim() ? [said.freeText.trim()] : [])].join("\n");
  if (answer) store.put(PREFIX + question.id, {...row, interactionId: question.id, value, title: asked[0].title, answer} satisfies GivenAnswer);
}

/** Did Codex's plugin pass this answer on, or is it about to? */
async function passedOn(d: AnswerCheck, row: GivenAnswer) {
  const ours = (text: string) => { const said = flat(text); return said.includes(flat(quoted(row.title))) && said.includes(flat(row.answer)); };
  const words = (input: any) => (Array.isArray(input) ? input : []).map((part) => part?.text ?? "").join("\n");
  const waiting = await d.sdk.threads.queuedMessages.list({threadId: row.threadId}) as unknown as {originPluginId?: string | null; content?: unknown}[];
  if (waiting.some((one) => one.originPluginId === "provider-codex" && ours(words(one.content)))) return true;
  let beforeSeq: string | undefined;
  for (let page = 0; page < 20; page++) {
    const rows = await d.sdk.threads.events.list({threadId: row.threadId, order: "desc", limit: "100", beforeSeq, types: ["client/turn/requested"], signal: d.signal});
    for (const event of rows) {
      if (event.createdAt < row.at) return false;
      const data = event.data as {originPluginId?: string; input?: unknown};
      if (data.originPluginId === "provider-codex" && ours(words(data.input))) return true;
    }
    if (rows.length < 100) return false;
    beforeSeq = String(rows.at(-1)!.seq);
  }
  throw Error("history_too_long");   // not known: nothing is given
}
async function machineThere(d: AnswerCheck, threadId: string) {
  const {environmentId} = await d.sdk.threads.get({threadId, signal: d.signal});
  if (!environmentId) return true;
  const {hostId} = await d.sdk.environments.get({environmentId, signal: d.signal});
  return !hostId || (await d.sdk.hosts.get({hostId, signal: d.signal})).status === "connected";
}

/** One look at the answers of a place. What BB does not tell now is asked at the next look. */
export async function checkAnswers(d: AnswerCheck) {
  const now = d.now ?? Date.now;
  for (const {key, value: row} of d.store.list<GivenAnswer>(PREFIX)) {
    if (d.signal?.aborted) return;
    if (!d.mine(row) || now() - row.at < WAIT_MS || now() < (row.lookAt ?? 0)) continue;
    const save = (more: Partial<GivenAnswer>) => d.store.put(key, Object.assign(row, more));
    const lost = async (unsure = false) => { d.store.del(key); await d.tell(row, unsure); };
    save({lookAt: now() + LOOK_MS});
    try {
      if (row.sent) {
        if (d.store.get<{requestId?: string}>("reply:ingress:" + row.sent.token)?.requestId) { d.store.del(key); continue; }
        if (now() - row.sent.at < UNSURE_MS) continue;
        const [asked, queue] = await Promise.all([d.sdk.threads.events.list({threadId: row.threadId, order: "desc", limit: "100", types: ["client/turn/requested"], signal: d.signal}),
          d.sdk.threads.queuedMessages.list({threadId: row.threadId})]);
        if (JSON.stringify(queue).includes(row.sent.token)) continue;   // the agent is at work: it waits its turn
        if (JSON.stringify(asked).includes(row.sent.token)) d.store.del(key); else await lost(true);
        continue;
      }
      const there = await machineThere(d, row.threadId);
      if (!there) { if (row.upAt !== undefined) save({upAt: undefined}); }
      else if (row.upAt === undefined) save({upAt: now()});
      if (await passedOn(d, row)) { d.store.del(key); continue; }
      const may = await d.may(row);
      if (may === "gone") { d.store.del(key); continue; }
      if (now() - row.at > DAY_MS || may === "no") { await lost(); continue; }
      if (may === "later" || !there || now() - row.upAt! < WAIT_MS) continue;
      const question = await d.sdk.threads.interactions.get({threadId: row.threadId, interactionId: row.interactionId}) as any;
      // Closed with other words: that answer is not the bridge's business. Where BB does not tell the words, the row itself is the
      // proof: it is written only after BB has taken this answer, and a question is answered once.
      if (question?.status !== "resolved" || closedWith(question.resolution, {kind: "request_answer", value: row.value}) === false) { d.store.del(key); continue; }
      const how = await d.give(row, answerWords(row), (token) => save({sent: {token, at: now()}}), key);
      if (how === "no") await lost();
    } catch (e) {
      if (threadMissing(e)) d.store.del(key);
    }
  }
}
