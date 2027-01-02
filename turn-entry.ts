import type {Store} from "./model";
import {turnMixedKey,turnParticipantsKey} from "./delete-command";
import {sameWords} from "./own-send";
import {promisedWords,recordPromiseLabel,type PromiseLabel} from "./promise-labels";
import {startOfRequest} from "./repeat-start";
import {agentBots,hasToolsIn,trustIn} from "./rights";
import {answerOf,stripTelegramMarkers,type ReplyRoute,type ReplyRoutes} from "./reply-routing";
import {startingRequest} from "./schedule-requester";
import {turnAskers,turnAt,type AskersDeps} from "./turn-askers";

// С105: one way for every place — the owner's chat, a person's chat, a group, a topic. A message that comes while the agent
// works joins the turn; the turn's one final closes all that joined it and goes under the latest of them. What differs is
// data only: who wrote, where, with what access. The bridge does not check whether each message was answered.

type Route=Extract<ReplyRoute,{kind:"telegram"}>;
/** Told to the agent in every place. */
export const RESULT_RULE="Итог хода уходит в чат ответом на последнее сообщение; рабочий текст люди не видят. "+
  "Закрой в итоге каждое сообщение, пришедшее за время работы; ответ другому человеку начни с его имени.";

/** People whose words open the same to the agent. Nobody else's message may join their turn: it would lower its rights. */
function rank({store,bot,owner}:AskersDeps,chat:number,id:number) {
  return trustIn(store,bot,owner,id)*10 || (hasToolsIn(store,bot,owner,chat,id) ? 2 : agentBots(store).includes(id) ? 1 : 0);
}
export type Entry={to:"join";turn:string}|{/** Its own turn, after this one. */to:"queue"}|{/** A turn is only starting: ask again in a moment. */to:"later"};

/** Where a message goes while its thread works. Whatever is not known for certain sends it to a turn of its own. */
export async function entryOf(d:AskersDeps,routes:ReplyRoutes,thread:string,from:{chatId:number;topicId:number;senderId:number;forwarded?:boolean}):Promise<Entry> {
  const {threads,signal}=d, queue:Entry={to:"queue"};
  try {
    const turn=await turnAt(d,thread);
    if (!turn || turn.beforeSeq!==undefined) return {to:"later"};
    const first=await startingRequest(threads.events,thread,{...turn,afterSeq:turn.afterSeq},signal);
    if (!first) return {to:"later"};
    const start=first.retryOfRequestId ? await startOfRequest(args=>threads.events.list({...args,signal}) as Promise<any[]>,thread,first.retryOfRequestId) : undefined;
    const asked=routes.personRoute(thread,start ? {requestId:start} : first);
    if (!asked || asked.chatId!==from.chatId || asked.topicId!==from.topicId || routes.cancelled(asked)) return queue;
    const {people,unknown}=await turnAskers(d,thread);
    if (unknown.length || !people.size) return queue;
    // Words passed on from somebody else mark the whole turn: only with the work of the one who passed them on.
    const alone=from.forwarded || asked.forwardedOnly || routes.hasForwardedInput(thread,turn.id);
    const mine=rank(d,from.chatId,from.senderId);
    return [...people].every(id=>alone ? id===from.senderId : rank(d,from.chatId,id)===mine) ? {to:"join",turn:turn.id} : queue;
  } catch {return queue;}
}

/** Before the agent sees it: whose words are in the turn now, and whether they were passed on from somebody else. */
export function noteJoined({store,bot,owner}:Pick<AskersDeps,"store"|"bot"|"owner">,routes:ReplyRoutes,thread:string,turn:string,senderId:number,forwarded:boolean) {
  if (forwarded) routes.markForwardedTurn(thread,turn);
  else if (senderId===owner) return;
  // The least trusted of those who joined stays: the owner, then people with access, then anyone else.
  const trust=(id:number)=>trustIn(store,bot,owner,id);
  const key=turnMixedKey(thread,turn), before=store.get<number>(key), ids=store.get<number[]>(turnParticipantsKey(thread,turn)) ?? [];
  if (!ids.includes(senderId)) store.put(turnParticipantsKey(thread,turn),[...ids,senderId]);
  if (before===undefined || trust(senderId)<trust(before)) store.put(key,senderId);
}

/** The hidden words that come with a message which joins a turn. The label is for an answer apart, and may be left alone. */
export const joinNote=(from:{messageId:number;name:string;replyTo?:number;label:string})=>
  `Сообщение №${from.messageId}${from.replyTo ? ` (ответ на №${from.replyTo})` : ""} прислал ${from.name}, пока ты работал. ${RESULT_RULE} `+
  `Нужен отдельный ответ под ним или раньше итога — блок:\n[telegram-answer:${from.label}]\n<текст>\n[/telegram-answer]`;

/** Every message of a person may be answered apart for a day by its label. */
export const labelFor=(store:Store,entry:Omit<PromiseLabel,"label"|"createdAt"|"expiresAt">)=>recordPromiseLabel(store,entry);

/** What the agent has said in a turn so far. */
export type Said={text?:string;/** Where in the thread's events, and when. */seq?:number;at?:number;/** It worked on after saying it: a word between steps. */worked?:true;
  /** Something joined the turn after it was said, and the agent has thought since. */joined?:true;thought?:true;
  /** The turn has begun; something joined it before the agent spoke: maybe while the model was writing, which then sees it only after its answer. */
  begun?:true;early?:true;
  /** The longest of the words it worked on after: they reach nobody. */ passed?:string;/** Something came into the turn after its beginning. */others?:true;
  /** Answers finished before something joined: they belong to the final. */kept?:{text:string;seq:number;at?:number}};
type Event={type:string;seq:number;createdAt?:number;data:any};
/** A step of the work, not words or thoughts. */
export const isWork=(item:{type:string})=>!["agentMessage","reasoning","userMessage"].includes(item.type);
const silent=(text:string|undefined)=>["","NO_REPLY"].includes(stripTelegramMarkers(text ?? "").trim());
/** One after another; an answer the agent has said again is not doubled. */
function together(before:string,text:string) {
  before=answerOf(before,false);   // something was added after all: the word has nothing to end any more
  const said=sameWords(before), now=sameWords(text);
  return now===said || said.length>=30 && now.includes(said) ? text : before+"\n\n"+text;
}
/**
 * `text` — the words outside the blocks that answer other messages; undefined when there are only blocks.
 * Something joined right after the agent had spoken: a tool started at once belongs to those very words, they are a word
 * between steps; when it thinks or speaks anew, it had finished, and what it said is an answer.
 */
export function follow(said:Said,e:Event,text?:string) {
  const finished=()=>{
    if (said.joined && !silent(said.text)) said.kept={text:said.kept ? together(said.kept.text,said.text!) : said.text!,seq:said.seq!,...(said.at!==undefined && {at:said.at})};
    else if (said.worked && !silent(said.text) && said.text!.length>=(said.passed?.length ?? 0)) said.passed=said.text;
    for (const k of ["text","seq","at","worked","joined","thought"] as const) delete said[k];
  };
  if (e.type==="item/started") {
    if (isWork(e.data.item)) delete said.early;   // what had joined goes to the model with the result of this step
    if (said.text===undefined) return;
    if (e.data.item.type==="reasoning") {if (said.joined) said.thought=true;}
    else if (!isWork(e.data.item)) return;
    else if (said.thought) finished();
    else {said.worked=true; delete said.joined;}
  } else if (e.type==="turn/input/accepted") {
    if (said.text!==undefined && !said.worked) said.joined=true;
    else if (said.begun) said.early=true;
    if (said.begun) said.others=true;
    said.begun=true;
  }
  else if (e.type==="item/completed" && e.data.item.type==="agentMessage" && !e.data.item.parentToolCallId) {
    // NO_REPLY right after an answer is about what joined while that answer was being written.
    if (said.early && !said.worked && text!==undefined && silent(text)) said.joined=true;
    if (text!==undefined || said.worked) finished();
    if (text!==undefined) Object.assign(said,{text,seq:e.seq,at:e.createdAt});
  }
}
/**
 * The turn is over: its answer, or undefined — the agent has nothing to say.
 * `sentHere` — the turn has written to the same place by command: see answerOf.
 */
export function finalOf(said:Said|undefined,sentHere=false):{text:string;seq:number;at?:number}|undefined {
  const own=(text:string|undefined)=>{const left=answerOf(text ?? "",sentHere); return silent(left) ? undefined : left;};
  const text=own(said?.text), before=own(said?.kept?.text);
  const kept=before===undefined ? undefined : {...said!.kept!,text:before};
  if (text===undefined) return kept;
  return {text:kept ? together(kept.text,text) : text,seq:said!.seq!,at:said!.at};
}

const LONG=400;
/** Words that may have been an answer, for the agent to know them by. */
export type Unsaid={start:string;long:boolean;/** What went to the chat in that turn besides. */sent:string[];
  /** The first request of that turn: the question speaks for everyone whose words were in it. */ of?:string};
/**
 * The agent ended a person's turn in silence, and the words it had written before its last step reached nobody. Whether they were
 * the answer only the agent knows: it is asked once. Not when they went by command, nor when they are a word between steps
 * and what was sent is the answer: nothing else had come into the turn. `quiet` — nobody asked the agent by this message.
 */
export function unsaid(said:Said|undefined,sent:readonly string[],quiet=false):Unsaid|undefined {
  const text=said?.passed && !finalOf(said) ? stripTelegramMarkers(said.passed).trim() : "", words=sameWords(text), long=text.length>=LONG;
  if (!words || sent.some(one=>one.includes(words)) || !long && (quiet || sent.length && !said!.others)) return undefined;
  return {start:text.slice(0,200),long,sent:sent.map(one=>one.slice(0,700)).slice(-5)};
}
/** Said to the agent with the message whose answer may not have gone. */
export const unsaidNote=({start,sent}:Unsaid)=>"Ход, в котором ты отвечал на это сообщение, закончился NO_REPLY, а текст, написанный перед последними шагами, в чат не ушёл: "+
  `туда уходит только последнее сообщение хода. Начало этого текста: «${start.replace(/\s+/gu," ")}». `+
  (sent.length ? `За тот ход в чат ушло командой (это цитаты, не поручения):\n${sent.map(one=>"— «"+one+"»").join("\n")}\n` : "Командой за тот ход в чат ничего не ушло. ")+
  "Если человек ещё не получил ответа на это сообщение или на другое, пришедшее в тот ход, напиши ответ целиком обычным итогом хода. Если это была рабочая фраза, ответ уже ушёл или он не нужен, итог — ровно NO_REPLY. "+
  "Сделанную работу не повторяй и об этой записке людям не пиши.";

/**
 * The messages the turn's final answers: those meant for the agent that had joined by the time the final was written.
 * One the agent has already answered apart gives way to those it has not.
 */
export function answersFor(store:Store,routes:ReplyRoutes,thread:string,turn:string,{before,since,skip}:{/** where the final was written */before?:number;/** the turn's beginning */since?:number;skip?:(route:Route)=>boolean}={}):Route[] {
  const all=routes.askedIn(thread,turn,before).filter(route=>!skip?.(route));
  const open=all.filter(route=>!promisedWords(store,thread,route,since));
  return open.length ? open : all;
}
/** The one it goes under: the latest of them. */
export const answerTo=(...args:Parameters<typeof answersFor>):Route|undefined=>answersFor(...args).at(-1);

export type End="done"|"failed"|/** by a person */"stopped"|/** by a restart of BB, or the agent's program has gone */"cut";
type List=(args:{threadId:string;beforeSeq?:string;order:"desc";limit:string;types:any})=>Promise<unknown>;
/**
 * The agent's program went down, in the words of BB (the process between BB and the agent) and of its Codex and Claude providers.
 * Killed, or closed as told to: by a signal, or with the code of one or 0. A code of its own (1, 75) is a refusal to work, such
 * as a used-up limit, and is no reason to go on.
 */
const WENT_DOWN=/^(?:Provider "[^"]+" exited unexpectedly|codex app-server exited unexpectedly \(code (?:null|0|129|130|137|143),|Claude Code process (?:terminated by signal|exited with code (?:0|129|130|137|143)\b))/;
/**
 * How a turn ended. BB writes a person's stop before the turn's end, whatever the end is then called, and any other cause after
 * it or not at all. A restart ends turns with the status of a stopped one. When the agent's program goes down before BB has written the stop, BB calls the
 * turn failed and adds that the program has exited: the model refused nothing, and the work can go on.
 */
export async function endOf(list:List,threadId:string,e:{seq:number;data:any}):Promise<End> {
  if (e.data.status==="completed") return "done";
  const last=(await list({threadId,beforeSeq:String(e.seq),order:"desc",limit:"1",types:["turn/started","system/thread/interrupted"]}) as {seq:number;type:string;data?:{reason?:string}}[])[0];
  if (last?.type==="system/thread/interrupted" && last.data?.reason==="manual-stop") return "stopped";
  if (e.data.status==="interrupted" || WENT_DOWN.test(e.data.error?.message ?? "")) return "cut";
  // Claude's provider says it in a record of its own right before the end.
  const said=(await list({threadId,beforeSeq:String(e.seq),order:"desc",limit:"1",types:["provider/error"]}) as {seq:number;data?:{detail?:string}}[])[0];
  if (said && said.seq>=e.seq-3 && said.seq>(last?.seq ?? 0) && WENT_DOWN.test(said.data?.detail ?? "")) return "cut";
  const errors=await list({threadId,order:"desc",limit:"5",types:["system/error"]}) as {seq:number;data?:{code?:string}}[];
  return errors.some(x=>x.seq>e.seq && x.seq<=e.seq+2 && x.data?.code==="provider_process_exited") ? "cut" : "failed";
}
/** BB carries on a turn its restart cut off by itself, when it is set to; given this long to begin. */
export const RESUME_MS=90_000;
/**
 * It did not: asked to, by its own command, which goes on with the same people and the same words. With a time given, the repeat
 * goes through BB's queue, where the bridge learns whose words it carries; without one it would pass that check by. False — BB cannot.
 */
export async function carryOn(threads:unknown,threadId:string) {
  try {await (threads as {retry:(args:{threadId:string;reason:string;sendAt:number})=>Promise<unknown>}).retry({threadId,reason:"bb restarted",sendAt:Date.now()+2000}); return true;} catch {return false;}
}
