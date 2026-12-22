import {createHash,randomUUID} from "node:crypto";
import {closeSync,constants,fstatSync,readSync,fsyncSync,openSync,linkSync,readFileSync,unlinkSync,writeFileSync} from "node:fs";
import {dirname,isAbsolute,join} from "node:path";
import {z} from "zod";
import {inspectGroupTask,queueGroupResult,type GroupOrigin} from "./group-result";
import type {Store,Telegram} from "./model";

export const proposalInput=z.object({
  threadId:z.string().min(1),routeToken:z.string().uuid(),taskId:z.string().uuid(),
  revision:z.number().int().positive().safe(),
  items:z.array(z.string().min(1).max(300).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u)).min(1).max(10),
}).strict();
type Proposal=z.infer<typeof proposalInput>;
type Draft={actor:number;bot:number;project:string;directory:string;revision:number;draftHash:string;
  count:number;messageId?:number;selected?:number[]};
const key=(task:string)=>"selection:draft:"+task;

function directory(project:string) {
  const path=JSON.parse(process.env.BB_TELEGRAM_DECISION_OUTBOXES??"{}")[project];
  if(typeof path!=="string" || !isAbsolute(path)) throw Error("decision_executor_unavailable");
  return path;
}
function active(store:Store,owner:number,bot:number,task:string) {
  if(inspectGroupTask(store,owner,bot,task).binding!=="active") throw Error("group_task_unavailable");
  return store.get<GroupOrigin>("group:origin:"+task)!;
}
export async function presentProposal(store:Store,actor:number,bot:number,args:Pick<Proposal,"taskId"|"revision"|"items">,tg:Telegram,showOrigin=false) {
  const origin=active(store,actor,bot,args.taskId);
  const dir=directory(origin.projectId);
  const draftHash=createHash("sha256").update(JSON.stringify(args.items)).digest("hex");
  const row:Draft={actor,bot,project:origin.projectId,directory:dir,revision:args.revision,draftHash,count:args.items.length};
  const old=store.get<Draft>(key(args.taskId));
  if(old && (old.actor!==actor || old.bot!==bot || old.directory!==dir || old.project!==origin.projectId ||
     old.revision>args.revision || (old.selected && old.revision!==args.revision) ||
     (old.revision===args.revision && old.draftHash!==draftHash))) throw Error("proposal_conflict");
  if(old?.revision===row.revision && old.messageId) return {messageId:old.messageId,draftHash};
  store.put(key(args.taskId),row);
  const context=showOrigin && /^-100[1-9]\d*$/.test(String(origin.chatId)) && origin.topicId>0
    ? [`Источник: https://t.me/c/${String(origin.chatId).slice(4)}/${origin.topicId}${origin.messageId>0 ? "/"+origin.messageId : ""}`,
       `Поручение: ${args.taskId} (версия ${args.revision})`] : [];
  const text=["Что выполнить?",...context,...args.items.map((s,i)=>`${i+1}. ${s}`),
    args.items.length===1 ? "Можно ответить «да, сделай» или предложить правку." : "Можно выбрать пункты по номерам или словами, одобрить всё или предложить правку."].join("\n");
  const sent=await tg("sendMessage",{chat_id:actor,text,reply_markup:{force_reply:true}});
  const current=store.get<Draft>(key(args.taskId));
  if(!Number.isSafeInteger(sent.message_id) || sent.message_id<=0 || current?.revision!==row.revision ||
     current.draftHash!==draftHash) throw Error("proposal_superseded");
  if(current.messageId) return {messageId:current.messageId,draftHash};
  store.atomic(()=>{
    store.put(key(args.taskId),{...row,messageId:sent.message_id});
    store.put(`selection:message:${bot}:${actor}:${sent.message_id}`,args.taskId);
  });
  return {messageId:sent.message_id,draftHash};
}

// A private staging file and an exclusive hard link publish complete bytes exactly once.
// The executor keeps the receipt in place and reconciles external writes by item.
function publish(path:string, body:string) {
  const temp=path+"."+randomUUID()+".tmp";
  writeFileSync(temp,body,{flag:"wx",mode:0o640,flush:true});
  try {
    try {linkSync(temp,path);}
    catch(error) {
      if((error as NodeJS.ErrnoException).code!=="EEXIST" || readFileSync(path,"utf8")!==body) throw error;
    }
    const parent=openSync(dirname(path),"r");
    try {fsyncSync(parent);} finally {closeSync(parent);}
  } finally {unlinkSync(temp);}
}
export function selectedItems(text:string,count:number):number[] | undefined {
  const reply=text.trim().toLowerCase().replace(/ё/g,"е").replace(/[.!]+$/,"").trim();
  if (/^(?:да,? )?(?:давай|сделай|делай|выполни|одобряю) все(?: пункты)?$/.test(reply))
    return Array.from({length:count},(_,i)=>i+1);
  if (count===1 && /^(?:да|да,? сделай|сделай|делай|подтверждаю)$/.test(reply)) return [1];
  const words=["первый","второй","третий","четвертый","пятый","шестой","седьмой","восьмой","девятый","десятый"];
  const list=reply.replace(/^(?:\/approve |(?:да,? )?(?:давай|сделай|делай|выполни|одобряю|подтверждаю) )/,"")
    .replace(/^(?:только )?(?:пункты? )?/,"");
  const selected=list.split(/\s*,\s*|\s+и\s+/).map(item=>
    /^(?:[1-9]|10)$/.test(item) ? Number(item) : words.indexOf(item)+1);
  if (selected.some(n=>!n || n>count) || new Set(selected).size!==selected.length) return;
  return selected.sort((a,b)=>a-b);
}
export function acceptOwnerSelection(store:Store,update:any,actor:number|undefined,bot:number|undefined,
  clarify?:(task:string,proposal:number)=>void) {
  const m=update?.message;
  if(!actor || !bot || m?.chat?.type!=="private" || m.chat.id!==actor || m.from?.id!==actor ||
    m.from.is_bot || m.sender_chat || m.forward_origin || m.via_bot || m.is_automatic_forward ||
    m.reply_to_message?.from?.id!==bot || m.reply_to_message?.chat?.id!==actor ||
    typeof m.text!=="string") return false;
  const id=m.reply_to_message.message_id;
  const address=store.get<string|{task:string;proposal:number}>(`selection:message:${bot}:${actor}:${id}`);
  const task=typeof address==="string" ? address : address?.task;
  const proposal=typeof address==="object" ? address.proposal : id;
  if(!task) return /^\/approve(?:\s|$)/.test(m.text);
  const row=store.get<Draft>(key(task));
  if(!row || row.messageId!==proposal || row.bot!==bot || row.actor!==actor) return true;
  const selected=selectedItems(m.text,row.count);
  // Free-form questions, changes and conditional answers belong in the owner's conversation.
  if(!selected && !row.selected && clarify && /^(?:да|ок|хорошо|согласен|согласна|давай|подтверждаю)[.!]*$/iu.test(m.text.trim())) {
    clarify(task,proposal);
    return true;
  }
  if(!selected) return /^\/approve(?:\s|$)/.test(m.text);
  if(row.selected && JSON.stringify(row.selected)!==JSON.stringify(selected)) return true;
  let origin:GroupOrigin;
  try {origin=active(store,actor,bot,task);} catch {return true;}
  if(origin.projectId!==row.project || directory(origin.projectId)!==row.directory) return true;
  const body=JSON.stringify({actor,taskId:task,revision:row.revision,draftHash:row.draftHash,selected});
  store.put(key(task),{...row,selected});
  publish(join(row.directory,task+".json"),body);
  if (resultTarget(row.project) && !store.get("group:result:"+task))
    store.put("selection:await-result:"+task,true);
  return true;
}

export async function handleOwnerSelection(store:Store,update:any,actor:number|undefined,bot:number|undefined,tg:Telegram) {
  let question:{task:string;proposal:number}|undefined;
  const handled=acceptOwnerSelection(store,update,actor,bot,(task,proposal)=>{question={task,proposal};});
  if(question && actor && bot) {
    const seen=`selection:clarified:${bot}:${actor}:${update.update_id}`;
    if(store.get(seen)) return handled;
    const sent=await tg("sendMessage",{chat_id:actor,reply_parameters:{message_id:question.proposal},
      text:"Какие пункты выполнить? Можно ответить номерами или словами.",reply_markup:{force_reply:true}});
    if(!Number.isSafeInteger(sent.message_id) || sent.message_id<=0) throw Error("clarification_unconfirmed");
    store.atomic(()=>{
      store.put(`selection:message:${bot}:${actor}:${sent.message_id}`,question);
      store.put(seen,true);
    });
  }
  return handled;
}

const resultTargets=z.record(z.string(),z.object({
  directory:z.string().refine(isAbsolute),
  host:z.string().min(1).regex(/^[a-z0-9.-]+$/),
}).strict());
function resultTarget(project:string) {
  const raw=process.env.BB_TELEGRAM_DECISION_RESULTS;
  if (!raw) return;
  try {return resultTargets.parse(JSON.parse(raw))[project];}
  catch {return;}
}

function readTaskFile(directory:string,task:string) {
  const fd=openSync(join(directory,task+".json"),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size<1 || stat.size>16384) throw Error("invalid_completion");
    const data=Buffer.alloc(stat.size);
    if (readSync(fd,data,0,data.length,0)!==data.length) throw Error("incomplete_completion");
    return JSON.parse(data.toString("utf8"));
  } finally {closeSync(fd);}
}

const completionSchema=z.object({
  actor:z.number().int(),taskId:z.string().uuid(),revision:z.number().int(),draftHash:z.string(),
  selected:z.array(z.number().int()).max(10),links:z.array(z.string().max(2048)).min(1).max(10),
}).strict();

export function verifiedCompletionLinks(raw:unknown,selected:number[],host:string) {
  const result=completionSchema.parse(raw);
  if (JSON.stringify(result.selected)!==JSON.stringify(selected) || result.links.length!==selected.length ||
      new Set(result.links).size!==result.links.length) throw Error("invalid_completion");
      for (const link of result.links) {
        const url=new URL(link);
        if (url.protocol!=="https:" || url.host!==host || url.username || url.password ||
            url.pathname==="/" || /[\s\\<>]/u.test(link) || url.href!==link) throw Error("invalid_result_link");
      }
      const text=result.links.join("\n");
      if (text.length>4096) throw Error("invalid_result_length");
      return text;
}

// The adapter publishes verified links by atomic rename. The bridge owns destination and delivery state.
export function collectDecisionResults(store:Store,owner:number,bot:number) {
  for (const {key:pending} of store.list("selection:await-result:")) {
    const task=pending.slice("selection:await-result:".length);
    const row=store.get<Draft>(key(task));
    if (!row?.selected || row.actor!==owner || row.bot!==bot) continue;
    const target=resultTarget(row.project);
    if (!target) continue;
    try {
      const origin=active(store,owner,bot,task);
      if (origin.projectId!==row.project || directory(origin.projectId)!==row.directory) continue;
      const result=completionSchema.parse(readTaskFile(target.directory,task));
      if (result.actor!==owner || result.taskId!==task || result.revision!==row.revision ||
          result.draftHash!==row.draftHash || JSON.stringify(result.selected)!==JSON.stringify(row.selected) ||
          result.links.length!==row.selected.length || new Set(result.links).size!==result.links.length) continue;
      const text=verifiedCompletionLinks(result,row.selected,target.host);
      queueGroupResult(store,owner,bot,task,text);
      store.del(pending);
    } catch {
      // An unpublished or unverified completion cannot release a result.
      continue;
    }
  }
}

const autoTarget=z.object({projectId:z.string().min(1),directory:z.string().refine(isAbsolute)}).strict();
function projectionDirectory(chat:number,topic:number,project:string) {
  const raw=process.env.BB_TELEGRAM_AUTO_PROPOSALS;
  if (!raw) return;
  try {
    const target=autoTarget.parse(JSON.parse(raw)[chat+":"+topic]);
    if (target.projectId===project) return target.directory;
  } catch {return;}
}

export function awaitProjectProposal(store:Store,task:string,chat:number,topic:number,project:string) {
  const dir=projectionDirectory(chat,topic,project);
  if (dir) store.put("selection:await-proposal:"+task,dir);
}

const projection=proposalInput.pick({taskId:true,revision:true,items:true}).strict();

export async function presentProjectProposals(store:Store,owner:number,bot:number,tg:Telegram) {
  for (const pending of store.list<string>("selection:await-proposal:")) {
    const task=pending.key.slice("selection:await-proposal:".length);
    const origin=store.get<GroupOrigin>("group:origin:"+task);
    if (!origin || origin.owner!==owner || origin.bot!==bot ||
        projectionDirectory(origin.chatId,origin.topicId,origin.projectId)!==pending.value ||
        inspectGroupTask(store,owner,bot,task).binding!=="active") {
      store.del(pending.key);
      continue;
    }
    let args:z.infer<typeof projection>;
    try {
      args=projection.parse(readTaskFile(pending.value,task));
      if (args.taskId!==task) continue;
      directory(origin.projectId);
    } catch {continue;}
    // Consume the automatic trigger before a possibly ambiguous Telegram send.
    // The owner's normal lookup can recover a proposal whose delivery was interrupted.
    store.del(pending.key);
    await presentProposal(store,owner,bot,args,tg,true);
  }
}
