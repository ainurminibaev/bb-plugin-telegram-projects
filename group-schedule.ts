import {sendOutcome} from "./send-outcome";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {TelegramFailure,type Store,type Telegram} from "./model";
import type {GroupTopicPolicy} from "./ingress";
import {NO_REPLY} from "./group-result";
import {finalOf,follow,type Said} from "./turn-entry";
import {ofTurn} from "./colleague-ask";
import {childMessage,gone,type Child} from "./own-child";
import {localArtifacts} from "./telegram-ux";
import {sameWords,sentHere} from "./own-send";
import {turnFilesMayGo,withTurnFiles} from "./turn-files";
import {answerOf,ReplyRoutes,stripTelegramMarkers,splitBusyAnswers} from "./reply-routing";
import {sendFormattedText,TextPartFailure} from "./outbound-message";
import {failureWords,noteAbout,RETRY_LIMIT_MS,temporary,type ScheduleDelivery} from "./schedule-delivery";

// A schedule set in a group or a person's chat runs as an ordinary turn of that conversation's thread; a subthread's
// outcome wakes it the same way, and so does a message its own subthread writes before it is done (С142). The result goes
// back to the same topic or private chat. NO_REPLY stays silent. A turn another thread began is answered to that thread.

type Run={turnId?:string;/** It began the turn, nothing before it. */began?:true;said?:Said;/** Before 0.9.120: its last words. */text?:string;automation?:string;/** С142: its own subthread wrote it. */told?:true;/** When the turn took it. */at?:number;/** The subthreads it tells of. */about?:Child[]};
type Cursor={seq:number;runs:Record<string,Run>};
const cursorKey=(threadId:string)=>"group:schedule-cursor:"+threadId;
const sentKey=(threadId:string,turnId:string)=>`group:schedule-sent:${threadId}:${turnId}`;
/** A result being sent, or refused and waiting for the next pass: how many of its parts are already posted. */
const partKey=(threadId:string,turnId:string)=>`group:schedule-part:${threadId}:${turnId}`;

/** A message of this thread's own subthread, by the request that brought it: a repeat of a broken turn is found by it. */
const childKey=(threadId:string,request:string)=>`group:child-asked:${threadId}:${request}`;
/** Whether this request brought a subthread's message that is answered in the chat: for the note to a repeated turn. */
export const childAsked=(store:Store,threadId:string,request:string)=>!!store.get(childKey(threadId,request));
/** What the last turn begun by a subthread's message said here: the same words are not said again when that subthread ends. */
const childSaidKey=(threadId:string)=>"group:child-said:"+threadId;
type ChildSaid={about?:Child[];words:string;at:number};
const childrenIn=(subject:any):Child[]=>(subject?.outcomes ?? (subject?.threadId ? [subject] : []))
  .flatMap((one:any)=>one?.threadId ? [{id:one.threadId,...(one.turnId && {turn:one.turnId})}] : []);
const CHILD_KEEP_MS=7*24*60*60_000, CHILD_SAID_MS=60*60_000;

export async function deliverScheduledResults(store:Store,sdk:Pick<BbPluginApi["sdk"],"threads">,
  transport:(chatId:number)=>Telegram,signal:AbortSignal,allowed:()=>boolean,only?:ReadonlySet<string>,delivery?:ScheduleDelivery) {
  const policies=store.list<GroupTopicPolicy>("group:policy:").map(r=>r.value).filter(p=>p.threadId);
  // С147: a schedule with a recorded place may run in a subthread or in the owner's chat: read too, nothing of its own chat.
  const bound:{threadId:string;policy?:GroupTopicPolicy}[]=[...new Map(policies.map(p=>[p.threadId!,{threadId:p.threadId!,policy:p}])).values()];
  const known=new Set(bound.map(b=>b.threadId));
  for (const threadId of delivery?.threads() ?? []) if (!known.has(threadId)) bound.push({threadId});
  let failure:unknown; const now=()=>delivery?.now() ?? Date.now();
  // One thread that cannot be read or answered does not hold the others; its error is still reported.
  for (const row of bound) try {
    let state=await one(row);
    // Outside the conversations the reader comes only for a run: it reads on to the present at once.
    for (let page=1;state==="more" && page<20;page++) state=await one(row);
    if (state==="stop") break;
    if (!row.policy && state!=="more") delivery?.caughtUp(row.threadId);
  }
  catch (error) { if (signal.aborted) throw error; failure ??= error; }
  if (failure!==undefined) throw failure;

  async function one({threadId,policy}:{threadId:string;policy?:GroupTopicPolicy}):Promise<"stop"|"more"|void> {
    if (!allowed()) return "stop";
    // С72: with the change feed only threads that changed are read; a safety pass reads them all.
    if (only && !only.has(threadId) && store.get(cursorKey(threadId)) && (policy || !delivery?.behind(threadId))) return;
    let cursor=store.get<Cursor>(cursorKey(threadId));
    // A thread deleted in BB while its topic stays bound: skip it, never stop the pass for the other threads.
    if (!cursor) {
      // Start at the present: earlier runs are not replayed.
      let latest;
      try { latest=await sdk.threads.events.list({threadId,order:"desc",limit:policy ? "1" : "100",signal}); }
      catch (error) { if (gone(error)) return; throw error; }
      if (!policy && delivery) {
        // Nothing but runs with a recorded place is delivered from here: reading a little back repeats nothing.
        const from=delivery.readFrom(threadId), before=latest.find(e=>e.createdAt<from);
        store.put(cursorKey(threadId),{seq:before?.seq ?? Math.max(0,(latest.at(-1)?.seq ?? 1)-1),runs:{}});
        delivery.skipped(threadId);
        return "more";
      }
      store.put(cursorKey(threadId),{seq:latest[0]?.seq ?? 0,runs:{}});
      return;
    }
    const skipTo=policy ? undefined : delivery?.skipTo(threadId);
    if (skipTo!==undefined) {
      const latest=await sdk.threads.events.list({threadId,order:"desc",limit:"100",signal}).catch(error=>{ if (gone(error)) return []; throw error; });
      const seq=latest.find(e=>e.createdAt<skipTo)?.seq ?? (latest.at(-1)?.seq ?? 1)-1;
      if (seq>cursor.seq) { cursor={seq,runs:cursor.runs}; store.put(cursorKey(threadId),cursor); }
      delivery!.skipped(threadId);
    }
    let events;
    try {
      events=await sdk.threads.events.list({threadId,afterSeq:String(cursor.seq),limit:"100",signal,
        types:["client/turn/requested","turn/input/accepted","item/started","item/completed","turn/completed"]});
    } catch (error) { if (gone(error)) return; throw error; }
    const runs={...cursor.runs};
    const byTurn=(turnId:string)=>Object.entries(runs).find(([,r])=>r.turnId===turnId);
    for (const e of events) {
      // Turns no Telegram message started: a schedule's run, or BB waking the thread with its subthread's outcome.
      const d=e.data as {originPluginId?:string;initiator?:string;systemMessageKind?:string;requestId:string;senderThreadId?:string|null;retryOfRequestId?:string};
      if (policy && e.type==="client/turn/requested") {
        const child=await fromChild(threadId,policy,d,e.createdAt);
        if (child) runs[d.requestId]={told:true,about:[child]};
      }
      if (e.type==="client/turn/requested" && (d.originPluginId==="automations" ||
          (d.initiator==="system" && d.systemMessageKind?.startsWith("child-")) || (delivery && noteAbout(d)) || (delivery && (d as {retryOfRequestId?:string}).retryOfRequestId))) {
        const automation=await delivery?.requested(threadId,d);
        // A retry of anything but a schedule's run is delivered by its own task.
        if (automation || !(d as {retryOfRequestId?:string}).retryOfRequestId && !noteAbout(d)) runs[d.requestId]={...(automation && {automation}),...(d.initiator==="system" && {about:childrenIn((d as {systemMessageSubject?:unknown}).systemMessageSubject)})};
      }
      if (e.scope.kind==="turn") {
        const turnId=e.scope.turnId;
        if (e.type==="turn/input/accepted" && runs[e.data.clientRequestId]) {
          const run=runs[e.data.clientRequestId];
          const [before]=await sdk.threads.events.list({threadId,order:"desc",limit:"1",beforeSeq:String(e.seq),types:["turn/input/accepted"],signal});
          if (!(before?.scope.kind==="turn" && before.scope.turnId===turnId)) run.began=true;
          // It joined a turn that something else began: that turn's own rule says where its answer goes.
          if (run.told && !run.began) delete runs[e.data.clientRequestId];
          else if (delivery && run.automation && (delivery.addressed(run.automation) || delivery.asksAbout(threadId,e.data.clientRequestId))) {
            if (await delivery.took(threadId,e,turnId,run.automation)) run.turnId=turnId;
            else delete runs[e.data.clientRequestId];
          } else {
            run.turnId=turnId; run.at=e.createdAt;
            if (run.automation && policy) delivery?.accepted(threadId,turnId,run.automation,e.createdAt);
          }
        }
        const run=byTurn(turnId);
        // Promised answers in blocks go by their labels; the text outside them is the run's own result, a word between steps is not.
        if (run && e.type!=="turn/completed") {
          const item=e.type==="item/completed" && e.data.item.type==="agentMessage" && !e.data.item.parentToolCallId ? e.data.item : undefined;
          const rest=item && splitBusyAnswers(item.text).rest;
          follow(run[1].said??={...(run[1].text!==undefined && {text:run[1].text,seq:cursor.seq})},e as never,
            rest!==undefined && (rest===item!.text || stripTelegramMarkers(rest).trim()) ? rest : undefined);
        }
        // `sentHere`: the run has written to that place by command, and the word at the end keeps the rest to itself.
        const ending=(sentHere:boolean)=>run && e.type==="turn/completed" ? run[1].said ? finalOf(run[1].said,sentHere)?.text ?? (run[1].said.text?.trim() ? NO_REPLY : "") : answerOf(run[1].text ?? "",sentHere) : "";
        if (run && e.type==="turn/completed") {
          for (const [id,r] of Object.entries(runs)) if (r.turnId===turnId) delete runs[id];
          const automation=run[1].automation;
          // A result already on its way stays this turn's own: whoever writes here, or names a place, before the next attempt.
          const trying=store.get<{parts:number;ids:number[];at:number}>(partKey(threadId,turnId));
          if (delivery && automation && !trying && (delivery.addressed(automation) || delivery.answers(threadId,turnId))) {
            await delivery.finished(threadId,turnId,automation,e.data.status,ending(false),e.createdAt,ending(true));
            cursor={seq:e.seq,runs};
            store.put(cursorKey(threadId),cursor);
            continue;
          }
          if (!policy) continue;
          const here={chat:policy.chatId,topic:policy.privateChat ? 0 : policy.topicId};
          const text=stripTelegramMarkers(ending(!trying && sentHere(store,threadId,here,run[1].at,e.createdAt).length>0)).trim();
          // A notice that joined a turn of a Telegram task (a subthread finished while the task ran): that task's own
          // delivery sends the answer; sending it here too gave the topic two identical messages. A turn the
          // run itself began is the run's: a person's message that joined it is answered in a block of its own.
          const telegramTask=!trying && !run[1].began && (new ReplyRoutes(store).destination(threadId,turnId)?.kind==="telegram" ||
            store.list<{state?:string;broken?:unknown;route?:{threadId?:string}}>("group:in:").some(({value:j})=>
              j.route?.threadId===threadId && !j.broken && (j.state==="submitted" || j.state==="ready" || j.state==="sending")));
          if (!telegramTask) store.waiting?.completed(threadId,turnId,e.data.status==="completed" && (!text || text===NO_REPLY));
          const place={chat:policy.chatId,topic:policy.privateChat ? 0 : policy.topicId};
          if (automation && (telegramTask || !text || text===NO_REPLY || e.data.status!=="completed"))
            delivery?.own(threadId,turnId,place,{state:e.data.status!=="completed" ? "failed" : telegramTask ? "with_answer" : "silent",text});
          // The very words the agent has sent here by command in this turn are not said again; a file or other words do not stand for them.
          const again=!trying && !automation && (alreadySaid(threadId,run[1],text) || !!run[1].told && !!sameWords(text) && !localArtifacts(text,{relative:true}).length &&
            sentHere(store,threadId,here,run[1].at).includes(sameWords(text)));
          const own=!telegramTask && e.data.status==="completed" && text && text!==NO_REPLY && !again && !store.get(sentKey(threadId,turnId));
          // С147: the run wrote here itself — its last message is not a second one. While Telegram answers it, look again later.
          const wrote=own && automation ? delivery?.servedOwn(threadId,turnId,place,text) : false;
          if (wrote==="busy") return;
          const settle=(state:"unknown"|"failed",reason?:string,messageIds?:number[])=>{
            store.del(partKey(threadId,turnId)); turnFilesMayGo(store,threadId,turnId);
            delivery?.undelivered(threadId,turnId,place,{state,text,reason,messageIds});
          };
          // The bridge stopped while Telegram was answering: not repeated, and the one who asked is told.
          if (trying && store.get(sentKey(threadId,turnId))) settle("unknown",undefined,trying.ids);
          if (own && !wrote && allowed()) {
            const shown=delivery ? await withTurnFiles(store,policy,threadId,turnId,text,now(),one=>delivery.filesOf(threadId,one,run[1].at)) : text;
            store.put(partKey(threadId,turnId),trying ?? {parts:0,ids:[],at:now()});
            store.put(sentKey(threadId,turnId),Date.now());
            const tg=ofTurn(transport(policy.chatId),policy.chatId,threadId,turnId);
            let ids:number[]|undefined;
            try {
              ids=await sendFormattedText(tg,{chatId:policy.chatId,topicId:policy.privateChat ? 0 : policy.topicId,markdown:shown,posted:trying});
            } catch (error) {
              const cause=(error as {cause?:unknown}).cause ?? error, failure=cause instanceof TelegramFailure ? cause : undefined;
              const went=error instanceof TextPartFailure ? {parts:error.index,ids:error.ids} : {parts:trying?.parts ?? 0,ids:trying?.ids ?? []};
              // Refused for now: the next pass reads this turn again and continues from the part that did not go.
              const later=(!failure || temporary(failure) || failure.migrateTo) && now()-(trying?.at ?? now())<=RETRY_LIMIT_MS;
              if (delivery && sendOutcome(cause)==="unknown") settle("unknown",undefined,went.ids);
              // Refused for good: later results of this conversation must not wait for it.
              else if (delivery && !later) settle("failed",failureWords(cause),went.ids);
              else {
                store.put(partKey(threadId,turnId),{...went,at:trying?.at ?? now()});
                store.del(sentKey(threadId,turnId));
                if (automation) delivery?.own(threadId,turnId,place,{state:"waiting",reason:"отправка не удалась, повторяю",text});
                throw error;
              }
            }
            if (ids) {
              store.del(partKey(threadId,turnId)); turnFilesMayGo(store,threadId,turnId);
              if (run[1].told) store.put(childSaidKey(threadId),{about:run[1].about,words:sameWords(text),at:now()} satisfies ChildSaid);
              if (automation) delivery?.own(threadId,turnId,place,{state:"delivered",messageIds:ids,text});
              store.waiting?.delivered(policy.chatId,policy.topicId,ids.at(-1),text);
            }
          }
        }
      }
      cursor={seq:e.seq,runs};
      store.put(cursorKey(threadId),cursor);
    }
    if (!policy && events.length>=100) return "more";
  }

  /** The subthread of this conversation whose message this request is, or whose broken turn it repeats. */
  async function fromChild(threadId:string,policy:GroupTopicPolicy,d:Parameters<typeof childMessage>[2] & {requestId:string;retryOfRequestId?:string},at:number) {
    const here={chat:policy.chatId,topic:policy.privateChat ? 0 : policy.topicId};
    const child=d.retryOfRequestId ? store.get<{child:Child}>(childKey(threadId,d.retryOfRequestId))?.child
      : await childMessage({threads:sdk.threads,signal,elsewhere:async one=>await delivery?.elsewhere(threadId,one,here) ?? false},threadId,d,at);
    if (!child) return;
    for (const {key,value} of store.list<{at:number}>(childKey(threadId,""))) if (now()-value.at>CHILD_KEEP_MS) store.del(key);
    store.put(childKey(threadId,d.requestId),{child,at:now()});
    return child;
  }
  /** The subthread's message was answered here in these very words while it was still in the turn it now ended. */
  function alreadySaid(threadId:string,run:Run,text:string) {
    const last=store.get<ChildSaid>(childSaidKey(threadId)), words=sameWords(text);   // a mark alone leaves no words: nothing to compare
    return !!last && !!words && last.words===words && now()-last.at<CHILD_SAID_MS &&
      !!run.about?.some(one=>last.about?.some(said=>said.id===one.id && (!said.turn || !one.turn || said.turn===one.turn)));
  }
}
