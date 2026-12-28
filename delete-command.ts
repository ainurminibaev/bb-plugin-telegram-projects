import {typedByOwner} from "./owner-window";
import type {Store} from "./model";
import type {Conversation} from "./archive-access";
import {ReplyRoutes} from "./reply-routing";
import {answerOfRequest,answerOfUpdate} from "./owner-ask";
import {PROMISE_NOTE_MARKER} from "./promise-labels";
import {peopleOfRepeat,turnUnknown} from "./repeat-people";
import {hasAccess} from "./rights";

/**
 * С80: deleting a message in the conversation's own chat. The bot's own message — always (within Telegram's term);
 * anyone else's — only in a turn the owner started (his message, or his answer «да» to a question), with the admin
 * right «Удаление сообщений». From another conversation — never.
 */
export function deleteRefusal(args:{caller:Conversation|undefined;owner:number;bot:number;chat:number;
  sender:number|undefined;author:number|undefined}):string|undefined {
  const {caller,owner,bot,chat,sender,author}=args;
  if (!caller) return "delete_only_from_a_telegram_conversation: удалять можно только в чате своего разговора";
  const own=caller.kind==="group" ? caller.chat : caller.kind==="person" ? caller.subject : owner;
  // С105: the owner's conversation (and its subthreads) removes the bot's own message in any chat of this install.
  if (chat!==own && !(caller.kind==="owner" && sender===bot))
    return "delete_only_in_own_chat: удалять можно только в чате этого разговора; там, где сообщение, удаляет тамошний разговор";
  if (sender===bot) return;
  if (author!==owner)
    return "delete_others_only_by_owner: чужое сообщение удаляется только по слову владельца — спроси его: "+
      "bb telegram-projects send --person owner --ask --text 'Удалить сообщение … в этом чате? Причина: …'; ответ придёт сюда";
  return;
}

export function deleteLog(store:Store,bot:number,entry:{thread:string;chat:number;message:number;own:boolean;author?:number}) {
  store.put(`delete:log:${bot}:${Date.now()}:${entry.chat}:${entry.message}`,{...entry,at:Date.now()});
}

/**
 * Whose word the current turn carries: only a turn a Telegram message started (the owner's message or his «да»
 * answer) has an author; a turn begun from BB (a task, a schedule, another thread) has none.
 */
export function starterOfTurn(store:Store,threadId:string,turnId:string|undefined,ownerChatOwner?:number) {
  const routes=new ReplyRoutes(store);
  const route=turnId ? routes.destination(threadId,turnId) : undefined;
  if (route?.kind!=="telegram" || turnUnknown(store,threadId,turnId) || routes.hasForwardedInput(threadId,turnId)) return undefined;
  const updateId=(route as {updateId?:number}).updateId;
  return (updateId!==undefined ? store.get<number>(turnAuthorKey(threadId,updateId)) : undefined) ?? ownerChatOwner;
}

export function authorOfTurn(store:Store,threadId:string,turnId:string|undefined,{bot,owner}:{bot:number;owner:number},ownerChatOwner?:number) {
  const author=starterOfTurn(store,threadId,turnId,ownerChatOwner);
  if (author===undefined || !turnId) return undefined;
  // Someone else's message joined this turn: the turn's rights are the least trusted of those in it (С112).
  const joined=store.get<number>(turnMixedKey(threadId,turnId));
  if (joined===undefined) return author;
  // Whoever joins never adds rights to a turn somebody without them began.
  const trust=(id:number)=>id===owner ? 2 : hasAccess(store,bot,owner,id) ? 1 : 0;
  return trust(joined)<=trust(author) ? joined : author;
}
export const turnParticipantsKey=(thread:string,turn:string)=>`group:turn-participants:${thread}:${turn}`;
export function sendParticipants(store:Store,thread:string,turn:string|undefined,ownerChatOwner?:number) {
  if (!turn || turnUnknown(store,thread,turn)) return [];
  const route=new ReplyRoutes(store).destination(thread,turn);
  if (route?.kind!=="telegram" || !("updateId" in route) || typeof route.updateId!=="number") return [];
  // The owner's private bridge route does not record a group author; the addressed private chat identifies them.
  const first=store.get<number>(turnAuthorKey(thread,route.updateId)) ??
    (route.chatId===ownerChatOwner ? ownerChatOwner : undefined);
  if (first===undefined) return [];
  const mixed=store.get<number>(turnMixedKey(thread,turn));
  return [...new Set([first,...store.get<number[]>(turnParticipantsKey(thread,turn)) ?? [],...(mixed===undefined ? [] : [mixed])])];
}
export const turnMixedKey=(threadId:string,turnId:string)=>`group:turn-mixed:${threadId}:${turnId}`;
export const turnAuthorKey=(threadId:string,updateId:number)=>`group:turn-author:${threadId}:${updateId}`;

/**
 * С105: the chat a bot's own message is edited or removed in. The owner's conversation may name any chat (--chat);
 * a group's or a person's conversation acts only in its own chat, as before.
 */
export function ownMessageChat(caller:Conversation|undefined,owner:number,named:number|undefined):number|undefined {
  if (!caller) return undefined;
  if (caller.kind==="owner") return named ?? owner;
  const own=caller.kind==="group" ? caller.chat : caller.subject;
  return named===undefined || named===own ? own : undefined;
}

/**
 * Whether the current turn was started by a person's own Telegram message (not the bridge's turn: the owner's answer
 * to a question, a deferred task, the bot added). Valis 25.11: writing to another group needs the owner's own message
 * in this place; his answer to a narrow question stays an answer to it.
 */
export function turnStartedByMessage(store:Store,threadId:string,turnId:string|undefined) {
  const routes=new ReplyRoutes(store);
  const route=turnId ? routes.destination(threadId,turnId) : undefined;
  return route?.kind==="telegram" && !routes.hasForwardedInput(threadId,turnId) && Number((route as {updateId?:number}).updateId)>0;
}

export type TurnRequest={requestId:string;originPluginId?:string;retryOfRequestId?:string|null;
  input?:readonly {type:string;text?:string;visibility?:string}[]};
/**
 * Whose words one request brought from Telegram: the author of its message, or whoever answered a question. "unknown" —
 * somebody's, but whose is not recorded; "bridge" — written by the bridge itself; undefined — not from Telegram.
 * The owner's words typed in BB itself are theirs too, when the window they were typed in has signed them.
 */
export function peopleOfRequest(store:Store,thread:string,request:TurnRequest,ownerChatOwner?:number):number|"unknown"|"bridge"|undefined {
  const typed=typedByOwner(store,thread,request.requestId);
  if (typed!==undefined) return typed;
  const routes=new ReplyRoutes(store),known=routes.requestedRoute(thread,request);
  const route=known ?? (request.retryOfRequestId ? routes.routeOf(thread,request.retryOfRequestId) : undefined);
  if (route?.kind==="telegram") {
    const update=Number((route as {updateId?:number}).updateId);
    return store.get<number>(turnAuthorKey(thread,update)) ?? answerOfUpdate(store,thread,update)?.by ??
      (ownerChatOwner!==undefined && route.chatId===ownerChatOwner ? ownerChatOwner : "unknown");
  }
  if (route) return undefined;
  const answered=answerOfRequest(store,thread,request);
  if (answered) return answered.by;
  // Not the bridge's request — nobody wrote it in Telegram; its note about promises is nobody's words either.
  if (request.retryOfRequestId || request.originPluginId==="provider-codex") return "unknown";
  return request.originPluginId==="telegram-projects" &&
    !request.input?.some(part=>part.type==="text" && part.text?.startsWith(PROMISE_NOTE_MARKER)) ? "bridge" : undefined;
}

/**
 * Everyone whose words are in a turn, however it began: the author of each of its Telegram messages (forwarded and mixed
 * ones too), whoever answered a question in it, and those who joined it. `requests` are the turn's own, read from BB.
 * Empty — no person's words reached it from Telegram; undefined — some may have, but whose is not recorded.
 */
export function turnPeople(store:Store,thread:string,turn:string,requests:readonly TurnRequest[]|undefined,ownerChatOwner?:number) {
  if (!requests || turnUnknown(store,thread,turn)) return undefined;
  const people=new Set<number>();
  for (const request of requests) {
    const from=peopleOfRequest(store,thread,request,ownerChatOwner);
    if (typeof from==="string") return undefined;
    if (from!==undefined) people.add(from);
    const repeated=request.retryOfRequestId ? peopleOfRepeat(store,thread,request.retryOfRequestId) : undefined;
    if (repeated==="unknown") return undefined;
    for (const id of repeated?.people ?? []) people.add(id);
  }
  const mixed=store.get<number>(turnMixedKey(thread,turn));
  for (const id of store.get<number[]>(turnParticipantsKey(thread,turn)) ?? []) people.add(id);
  if (mixed!==undefined) people.add(mixed);
  return [...people];
}
