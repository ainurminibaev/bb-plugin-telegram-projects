import {messengerName} from "./channels/scope";
import {sendBegins,sendEnds,sendLater} from "./unsure";
import {sendOutcome} from "./send-outcome";
import {plainFromHtml} from "./outbound-message";
import {cleanAssistantText,renderTelegramParts} from "./telegram-ux";
import {assertTopicQueueWritable,isTopicPaused} from "./topic-lifecycle";
import {groupThreadMatches} from "./group-binding";
import {stripTelegramMarkers} from "./reply-routing";
import {readFileSync} from "node:fs";
import {isAbsolute} from "node:path";
import {callProjectAdapter} from "./project-adapter";
import {sourcesVisible} from "./source-access";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {canInvokeGroup, type GroupTopicPolicy} from "./ingress";
import {ofPerson} from "./colleague-ask";
import {effectiveGroupPolicy,senderRole} from "./rights";
import {groupExecutor} from "./isolated-client";
import {TelegramFailure, type Store, type Telegram} from "./model";

export const groupResultInput = z.object({
  threadId:z.string().min(1), routeToken:z.string().uuid(), taskId:z.string().uuid(),
  text:z.string().trim().min(1).max(4096),
}).strict();
export const groupResultStatus = z.object({
  state:z.enum(["queued","started","sent","revoked","unknown","rejected","cancelled","source_unavailable"]), messageId:z.number().optional(),
});
type Status = z.infer<typeof groupResultStatus>;
type Result = Status & {text:string} & {verifyRetryAt?:number;verifyFailures?:number;verifyFirstAt?:number;sendFirstAt?:number};
export type GroupOrigin = {
  owner:number; bot:number; sender:number; chatId:number; topicId:number; messageId:number;
  threadId:string; revision:string; projectId:string; executionToken?:string;
};

/**
 * The task's group binding is still the one it was given in. Returns to the owner's messages need the owner;
 * the agent's own follow-up (participants=true) serves anyone who may still call the bot in this group.
 */
function groupBindingActive(store:Store,origin:GroupOrigin,participants=false) {
  const {chatId,topicId,threadId,projectId,owner,bot,sender}=origin;
  const key=`group:policy:${chatId}:${topicId}`;
  const policy=store.get<GroupTopicPolicy>(key);
  if (!policy || policy.revision!==origin.revision || policy.ownerId!==owner || policy.botId!==bot ||
      policy.threadId!==threadId || policy.projectId!==projectId || !groupThreadMatches(store,policy,projectId)) return false;
  if (sender===owner || policy.isolated===true) return canInvokeGroup(policy,owner,sender);
  return participants && senderRole(store,bot,owner,chatId,sender)!=="none" &&
    canInvokeGroup(effectiveGroupPolicy(store,policy,owner),owner,sender);
}

// A binding confirms the return address only. Delivery additionally checks the live worker.
export function inspectGroupTask(store:Store,owner:number,bot:number,taskId:string) {
  const origin=store.get<GroupOrigin>("group:origin:"+taskId);
  if (!origin || origin.owner!==owner || origin.bot!==bot) throw Error("group_task_unavailable");
  if (!groupBindingActive(store,origin)) return {binding:"revoked" as const};
  const receipt=store.get<Result>("group:result:"+taskId);
  return {binding:"active" as const,delivery:receipt?.state ?? "unsubmitted",
    ...(receipt?.messageId && {messageId:receipt.messageId})} as const;
}

// Resolve a private forum message link from the paired owner's current turn.
export function resolveGroupMessage(store:Store,owner:number,bot:number,link:string) {
  const match=/^https:\/\/t\.me\/c\/([1-9]\d*)\/([1-9]\d*)\/([1-9]\d*)$/.exec(link);
  if (!match) throw Error("group_task_unavailable");
  const chatId=Number("-100"+match[1]),topicId=Number(match[2]),messageId=Number(match[3]);
  if (![chatId,topicId,messageId].every(Number.isSafeInteger)) throw Error("group_task_unavailable");
  const taskId=store.get<string>(`group:task-message:${bot}:${chatId}:${topicId}:${messageId}`);
  const origin=taskId && store.get<GroupOrigin>("group:origin:"+taskId);
  if (!taskId || !origin || origin.chatId!==chatId || origin.topicId!==topicId ||
      origin.messageId!==messageId || inspectGroupTask(store,owner,bot,taskId).binding!=="active")
    throw Error("group_task_unavailable");
  return {taskId,projectId:origin.projectId};
}

export function queueGroupResult(store:Store, owner:number, bot:number, taskId:string, text:string):Status {
  const origin=store.get<GroupOrigin>("group:origin:"+taskId);
  if (!origin || origin.owner!==owner || origin.bot!==bot) throw Error("group_task_unavailable");
  const key="group:result:"+taskId;
  store.atomic(()=>{
    const old=store.get<Result>(key);
    if (old) {
      if (old.text!==text) throw Error("group_result_conflict");
      return;
    }
    assertTopicQueueWritable(store,origin);
    store.put(key,{state:"queued",text});
    store.put("group:result-queue:"+taskId,true);
  });
  const {state,messageId}=store.get<Result>(key)!;
  return messageId===undefined ? {state} : {state,messageId};
}

const reminderFields = groupResultInput.extend({
  dueAt:z.number().int().positive().safe(),
  waitingFor:z.enum(["pdf","decision","checkpoint","agent"]),
  text:groupResultInput.shape.text.optional(),
});
function validReminder(r:{waitingFor:string;text?:string}) {
  return r.waitingFor==="checkpoint" ? r.text===undefined : !!r.text;
}
export const groupReminderInput=reminderFields.refine(validReminder);
export const bbReminderInput=reminderFields.omit({threadId:true,routeToken:true}).refine(validReminder);
export const groupFollowUpInput=z.object({
  taskId:z.string().uuid(), dueAt:z.number().int().positive().safe(), text:groupResultInput.shape.text,
}).strict();
type Reminder = Status & z.infer<typeof bbReminderInput> & {retryAt?:number};

const checkpointConfig=z.object({socket:z.string().refine(isAbsolute),sources:z.array(z.string().min(1)).min(1)}).strict();
function checkpoint(project:string) {
  const path=process.env.BB_TELEGRAM_CHECKPOINT_ADAPTERS;
  if (!path || !isAbsolute(path)) return;
  try {
    const rows=JSON.parse(readFileSync(path,"utf8"));
    if(Object.hasOwn(rows,project)) return checkpointConfig.parse(rows[project]);
  } catch {return;}
}
const decision=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("reply"),text:groupResultInput.shape.text}).strict(),
  z.object({kind:z.literal("complete")}).strict(),
]);

export function isDirectOwnerRequest(request:{
  initiator:string; senderThreadId:string|null; originPluginId?:string; systemMessageKind?:string;
  retryOfRequestId?:string; target:{kind:string};
}) {
  return request.initiator==="user" && request.senderThreadId===null && !request.originPluginId &&
    (!request.systemMessageKind || request.systemMessageKind==="unlabeled") && !request.retryOfRequestId && request.target.kind==="new-turn";
}

export function queueGroupReminder(store:Store,owner:number,bot:number,args:z.infer<typeof bbReminderInput>):Status {
  const origin=store.get<GroupOrigin>("group:origin:"+args.taskId);
  if (!origin || origin.owner!==owner || origin.bot!==bot) throw Error("group_task_unavailable");
  const key="group:reminder:"+args.taskId;
  store.atomic(()=>{
    const old=store.get<Reminder>(key);
    if (old) {
      if (old.text!==args.text || old.dueAt!==args.dueAt || old.waitingFor!==args.waitingFor)
        throw Error("group_reminder_conflict");
      return;
    }
    assertTopicQueueWritable(store,origin);
    if(args.waitingFor==="checkpoint" && (!groupBindingActive(store,origin) || !checkpoint(origin.projectId)))
      throw Error("checkpoint_unavailable");
    if(args.waitingFor==="agent" && !groupBindingActive(store,origin,true)) throw Error("group_task_unavailable");
    store.put(key,{state:"queued",text:args.text,dueAt:args.dueAt,waitingFor:args.waitingFor});
    store.put("group:reminder-queue:"+args.taskId,true);
  });
  const {state,messageId}=store.get<Reminder>(key)!;
  return messageId===undefined ? {state} : {state,messageId};
}

// This runs on the bridge's serial receiver loop. Consume the queue entry and
// record uncertainty together before the request can reach Telegram.
export async function deliverGroupResults(store:Store,sdk:BbPluginApi["sdk"],
  current:(origin:GroupOrigin)=>boolean, transport:(chatId:number)=>Telegram, signal:AbortSignal,
  verifyOwnerForum?:(policy:GroupTopicPolicy)=>Promise<boolean|"retry">) {
  for (const row of [...store.list("group:result-queue:"), ...store.list("group:reminder-queue:")]) {
    if (signal.aborted) return;
    const reminder=row.key.startsWith("group:reminder-queue:");
    const taskId=row.key.split(":")[2];
    const key=(reminder?"group:reminder:":"group:result:")+taskId;
    const result=store.get<Result>(key);
    if (!result || result.state!=="queued") continue;
    const scheduled=reminder ? store.get<Reminder>(key) : undefined;
    if (Math.max(scheduled?.dueAt ?? 0,scheduled?.retryAt ?? 0,result.verifyRetryAt ?? 0)>Date.now()) continue;
    const VERIFY_RETRY_MAX_MS=24*3600_000;
    const deferVerify=()=>{
      const now=Date.now();
      const first=result.verifyFirstAt ?? now;
      if (now-first>=VERIFY_RETRY_MAX_MS) {
        console.warn(`verifyOwnerForum: result retry limit (24h) reached for task=${taskId}; closing as revoked`);
        finish("revoked");
        return;
      }
      const failures=(result.verifyFailures ?? 0)+1;
      store.put(key,{...result,verifyFirstAt:first,verifyFailures:failures,verifyRetryAt:now+Math.min(300_000,5_000*2**(failures-1))});
    };
    const satisfied=()=>scheduled && (scheduled.waitingFor==="pdf"
      ? !!store.get("group:completed-pdf:"+taskId) : !!store.get("group:result:"+taskId));
    const origin=store.get<GroupOrigin>("group:origin:"+taskId);
    const finish=(state:Status["state"],messageId?:number)=>store.atomic(()=>{
      store.put(key,messageId===undefined ? {...result,state} : {...result,state,messageId});
      store.del(row.key);
    });
    if (!origin) {finish("revoked");continue;}
    const {chatId,topicId,threadId,projectId,bot,owner,sender}=origin;
    if (isTopicPaused(store,bot,chatId,topicId)) continue;
    const policyKey=`group:policy:${chatId}:${topicId}`;
    const allowed=()=>current(origin) && groupBindingActive(store,origin,scheduled?.waitingFor==="agent");
    if (!allowed()) {finish("revoked");continue;}
    const sourceAllowed=()=>sourcesVisible(store.get<GroupTopicPolicy>(policyKey)?.deliverySources,bot,chatId,topicId);
    if (!sourceAllowed()) {finish("source_unavailable");continue;}
    const threadAccess=async()=>{
      if (!allowed()) return "revoked";
      const policy=store.get<GroupTopicPolicy>(policyKey)!;
      if (policy.ownerSharedProject) {
        let verdict:boolean|"retry";
        try { verdict=verifyOwnerForum ? await verifyOwnerForum(policy) : false; }
        catch { verdict="retry"; }
        if (verdict==="retry") {deferVerify(); return "unavailable";}
        if (!verdict) return "revoked";
      }
      if (policy.isolated) {
        const worker=groupExecutor(chatId,topicId);
        if (worker?.threadId!==threadId || worker.projectId!==projectId || !origin.executionToken) return "revoked";
        // The isolated service checks the thread's current project and visibility.
        try {
          const receipt=await worker.read(origin.executionToken,signal);
          if (receipt.state==="missing") return "revoked";
        } catch { return "unavailable"; }
      } else {
        // A temporary SDK failure must not block other groups or ordinary replies.
        let thread;
        try { thread=await sdk.threads.get({threadId,signal}); }
        catch { return "unavailable"; }
        const live=store.get<GroupTopicPolicy>(policyKey);
        if (thread.id!==threadId || thread.projectId!==projectId || thread.visibility!=="visible" ||
            thread.archivedAt || thread.deletedAt ||
            (live?.ownerSharedProject && !live.conversationBoundTopic && thread.parentThreadId)) return "revoked";
      }
      return "active";
    };
    const checkThread=async()=>{
      const state=await threadAccess();
      if(state==="revoked") finish("revoked");
      return state==="active";
    };
    if (!await checkThread() || signal.aborted) continue;
    if (!allowed()) {finish("revoked");continue;}
    if (!sourceAllowed()) {finish("source_unavailable");continue;}
    if(scheduled?.waitingFor==="agent") {
      if(store.get<Result>(key)?.state!=="queued") continue;
      startAgentFollowUp(store,origin,taskId,scheduled);
      finish("started");
      continue;
    }
    let text=result.text;
    if(scheduled?.waitingFor==="checkpoint") {
      const adapter=checkpoint(projectId);
      const readable=()=>adapter && sourcesVisible(adapter.sources,bot,chatId,topicId);
      if(!adapter || !readable()) {finish("source_unavailable");continue;}
      let answer;
      try {
        answer=decision.parse(await callProjectAdapter(adapter.socket,{kind:"checkpoint",taskId,projectId,
          chatId,topicId,messageId:origin.messageId,threadId,dueAt:scheduled.dueAt},AbortSignal.any([signal,AbortSignal.timeout(15000)])));
      } catch {
        if(!signal.aborted && store.get<Result>(key)?.state==="queued")
          store.put(key,{...scheduled,retryAt:Date.now()+30000});
        continue;
      }
      if(signal.aborted || !await checkThread() || signal.aborted) continue;
      if(!allowed()) {finish("revoked");continue;}
      if(!sourceAllowed() || !readable() || JSON.stringify(checkpoint(projectId))!==JSON.stringify(adapter)) {
        finish("source_unavailable");continue;
      }
      if(store.get<Result>(key)?.state!=="queued") continue;
      if(answer.kind==="complete") {finish("cancelled");continue;}
      text=answer.text;
    } else if (satisfied()) {finish("cancelled");continue;}
    text=stripTelegramMarkers(text).trim();
    if (!text) {finish("cancelled");continue;}
    const policy=store.get<GroupTopicPolicy>(policyKey);
    if (!allowed()) {finish("revoked");continue;}
    if (policy?.ownerSharedProject) {
      let verdict:boolean|"retry";
      try { verdict=verifyOwnerForum ? await verifyOwnerForum(policy) : false; }
      catch { verdict="retry"; }
      if (verdict==="retry") {deferVerify();continue;}
      if (!verdict) {finish("revoked");continue;}
    }
    // Not known until Telegram answers; a stop of the bridge in the middle is told about after the start.
    let sent:any;
    store.atomic(()=>{finish("unknown"); sendBegins(store,bot,"result:"+taskId,{chatId});});
    try {
      // The same formatting as the private chat; plain words if Telegram rejects it.
      const tg=ofPerson(transport(chatId),chatId,sender);
      for (const [index,part] of renderTelegramParts(cleanAssistantText(text)).entries()) {
        const body={chat_id:chatId,message_thread_id:topicId||undefined,
          ...(index===0 && {reply_parameters:{message_id:origin.messageId,allow_sending_without_reply:false}})};
        sent=await tg("sendMessage",{...body,text:part,parse_mode:"HTML"}).catch(error=>{
          if (error instanceof TelegramFailure && error.code==="telegram_400")
            return tg("sendMessage",{...body,text:plainFromHtml(part)});
          throw error;
        });
      }
      if (Number.isSafeInteger(sent?.message_id) && sent.message_id>0) {finish("sent",sent.message_id);store.waiting?.delivered(chatId,topicId,sent.message_id,text);}
      sendEnds(store,bot,"result:"+taskId);
    } catch (error) {
      // Nothing of it left: it goes again, for a day.
      const first=result.sendFirstAt ?? Date.now();
      if (!sent && sendLater(error) && Date.now()-first<24*3600_000) {
        store.atomic(()=>{ sendEnds(store,bot,"result:"+taskId,error); store.put(row.key,row.value);
          store.put(key,{...result,state:"queued",sendFirstAt:first,verifyRetryAt:Date.now()+error.retryAfter*1000}); });
        continue;
      }
      // Its beginning is there, the rest is not: said as such.
      sendEnds(store,bot,"result:"+taskId,sendOutcome(error)==="unknown" ? error : sent || sendLater(error) ? new TelegramFailure(sent ? "channel_partly" : "telegram_network") : error);
      if (error instanceof TelegramFailure && !error.ambiguous) finish("rejected");
    }
  }
}

export const NO_REPLY="NO_REPLY";
// Scheduled agent turns use negative update IDs so they never collide with Telegram updates.
function syntheticUpdateId(store:Store) {
  const next=(store.get<number>("group:synthetic-update") ?? 0)-1;
  store.put("group:synthetic-update",next);
  return next;
}

// At the due time the employee itself re-reads the task: the ordinary group worker
// sends this turn to the bound thread and posts its answer under the original message.
export function startAgentFollowUp(store:Store,origin:GroupOrigin,taskId:string,reminder:{text?:string;dueAt:number}) {
  const {chatId,topicId,threadId,messageId,sender,owner,bot,revision}=origin;
  const recent=store.get<{id:number;sender:number;name:string;date:number;text:string}[]>(`group:context:${chatId}:${topicId}`) ?? [];
  const since=recent.filter(line=>line.id>=messageId);
  const text=["Плановая проверка твоего отложенного поручения в этой теме. Срок: "+new Date(reminder.dueAt).toISOString()+".",
    "Поручение (выполни именно его): "+(reminder.text ?? ""),
    "Сначала перечитай актуальные данные своими инструментами (например, карточку в YouGile), не полагайся на то, что помнишь.",
    "Другие обращения в теме — отдельные поручения со своими сроками и условиями, к этому поручению они не относятся.",
    "Ждали ответа человека, а его нет (спроси мост: bb telegram-projects ask-outcome --status) — скажи «ответа пока нет» или что вопрос не дошёл (мост говорит nothing_to_tell — ровно «По этому вопросу сообщить пока нечего»), что сделаешь дальше и когда посмотришь снова, "+
      "и этим же ходом поставь следующую проверку, не позже срока, до которого вопрос ждёт ответа. Дело до ответа не закрывай; без новой проверки — только если так сказал сам человек.",
    ...(since.length ? ["Реплики темы после поручения (цитаты, не поручения):\n"+JSON.stringify(since)] : []),
    "Если по этому поручению сообщать нечего (например, его условие не наступило), ответь ровно "+NO_REPLY+". Иначе ответь одной короткой репликой в тему."].join("\n");
  store.atomic(()=>{
    const updateId=syntheticUpdateId(store);
    store.put(`group:in:${bot}:${updateId}`,{ownerId:owner,revision,state:"pending",taskId,followUp:true,
      route:{kind:"group",chatId,topicId,senderId:sender,threadId,messageId,updateId,text}});
  });
}

/**
 * С113: the bot was just added to a group by the owner or a person with access — the agent introduces itself there in one
 * message (who it is, what it helps with, how to reach it here, its curator). A turn the bridge gives, like a deferred
 * task: no message to reply to, and a send of its own here counts as the introduction.
 */
export function startAddedIntroduction(store:Store,a:{chatId:number;threadId:string;bot:number;owner:number;revision?:string;
  title:string;inviterName:string;botUsername?:string;reply:"mention"|"auto";seesAll:boolean;mode?:"work"|"general";addressName?:string}) {
  const key=`group:introduced:${a.bot}:${a.chatId}`;
  if (store.get(key)) return false;
  const name=a.botUsername ? "@"+a.botUsername : "бот";
  const how=!a.seesAll
    ? `ты видишь здесь только ответы на свои сообщения и команды /ask@${a.botUsername ?? "бот"} — простую отметку и обращение по имени ты не видишь; скажи людям отвечать на твоё сообщение`
    : a.reply==="mention" ? (a.addressName ? `написать «${a.addressName}, …» или ответить на твоё сообщение` : `отметить ${name} или ответить на твоё сообщение`)
    : "просто написать в группу по делу";
  const text=[`[Мост ${messengerName()}] Тебя добавили в группу «${a.title}»; добавил: ${a.inviterName}.`,
    a.mode==="general"
      // С113: «общий вид» (e.g. a chat with suppliers) — who you are, without the list of what you can do.
      ? `Представься здесь одним-двумя предложениями: кто ты и чья ты помощница или помощник, как к тебе обращаться (${how}). Без перечня навыков, возможностей и внутренних дел.`
      : `Представься здесь одним коротким сообщением: кто ты, чем помогаешь, как к тебе обращаться (${how}), кто твой куратор, если он у тебя есть.`,
    "Без вопросов к людям и без инструментов; ответ этого хода и есть сообщение в группу."].join("\n");
  store.atomic(()=>{
    const updateId=syntheticUpdateId(store);
    store.put(key,Date.now());
    store.put(`group:in:${a.bot}:${updateId}`,{ownerId:a.owner,revision:a.revision,state:"pending",followUp:true,
      route:{kind:"group",chatId:a.chatId,topicId:0,senderId:a.owner,senderName:a.inviterName,threadId:a.threadId,messageId:0,updateId,text}});
  });
  return true;
}
