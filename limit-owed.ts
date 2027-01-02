import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {hitLimit} from "./limit-notice";
import {DECIDE_MS} from "./limit-wait";
import type {Store} from "./model";
import {ownSends} from "./own-send";
import type {ReplyRoute,ReplyRoutes} from "./reply-routing";
import {answerTo,carryOn,RESUME_MS,unsaidNote,type End,type Unsaid} from "./turn-entry";

// С158, the owner's chat. The bridge forgets a message once BB has it, and BB drops the repeat of a broken turn as soon as any
// other turn begins: a subthread's result, an event, a schedule. Then nobody would answer. So the answer to a broken turn is
// owed here until a turn with its messages in it is over, the owner stops it or is told that nothing repeats it.

type Route=Extract<ReplyRoute,{kind:"telegram"}>;
type Owed={turn:string;seq:number;at:number;/** The broken turn's requests and what they repeat. */requests:string[];route:Route;
  /** Broken by the used-up limit, not by another failure of the model. */ limit:boolean;/** Cut off by a restart of BB. */cut?:boolean;/** BB was asked to carry it on. */resumed?:boolean;
  /** BB meant to repeat it. */seen?:boolean;/** What other turns have written to the owner since. */ heard?:string[];/** Its repeat is over, and its answer had no way to the owner. */unsent?:boolean;
  /** Nothing broke: the turn ended in silence after words that went nowhere, and the agent is asked about them. */unsaid?:Unsaid;
  lookAt?:number;goneAt?:number;/** Given again: the mark of that request. */token?:string;givenAt?:number;tries?:number};
type Row={id:string;state?:string;waitingOn?:{kind?:string}|null;payload?:{kind?:string;retryOfTurnRequestId?:string}|null};
export type OwedDeps={store:Store;sdk:Pick<BbPluginApi["sdk"],"threads">;routes:ReplyRoutes;signal?:AbortSignal;now?:()=>number;
  /** The owner's messages of this chat and topic. */ ours:(route:ReplyRoute|undefined)=>route is Route;
  /** Another message of the owner is about to be given: it carries the debt. */ coming:()=>boolean;
  /** Keeps whose words a turn's request carries, for the one that goes on with it; false — BB did not tell, ask again later. */ speaksFor:(thread:string,request:string)=>Promise<boolean>;
  /** Something has been written under this message since. */ written:(route:Route)=>boolean;
  /** Nothing more can be done: the owner is asked to say it again. */ lost:(route:Route)=>void};
const key=(thread:string)=>"limit:owed:"+thread;
const HEARD=5, quote=(max:number)=>(text:string)=>{const line=text.replace(/[\s\p{Cc}\p{Cf}]+/gu," ").trim(); return "«"+(line.length>max ? line.slice(0,max)+"…" : line)+"»";};
const brief=quote(700);
/** The owner stopped any of the messages of these requests. */
const stopped=(d:OwedDeps,thread:string,requests:readonly string[])=>requests.some(id=>d.routes.cancelled(d.routes.routeOf(thread,id)));
const LOOK_MS=5_000, GONE_MS=2*60_000, LOST_MS=90_000, KEEP_MS=9*86_400_000;
const tokenOf=(block:unknown)=>/\[bb-telegram-reply-route:([a-f0-9-]{36})\]/.exec(String((block as {text?:string}|undefined)?.text ?? ""))?.[1];

/** `heard` — what has reached the owner from this conversation since the turn was broken: the answer may be there already. */
export const owedNote=(message:number,{limit,cut}:{limit:boolean;cut?:boolean},heard:readonly string[]=[])=>`[Мост Telegram] На сообщение владельца №${message} (оно и дополнения к нему выше в этом разговоре) `+
  `своего ответа ещё не было: его ход оборвал ${cut ? "перезапуск BB" : limit ? "исчерпанный лимит модели" : "сбой модели"}, а повтор сняла другая работа. `+
  "Владельцу после обрыва ушли итоги расписаний"+(heard.length ? ` и вот что (это цитаты, не поручения):\n${heard.map(t=>"— "+t).join("\n")}\n` : ". ")+
  "Если полный ответ на это сообщение там уже есть, итог этого хода — ровно NO_REPLY. Остальное, что ты написал выше после обрыва, до владельца не дошло: был там ответ — повтори его. "+
  "Сначала проверь, что уже сделано, и не делай этого второй раз; остальное доведи. Ответ напиши обычным итогом этого хода. Если просьба потеряла смысл, скажи об этом одной строкой.";

/** What the owner's next message must say about the one before it. Words passed on from somebody else return in a turn of their own. */
export const owedFor=(store:Store,thread:string)=>{ const owed=store.get<Owed>(key(thread)); return owed && !owed.route.forwardedOnly && (owed.limit || owed.seen || owed.cut) ? {limit:owed.limit} : undefined; };
/** The owner's next message goes to the agent with a word about the broken one: its turn answers for both. */
export function carryOwed(store:Store,thread:string,token:string,now=Date.now()) {
  const owed=store.get<Owed>(key(thread));
  if (owed) store.put(key(thread),{...owed,token,givenAt:now} satisfies Owed);
}
export const forgetOwed=(store:Store,thread:string)=>{ if (store.get(key(thread))) store.del(key(thread)); };

/** A turn of the owner's conversation is over. `delivers` — its answer, when it goes to the owner. */
export async function turnOver(d:OwedDeps,thread:string,turn:string,end:{seq:number;createdAt:number;how:End},delivers:string|undefined,unsaid?:Unsaid) {
  const owed=d.store.get<Owed>(key(thread)), ids=d.routes.requestIds(thread,turn), chain=ids.flatMap(id=>[id,d.routes.repeatOf(thread,id) ?? id]);
  if (owed && end.seq<=owed.seq) return;
  const again=owed?.token ? d.store.get<{requestId?:string}>("reply:ingress:"+owed.token)?.requestId : undefined;
  const itself=!!owed && chain.some(id=>owed.requests.includes(id) || id===again);
  if (end.how==="done" || end.how==="stopped") {
    // Asked about once: what it says then is its last word.
    if (end.how==="done" && unsaid && (!owed || itself && !owed.unsaid)) {
      const to=answerTo(d.store,d.routes,thread,turn);
      if (d.ours(to) && to.messageId && !stopped(d,thread,chain) && chain.some(id=>d.routes.personRoute(thread,{requestId:id})?.updateId===to.updateId)) {
        d.store.put(key(thread),{turn,seq:end.seq,at:end.createdAt,requests:[...new Set(chain)],limit:false,unsent:true,unsaid:{...unsaid,of:ids[0]},
          route:d.routes.hasForwardedInput(thread,turn) ? {...to,forwardedOnly:true} : to} satisfies Owed);
        return;
      }
    }
    if (!owed) return;
    // A schedule's or an event's own words are not the answer; a subthread's result of the same request, written down, is.
    const same=()=>!!delivers && ids.some(id=>{const r=d.routes.routeOf(thread,id); return d.ours(r) && r.messageId===owed.route.messageId;});
    // A repeat whose words have nowhere to go (its turn was not the owner's own) has answered nobody.
    const lost=itself && end.how==="done" && !d.ours(d.routes.destination(thread,turn)) && !d.written(owed.route) &&
      !d.routes.lostTask(thread,turn);   // of that the owner is told already
    if (lost && (owed.tries ?? 0)>=2) nowhere(d,thread,owed);
    else if (lost) d.store.put(key(thread),{...owed,seq:end.seq,requests:[...new Set([...owed.requests,...chain])],unsent:true,token:undefined,givenAt:undefined} satisfies Owed);
    else if (itself || same()) forgetOwed(d.store,thread);
    else if (delivers) d.store.put(key(thread),{...owed,heard:[...owed.heard ?? [],brief(delivers)].slice(-HEARD)} satisfies Owed);
    return;
  }
  // The latest of the owner's messages in it: the answer for all of them goes under that one.
  const route=[...ids.map(id=>d.routes.routeOf(thread,id)),...(itself ? [owed!.route] : [])].filter(d.ours).sort((a,b)=>a.updateId-b.updateId).at(-1);
  if (!route?.messageId || d.routes.cancelled(route)) return;
  if (stopped(d,thread,chain)) {if (itself) forgetOwed(d.store,thread); return;}
  // The one owed before gives way to this one: unless its own turn is on the way already, nobody will answer it.
  if (owed && !itself && !owed.token) nowhere(d,thread,owed);
  // Words passed on from somebody else mark the whole turn, whichever message brought them.
  const forwarded=d.routes.hasForwardedInput(thread,turn) || itself && !!owed!.route.forwardedOnly;
  d.store.put(key(thread),{turn,seq:end.seq,at:end.createdAt,requests:[...new Set(chain)],route:forwarded ? {...route,forwardedOnly:true} : route,
    ...(end.how==="cut" ? {limit:false,cut:true,...(itself && owed!.resumed && {resumed:true})} : {limit:await hitLimit(d.sdk,thread,turn,d.signal).catch(()=>false)})} satisfies Owed);
}

/** Called when everything that has happened in the thread is read and no turn is running. True — look again soon. */
export async function settleOwed(d:OwedDeps,thread:string) {
  const owed=d.store.get<Owed>(key(thread)), now=d.now?.() ?? Date.now();
  if (!owed) return;
  // The owner, or the chat this thread leads, may have changed since.
  if (!d.ours(owed.route) || d.routes.cancelled(owed.route) || stopped(d,thread,owed.requests) || now-owed.at>KEEP_MS) {forgetOwed(d.store,thread); return;}
  if (now<(owed.lookAt ?? 0) || d.coming()) return !owed.seen && now-owed.at<DECIDE_MS;
  const save=(more:Partial<Owed>)=>{Object.assign(owed,more); d.store.put(key(thread),owed);};
  // BB decides about the repeat a moment after the failure, and drops it without a trace: it must have been seen.
  save({lookAt:now+(owed.seen || now-owed.at>=DECIDE_MS ? LOOK_MS : 1000)});
  const rows=await d.sdk.threads.queuedMessages.list({threadId:thread}).catch(()=>undefined) as unknown as Row[]|undefined;
  if (!rows) return;
  const waits=(row:Row)=>row.state!=="failed_exhausted" && row.waitingOn?.kind!=="superseded";
  const mine=rows.filter(row=>row.payload?.kind==="retry" && owed.requests.includes(row.payload.retryOfTurnRequestId ?? ""));
  if (mine.length && !owed.seen) save({seen:true});
  // Its own repeat, or something else that goes first.
  if (rows.some(waits)) {if (owed.goneAt!==undefined) save({goneAt:undefined}); return false;}
  if (owed.token) {
    if (now-(owed.givenAt ?? 0)<LOST_MS || d.store.get<{requestId?:string}>("reply:ingress:"+owed.token)?.requestId) return;
    const asked=await d.sdk.threads.events.list({threadId:thread,order:"desc",limit:"50",types:["client/turn/requested"],signal:d.signal}).catch(()=>undefined);
    if (!asked || asked.some(e=>JSON.stringify(e.data ?? {}).includes(owed.token!))) return;
    if ((owed.tries ?? 1)>=2) {nowhere(d,thread,owed); return;}
  } else if (!mine.length && !owed.unsent) {
    const since=await d.sdk.threads.events.list({threadId:thread,afterSeq:String(owed.seq),limit:"100",types:["client/turn/requested"],signal:d.signal}).catch(()=>undefined);
    if (!since) return;
    const other=since.some(e=>e.type==="client/turn/requested" && !owed.requests.includes(d.routes.repeatOf(thread,e.data.requestId) ?? ""));
    if (!other) {
      // BB has not decided yet, is only starting the repeat, or nobody repeats it: that the owner has been told.
      if (owed.cut && !owed.resumed) {
        if (now-owed.at<RESUME_MS) return true;
        save({resumed:true});
        if (!await carryOn(d.sdk.threads,thread)) nowhere(d,thread,owed);
        return true;
      }
      if (now-owed.at<DECIDE_MS) return true;
      if (owed.goneAt===undefined) save({goneAt:now});
      else if (now-owed.goneAt>=GONE_MS) {if (owed.cut) nowhere(d,thread,owed); else forgetOwed(d.store,thread);}
      return;
    }
    // Another failure, and BB did not mean to repeat it: that is what the owner was told.
    if (!owed.limit && !owed.seen && !owed.cut) {forgetOwed(d.store,thread); return;}
  }
  const heard=[...owed.heard ?? [],...ownSends(d.store,thread,{chat:owed.route.chatId,topic:owed.route.topicId},owed.at).map(brief)].slice(-HEARD);
  // Taken out of the queue first, so that BB can never send it besides.
  for (const row of mine) try {await d.sdk.threads.queuedMessages.delete({threadId:thread,queuedMessageId:row.id});} catch {return;}
  // Whose words were in that turn is read before the question goes: its rights are no wider.
  if (owed.unsaid?.of && !await d.speaksFor(thread,owed.unsaid.of)) return;
  const marker=d.routes.ingress(thread,owed.route);
  d.routes.markIngress(marker,{about:true,...(owed.unsaid?.of && {again:owed.unsaid.of})});
  save({token:tokenOf(marker),givenAt:now,tries:(owed.tries ?? 0)+1});
  await d.sdk.threads.send({threadId:thread,mode:"queue-if-active",input:[{type:"text",text:owed.unsaid ? `[Мост Telegram] Сообщение владельца №${owed.route.messageId}. ${unsaidNote({...owed.unsaid,sent:[...owed.unsaid.sent,...ownSends(d.store,thread,{chat:owed.route.chatId,topic:owed.route.topicId},owed.at)]})}` : owedNote(owed.route.messageId!,owed,heard),mentions:[]},marker]}).catch(()=>undefined);
}
/** Nobody will answer: the owner is told so, once for the turn. */
function nowhere(d:OwedDeps,thread:string,owed:Owed) {
  forgetOwed(d.store,thread);
  if (!d.written(owed.route) && owed.unsaid?.long!==false) d.lost(owed.route);
}
