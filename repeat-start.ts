/**
 * The request that began the turn this one was taken into, as BB's history tells. BB repeats the last request asked of the
 * thread, also one that only joined: a message in a schedule's run leaves it that schedule's run, a run or a notice in a
 * person's turn leaves it theirs.
 */
export async function startOfRequest(events:(args:any)=>Promise<any[]>,threadId:string,request:string):Promise<string> {
  const inputs=await events({threadId,order:"desc",limit:"100",types:["turn/input/accepted"]});
  const taken=inputs.find(e=>e.data.clientRequestId===request && e.scope.kind==="turn");
  if (!taken) return request;
  const starts=await events({threadId,order:"desc",limit:"20",beforeSeq:String(taken.seq),types:["turn/started"]});
  const start=starts.find(e=>e.scope.turnId===taken.scope.turnId);
  if (!start) return request;
  const [first]=await events({threadId,order:"asc",limit:"1",afterSeq:String(start.seq),types:["turn/input/accepted"]});
  return first?.scope.turnId===taken.scope.turnId ? first.data.clientRequestId : request;
}
