import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ChildQuestion } from "./promise-labels";

type Threads = BbPluginApi["sdk"]["threads"];
type Interaction = Awaited<ReturnType<Threads["interactions"]["get"]>>;

const questionData = z.object({
  questions: z.array(z.object({
    title: z.string().min(1),
    options: z.array(z.string().min(1)).nullable().default(null),
  })).min(1),
});

export function codexAsyncQuestions(interaction: Interaction) {
  if (interaction.payload?.kind !== "plugin" || interaction.origin?.kind !== "plugin" ||
      interaction.origin.pluginId !== "provider-codex" || interaction.origin.rendererId !== "async-question")
    return undefined;
  return questionData.safeParse(interaction.payload.data).data?.questions;
}

export function interactionOpen(interaction: Interaction) {
  return interaction.status === "pending" &&
    (interaction.expiresAt == null || interaction.expiresAt > Date.now());
}

/** The open question of a subthread as Codex numbers it, for the agent that passes a person's answer on; anything else — not given. */
export async function openChildQuestion(threads: Threads, threadId: string, signal: AbortSignal): Promise<ChildQuestion | undefined> {
  const open = (await threads.interactions.list({threadId, signal})).filter(interactionOpen);
  const questions = open.length === 1 ? codexAsyncQuestions(open[0]) : undefined;
  return questions && {threadId, interactionId: open[0].id, questions};
}

export function codexAsyncAnswer(questions: NonNullable<ReturnType<typeof codexAsyncQuestions>>,
  answer: {option: string} | {text: string}): Parameters<Threads["interactions"]["respond"]>[0]["value"] | undefined {
  if (questions.length !== 1) return undefined;
  if ("text" in answer) return {answers: {"question-1": {selected: [], freeText: answer.text}}};
  const choices = questions[0].options ?? [];
  const selected = choices.map((_, index) => "option-" + (index + 1)).find(value => value === answer.option);
  if (selected) return {answers: {"question-1": {selected: [selected]}}};
}

// Codex's plugin form does not carry its source item or turn ID. The question is of the turn whose emission of the same
// words is the nearest before the form opened: the turn's start and an input taken into it must both be seen. Anything
// else — ambiguous, delayed across an unobserved start, incomplete history — is not known; an earlier emission is not tried.
async function emittedIn(threads: Threads, threadId: string, interaction: Interaction, signature: string, signal: AbortSignal) {
  let beforeSeq: string | undefined;
  let awaitingStart = false;
  const acceptedTurns = new Set<string>();
  for (let page = 0; page < 10; page++) {
    const events = await threads.events.list({
      threadId, beforeSeq, order: "desc", limit: "100", signal,
      types: ["thread/extensionState/updated", "turn/started", "turn/input/accepted", "turn/completed"],
    });
    for (const event of events) {
      if (event.createdAt > interaction.createdAt) continue;
      if (event.type === "thread/extensionState/updated") {
        // The same words again before the turn's start are the same turn's: it has asked twice.
        if (event.data.kind !== "provider-codex/async-question") continue;
        const emission = questionData.safeParse(event.data.payload);
        if (emission.success && JSON.stringify(emission.data.questions) === signature) awaitingStart = true;
      } else if (awaitingStart) {
        if (event.type === "turn/completed") return undefined;
        if (event.type === "turn/input/accepted" && event.scope.kind === "turn")
          acceptedTurns.add(event.scope.turnId);
        if (event.type === "turn/started" && event.scope.kind === "turn")
          return acceptedTurns.has(event.scope.turnId) ? event.scope.turnId : undefined;
      }
    }
    if (events.length < 100) return undefined;
    beforeSeq = String(events[events.length - 1].seq);
  }
  return undefined;
}

/** The turn an open Codex question belongs to; undefined — not known, the question is not shown to anybody as theirs. */
export async function codexAsyncQuestionTurn(threads: Threads, threadId: string, interaction: Interaction,
  questions: NonNullable<ReturnType<typeof codexAsyncQuestions>>, signal: AbortSignal) {
  const signature = JSON.stringify(questions);
  const turnId = await emittedIn(threads, threadId, interaction, signature, signal);
  if (!turnId) return undefined;
  // The same words open in another turn, perhaps another person's: which of the two this one is cannot be told.
  for (const other of await threads.interactions.list({threadId, signal})) {
    if (other.id === interaction.id || !interactionOpen(other) || JSON.stringify(codexAsyncQuestions(other)) !== signature) continue;
    if (await emittedIn(threads, threadId, other, signature, signal) !== turnId) return undefined;
  }
  return turnId;
}

export const questionTitle = (i: any) => String(i.payload?.questions?.[0]?.prompt ?? i.payload?.questions?.[0]?.question ?? i.payload?.questions?.[0]?.title ??
    i.payload?.title ?? i.payload?.reason ?? i.payload?.description ?? i.payload?.kind ?? "вопрос").replace(/\s+/g, " ").slice(0, 120);
/** The note to the agent about questions still open (or just closed) when the person wrote in words. */
export function openQuestionsNote(open: readonly Interaction[], closedOne: boolean) {
  if (!closedOne && open.length === 1 && (open[0] as any).payload?.kind === "approval")
    return `[Служебно: открыт твой запрос разрешения «${questionTitle(open[0])}» — человек ответил словами, а не кнопкой; его слова выше. Словами разрешение не выдаётся и не отклоняется — запрос остаётся открытым. Человеку не пересказывай служебное.]`;
  return closedOne
    ? `[Служебно: твой вопрос «${questionTitle(open[0])}» закрыт — человек ответил словами, а не кнопкой; его слова выше. Реши сам, нужен ли вопрос снова. Человеку об этом не пиши.]`
    : `[Служебно: открыты твои вопросы: ${open.map(i => "«" + questionTitle(i) + "»").join(", ")}. Человек написал словами, а не кнопкой; его слова выше — пойми, к какому вопросу они, или ответь по сути.]`;
}
/** The message was written before these questions: it answers none of them, and they stay open. */
export const laterQuestionsNote = (open: readonly Interaction[]) => `[Служебно: сообщение выше написано раньше твоего вопроса или запроса ${
  open.map(i => "«" + questionTitle(i) + "»").join(", ")}. Ответом или разрешением оно не является; ответа на это жди отдельно.]`;
