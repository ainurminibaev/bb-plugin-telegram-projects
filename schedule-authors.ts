import {z} from "zod";
import {conversationOf} from "./archive-access";
import {groupOnModeration,hasAccess} from "./rights";
import {offWithThread} from "./conversation-address";
import {automationIdPattern} from "./schedule-requester";
import {recordScheduleRequester,scheduleRequesterForEdit} from "./send-command";
import {placeOfThread,sameHome} from "./stalled-schedule";
import {notedAuthorKey,ownerOrGuest,PROGRAM,scheduleWritten,turnAskersAt,type AskersDeps} from "./turn-askers";

/**
 * С61, С162: who set a schedule is written down for every schedule of a guest conversation, a program too, without waiting for the
 * agent to say `bind-schedule`. BB tells nothing when a schedule appears, so its list is looked through once a minute, and the turn it
 * was made in names the person. The owner's own conversations need no record: nothing there is closed to them.
 */
const listed=z.object({id:z.string().regex(automationIdPattern),createdByThreadId:z.string(),createdAt:z.number(),updatedAt:z.number(),
  execution:z.object({mode:z.enum(["agent","script"]),targetThreadId:z.string().nullish()})});
/** BB's own list, of which only readable rows count. */
export const scheduleList=z.object({automations:z.array(z.object({automation:z.unknown()}).passthrough())}).passthrough()
  .transform(({automations})=>automations.flatMap(({automation})=>{const row=listed.safeParse(automation); return row.success ? [row.data] : [];}));
/** Threads for whose deletion BB switched schedules off, whoever made those: a person in BB leaves no thread as the author. */
export const overview=z.object({automations:z.array(z.object({automation:z.unknown()}).passthrough())}).passthrough();
const aimed=z.object({id:z.string(),enabled:z.boolean(),lastError:z.string().nullish(),execution:z.object({targetThreadId:z.string().nullish()})});
export const threadsGone=(list:z.infer<typeof overview>)=>[...new Set(list.automations.flatMap(({automation})=>{
  const row=aimed.safeParse(automation).data, gone=row && offWithThread(row);
  return gone && gone===row.execution.targetThreadId ? [gone] : [];
}))];
const sinceKey=(bot:number)=>`schedule:authors-since:${bot}`;
const AGAIN_MS=10*60_000;
type NoteDeps=AskersDeps&{schedules:()=>Promise<z.infer<typeof scheduleList>>;
  /** The bot and the owner are still the same. */ current:()=>boolean;
  /** Until when a schedule nothing could be told about is left alone. */ later:Map<string,number>;now?:()=>number};

export async function noteAuthors(deps:NoteDeps):Promise<void> {
  const {store,bot,owner,later}=deps, now=deps.now?.() ?? Date.now();
  if (store.get(sinceKey(bot))===undefined) store.put(sinceKey(bot),now);
  const since=store.get<number>(sinceKey(bot))!;
  for (const s of await deps.schedules()) {
    if (!deps.current() || deps.signal?.aborted) return;
    if ((later.get(s.id) ?? 0)>now || scheduleWritten(store,bot,s.id)) continue;
    const by=await authorOf(deps,s,since).catch(()=>undefined);
    if (typeof by!=="number") { later.set(s.id,by==="never" ? Infinity : now+AGAIN_MS); continue; }
    if (!deps.current()) return;
    // While BB was answering, the agent may have bound it by the command: that record stands.
    store.atomic(()=>{
      if (!scheduleWritten(store,bot,s.id) && recordScheduleRequester(store,bot,owner,s.execution.targetThreadId ?? PROGRAM,by,s.id)) store.put(notedAuthorKey(bot,s.id),true);
    });
  }
}
/** Undefined — not known now; "never" — it will not be known later either. */
async function authorOf(deps:NoteDeps,s:z.infer<typeof listed>,since:number):Promise<number|"never"|undefined> {
  const {store,bot,owner}=deps, thread=s.createdByThreadId, place=(await ownerOrGuest(deps,thread))?.place;
  if (!place) return undefined;
  if (place.kind==="owner") return "never";
  const target=s.execution.targetThreadId;
  // Aimed at another conversation since: its author's rights are not for that one.
  if (target && target!==thread && !sameHome((await ownerOrGuest(deps,target))?.place,place)) return undefined;
  // A private chat speaks for its one person, also for a schedule set long ago.
  if (place.kind==="person") return hasAccess(store,bot,owner,place.subject) ? place.subject : undefined;
  // In a group nobody is guessed: only the one person whose own words the turn was working on.
  if (s.createdAt<since) return "never";
  // Without a record anybody there could have changed a schedule aimed at the group: their words must not go on under its author's name.
  const untouched=(one:z.infer<typeof listed>|undefined)=>!!one && (one.execution.mode==="script" || one.updatedAt===one.createdAt);
  if (!untouched(s)) return "never";
  const {people,schedules,unknown,forwarded,handed,relayed}=await turnAskersAt(deps,thread,s.createdAt);
  const [by]=people;
  if (people.size!==1 || schedules.size || unknown.length || forwarded || handed || relayed || (by!==owner && !hasAccess(store,bot,owner,by))) return "never";
  // BB was asked for a while: the schedule is read anew, right before the record.
  return s.execution.mode==="script" || untouched((await deps.schedules()).find(one=>one.id===s.id)) ? by : "never";
}

/**
 * A record the bridge made by itself takes nothing away from the conversation: its agent changes a schedule aimed at this very
 * conversation as it did without the record — in the schedule's own run too — unless somebody else's words are in the turn.
 */
export async function mayAsBefore(deps:AskersDeps,threadId:string,id:string,stop:boolean):Promise<boolean> {
  const {store,bot,owner}=deps, by=store.get(notedAuthorKey(bot,id)) ? scheduleRequesterForEdit(store,bot,id) : undefined;
  if (by===undefined || !stop && by!==owner && !hasAccess(store,bot,owner,by)) return false;
  const place=await conversationOf(store,deps.threads,threadId,deps.signal);
  if (!place || place.kind==="owner" || place.kind==="group" && (place.deleted || groupOnModeration(store,bot,place.chat))) return false;
  const prefix=`schedule:req:${bot}:`, targets=store.list(prefix).filter(({key})=>key.endsWith(":"+id)).map(({key})=>key.slice(prefix.length,-id.length-1));
  if (!targets.length || targets.some(target=>target===PROGRAM || !sameHome(placeOfThread(store,target),place))) return false;
  if (place.kind==="person") return place.subject===by;
  const {people,unknown,forwarded,relayed}=await turnAskersAt(deps,threadId);
  return people.size>0 && !unknown.length && !forwarded && !relayed && [...people].every(one=>one===owner || one===by);
}
