import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {conversationOf,conversationOfThread,type Conversation} from "./archive-access";
import {peopleOfRequest,turnMixedKey,turnParticipantsKey} from "./delete-command";
import type {GroupTopicPolicy} from "./ingress";
import {limitTime} from "./limit-notice";
import {TelegramFailure,type Store,type Telegram} from "./model";
import {ReplyRoutes} from "./reply-routing";
import {agentBots,groupOnModeration,hasAccess} from "./rights";
import {ownerPlaceRefusal,personName,placedByOthers,scheduleAddress,temporary,type Place,type Right} from "./schedule-delivery";
import {scheduleRequesterForEdit} from "./send-command";
import {automationOfRequest} from "./schedule-requester";
import {PROGRAM,repeatedTurns,requestsOf,stalledMarks,endMarks,turnAt,turnBefore,type AskersDeps,type Request} from "./turn-askers";

/**
 * С162: a schedule failed, and the platform tells of it the conversation that set it up. In that turn — and in no other
 * nobody wrote in — the agent looks after this very schedule: pauses it, mends its program, tries it and starts it again.
 */
export type EventTurn={
  /** The schedules whose failure the turn is about. */ marks:Set<string>;
  /** A mark without a readable number. */ nameless:boolean;
  /** Somebody's words are in the turn. */ people:boolean;
  /** Something that is neither: a subscription, another thread, a subthread, an ordinary run. */ others:boolean;
  /** Whose words those are; unsure — not all of them can be told, or they were passed on from somebody else. */ who:Set<number>;unsure:boolean;
  /** The schedules whose runs are in the turn, and whether anything else but a run is there. */ runs:Set<string>;foreign:boolean;
  /** The turn. */ id:string;
  /** The first requests that carried each mark: a failure is counted once, its repeats after a broken turn with it. */ requests:Map<string,string>;
};
/** What the running turn was asked by. Undefined — no turn is running; an error — it cannot be told. */
export async function eventTurn(given:AskersDeps,threadId:string):Promise<EventTurn|undefined> {
  const deps:AskersDeps={...given,history:new Map()}, {store}=deps, turn=await turnAt(deps,threadId);
  if (!turn || turn.beforeSeq!==undefined) return undefined;
  const out:EventTurn={marks:new Set(),nameless:false,people:false,others:false,who:new Set(),unsure:false,runs:new Set(),foreign:false,id:turn.id,requests:new Map()}, seen=new Set<string>();
  const home=conversationOfThread(store,threadId)?.kind==="owner" ? deps.owner : undefined;
  let searched=0;
  const ofTurn=async(one:NonNullable<typeof turn>)=>{
    if (seen.has(one.id)) return;
    seen.add(one.id);
    if (!one.requests && ++searched>24) throw Error("turn_requests_unknown");
    const mixed=store.get<number>(turnMixedKey(threadId,one.id)), joined=[...store.get<number[]>(turnParticipantsKey(threadId,one.id)) ?? [],...(mixed===undefined ? [] : [mixed])];
    const forwarded=new ReplyRoutes(store).hasForwardedInput(threadId,one.id);
    for (const person of joined) out.who.add(person);
    if (forwarded) out.unsure=true;
    if (joined.length || forwarded) out.people=true;
    const requests=await requestsOf(deps,threadId,one);
    if (!requests) throw Error("turn_requests_unknown");
    // It went on by itself, after its own background command: still the previous turn's work.
    if (!requests.length) {
      const before=await turnBefore(deps,threadId,one);
      if (!before) throw Error("turn_requests_unknown");
      return ofTurn(before);
    }
    for (const {seq,data} of requests) await ofRequest(data,seq);
  };
  const ofRequest=async(data:Request,seq:number):Promise<void>=>{
    if (data.retryOfRequestId) {
      const chain=await repeatedTurns(deps,threadId,data.retryOfRequestId,seq);
      if (!chain) throw Error("turn_requests_unknown");
      for (const one of chain.turns) await ofTurn(one);
      if (chain.request) await ofRequest(chain.request.data,chain.request.seq);
      return;
    }
    const from=peopleOfRequest(store,threadId,data,home);
    if (typeof from==="number" || from==="unknown") {out.people=true; if (typeof from==="number") out.who.add(from); else out.unsure=true; return;}
    if (from==="bridge") {if (!data.input?.[0]?.text?.startsWith("[Мост ")) out.others=out.foreign=true; return;}
    if (data.originPluginId==="personal-assistant") {
      const marks=stalledMarks(data);
      for (const id of marks) if (id) {out.marks.add(id); if (!out.requests.has(id)) out.requests.set(id,data.requestId);} else out.nameless=true;
      if ((data.input ?? []).some(one=>one.text?.startsWith("[подписка w-")) || endMarks(data).length) out.others=out.foreign=true;
      return;
    }
    if (data.originPluginId==="telegram-projects") return;   // the note about promises
    const run=automationOfRequest({...data,input:[...data.input ?? []]});
    if (run) {out.runs.add(run); out.others=true; return;}
    // Typed in BB: in the owner's own conversation the words are his.
    if (home!==undefined && !data.originPluginId && data.initiator==="user" && data.senderUserId) {out.people=true; out.who.add(home);} else out.others=out.foreign=true;
  };
  await ofTurn(turn);
  return out;
}

type Home=Conversation;
/** A deleted topic is nobody's home: its schedules are over. */
const gone=(home:Home)=>home.kind==="group" && !!home.deleted;
export const sameHome=(a:Home|undefined,b:Home|undefined)=>!!a && !!b && !gone(a) && !gone(b) && a.kind===b.kind && (a.kind!=="person" || a.subject===(b as typeof a).subject) &&
  (a.kind!=="group" || (a.chat===(b as typeof a).chat && ((a.topic ?? 0)<=1 ? 0 : a.topic)===(((b as typeof a).topic ?? 0)<=1 ? 0 : (b as typeof a).topic)));
/** The conversation a thread leads or led before it moved to another thread. */
export function placeOfThread(store:Store,thread:string):Home|undefined {
  const now=conversationOfThread(store,thread);
  if (now) return now;
  const policy=store.get<GroupTopicPolicy>(store.get<string>("group:thread:"+thread) ?? "");
  return policy && (policy.privateChat ? {kind:"person",subject:policy.chatId} : {kind:"group",chat:policy.chatId,topic:policy.topicId});
}
/** The thread BB says made the schedule, or the one it worked for. */
export type Maker={/** Undefined also when BB does not answer. */ thread:(automation:string)=>Promise<string|undefined>;threads:Parameters<typeof conversationOf>[1];signal?:AbortSignal};
/** Where the schedule was asked for; undefined also when the records name different conversations. */
export async function homeOfSchedule(store:Store,bot:number,automation:string,maker:Maker):Promise<Home|undefined> {
  const at=scheduleAddress(store,bot,automation);
  if (at) return at.home;
  let found:Home|undefined, program=false, lost=false;
  for (const {key} of store.list(`schedule:req:${bot}:`)) if (key.endsWith(":"+automation)) {
    const thread=key.slice(`schedule:req:${bot}:`.length,-automation.length-1);
    if (thread===PROGRAM) {program=true; continue;}
    const place=placeOfThread(store,thread);
    if (!place) lost=true;
    if (place && found && !sameHome(place,found)) return undefined;
    found??=place;
  }
  if (found || !program || lost) return found;
  // A program runs in no conversation. When that is all its records say, it is where the program was made.
  const made=await maker.thread(automation).catch(()=>undefined);
  return made ? placeOfThread(store,made) ?? await conversationOf(store,maker.threads,made,maker.signal).catch(()=>undefined) : undefined;
}
/** The one who asked for this schedule, when they still may ask the agent for work. */
function entitled(store:Store,bot:number,owner:number,automation:string) {
  const by=scheduleRequesterForEdit(store,bot,automation);
  return by!==undefined && (by===owner || (hasAccess(store,bot,owner,by) && !agentBots(store).includes(by))) ? by : undefined;
}

/**
 * For `check-data-access`: whose programs may be mended in this turn. Undefined — not a turn a failure alone began. One
 * failure without a known author, or anything else in the turn, closes them all.
 */
export async function stalledOf({store,bot,owner,maker}:Pick<AskersDeps,"store"|"bot"|"owner">&{maker:Maker},turn:EventTurn|"unread"|undefined,place:Home|undefined):Promise<string[]|undefined> {
  if (turn==="unread") return [];
  if (!turn || turn.people || !(turn.marks.size || turn.nameless)) return undefined;
  const ids=[...turn.marks];
  if (turn.others || turn.nameless || ids.some(id=>entitled(store,bot,owner,id)===undefined)) return [];
  const homes=await Promise.all(ids.map(id=>homeOfSchedule(store,bot,id,maker)));
  return ids.filter((_,i)=>sameHome(homes[i],place));
}

export type EventVerb="pause"|"resume"|"run"|"runs";
export const eventVerbs:readonly string[]=["pause","resume","run","runs"];
/** at — when the pause was allowed; running — runs that went on then; ran — trial runs allowed since. */
type Paused={at:number;running:string[];ran:number[];resumed?:number};
const pausedKey=(bot:number,id:string)=>`schedule:event-pause:${bot}:${id}`;
const triesKey=(bot:number,request:string,id:string)=>`schedule:event-tries:${bot}:${request}:${id}`;
const TRIES=3, SETTLE_MS=60_000, SAME_MS=2000, KEEP_MS=30*86_400_000;
/** The usual right to change a schedule was given: whoever has it decides from here on. */
export const forgetEventPause=(store:Store,bot:number,id:string)=>{ if (store.get(pausedKey(bot,id))) store.del(pausedKey(bot,id)); };

const scheduleRecord=z.object({id:z.string(),projectId:z.string(),enabled:z.boolean(),updatedAt:z.number()});
const runRecords=z.object({runs:z.array(z.object({id:z.string(),trigger:z.string(),startedAt:z.number(),finishedAt:z.number().nullable()}))});
type EventDeps=AskersDeps&{maker:Maker; sdk:Pick<BbPluginApi["sdk"],"plugins">; place:()=>Promise<Home|undefined>;
  /** The projects the schedule may be kept in. */ projects:()=>Promise<(string|undefined)[]>; now?:()=>number};

/** `check-schedule-edit <id> --event <what>`: may the agent do this in the turn that a failure of this very schedule began? */
export async function checkEventEdit(deps:EventDeps,threadId:string,id:string,verb:EventVerb):Promise<{exitCode:number;stderr?:string}> {
  const {store,bot,owner,sdk,signal}=deps, no={exitCode:1,stderr:"schedule_event_required"}, now=deps.now?.() ?? Date.now();
  const turn=await eventTurn(deps,threadId);
  if (!turn?.marks.has(id) || turn.people || turn.others) return no;
  const by=entitled(store,bot,owner,id), place=await deps.place();
  if (by===undefined || !sameHome(await homeOfSchedule(store,bot,id,deps.maker),place)) return no;
  if (by!==owner && (verb==="resume" || verb==="run") && placedByOthers(store,bot,id,by)) return {exitCode:1,stderr:ownerPlaceRefusal(personName(store,bot,owner))};
  if (verb==="runs") return {exitCode:0};
  const call=<T extends z.ZodType>(method:string,input:Record<string,string|number>,outputSchema:T)=>sdk.plugins.callRpc({pluginId:"automations",method,input,outputSchema,signal}) as Promise<z.infer<T>>;
  let found:z.infer<typeof scheduleRecord>|undefined;
  for (const projectId of new Set(await deps.projects().catch(()=>[]))) if (projectId && !found)
    found=await call("automations_get",{projectId,automationId:id},scheduleRecord).catch(()=>undefined);
  const runs=async()=>(await call("automations_runs",{projectId:found!.projectId,automationId:id,limit:10},runRecords)).runs;
  /** Stopped, and nobody but the agent itself in such a turn has changed it since its pause was allowed. BB not answering — no. */
  const untouched=async(paused:Paused)=>{
    if (!found || found.enabled) return false;
    if (paused.resumed!==undefined ? found.updatedAt<paused.resumed : found.updatedAt<=paused.at+SETTLE_MS) return true;
    // BB marks the schedule at the end of a run too: a run this call allowed, or one that went on at the pause.
    return (await runs().catch(()=>[])).some(run=>run.finishedAt!==null && Math.abs(run.finishedAt-found!.updatedAt)<=SAME_MS &&
      (paused.running.includes(run.id) || (run.trigger==="manual" && paused.ran.some(at=>run.startedAt>=at-SAME_MS && run.startedAt<=at+SETTLE_MS))));
  };
  const paused=store.get<Paused>(pausedKey(bot,id));
  /** While BB was answering, somebody with the usual right may have changed the schedule: then the mark is gone. */
  const same=()=>JSON.stringify(store.get(pausedKey(bot,id)))===JSON.stringify(paused);
  if (verb==="run") {
    const key=triesKey(bot,turn.requests.get(id)!,id), tries=store.get<{at:number;n:number}>(key)?.n ?? 0;
    if (tries>=TRIES) return no;
    for (const row of store.list<{at:number}>(`schedule:event-tries:${bot}:`)) if (now-row.value.at>KEEP_MS) store.del(row.key);
    store.put(key,{at:now,n:tries+1});
    // Its pause is over, or a person has stopped it since: a trial run must not make that pause its own again.
    if (paused) if (await untouched(paused)) { if (same()) store.put(pausedKey(bot,id),{...paused,ran:[...paused.ran,now]}); } else store.del(pausedKey(bot,id));
    return {exitCode:0};
  }
  if (verb==="pause") {
    // BB not answering — it may still be stopped, but not started again without a person.
    if (found?.enabled) try {
      store.put(pausedKey(bot,id),{at:now,running:(await runs()).filter(run=>run.finishedAt===null).map(run=>run.id),ran:[]} satisfies Paused);
    } catch { store.del(pausedKey(bot,id)); }
    // Paused already: by this very call, or by a person whose pause is not the agent's to undo.
    else if (paused && !await untouched(paused)) store.del(pausedKey(bot,id));
    return {exitCode:0};
  }
  if (!paused || !await untouched(paused) || !same()) return no;
  store.put(pausedKey(bot,id),{...paused,resumed:now});
  return {exitCode:0};
}

// ---- The limit is used up, and the event itself waits: one line without the model ----

const TELL_MS=6*3600_000;
type Told={at:number;state:"sending"|"sent"};
const sending=new Set<string>();
export type StalledDeps={store:Store;bot:number;owner:number;maker:Maker;tg:(chat:number)=>Telegram;
  right:(from:{by:number;home:Conversation},place:Place)=>Promise<Right>;
  name:(automation:string)=>Promise<string|undefined>;now?:()=>number};
export type StalledSaid={ok:boolean;repeated?:boolean;retry?:boolean;reason?:string};
/** The words are the bridge's own; since and until are the caller's. It goes only where the schedule was asked for, once in six hours. */
export async function scheduleStalled(d:StalledDeps,{automation,since,until}:{automation:string;since:number;until?:number}):Promise<StalledSaid> {
  const {store,bot,owner}=d, now=d.now?.() ?? Date.now(), by=entitled(store,bot,owner,automation), home=await homeOfSchedule(store,bot,automation,d.maker);
  if (by===undefined || !home || gone(home)) return {ok:false,reason:"schedule_author_unknown"};
  if (home.kind==="group" && groupOnModeration(store,bot,home.chat)) return {ok:false,reason:"group_unavailable"};
  const chat=home.kind==="group" ? home.chat : home.kind==="person" ? home.subject : owner, topic=home.kind==="group" ? home.topic ?? 0 : 0;
  const key=`schedule:stalled-told:${bot}:${chat}:${topic}`, told=store.get<Told>(key);
  if (sending.has(key)) return {ok:false,retry:true};
  // Also after a restart in the middle of the sending: the line may have arrived, and a second one is worse than none.
  if (told && now-told.at<TELL_MS) return {ok:true,repeated:true};
  sending.add(key);
  try {
    const right=await d.right({by,home},{channel:"telegram",chat,topic});
    if (right.retry) return {ok:false,retry:true};
    if (right.reason) return {ok:false,reason:right.reason};
    const name=await d.name(automation).catch(()=>undefined);
    const text=`Расписание${name ? ` «${name}»` : ""} не срабатывает с ${limitTime(since)}, а у меня кончился лимит модели. `+
      `Разберусь сам, когда он откроется${until!==undefined && until>now ? `, примерно ${limitTime(until)}` : ""}.`;
    store.put(key,{at:now,state:"sending"} satisfies Told);
    try {
      await d.tg(chat)("sendMessage",{chat_id:chat,message_thread_id:topic>1 ? topic : undefined,text});
    } catch (error) {
      if (!(error instanceof TelegramFailure)) {store.del(key); throw error;}
      if (error.notSent || !error.ambiguous) {
        store.del(key);
        return temporary(error) ? {ok:false,retry:true} : {ok:false,reason:error.code};
      }
    }
    store.put(key,{at:now,state:"sent"} satisfies Told);
    return {ok:true};
  } finally {sending.delete(key);}
}
