import type {Conversation} from "./archive-access";
import {currentGroup} from "./group-migration";
import type {Store} from "./model";
import {agentBots,hasAccess} from "./rights";
import {exactTime,saveMoveLimit,wrongTime,type OneOff} from "./schedule-moves";
import {scheduleRequesterRefusal} from "./legacy-group-schedules";
import {endsWords,saveEnds} from "./assignment-ends";
import {ownerPlaceRefusal,personName,placedByOthers,recordAddress,recordRefusedPlace,scheduleAddress,type Place,type Right,type ScheduleDelivery} from "./schedule-delivery";
import {automationIdPattern} from "./schedule-requester";
import {notedAuthorKey} from "./turn-askers";
import {findGroup,findPerson,findTopic,recordScheduleRequester,scheduleRequesterForEdit,scheduleRequesterKey} from "./send-command";

// С147: `bind-schedule` records who asked for a schedule (Д4) and, with a place, where the bridge delivers its result.

export const bindUsage="usage: bind-schedule --automation <id> [(--here | --topic <id|name> | --chat <id|name> [--topic <id|name>] | "+
  "--person <name|owner>) [--reply-to <message>] [--add] | --show [--run <run>]] [--moves-until <time with offset|none>] [--ends <time with offset|none>]";
type BindArgs={automation:string;place:boolean;here?:true;topic?:string;chat?:string;person?:string;replyTo?:number;add?:true;show?:true;run?:string;movesUntil?:string;ends?:string};

export function parseBindArgs(argv:string[]):BindArgs|undefined {
  const flags=new Set(["here","add","show"]), values=new Set(["automation","topic","chat","person","reply-to","run","moves-until","ends"]);
  const got:Record<string,string|true>={};
  for (let i=1;i<argv.length;i++) {
    const match=/^--([a-z-]+)(?:=([\s\S]*))?$/.exec(argv[i]); if (!match) return;
    const [,name,inline]=match;
    if (got[name]!==undefined) return;
    if (flags.has(name) && inline===undefined) got[name]=true;
    else if (values.has(name)) { const value=inline ?? argv[++i]; if (!value?.trim()) return; got[name]=value; }
    else return;
  }
  const {automation,topic,chat,person,run,ends}=got as Record<string,string|undefined>, reply=got["reply-to"], movesUntil=got["moves-until"] as string|undefined;
  if (!automation || !automationIdPattern.test(automation)) return;
  const place=!!(got.here || topic || chat || person);
  if ([got.here,person,chat ?? topic].filter(Boolean).length>1) return;
  if (!place && (reply!==undefined || got.add)) return;
  if (reply!==undefined && !/^[1-9]\d{0,14}$/.test(String(reply))) return;
  if (got.show && (place || movesUntil || ends)) return;
  if (run && !got.show) return;
  return {automation,place,topic,chat,person,run,...(got.here && {here:true}),...(got.add && {add:true}),...(got.show && {show:true}),...(movesUntil && {movesUntil}),...(ends && {ends}),
    ...(reply!==undefined && {replyTo:Number(reply)})};
}

export type BindSchedule={id:string;createdByThreadId:string|null;createdAt:number;execution:{targetThreadId:string}}&OneOff;
export type BindContext={
  store:Store; bot:number; owner:number; thread:string; caller:Conversation|undefined;
  /** The current turn, when a person's own message or answer began it; requester — the only verified person of that turn. */
  turn?:{id:string;at:number;requester?:number;
    /** Not the requester's turn alone: only a schedule created in it, never an earlier one. */
    newOnly?:true};
  /** The schedule, if it is aimed at this conversation's thread (or, when asked, at its subthread). */
  schedule:(automation:string,subthreads:boolean)=>Promise<BindSchedule|undefined>;
  /** The current turn is (or was joined by) a run of this schedule. */
  runOf?:(automation:string)=>Promise<boolean>;
  sameTurn:()=>Promise<boolean>;
  right:(from:{by:number;home:Conversation},place:Place)=>Promise<Right>;
  delivery:ScheduleDelivery;
};
const refusal=(stderr:string)=>({exitCode:1,stderr});
const sameConversation=(store:Store,a:Conversation,b:Conversation)=>a.kind===b.kind && (a.kind==="owner" ||
  (a.kind==="person" && b.kind==="person" && a.subject===b.subject) ||
  (a.kind==="group" && b.kind==="group" && currentGroup(store,a.chat)===currentGroup(store,b.chat) && (a.topic ?? 0)===(b.topic ?? 0)));

/** Who is recorded as the one who asked for this schedule: with its place and with its permission. */
const requesters=(store:Store,bot:number,automation:string)=>
  // The place's own record names the owner once they replaced it, so it is used only when the permission record is lost.
  [scheduleRequesterForEdit(store,bot,automation) ?? scheduleAddress(store,bot,automation)?.by].filter(v=>v!==undefined);

export async function bindSchedule(argv:string[],c:BindContext):Promise<{exitCode:number;stdout?:string;stderr?:string}> {
  const args=parseBindArgs(argv);
  if (!args) return {exitCode:2,stderr:bindUsage};
  const {store,bot,owner,caller,thread,turn}=c, {automation}=args;
  if (args.show) {
    if (!caller) return refusal("schedule_of_another_conversation");
    // Whose schedule it is comes before anything about it.
    const home=scheduleAddress(store,bot,automation)?.home;
    if (!(home && sameConversation(store,home,caller)) && !await c.schedule(automation,true)) return refusal("schedule_of_another_conversation");
    // Asked by a person: only the one who asked for the schedule, or the owner. The run itself and later checks have no person.
    if (turn) {
      const asked=turn.requester, known=requesters(store,bot,automation);
      if (!asked || (asked!==owner && !(known.length && known.every(v=>v===asked)))) return refusal(scheduleRequesterRefusal);
    }
    // The words belong to the schedule's own runs: another turn without a person may be working for anyone.
    return {exitCode:0,stdout:JSON.stringify(c.delivery.show(automation,args.run,!!turn || !!await c.runOf?.(automation)))};
  }
  if (!caller || !turn) return refusal("schedule_requires_current_telegram_request");
  // Someone else's message joined the turn: no single verified requester to bind.
  const by=turn.requester;
  if (!by) return refusal(scheduleRequesterRefusal);
  const named=args.place, limit=args.movesUntil, ends=args.ends, term=limit || ends;
  // С143: up to when its runs may put it off is said by whoever may change it.
  if (term && (agentBots(store).includes(by) || (by!==owner && !hasAccess(store,bot,owner,by)))) return refusal(scheduleRequesterRefusal);
  const until=limit && limit!=="none" ? exactTime(limit) : undefined;
  if (limit && limit!=="none" && (until===undefined || until<=Date.now())) return refusal(`moves_until_wrong: ${until===undefined ? wrongTime : "это время уже прошло"}`);
  // С181: until when the person wants it at all. The platform pauses it then and says so.
  const last=ends ? endsWords(ends) : undefined;
  if (ends && last!==null && (last===undefined || last<=Date.now())) return refusal(`ends_wrong: ${last===undefined ? wrongTime : "это время уже прошло"}`);
  const schedule=await c.schedule(automation,true);
  const created=!!schedule && schedule.createdByThreadId===thread && schedule.createdAt>=turn.at;
  // Its place may be changed later by the one who asked for it, or by the owner — in this conversation, by their own message.
  const recorded=schedule && requesters(store,bot,automation);
  if (!schedule || !(created || (!turn.newOnly && (named || term) && (by===owner || (!!recorded?.length && recorded.every(v=>v===by))))))
    return refusal("schedule_must_be_created_in_this_turn_and_target_this_thread");
  if ((named || term) && by!==owner && placedByOthers(store,bot,automation,by)) return refusal(ownerPlaceRefusal(personName(store,bot,owner)));
  if (!await c.sameTurn()) return refusal("schedule_requires_current_telegram_request");
  if (until!==undefined && schedule.trigger?.triggerType!=="once") return refusal("moves_only_one_off: переносить свой запуск может только разовое расписание (--at или --in)");
  if (ends && schedule.trigger?.triggerType==="once") return refusal("ends_only_recurring: срок окончания бывает только у повторяющегося расписания, разовое кончается само");
  const target=schedule.execution.targetThreadId;
  const bound=store.get<number>(scheduleRequesterKey(bot,target,automation));
  if (term && !created && !recorded?.length) return refusal("schedule_author_unknown: не записано, кто поставил это расписание");
  if (!(!created && (named ? bound!==undefined : term)) && !recordScheduleRequester(store,bot,owner,target,by,automation)) return refusal(scheduleRequesterRefusal);
  store.del(notedAuthorKey(bot,automation));
  // Nobody reads the last message of such a run, so its result has nowhere to go by itself.
  const unread=(target!==thread || caller.kind==="owner") && !scheduleAddress(store,bot,automation)?.places.length;
  // Said while it can still be done: in the run itself there is no person's word to record.
  const mayLimit=created && schedule.trigger?.triggerType==="once" && !agentBots(store).includes(by) && (by===owner || hasAccess(store,bot,owner,by));
  const allowMoves=()=>{
    if (last!==undefined) saveEnds(store,bot,automation,by,last);
    return {...(last!==undefined && {ends:last===null ? null : new Date(last).toISOString()}),...moves()};
  };
  const moves=()=>{
    if (limit) { saveMoveLimit(store,bot,automation,by,until); return {movesUntil:until===undefined ? null : new Date(until).toISOString()}; }
    return mayLimit ? {hint:"Человек назвал срок («до 17:20», «не позже…») — запиши его сейчас, в этом же ходе: bb telegram-projects bind-schedule --automation "+automation+
      " --moves-until <время со сдвигом>. Тогда запуск сможет сам перенести себя до этого срока; из запуска записать его уже нельзя. Срока не называл — ничего не нужно."} : {};
  };
  if (!named) return {exitCode:0,stdout:JSON.stringify({bound:true,automationId:automation,...allowMoves(),
    ...(unread && {note:"Последнее сообщение этого расписания само в чат не уходит: назови место (--here, --chat, --topic, --person) или отправляй командой"})})};
  const from={by,home:caller,thread:target};
  const refused=(reason:string)=>{
    // Until a place is named a new schedule's result goes nowhere: not to a wrong place, and not to this chat instead.
    // One that already worked keeps working as it did.
    if (created) recordRefusedPlace(store,bot,automation,from);
    return {exitCode:1,stdout:JSON.stringify({bound:false,code:"place_refused",reason}),stderr:reason};
  };
  let place:Place;
  try { place={channel:"telegram",...placeOf(store,bot,owner,caller,thread,args),...(args.replyTo && {replyTo:args.replyTo})}; }
  catch (error) { return refused(error instanceof Error ? error.message : String(error)); }
  const right=await c.right(from,place);
  if (right.reason || right.retry) return refused(right.reason ?? "не удалось проверить права, повтори команду");
  if (!await c.sameTurn()) return refusal("schedule_requires_current_telegram_request");
  const row=recordAddress(store,bot,automation,{...from,place,add:args.add});
  return {exitCode:0,stdout:JSON.stringify({bound:true,automationId:automation,...allowMoves(),places:c.delivery.view(row.places)})};
}

/** The owner's private chat may have topics, each led by its own thread. */
export function ownerTopicOf(store:Store,thread:string) {
  const own=store.list<{threadId?:string}>("chat:binding:").find(r=>r.value.threadId===thread);
  return Number(own?.key.slice("chat:binding:".length)) || 0;
}

function placeOf(store:Store,bot:number,owner:number,caller:Conversation,thread:string,args:BindArgs):{chat:number;topic:number} {
  if (args.here) {
    if (caller.kind==="group") return {chat:caller.chat,topic:caller.topic ?? 0};
    if (caller.kind==="person") return {chat:caller.subject,topic:0};
    return {chat:owner,topic:ownerTopicOf(store,thread)};
  }
  if (args.person) return {chat:["owner","владелец"].includes(args.person.trim().toLowerCase()) ? owner : findPerson(store,bot,args.person),topic:0};
  if (args.chat) { const chat=findGroup(store,bot,args.chat); return args.topic ? findTopic(store,bot,chat,args.topic) : {chat,topic:0}; }
  // A topic without a group is first looked for in the group the person writes from.
  if (caller.kind==="group") try { return findTopic(store,bot,caller.chat,args.topic!); } catch { /* then among all groups */ }
  return findTopic(store,bot,undefined,args.topic!);
}
