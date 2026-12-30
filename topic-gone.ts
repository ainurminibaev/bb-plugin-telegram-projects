import {conversationOfThread,type Conversation} from "./archive-access";
import {forumName} from "./forum-defaults";
import {currentGroup} from "./group-migration";
import type {GroupTopicPolicy} from "./ingress";
import {TelegramFailure,type Store,type Telegram} from "./model";
import {groupSettings} from "./rights";

// С163: a topic that is deleted takes its schedules with it. The thread of the topic keeps its claim, so a run there is
// known for what it is, in its subthreads too: it is refused, the schedule is paused, and whoever set it up hears once.
// Telegram does not tell the bot when a person deletes a topic; it says so when the bot next turns to that topic.

type Topic={chat:number;topic:number};
/** refused — schedules whose run was turned away: one that runs once is switched off by then, but is told all the same. */
type Retired=Topic&{name?:string;at:number;refused?:string[];nextAt?:number;tries?:number};
const missingKey=(bot:number,t:Topic)=>`group:topic-missing:${bot}:${t.chat}:${t.topic}`;
const retirePrefix=(bot:number)=>`retired:topic:${bot}:`;
const retireKey=(bot:number,t:Topic)=>`${retirePrefix(bot)}${t.chat}:${t.topic}`;
const toldKey=(bot:number,automation:string)=>`retired:told:${bot}:${automation}`;
const policyKey=(t:Topic)=>`group:policy:${t.chat}:${t.topic}`;
const RETRY_MS=5*60_000, ASK_MS=60_000;

const goneMark=(t:Topic)=>`group:deleted:${t.chat}:${t.topic}`;
/** A topic other people could be in: the owner's own ones stay the owner's work after they are deleted. */
function guestTopic(store:Store,bot:number,chat:number,policy?:GroupTopicPolicy) {
  if (policy?.ownerTopic || policy?.ownerSharedProject) return false;
  return (groupSettings(store,bot,chat)?.memory ?? (store.get("rights:install-kind")==="employee" ? "separate" : "shared"))!=="shared";
}
/**
 * The threads of a deleted topic stay a guest conversation: a word from another thread, a subthread's result or a repeat
 * must not wake them as the owner's own. Called before the topic's record is removed.
 */
export function markDeletedTopic(store:Store,bot:number,t:Topic) {
  if (!guestTopic(store,bot,t.chat,store.get<GroupTopicPolicy>(policyKey(t)))) return;
  for (const {key,value} of store.list<string>("group:thread:")) if (value===policyKey(t)) store.put(key,goneMark(t));
}
/** At the start: the same for topics deleted by an earlier version. Nothing is left to change the next time. */
export function markDeletedBefore(store:Store,bot:number) {
  for (const {key,value} of store.list<string>("group:thread:")) {
    const m=typeof value==="string" && /^group:policy:(-\d+):(\d+)$/.exec(value);
    if (!m || store.get(value)) continue;
    const t={chat:currentGroup(store,Number(m[1])),topic:Number(m[2])};
    if (!store.get(policyKey(t)) && guestTopic(store,bot,t.chat)) store.put(key,goneMark(t));
  }
}
/** The topic is gone: its schedules are to be stopped. Called while its name is still kept. */
export function retireTopic(store:Store,bot:number,t:Topic,refused?:string) {
  const before=store.get<Retired>(retireKey(bot,t)), name=before?.name ?? forumName(store,bot,t.chat,t.topic);
  const ids=[...new Set([...before?.refused ?? [],...(refused ? [refused] : [])])];
  store.put(retireKey(bot,t),{...t,at:before?.at ?? Date.now(),...(name && {name}),...(ids.length && {refused:ids})} satisfies Retired);
}
/** Telegram answered that there is no such topic. */
export function topicMissing(store:Store,bot:number,chat:number,topic:number) {
  const t={chat,topic};
  if (chat>=0 || !(topic>1) || !store.get(policyKey(t)) || store.get(missingKey(bot,t))) return;
  store.atomic(()=>{store.put(missingKey(bot,t),Date.now()); retireTopic(store,bot,t);});
}
export const topicGone=(store:Store,bot:number,chat:number,topic:number)=>
  topic>1 && (store.get(missingKey(bot,{chat,topic}))!==undefined || store.get(retireKey(bot,{chat,topic}))!==undefined);
/** Something was written in the topic: it is there. */
export function topicSeen(store:Store,bot:number,update:any) {
  const m=update.message ?? update.edited_message;
  if (!m?.is_topic_message || !store.get(missingKey(bot,{chat:m.chat?.id,topic:m.message_thread_id}))) return;
  const t={chat:m.chat.id,topic:m.message_thread_id};
  store.atomic(()=>{store.del(missingKey(bot,t)); store.del(retireKey(bot,t));});
}
/** The place a thread was the conversation of. */
function claimOf(store:Store,thread:string):Topic|undefined {
  const m=/^group:(?:policy|deleted):(-\d+):(\d+)$/.exec(store.get<string>("group:thread:"+thread) ?? "");
  return m ? {chat:currentGroup(store,Number(m[1])),topic:Number(m[2])} : undefined;
}
/** The deleted topic this thread was the conversation of. */
export function goneTopic(store:Store,bot:number,thread:string):Topic|undefined {
  const t=claimOf(store,thread);
  return t && (!store.get(policyKey(t)) || store.get(missingKey(bot,t))) && conversationOfThread(store,thread)?.kind!=="owner" ? t : undefined;
}
const asked=new Map<string,number>();
export const forgetAsked=()=>asked.clear();
/**
 * Asks by a message Telegram never takes, being longer than it allows: it looks for the topic first, so a deleted one is
 * answered with «message thread not found» and a living one with «message is too long», and nobody sees anything. Seen with
 * a test bot on 27.12.2026; `sendChatAction` says «ok» for any topic, even one that never was.
 */
export async function topicQuestion(tg:Telegram,chat:number,topic:number) {
  const taken=await tg<{message_id?:number}>("sendMessage",{chat_id:chat,message_thread_id:topic,text:".".repeat(5000),disable_notification:true});
  if (taken?.message_id) await tg("deleteMessage",{chat_id:chat,message_id:taken.message_id});
}
/** Before a run: is the topic still there? Asked at most once a minute; no clear answer means it is. */
export async function askTopic(store:Store,bot:number,home:Conversation|undefined,ask:(chat:number,topic:number)=>Promise<unknown>,now=Date.now()) {
  const topic=home?.kind==="group" ? home.topic ?? 0 : 0;
  if (home?.kind!=="group" || topic<=1) return;
  const key=`${bot}:${home.chat}:${topic}`, last=asked.get(key);
  if (last!==undefined && last<=now && now-last<ASK_MS) return;
  asked.set(key,now);
  await ask(home.chat,topic).catch(()=>undefined);   // «no such topic» is noted where every answer of Telegram is read
}

export type RetireDeps={
  store:Store; bot:number; owner:number;
  schedulesOf:(thread:string)=>Promise<{id:string;projectId?:string;name?:unknown;enabled?:unknown}[]>;
  /** Everything under these threads. */
  under:(threads:string[])=>Promise<string[]>;
  pause:(projectId:string|undefined,automation:string,thread:string)=>Promise<unknown>;
  /** Who asked for the schedule. */
  by:(automation:string)=>number|undefined;
  reachable:(person:number)=>boolean; personName:(person:number)=>string; groupName:(chat:number)=>string;
  tell:(person:number,text:string)=>Promise<unknown>;
  current:()=>boolean; now?:()=>number;
};
/** Pauses the schedules of deleted topics; what BB did not answer is tried again. */
export async function pauseRetired(d:RetireDeps) {
  const now=d.now?.() ?? Date.now();
  for (const {key,value:job} of d.store.list<Retired>(retirePrefix(d.bot))) {
    if (!d.current()) return;
    if ((job.nextAt ?? 0)>now) continue;
    let whole=true;
    const stopped=new Map<string,string>();
    try {
      const own=d.store.list<string>("group:thread:").map(row=>row.key.slice("group:thread:".length)).filter(thread=>{
        const t=goneTopic(d.store,d.bot,thread); return t?.chat===job.chat && t.topic===job.topic;
      });
      const threads=own.length ? [...new Set([...own,...await d.under(own)])] : [];
      // A thread under it that leads a conversation of its own is that conversation's.
      for (const thread of threads.filter(id=>own.includes(id) || !claimOf(d.store,id))) for (const s of await d.schedulesOf(thread)) {
        if (!d.current()) return;
        if (s.enabled===false && !job.refused?.includes(s.id)) continue;
        if (s.enabled!==false && !await d.pause(s.projectId,s.id,thread).then(()=>true,()=>false)) { whole=false; continue; }
        // Kept with the work: paused by now, it would not be told of after a restart.
        if (!job.refused?.includes(s.id)) { retireTopic(d.store,d.bot,job,s.id); job.refused=[...job.refused ?? [],s.id]; }
        stopped.set(s.id,typeof s.name==="string" && s.name ? s.name : s.id);
      }
    } catch { whole=false; }
    const place=`${job.chat}:${job.topic}`, people=new Map<number,{names:string[];ids:string[];of:Set<number>}>();
    for (const [id,name] of stopped) {
      if (d.store.get(toldKey(d.bot,id))===place) continue;
      const by=d.by(id) ?? d.owner, to=by===d.owner || d.reachable(by) ? by : d.owner;
      const row=people.get(to) ?? {names:[],ids:[],of:new Set<number>()};
      row.names.push("«"+name+"»"); row.ids.push(id); if (by!==to) row.of.add(by);
      people.set(to,row);
    }
    for (const [to,{names,ids,of}] of people) {
      // Before the call: an answer Telegram lost must not bring the message twice.
      for (const id of ids) d.store.put(toldKey(d.bot,id),place);
      const one=names.length===1;
      await d.tell(to,`${job.topic>1 ? `Темы${job.name ? ` «${job.name}»` : ""}` : "Этого разговора"} в группе «${d.groupName(job.chat)}» больше нет, поэтому ${one ? "её расписание остановлено" : "её расписания остановлены"}: ${names.join(", ")}.`+
        (of.size ? ` ${one ? "Его" : "Их"} просил поставить: ${[...of].map(d.personName).join(", ")}.` : "")+
        ` ${one ? "Оно ещё нужно" : "Они ещё нужны"} — скажите, в каком чате продолжить.`).catch(error=>{
        if (!(error instanceof TelegramFailure) || (error.ambiguous && !error.notSent)) return;
        if (error.notSent || error.code==="telegram_429") { whole=false; for (const id of ids) d.store.del(toldKey(d.bot,id)); }
      });
    }
    const latest=d.store.get<Retired>(key);
    if (!latest) continue;
    // A run turned away meanwhile is looked at in the next pass.
    if (whole && (latest.refused?.length ?? 0)===(job.refused?.length ?? 0)) d.store.del(key);
    else if (!whole) { const tries=(job.tries ?? 0)+1; d.store.put(key,{...latest,tries,nextAt:now+Math.min(12,tries)*RETRY_MS}); }
  }
}
