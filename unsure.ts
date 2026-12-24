import type {Store,Telegram} from "./model";
import {TelegramFailure} from "./model";
import {messengerName} from "./channels/scope";
import {curators} from "./topic-mode";
import {sendOutcome} from "./send-outcome";

/** A ready answer is never lost without a word: whether it arrived is not known, or it was refused — a person is told. */
export type Unsure={chatId:number;senderName?:string;at:number;retryAt?:number;
  /** The topic of the owner's own chat: the line goes there. */
  topicId?:number;
  /** Certainly not sent, and why; without it — not known. */
  refused?:string};
/** Why a messenger took no answer, in words for people. */
const refusedWords=(code:string)=>code==="telegram_413" ? "слишком большой" :
  code==="channel_unsupported" ? "такого действия там нет" : code==="channel_partly" ? "дошло только начало" : /network|429|5\d\d/.test(code) ? "сутки не было связи" : "сообщение не принято";
/** An answer that may or may not have arrived is not sent twice; a person is told to look, once the messenger answers again. */
export async function tellUnsure(store:Store,bot:number,owner:number,transport:(chat:number)=>Telegram,now=Date.now()) {
  for (const {key,value:u} of store.list<Unsure>(`group:unsure:${bot}:`)) {
    if (now-u.at>86400_000) {store.del(key);continue;}
    if ((u.retryAt??0)>now) continue;
    const title=store.get<{title?:string}>(`visibility:${bot}:group:${u.chatId}`)?.title ?? String(u.chatId);
    const what=u.chatId<0 ? ` в «${title}»${u.senderName ? " для "+u.senderName : ""}` : u.chatId===owner ? "" : ` в личку${u.senderName ? " — "+u.senderName : ""}`;
    let told=false;
    for (const to of [...curators(store).filter(id=>id!==owner && u.chatId!==owner),owner]) {
      const text=u.refused==="files" ?
        `Ответ${what} ушёл не целиком: ${messengerName()} не принял вложения. Они есть в треде этого разговора.` : u.refused ? `Не смог отправить ответ${what}: ${refusedWords(u.refused)}. Сам ответ есть в треде этого разговора.` :
        `Не знаю, дошёл ли мой ответ${what}: связь оборвалась при отправке. Второй раз не отправляю, чтобы не было двух одинаковых. Проверьте, пожалуйста.`;
      const say=(topic?:number)=>transport(to)("sendMessage",{chat_id:to,...(topic && {message_thread_id:topic}),text});
      const topic=to===u.chatId ? u.topicId : undefined;
      try {
        // The topic may be gone by now: the line goes to the chat itself.
        await say(topic).catch(error=>{ if (topic && error instanceof TelegramFailure && !error.ambiguous && !sendLater(error)) return say(); throw error; });
        told=true; break;
      }
      catch { /* the next one */ }
    }
    if (told) store.del(key); else store.put(key,{...u,retryAt:now+60_000});
  }
}

/** Longer than any one request: a send still going is not told about. */
const IN_FLIGHT_MS=180_000;
/** The line about an answer: not known whether it arrived, or refused (the messenger's code). */
export const sayUnsure=(store:Store,bot:number,id:string,u:Omit<Unsure,"at"|"retryAt">,now=Date.now())=>
  store.put(markOf(bot,id),{...u,at:now} satisfies Unsure);
const markOf=(bot:number,id:string)=>`group:unsure:${bot}:${id}`;
/** Before a send that has no other record of being half done: if the bridge stops here, the person is told after the start. */
export const sendBegins=(store:Store,bot:number,id:string,u:Omit<Unsure,"at"|"retryAt"|"refused">,now=Date.now())=>
  store.put(markOf(bot,id),{...u,at:now,retryAt:now+IN_FLIGHT_MS} satisfies Unsure);
/** It certainly did not leave and may go later (no connection, asked to wait). */
export const sendLater=(error:unknown):error is TelegramFailure=>error instanceof TelegramFailure &&
  (error.notSent || !error.ambiguous && /^telegram_(?:429|401|404|409)$/.test(error.code));
/** What became of it: arrived or goes again later — no line; not known or refused — the line goes with the next pass. */
export function sendEnds(store:Store,bot:number,id:string,error?:unknown) {
  const key=markOf(bot,id), u=store.get<Unsure>(key);
  if (!u) return;
  if (error===undefined || sendLater(error)) {store.del(key);return;}
  const {retryAt:_,...rest}=u, known=sendOutcome(error);
  store.put(key,{...rest,...(known==="rejected" && {refused:error instanceof TelegramFailure ? error.code : "failed"})} satisfies Unsure);
}
