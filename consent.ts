import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { threadMissing } from "./archived-thread";
import { codexAsyncAnswer, codexAsyncQuestions, codexAsyncQuestionTurn, interactionOpen } from "./codex-async-question";
import { peopleOfRequest, turnPeople } from "./delete-command";
import { answerGiven, answerWords, checkAnswers, notReached, type GivenAnswer } from "./codex-answer-check";
import { mayWriteHere } from "./people-gate";
import { trustIn } from "./rights";
import type { GroupTopicPolicy } from "./ingress";
import { TelegramFailure, type Store, type Telegram } from "./model";
import { messageLink, queueAnswerTurn, queueLostAnswer } from "./owner-ask";
import { channelScope, messengerName } from "./channels/scope";
import { ReplyRoutes } from "./reply-routing";
import { activeTurn, requestsOfTurn } from "./schedule-requester";

/**
 * What an agent asks by BB's own means while it works for a group or a participant's private chat.
 * A question goes to the same place with buttons; the person whose request is in this turn or the owner answers it.
 * A permission goes to the owner's private chat only, the place gets one line without details; a participant's word is
 * no permission. What cannot be shown, and what nobody answers in time, is refused: the turn never waits for good.
 */
type Card = { chat: number; message: number };
type Answer = { value?: string; text?: string; allow?: boolean; label: string; by: number; name: string };
export type Asked = {
  interactionId: string; threadId: string; turnId?: string;
  kind: "question" | "permission"; native: string;
  chatId: number; topicId: number; messageId?: number;
  what: string; requester: string;
  /** It is not known whether the card came: sent once more already. */ unsure?: true;
  /** Besides the owner. */
  people: number[];
  options: { label: string; value: string }[]; words: boolean; questionId?: string;
  card?: Card; waiting?: Card;
  /** sending — not shown yet; answered and refused — BB is still to be told until `told`. */
  state: "sending" | "pending" | "answered" | "refused" | "closed";
  tries: number; nextAt?: number; told?: true; answer?: Answer; reason?: string;
  at: number; expiresAt: number;
};
type Job = { state: string; ownerId: number; route: { chatId: number; topicId: number; messageId: number; updateId: number; senderId: number; senderName?: string; threadId: string } };
type Threads = BbPluginApi["sdk"]["threads"];
type Interaction = Awaited<ReturnType<Threads["interactions"]["get"]>>;
export type ConsentContext = {
  store: Store;
  sdk: Pick<BbPluginApi["sdk"], "threads" | "hosts" | "environments">;
  bot: number;
  owner: number;
  tg: (chat: number) => Telegram;
  /** The bridge's words in the language and wording of this installation. */ tr?: (text: string) => string;
  placeName: (place: { chat: number; topic: number }) => string;
  ttlMs: number;
  /** Look into every place, not only where something is known to have happened: after a start. */
  everywhere?: boolean;
  now?: () => number;
  signal?: AbortSignal;
};

const ROWS = "ask:native:", key = (id: string) => ROWS + id;
const NOTICED = "ask:native-thread:";
const messageKey = (card: Card) => `ask:native-message:${card.chat}:${card.message}`;
const KEEP_MS = 7 * 86_400_000, SHOW_MS = 5 * 60_000;
/** BB says that something changed about a thread's questions: the next pass looks there, also after a restart. */
export const noticeAsked = (store: Store, thread: string) => store.put(NOTICED + thread, 1);

export function describeInteraction(payload: any): string {
  const subject = payload?.subject ?? {};
  if (payload?.kind === "approval") {
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    // The employee's guard hook writes what exactly would happen into the reason.
    const known = reason && !/^This command requires approval$/i.test(reason);
    if (subject.kind === "command")
      return known ? reason : "выполнить команду: " + String(subject.command ?? "");
    if (known) return reason;
    if (subject.kind === "file_change") return "изменить файлы в рабочей папке";
    if (subject.kind === "permission_grant") return "действие " + String(subject.toolName ?? "во внешнем сервисе");
    return "выполнить действие";
  }
  if (typeof payload?.kind === "string" && payload.kind.endsWith("mcp-elicitation")) {
    const data = payload.data ?? {};
    const params = (data.params ?? []).map((p: any) => `${p.label ?? p.name}=${String(p.value).slice(0, 60)}`).join(", ");
    return `действие ${data.toolName ?? "во внешнем сервисе"}${data.serverName ? " в " + data.serverName : ""}${params ? ": " + params : ""}`;
  }
  return String(payload?.title ?? "выполнить действие");
}

/** All that the owner allows: the agent's reason never stands in for the command or the rights themselves. */
function permissionWhat(payload: any) {
  const { kind, ...subject } = payload?.subject ?? {}, said = describeInteraction(payload);
  const exact = payload?.kind !== "approval" ? JSON.stringify(payload?.data?.params ?? payload?.data ?? {}, null, 1)
    : kind === "command" ? String(subject.command ?? "") : Object.keys(subject).length ? JSON.stringify(subject, null, 1) : "";
  const text = exact && !said.includes(exact) ? `${said}\n\n${exact}` : said;
  return text.length <= 3000 ? text : text.slice(0, 3000) + "\n… Показано не всё, целиком запрос виден в BB.";
}
const isPermission = (payload: any) => payload?.kind === "approval" || String(payload?.kind ?? "").endsWith("mcp-elicitation");
const inTopic = (topic: number) => topic > 1 ? { message_thread_id: topic } : {};
const underRequest = (c: Asked) => c.messageId ? { reply_parameters: { message_id: c.messageId, allow_sending_without_reply: true } } : {};
const lasting = (e: unknown) => e instanceof TelegramFailure && !e.ambiguous && !/429|_5\d\d/.test(e.code);

function questionText(c: Asked) {
  const how = [c.options.length ? "кнопкой" : "", c.words ? "ответом на это сообщение" : ""].filter(Boolean).join(" или ");
  const end = c.state === "answered" ? `✓ ${c.answer!.label} — ${c.answer!.name}`
    : c.state === "refused" ? "Никто не ответил, вопрос закрыт." : c.state === "closed" ? "Вопрос уже закрыт."
      : c.people.length || c.chatId > 0 ? `Ответьте ${how}.` : `Ответить может владелец: ${how}.`;
  return `❓ ${c.what}\n\n${end}`;
}
function permissionText(c: Asked, ctx: ConsentContext) {
  const link = c.chatId < 0 && c.messageId ? messageLink(c.chatId, c.topicId, c.messageId) : undefined;
  return [`Нужно разрешение. Откуда: ${ctx.placeName({ chat: c.chatId, topic: c.topicId })}.${c.requester ? ` Просит: ${c.requester}.` : ""}`,
    link ? `Исходная просьба: ${link}` : "", c.what,
    c.state === "answered" ? (c.answer!.allow ? "Разрешено один раз." : "Отказано.")
      : c.state === "refused" ? "Ответа не было, действие не выполнено." : c.state === "closed" ? "Запрос уже закрыт." : "Разрешить один раз?",
  ].filter(Boolean).join("\n");
}
const waitingText = (c: Asked) => c.state === "answered" ? (c.answer!.allow ? "Владелец разрешил." : "Владелец отказал.")
  : c.state === "refused" ? "Владелец не ответил, действие не выполнено." : "Запрос владельцу уже закрыт.";

async function refresh(ctx: ConsentContext, c: Asked) {
  const edit = (card: Card, text: string) => ctx.tg(card.chat)("editMessageText", { chat_id: card.chat, message_id: card.message, text }).catch(() => {});
  if (c.card) await edit(c.card, c.kind === "question" ? questionText(c) : permissionText(c, ctx));
  if (c.waiting) await edit(c.waiting, waitingText(c));
}

/** Tells BB the answer or the refusal; repeated by the next passes until BB has it or the question is gone. */
const UNSHOWN = "Агент задал вопрос, но показать его здесь не вышло. Ответить на него можно в BB.";
async function tell(ctx: ConsentContext, c: Asked) {
  const target = { threadId: c.threadId, interactionId: c.interactionId }, { interactions } = ctx.sdk.threads;
  const done = () => { c.told = true; ctx.store.put(key(c.interactionId), c); };
  try {
    const i = await interactions.get(target);
    if (!interactionOpen(i)) { done(); return; }
    if (c.kind === "permission") {
      const allow = c.answer?.allow === true, payload = i.payload as any;
      if (payload.kind === "approval") await interactions.resolve({ ...target, resolution: allow
        ? { decision: "allow_once", grantedPermissions: payload.subject?.kind === "permission_grant" ? payload.subject.permissions : null } : { decision: "deny" } } as never);
      else await interactions.respond({ ...target, value: { action: allow ? "accept" : "decline" } });
      done(); return;
    }
    // The agent must not take the bridge's refusal for somebody's answer.
    const words = c.answer ? c.answer.text : `[мост ${messengerName()}, это не ответ человека] ${c.reason}`;
    const asked = codexAsyncQuestions(i);
    if (!asked) {
      const questions = (i.payload as any).questions as { id: string }[];
      const answers = Object.fromEntries(questions.map((q) => [q.id, c.answer?.value !== undefined ? { selected: [c.answer.value] } : { selected: [], freeText: words }]));
      await interactions.resolve({ ...target, resolution: { kind: "user_answer", answers } } as never)
        .catch((e) => { if (c.answer) throw e; return interactions.cancel(target); });   // a choice-only form takes no words
      done(); return;
    }
    // Codex does not stop for its question. While the turn runs the answer joins it; a finished turn gets it as an
    // ordinary message of the place, so that the agent's reply is delivered there like any other.
    const running = await activeTurn(ctx.sdk.threads.events, c.threadId, ctx.signal);
    if (running && (c.turnId ? running.id === c.turnId : !!c.answer)) {   // a refusal goes to the turn that asked, never to another one
      const routes = new ReplyRoutes(ctx.store);
      routes.questionAsked(c.threadId, running.id); routes.questionAnswered(c.threadId, running.id);
      const at = Date.now(), value = codexAsyncAnswer(asked, c.answer?.value !== undefined ? { option: c.answer.value } : { text: words! })
        ?? { answers: Object.fromEntries(asked.map((_, n) => ["question-" + (n + 1), { selected: [], freeText: words }])) };
      await interactions.respond({ ...target, value: value as never });
      if (c.answer) answerGiven(ctx.store, i, value, { threadId: c.threadId, turnId: running.id, by: c.answer.by, name: c.answer.name, trust: trustIn(ctx.store, ctx.bot, ctx.owner, c.answer.by),
        chat: c.chatId, topic: c.topicId, message: c.messageId, at });
      done(); return;
    }
    // The turn that asked is over or not known, and nobody has seen the question: the chat hears of it, it stays open in BB.
    if (!c.answer && !c.card) {
      await ctx.tg(c.chatId)("sendMessage", { chat_id: c.chatId, ...inTopic(c.topicId), ...underRequest(c), text: ctx.tr?.(UNSHOWN) ?? UNSHOWN });
      c.state = "closed"; done(); return;
    }
    ctx.store.atomic(() => {
      if (c.answer && !ctx.store.get<Asked>(key(c.interactionId))?.told && !queueAnswerTurn(ctx.store, ctx.bot, ctx.owner, { id: randomUUID(), origin: { chat: c.chatId, topic: c.topicId }, replyTo: c.messageId } as never,
        `Ответ на твой вопрос «${c.what.slice(0, 1000)}»: «${c.answer.label}».`, { id: c.answer.by, name: c.answer.name })) c.state = "closed";   // the place is no longer connected: nobody takes the answer
      done();
    });
    await interactions.cancel(target).catch(() => {});
    if (c.state === "closed") await refresh(ctx, c);
  } catch {
    // BB does not take it. The question stays ours until it is gone: after twenty tries it is withdrawn, then once a minute.
    if (++c.tries >= 20) {
      c.nextAt = (ctx.now ?? Date.now)() + 60_000;
      if (await interactions.cancel(target).then(() => true, () => false)) { c.state = "closed"; done(); await refresh(ctx, c); return; }
    }
    ctx.store.put(key(c.interactionId), c);
  }
}

async function refuse(ctx: ConsentContext, c: Asked, reason: string) {
  c.state = "refused"; c.reason = reason; c.tries = 0; delete c.nextAt;
  ctx.store.put(key(c.interactionId), c);
  await tell(ctx, c);
}

async function show(ctx: ConsentContext, c: Asked) {
  const row = (text: string, data: string) => [{ text: text.slice(0, 60), callback_data: data }];
  const keyboard = c.kind === "question" ? c.options.map((o, n) => row(o.label, `na:${n}:${c.interactionId}`))
    : [...(c.options.some((o) => o.value === "allow") ? [row("✅ Разрешить один раз", `na:y:${c.interactionId}`)] : []), row("❌ Отказать", `na:n:${c.interactionId}`)];
  const place = { chat_id: c.chatId, ...inTopic(c.topicId), ...underRequest(c) };
  const chat = c.kind === "question" ? c.chatId : ctx.owner;
  const now = (ctx.now ?? Date.now)();
  if (ctx.signal?.aborted) return;   // shown by whoever looks next
  try {
    const sent = await ctx.tg(chat)<{ message_id: number }>("sendMessage", { ...(c.kind === "question" ? place : { chat_id: ctx.owner }),
      text: c.kind === "question" ? questionText(c) : permissionText(c, ctx), ...(keyboard.length && { reply_markup: { inline_keyboard: keyboard } }) });
    // Somebody may have pressed already: their answer stays.
    c = ctx.store.get<Asked>(key(c.interactionId)) ?? c;
    c.card = { chat, message: sent.message_id }; delete c.nextAt;
    if (c.state === "sending") c.state = "pending";
    ctx.store.atomic(() => { ctx.store.put(key(c.interactionId), c); ctx.store.put(messageKey(c.card!), c.interactionId); });
    if (c.state !== "pending") await refresh(ctx, c);
  } catch (e) {
    // The message may be there all the same (the connection broke after it): an answer given to it stays.
    if ((ctx.store.get<Asked>(key(c.interactionId)) ?? c).state !== "sending") return;
    // Another messenger may have it already: sent once more, not for five minutes.
    const unsure = !!channelScope() && e instanceof TelegramFailure && e.ambiguous;
    if (!lasting(e) && now - c.at < SHOW_MS && !(unsure && c.unsure)) {
      if (unsure) c.unsure = true;
      // Tried again later, not sooner than the messenger allows.
      c.nextAt = now + (e instanceof TelegramFailure ? e.retryAfter * 1000 : 0);
      ctx.store.put(key(c.interactionId), c); return;
    }
    await refuse(ctx, c, `${unsure ? "Не знаю, показан ли вопрос: связь обрывалась" : `Вопрос не показан: ${messengerName()} его не принял`}. Напиши вопрос обычным сообщением и закончи ход.`);
    if (c.kind === "permission" && c.chatId !== (channelScope() ? ctx.owner : 0)) await ctx.tg(c.chatId)("sendMessage", { ...place, text: "Не получилось спросить владельца, действие не выполнено." }).catch(() => {});
    return;
  }
  if (c.kind !== "permission" || c.state !== "pending" || c.chatId === ctx.owner) return;   // in the owner's own chat the request says it all
  const line = await ctx.tg(c.chatId)<{ message_id: number }>("sendMessage", { ...place, text: "Жду решения владельца." }).catch(() => undefined);
  if (!line) return;
  c.waiting = { chat: c.chatId, message: line.message_id };
  // The owner may have pressed while the line was being sent.
  const fresh = ctx.store.get<Asked>(key(c.interactionId)) ?? c;
  ctx.store.put(key(c.interactionId), { ...fresh, waiting: c.waiting });
  if (fresh.state !== "pending") await refresh(ctx, { ...fresh, card: undefined, waiting: c.waiting });
}

/** Whose words are in the asking turn. A finished turn is read by the bridge's own record of it. */
async function peopleOf(ctx: ConsentContext, thread: string, turnId: string | undefined) {
  if (!turnId) return [];
  const running = await activeTurn(ctx.sdk.threads.events, thread, ctx.signal);
  const requests = running?.id === turnId ? await requestsOfTurn(ctx.sdk.threads.events, thread, running, ctx.signal)
    : new ReplyRoutes(ctx.store).requestIds(thread, turnId).map((requestId) => ({ requestId, originPluginId: "telegram-projects" }));
  return turnPeople(ctx.store, thread, turnId, requests) ?? [];
}

async function notice(ctx: ConsentContext, policy: GroupTopicPolicy, subthread: boolean, i: Interaction) {
  const payload = i.payload as any, asked = codexAsyncQuestions(i), permission = isPermission(payload);
  if (!permission && !asked && payload?.kind !== "user_question") return;   // another plugin's own form
  const now = (ctx.now ?? Date.now)(), { threadId } = i;
  const turnId = i.turnId ?? (asked ? await codexAsyncQuestionTurn(ctx.sdk.threads, threadId, i, asked, ctx.signal ?? new AbortController().signal) : undefined)
    ?? (asked ? undefined : (await activeTurn(ctx.sdk.threads.events, threadId, ctx.signal))?.id);   // a Codex question outlives its turn: the one running now may be another person's
  const route = turnId ? new ReplyRoutes(ctx.store).destination(threadId, turnId) : undefined;
  const messageId = route?.kind === "telegram" && route.chatId === policy.chatId && Number(route.messageId) > 0 ? Number(route.messageId) : undefined;
  // A private chat is its person's, whatever began the turn: the owner does not see it.
  const people = [...new Set([...(await peopleOf(ctx, threadId, turnId)), ...(policy.chatId > 0 ? [policy.chatId] : [])])].filter((id) => id !== ctx.owner);
  const jobs = ctx.store.list<Job>(`group:in:${ctx.bot}:`).map((j) => j.value).filter((j) => j.route.threadId === threadId);
  const c: Asked = { interactionId: i.id, threadId, turnId, kind: permission ? "permission" : "question", native: String(payload.kind),
    chatId: policy.chatId, topicId: policy.topicId, messageId, people, what: "", options: [], words: false, state: "sending", tries: 0,
    requester: people.map((id) => jobs.find((j) => j.route.senderId === id && j.route.senderName)?.route.senderName ?? "").filter(Boolean).join(", "),
    at: now, expiresAt: now + ctx.ttlMs };
  if (permission) {
    c.what = permissionWhat(payload);
    if (payload.kind !== "approval" || !payload.availableDecisions || payload.availableDecisions.includes("allow_once")) c.options = [{ label: "", value: "allow" }];
    ctx.store.put(key(i.id), c);
    return show(ctx, c);
  }
  const questions = asked ?? payload.questions as any[], q = questions?.[0];
  if (subthread) return refuse(ctx, c, "Подтред людей сам не спрашивает: закончи ход и верни вопрос тому, кто дал задачу.");
  if (asked && !turnId && policy.chatId < 0) return refuse(ctx, c, "Вопрос не показан: не удалось узнать, по чьей просьбе он задан. Напиши его обычным сообщением и закончи ход.");
  if (questions.length !== 1 || q.multiSelect) return refuse(ctx, c, "Вопрос не показан: здесь можно задать один вопрос с выбором одного варианта. Задай вопросы по одному.");
  c.options = asked ? (q.options ?? []).map((label: string, n: number) => ({ label, value: "option-" + (n + 1) }))
    : (q.options ?? []).map((o: any) => ({ label: String(o.label), value: String(o.value) }));
  c.words = !!asked || !!q.allowFreeText; c.questionId = q.id;
  if (!c.options.length && !c.words || c.options.length > 20) return refuse(ctx, c, "Вопрос не показан: нужны варианты, не больше двадцати.");
  const details = asked ? [] : (q.options ?? []).filter((o: any) => o.description).map((o: any) => `${o.label} — ${o.description}`);
  c.what = [String(q.prompt ?? q.title), ...details].join("\n").slice(0, 3000);
  ctx.store.put(key(i.id), c);
  return show(ctx, c);
}

// Only a thread that is gone for certain: a question closed by mistake would hang for good.
const missing = threadMissing;

/** One pass: shows new questions and requests, tells BB what was decided, closes what nobody answered. False: not every place was seen. */
export async function watchConsents(ctx: ConsentContext) {
  const now = ctx.now ?? Date.now, places = new Map<string, GroupTopicPolicy>();
  for (const { value } of ctx.store.list<GroupTopicPolicy>("group:policy:"))
    if (value.botId === ctx.bot && !value.isolated && value.threadId && (value.chatId !== ctx.owner || ctx.store.channel?.ownerChat === "conversation")) places.set(value.threadId, value);
  const rows = () => ctx.store.list<Asked>(ROWS).map((r) => r.value);
  for (const c of rows()) if (now() - c.at > KEEP_MS) {
    ctx.store.del(key(c.interactionId)); if (c.card) ctx.store.del(messageKey(c.card));
  }
  // С72: only threads where a turn of a place runs, something was asked or BB told of a change.
  let swept = true;
  if (ctx.everywhere) {
    const all = [...places.keys()];
    for (const id of all) noticeAsked(ctx.store, id);
    // BB takes no more than 200 at once. Not read — the pass goes on with what is known, the next one asks again.
    for (let n = 0; n < all.length && swept; n += 200) try {
      const trees = await ctx.sdk.threads.experimental_listDescendants({ threadIds: all.slice(n, n + 200), includeHidden: true, signal: ctx.signal });
      for (const tree of trees.threads) for (const id of tree.descendantIds) noticeAsked(ctx.store, id);
    } catch { swept = false; }
  }
  const look = new Set<string>();
  for (const { value: j } of ctx.store.list<Job>(`group:in:${ctx.bot}:`)) if (j.state === "submitted" && j.ownerId === ctx.owner) look.add(j.route.threadId);
  for (const { key: k } of ctx.store.list(NOTICED)) look.add(k.slice(NOTICED.length));
  for (const c of rows()) if (!c.told && c.state !== "closed") look.add(c.threadId);
  for (const threadId of look) {
    if (ctx.signal?.aborted) return false;
    // Taken off before BB is read: a sign that comes meanwhile is a new one. Put back when anything is left to do.
    const noticed = ctx.store.get(NOTICED + threadId) !== undefined;
    ctx.store.del(NOTICED + threadId);
    try {
      let policy = places.get(threadId), above: string | null | undefined = threadId;
      for (let n = 0; !policy && above && n < 5; n++) {
        const at: string = above;
        above = await ctx.sdk.threads.get({ threadId: at }).then((t) => t.parentThreadId, (e) => { if (at !== threadId && missing(e)) return null; throw e; });
        policy = above ? places.get(above) : undefined;
      }
      // Unbound while the turn waits: nothing new is shown, what was asked still ends by an answer or by its time.
      if (!policy && !rows().some((c) => c.threadId === threadId)) continue;
      const open = (await ctx.sdk.threads.interactions.list({ threadId, signal: ctx.signal })).filter(interactionOpen);
      if (open.length) noticeAsked(ctx.store, threadId);
      for (const i of open) {
        const c = ctx.store.get<Asked>(key(i.id));
        if (!policy) continue;
        if (c?.state === "sending") { if (now() >= (c.nextAt ?? 0)) await show(ctx, c); }
        // The owner's own chat already shows it, when this thread belongs to one of his conversations too.
        else if (!c && !ctx.store.list("chat:question-out:question:").some((r) => r.key.endsWith(":" + i.id))) await notice(ctx, policy, !places.has(threadId), i);
      }
      const ids = new Set(open.map((i) => i.id));
      for (const { interactionId } of rows().filter((c) => c.threadId === threadId)) {
        const c = ctx.store.get<Asked>(key(interactionId))!;
        if ((c.state === "answered" || c.state === "refused") && !c.told) { if (now() >= (c.nextAt ?? 0)) await tell(ctx, c); }
        else if (c.state !== "pending" && c.state !== "sending") continue;
        else if (!ids.has(interactionId)) { c.state = "closed"; ctx.store.put(key(interactionId), c); await refresh(ctx, c); }
        else if (now() >= c.expiresAt) {
          await refuse(ctx, c, "На вопрос никто не ответил. Закончи ход: скажи, что ждёшь ответа, или реши без него.");
          await refresh(ctx, c);
        }
      }
    } catch (e) {
      // The thread is deleted: nobody waits there any more. Anything else — BB did not answer, the next pass looks again.
      if (missing(e)) for (const c of rows().filter((c) => c.threadId === threadId && !c.told && c.state !== "closed")) {
        c.state = "closed"; ctx.store.put(key(c.interactionId), c); await refresh(ctx, c);
      }
      else if (noticed) noticeAsked(ctx.store, threadId);
    }
  }
  await checkGiven(ctx);
  return swept;
}

/** The answers given in groups and private chats of other people: did they reach the agent? */
function checkGiven(ctx: ConsentContext) {
  const routes = new ReplyRoutes(ctx.store), policyOf = (row: GivenAnswer) => ctx.store.get<GroupTopicPolicy>(`group:policy:${row.chat}:${row.topic}`);
  // Who began the turn that asked: the answer goes on with their request, whoever answered.
  const began = (row: GivenAnswer) => {
    const of = routes.requestIds(row.threadId, row.turnId)[0], by = of ? peopleOfRequest(ctx.store, row.threadId, { requestId: of }) : undefined;
    return of && typeof by === "number" ? { of, by } : undefined;
  };
  return checkAnswers({ store: ctx.store, sdk: ctx.sdk, signal: ctx.signal, now: ctx.now, mine: (row) => row.revision === undefined,
    may: (row) => {
      const policy = policyOf(row), of = routes.requestIds(row.threadId, row.turnId)[0], route = of && routes.routeOf(row.threadId, of);
      if (!policy?.threadId || policy.botId !== ctx.bot || route && routes.cancelled(route)) return "gone";
      return policy.threadId === row.threadId && mayWriteHere(ctx.store, ctx.owner, row.chat, row.by) && trustIn(ctx.store, ctx.bot, ctx.owner, row.by) >= row.trust && began(row) ? "yes" : "no";
    },
    give: async (row, _words, _mark, key) => {
      const task = began(row)!, from = row.by === task.by ? undefined : row.by === ctx.owner ? "владельца" : `участника «${row.name || row.by}»`;
      return queueLostAnswer(ctx.store, ctx.bot, ctx.owner, row, answerWords(row, from), task, key) ? "queued" : "no";
    },
    tell: async (row, unsure) => {
      await ctx.tg(row.chat)("sendMessage", { chat_id: row.chat, ...inTopic(row.topic), ...(row.message && { reply_parameters: { message_id: row.message, allow_sending_without_reply: true } }), text: notReached(row, unsure, ctx.tr) }).catch(() => {});
    } });
}

async function decide(ctx: ConsentContext, c: Asked, answer: Omit<Answer, "by" | "name">, from: any) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ").slice(0, 64) || (from.username ? "@" + from.username : String(from.id));
  Object.assign(c, { state: "answered", tries: 0, nextAt: undefined, answer: { ...answer, by: from.id, name } });
  ctx.store.put(key(c.interactionId), c);
  await tell(ctx, c);
  await refresh(ctx, ctx.store.get<Asked>(key(c.interactionId)) ?? c);
}

/** A button or a reply under such a message; true when the update was one. */
export async function handleConsentCallback(ctx: ConsentContext, update: any) {
  const m = update?.message, parent = m?.reply_to_message;
  if (parent?.from?.id === ctx.bot && typeof m.text === "string" && m.text.trim() && !m.text.startsWith("/") && !m.forward_origin && !m.sender_chat && !m.via_bot) {
    const id = ctx.store.get<string>(messageKey({ chat: m.chat?.id, message: parent.message_id }));
    const c = id ? ctx.store.get<Asked>(key(id)) : undefined, said = m.text.trim();
    if (c?.kind !== "question" || c.state !== "pending" || (m.from?.id !== ctx.owner && !c.people.includes(m.from?.id))) return false;
    const option = c.options.find((o) => o.label.trim().toLowerCase() === said.toLowerCase());
    if (!option && !c.words) return false;
    await decide(ctx, c, option ? { value: option.value, label: option.label } : { text: said, label: said.slice(0, 300) }, m.from);
    return true;
  }
  const cb = update?.callback_query, press = /^(?:na:(y|n|\d{1,2}):|rc:[yn]:)(.+)$/.exec(cb?.data ?? "");
  if (!press) return false;
  const answer = (text: string, show_alert = false) => ctx.tg(cb.from.id)("answerCallbackQuery", { callback_query_id: cb.id, text, ...(show_alert && { show_alert }) }).catch(() => {});
  const c = press[1] ? ctx.store.get<Asked>(key(press[2])) : undefined;
  if (!c) { await answer("Запрос уже закрыт."); return true; }
  if (cb.from.id !== ctx.owner && (c.kind === "permission" || !c.people.includes(cb.from.id))) {
    await answer(c.kind === "permission" ? "Разрешить может только владелец."
      : `Вопрос задан не вам. Ответить может ${c.people.length ? `${c.requester || "тот, кто просил"} или ` : ""}владелец.`, true);
    return true;
  }
  if (c.state !== "pending" && c.state !== "sending") { await answer(c.kind === "permission" ? "Запрос уже закрыт." : "Вопрос уже закрыт."); return true; }
  const option = c.kind === "question" ? c.options[Number(press[1])] : undefined;
  if (c.kind === "question" ? !option : !/^[yn]$/.test(press[1])) { await answer("Кнопка устарела."); return true; }
  await decide(ctx, c, option ? { value: option.value, label: option.label } : { allow: press[1] === "y", label: "" }, cb.from);
  await answer(option ? `✓ ${option.label}`.slice(0, 190) : press[1] === "y" ? "Разрешено один раз." : "Отказано.");
  return true;
}
