import {z} from "zod";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import type {Store} from "./model";
import {limitWindows} from "./limit-notice";

/**
 * С158: a turn the model's limit broke is carried on by BB: its `provider-retry` keeps a repeat of it in the thread's queue,
 * and the platform lets the repeats go one by one when the limit opens. BB keeps one such repeat for a thread and drops it
 * as soon as anything else is given there, so while the limit is closed the bridge gives the thread nothing more: later
 * messages wait here and join the repeat. This is what the group worker asks about it; it decides nothing about rights.
 */
const MINUTE=60_000, HOUR=60*MINUTE;
/** provider-retry's word for a used-up limit; its other repeats go within minutes. */
const LIMITED="Rate limited";
/** BB decides about a repeat right after the failure; not heard of for this long, there is none. */
export const DECIDE_MS=MINUTE;
/** The limit is open, and the thread's repeat still waits for its turn: messages that waited the limit out give it this long. */
export const TURN_MS=30*MINUTE;
/** A repeat that left the queue starts a turn at once; not seen for this long, it was dropped. */
export const GONE_MS=30_000;
export const LOOK_MS=15_000;
const USAGE_MS=2*MINUTE;

/** Told to the agent with a message given again: its first turn had begun and was cut off. */
export const RESUME_NOTE="Ход по этому сообщению оборвался, ответа человек не получил. Сначала проверь, что уже сделано и отправлено: "+
  "не делай и не отправляй это второй раз, доведи остальное. Если просьба потеряла смысл, не выполняй её и скажи об этом одной строкой.";
/** …with a message that waited for the limit and was not given before. */
export const WAITED_NOTE="Это сообщение ждало, пока был исчерпан лимит модели. Если просьба за это время потеряла смысл, не выполняй её и скажи об этом одной строкой.";
/** …with a request written before its author had access. */
export const lateNote=(at:number)=>`Это сообщение написано ${new Date(at).toLocaleString("ru-RU",{timeZone:"Europe/Moscow",day:"numeric",month:"long",hour:"2-digit",minute:"2-digit"})} МСК. `+
  "Доступ к тебе автору открыли только сейчас. Если просьба за это время потеряла смысл, не выполняй её и скажи об этом одной строкой.";

/** …in the owner's chat, with a message after a turn the limit broke. */
export const cutOffNote=(limit:boolean)=>"Ход по предыдущим сообщениям владельца оборвал "+(limit ? "исчерпанный лимит" : "сбой")+" модели, ответа на них не было. Проверь, что уже сделано и отправлено, "+
  "не делай этого второй раз и ответь на них этим же итогом.";

export type Repeat={id:string;/** The request it repeats: the first of its chain. */original:string;limit:boolean;at?:number;/** When BB put it in the queue: the turn had just been cut off. */since?:number;
  /** A newer message overtook it before the agent got its words: BB keeps it and never sends it by itself. */overtaken:boolean};
type Sdk=Pick<BbPluginApi["sdk"],"threads"|"environments"|"system"|"plugins">;
type Row={id:string;state?:string;createdAt?:number;sendAt?:number|null;waitingOn?:{kind?:string}|null;payload?:{kind?:string;retryOfTurnRequestId?:string;reason?:string|null}|null};
/** What the failed turn's requests are followed by: a repeat, nothing, or it is not decided yet. */
export type Next={original:string;limit:boolean;at?:number}|"later"|undefined;

const hourIn=(at:number,zone:string)=>Number(new Intl.DateTimeFormat("en-GB",{timeZone:zone,hour:"2-digit",hourCycle:"h23"}).format(at));
/** 21:00–09:00 by the organization's clock; the platform counts the same hours. */
export const nightAt=(at:number,zone:string)=>{const hour=hourIn(at,zone || "Europe/Moscow"); return hour>=21 || hour<9;};
/** At night only the owner and who wrote within the last hour are answered. */
export const quietFor=(who:{owner:boolean;wrote:number},at:number,zone:string)=>!who.owner && at-who.wrote>=HOUR && nightAt(at,zone);
/** The first time at or after `at` when this person is answered. */
export function answersAt(who:{owner:boolean;wrote:number},at:number,zone:string) {
  if (!quietFor(who,at,zone)) return at;
  let t=Math.ceil(at/(HOUR/2))*(HOUR/2);   // zones differ by half an hour too
  for (let i=0;i<25 && nightAt(t,zone);i++) t+=HOUR/2;
  return t;
}

/** The numbers of a used-up window are asked for at most once in two minutes, whoever waits. */
const usage=new Map<string,{at:number;known:boolean;until?:number}>();
/** When the numbers behind the owner's line were last read for a thread: a waiting message asks every few seconds. */
const ownerAsked=new Map<string,number>();
export function mayAskForOwner(key:string,now:number) {
  const last=ownerAsked.get(key);
  if (last!==undefined && last<=now && now-last<USAGE_MS) return false;
  ownerAsked.set(key,now); return true;
}
export const forgetUsage=()=>{usage.clear(); ownerAsked.clear();};

const shutKey=(thread:string)=>"limit:thread:"+thread;
type Shut={at:number;n:number;turn:string};

/** One pass of the worker: what BB said once in it is not asked again. */
export class LimitWait {
  private queue=new Map<string,Promise<Repeat[]|undefined>>();
  private closed=new Map<string,Promise<boolean>>();
  constructor(private d:{store:Store;sdk:Sdk;signal?:AbortSignal;now?:()=>number}) {}
  private now() {return (this.d.now ?? Date.now)();}

  /** The repeats BB keeps for this thread; undefined — not known now. */
  repeats(thread:string):Promise<Repeat[]|undefined> {
    let known=this.queue.get(thread);
    if (!known) this.queue.set(thread,known=(async()=>{
      const list=this.d.sdk.threads.queuedMessages?.list;
      if (!list) return [];
      try {
        return (await list({threadId:thread}) as unknown as Row[]).flatMap(r=>r.payload?.kind==="retry" && r.payload.retryOfTurnRequestId && r.state!=="failed_exhausted" ?
          [{id:r.id,original:r.payload.retryOfTurnRequestId,limit:r.payload.reason===LIMITED,...(r.sendAt && {at:r.sendAt}),...(r.createdAt && {since:r.createdAt}),overtaken:r.waitingOn?.kind==="superseded"}] : []);
      } catch {return undefined;}
    })());
    return known;
  }
  /** Takes a repeat out of BB's queue; false — BB has begun it, or did not answer. Only the one who took it gives the message again. */
  async take(thread:string,row:Repeat) {
    try {await this.d.sdk.threads.queuedMessages.delete({threadId:thread,queuedMessageId:row.id});} catch {return false;}
    this.queue.delete(thread);
    return true;
  }
  /** What BB does after this turn failed. `requests` — what the turn was made of, each with the first of its chain. */
  async after(thread:string,requests:ReadonlyMap<string,string>,failedAt:number):Promise<Next> {
    const rows=await this.repeats(thread);
    if (!rows) return "later";
    const row=rows.find(r=>[...requests.values()].includes(r.original));
    if (row) return {original:row.original,limit:row.limit,...(row.at && {at:row.at})};
    if (!this.d.sdk.plugins?.callRpc) return undefined;
    let said:{requestId:string;decision:{kind:string;reason?:string;sendAt?:number}}|null;
    try {
      said=await this.d.sdk.plugins.callRpc({pluginId:"provider-retry",method:"decision.get",input:{threadId:thread},
        outputSchema:z.object({requestId:z.string(),decision:z.object({kind:z.string(),reason:z.string().optional(),sendAt:z.number().optional()})}).nullable(),
        signal:AbortSignal.timeout(5_000)});
    } catch (error) {
      // Nobody repeats anything here; an answer that is only late is waited for.
      if ((error as Error)?.name!=="TimeoutError" && (error as Error)?.name!=="AbortError") return undefined;
      said=null;
    }
    if (said && requests.has(said.requestId)) {
      if (said.decision.kind!=="retry") return undefined;
      // Decided and no longer in the queue: it is starting, or something newer took its place. The waiting finds out.
      return {original:requests.get(said.requestId)!,limit:said.decision.reason===LIMITED,...(said.decision.sendAt && {at:said.decision.sendAt})};
    }
    return this.now()-failedAt<DECIDE_MS ? "later" : undefined;
  }
  /** A turn of this thread ran into the limit: whatever the numbers say, not at once again, and each time later. */
  broke(thread:string,turn:string) {
    const before=this.d.store.get<Shut>(shutKey(thread)), now=this.now();
    if (before?.turn!==turn) this.d.store.put(shutKey(thread),{at:now,turn,n:before && now-before.at<6*HOUR ? before.n+1 : 1} satisfies Shut);
  }
  worked(thread:string) {if (this.d.store.get(shutKey(thread))) this.d.store.del(shutKey(thread));}
  /** Is the limit this thread's repeat waits for still closed? */
  shut(thread:string,row:Repeat):Promise<boolean> {
    let known=this.closed.get(thread);
    if (!known) this.closed.set(thread,known=(async()=>{
      const now=this.now(), last=this.d.store.get<Shut>(shutKey(thread));
      if (last && now<last.at+Math.min(HOUR,5*MINUTE*2**(last.n-1))) return true;
      // Just cut off, by whatever turn: numbers read before that, or not yet caught up, say nothing.
      if (row.since!==undefined && now>=row.since && now<row.since+5*MINUTE) return true;
      try {
        const where=await limitWindows.place(this.d.sdk,thread);
        if (!where) throw Error("no place");
        const key=where.hostId+":"+where.providerId;
        let seen=usage.get(key);
        if (!seen || now-seen.at>=USAGE_MS || seen.at>now) {
          const read=await limitWindows.read(this.d.sdk,where,now);
          usage.set(key,seen={at:now,known:read.known,...(read.until && {until:read.until})});
        }
        if (!seen.known) throw Error("numbers not known");
        return (seen.until ?? 0)>now;
      } catch {return (row.at ?? 0)>now;}   // the numbers are not known: until BB meant to repeat it
    })());
    return known;
  }
}
