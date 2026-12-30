import type {BbPluginApi} from "@get-bb/plugin-sdk";

// С142: a subthread may write to its parent before it is done. A turn it begins is answered where the conversation is,
// as a turn begun by BB's own word that a subthread ended. Who the sender is, BB says; the text of the message never counts.

type Threads=Pick<BbPluginApi["sdk"]["threads"],"get">;
type Events=(args:{threadId:string;order:"desc";limit:string;types:string[]})=>Promise<any[]>;
export type AgentRequest={initiator?:string;originPluginId?:string|null;systemMessageKind?:string;senderThreadId?:string|null};

/** The address of the task a subthread was working on when it wrote: its turn, and the request that began that turn. */
export async function childWork(threads:BbPluginApi["sdk"]["threads"],child:string,at:number,signal?:AbortSignal) {
  const {turn,rows}=await childTurn(args=>threads.events.list({...args,signal} as never) as Promise<any[]>,child,at);
  const first=turn && rows.find(e=>e.type==="turn/input/accepted" && e.scope?.turnId===turn)?.data.clientRequestId;
  const request=first && rows.find(e=>e.type==="client/turn/requested" && e.data.requestId===first)?.data;
  return turn && request ? {turn,request} : undefined;
}

export const gone=(error:unknown)=>/\b404\b|not found/i.test(String((error as Error)?.message ?? error));

/** The one thread that wrote this message; undefined — a person, a plugin, BB itself or several threads at once. */
export const writtenBy=(d:AgentRequest)=>d.initiator==="agent" && !d.originPluginId && d.senderThreadId && d.senderThreadId!=="mixed" ? d.senderThreadId : undefined;

/** Whether this message came from a direct subthread of the thread. BB not answering is thrown: asked again, never guessed. */
export async function fromOwnChild(threads:Threads,thread:string,d:AgentRequest,signal?:AbortSignal) {
  const sender=writtenBy(d);
  if (!sender || sender===thread) return false;
  try {
    const got=await threads.get({threadId:sender,signal}) as any;
    return (got?.thread ?? got)?.parentThreadId===thread;
  } catch (error) { if (gone(error)) return false; throw error; }
}

export type Child={id:string;/** Its own turn it wrote this in, or ended with. */turn?:string};
type Reader={threads:BbPluginApi["sdk"]["threads"];signal?:AbortSignal;
  /** Whether that subthread was working for a schedule whose results go to another place. */
  elsewhere?:(child:Child)=>Promise<boolean>};

/**
 * The one answer for the delivery and for the note to the agent: the subthread whose message begins a turn that is
 * answered in this conversation's chat; undefined — the turn stays in BB.
 */
export async function childMessage(r:Reader,thread:string,d:AgentRequest,at:number):Promise<Child|undefined> {
  if (!await fromOwnChild(r.threads,thread,d,r.signal)) return;
  const id=writtenBy(d)!;
  const {turn}=await childTurn(args=>r.threads.events.list({...args,signal:r.signal} as never) as Promise<any[]>,id,at);
  const child={id,...(turn && {turn})};
  return await r.elsewhere?.(child) ? undefined : child;
}

/** The turn a subthread was in when it wrote, with what BB knows of its turns by then, oldest first. */
export async function childTurn(events:Events,child:string,at:number) {
  const rows=(await events({threadId:child,order:"desc",limit:"100",types:["client/turn/requested","turn/input/accepted"]})
    .catch(error=>{ if (gone(error)) return []; throw error; })).filter(e=>e.createdAt===undefined || e.createdAt<=at).sort((a,b)=>a.seq-b.seq);
  const turn=rows.filter(e=>e.type==="turn/input/accepted" && e.scope?.kind==="turn").at(-1)?.scope.turnId as string|undefined;
  return {turn,rows};
}
