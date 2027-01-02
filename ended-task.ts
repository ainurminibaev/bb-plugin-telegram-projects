import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {childEnds,type ChildNotice} from "./reply-routing";
import {gone} from "./own-child";
import {noticeGoes} from "./promise-labels";

// BB tells a thread that its own subthread ended, and does not say which of its turns. Whose task that was is found from the
// record of both threads and never guessed: what is not plain there has no address, and the turn is answered as before.

type Threads=BbPluginApi["sdk"]["threads"];
type Row={type:string;seq:number;createdAt?:number;scope?:{kind:string;turnId?:string};data:any};
const PAGE=100, PAGES=10;

/** The thread's events up to `at`, oldest first, as far back as `enough` asks; undefined — the record goes back further than is read. */
async function back(threads:Threads,threadId:string,types:string[],at:number,enough:(rows:Row[])=>boolean,signal?:AbortSignal):Promise<Row[]|undefined> {
  let rows:Row[]=[], beforeSeq:string|undefined;
  for (let page=0;page<PAGES;page++) {
    const got=await threads.events.list({threadId,order:"desc",limit:String(PAGE),types,...(beforeSeq && {beforeSeq}),signal} as never) as unknown as Row[];
    rows=[...got.filter(e=>e.createdAt===undefined || e.createdAt<=at),...rows].sort((a,b)=>a.seq-b.seq);
    if (got.length<PAGE || enough(rows)) return rows;
    beforeSeq=String(Math.min(...got.map(e=>e.seq)));
  }
  return undefined;
}
const ROWS=["client/turn/requested","turn/input/accepted","turn/completed"];
const turnOf=(e:Row)=>e.scope?.kind==="turn" ? e.scope.turnId : undefined;
const ofTurn=(e:Row)=>e.type==="turn/input/accepted" || e.type==="turn/completed";

/** The turns of a thread, each with the request that began it; a turn BB began again after a break is the same work. */
function worksIn(rows:Row[]) {
  const asked=new Map(rows.filter(e=>e.type==="client/turn/requested").map(e=>[e.data.requestId as string,e]));
  const root=(id:string)=>{for (let left=20;left>0;left--) {const again=asked.get(id)?.data.retryOfRequestId; if (!again) break; id=again;} return id;};
  const works=new Map<string,{request:string;turn:string;from:number;ended?:number}>(), byTurn=new Map<string,string>();
  for (const e of rows) {
    const turn=turnOf(e); if (!turn) continue;
    if (e.type==="turn/input/accepted" && !byTurn.has(turn)) {
      const request=root(e.data.clientRequestId); byTurn.set(turn,request);
      works.set(request,{request,turn,from:works.get(request)?.from ?? e.createdAt!});   // begun again: not ended any more
    } else if (e.type==="turn/completed") {const work=works.get(byTurn.get(turn) ?? ""); if (work) work.ended=e.createdAt!;}
  }
  return {works:[...works.values()],asked};
}

export type EndedTask={/** The subthread's turn. */turn:string;/** The turn of the parent that gave it this work, and the request that began it. */by:string;byRequest?:Row["data"]};
/**
 * The work of `child` that this word of BB to `parent` is about, and the turn of the parent it was given in. `attention` — the
 * subthread has not ended, it waits. undefined — not one certain work, or it was not given from a turn of this parent.
 */
export async function endedTask(threads:Threads,parent:string,child:string,notice:{requestId:string;at:number;attention?:boolean},signal?:AbortSignal):Promise<EndedTask|undefined> {
  const {at}=notice;
  const own=await back(threads,child,ROWS,at,()=>false,signal).catch(error=>{if (gone(error)) return undefined; throw error;});
  if (!own) return;
  const {works,asked}=worksIn(own), last=notice.attention ? works.filter(w=>w.ended===undefined).at(-1) : works.filter(w=>w.ended!==undefined).at(-1);
  const given=last && asked.get(last.request); if (!last || !given?.createdAt) return;
  const first=own.find(e=>e.type==="client/turn/requested")===given;
  const {initiator,senderThreadId,originPluginId,source}=given.data;
  // The first request of a subthread BB makes itself, without naming who spoke: then the thread says whose it is.
  if (originPluginId || !(initiator==="agent" && senderThreadId===parent)) {
    if (originPluginId || !first || source!=="spawn" || senderThreadId) return;
    const got=await threads.get({threadId:child,signal}) as any, thread=got?.thread ?? got;
    if (thread?.parentThreadId!==parent || thread.originPluginId) return;
  }
  // The one before must have been told of already, or this word may be about it.
  const before=works.filter(w=>w.ended!==undefined && w!==last && w.ended<=last.ended!).at(-1);
  const since=Math.min(given.createdAt,before?.ended ?? given.createdAt);
  const rows=await back(threads,parent,ROWS,at,all=>all.some(e=>ofTurn(e) && e.createdAt!<since),signal); if (!rows) return;
  const told=rows.filter(e=>e.type==="client/turn/requested" && e.data.requestId!==notice.requestId && e.createdAt!>=since &&
    noticeGoes(e.data.systemMessageKind)==="ended" && (childEnds(e.data as ChildNotice) ?? []).some(end=>end.threadId===child));
  if (!notice.attention && told.some(e=>e.createdAt!>=last.ended!)) return;                       // this work has been told of
  if (before && !told.some(e=>e.createdAt!>=before.ended!)) return;
  let by:string|undefined;
  for (const e of rows) {
    if (e.createdAt!>given.createdAt) break;
    if (e.type==="turn/input/accepted") by=turnOf(e); else if (e.type==="turn/completed" && turnOf(e)===by) by=undefined;
  }
  const began=by && worksIn(rows).works.find(w=>rows.some(e=>e.type==="turn/input/accepted" && turnOf(e)===by && e.data.clientRequestId===w.request));
  return by ? {turn:last.turn,by,byRequest:began && rows.find(e=>e.type==="client/turn/requested" && e.data.requestId===began.request)?.data} : undefined;
}
