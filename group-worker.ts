import {startOfRequest} from "./repeat-start";
import {stoppedByPerson} from "./limit-owed";
import {carriedOnLine,failedTurnLine,tellOwnerLimit} from "./limit-notice";
import {answersAt,GONE_MS,LimitWait,LOOK_MS,mayAskForOwner,quietFor,RESUME_NOTE,SAME_PERSON_NOTE,TURN_MS,WAITED_NOTE,type Repeat} from "./limit-wait";
import {ThreadLost,forgetLostThread,returnedThread,tellOwnerGone,tellOwnerStillAway,threadAway,threadGone,threadIsAway,threadMissing,waitsForThread} from "./archived-thread";
import {messengerName} from "./channels/scope";
import {addressedRunActive,holdForSchedule} from "./schedule-delivery";
import {agentNameKey,chatModeKey,curators,topicMode,topicNote,type TopicModeRecord} from "./topic-mode";
import {conversationMoved} from "./conversation-address";
import {markHanded} from "./turn-window";
import {albumCaption,albumChanged,albumKind,deliverAlbumWarnings,sendAlbum,type AlbumMedia} from "./media-album";
import {beginTopicSend,isTopicPaused} from "./topic-lifecycle";
import {groupThreadMatches,isSharedOwnerPolicy,sharedGroupScopeKey,sharedGroupThreadKey} from "./group-binding";
import {isolatedFile,localFileInput,maxEncodedImages,maxGroupAttachments,readSavedImage,opaqueAttachmentInput,opaqueFileReference,readOpaqueAttachment,type ImageAttachment,type IsolatedAttachment} from "./group-attachments";
import {awaitProjectProposal} from "./owner-selection";
import {answerOfUpdate} from "./owner-ask";
import {NO_REPLY} from "./group-result";
import {sendLater, tellUnsure, type Unsure} from "./unsure";
import {ownSends,sameWords} from "./own-send";
import {sourcesVisible} from "./source-access";
import {randomUUID} from "node:crypto";
import {statSync} from "node:fs";
import {realpath} from "node:fs/promises";
import {groupExecutor} from "./isolated-client";
import {historyPrefix,topicPassages} from "./topic-search";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {absoluteArtifactLinks,artifactWords,cleanAssistantText,localArtifacts,renderTelegramParts,withoutArtifactLink,withoutArtifactLinks} from "./telegram-ux";
import {readGroupImage,readGroupPdf,readGroupDocument} from "./group-pdf";
import {outboundMessagePayload,plainFromHtml} from "./outbound-message";
import {routedArtifactKind,routedCaption} from "./routed-message";
import {ReplyRoutes, routeMarker, busyAnswerText, splitBusyAnswers, stripTelegramMarkers} from "./reply-routing";
import {extractPromiseAnswers, markPromiseDelivered, normalizePromiseWords, promisedWords, promiseWatchKey, recordPromiseLabel, resolvePromiseLabel, type PromiseWatch} from "./promise-labels";
import {voiceTranscripts} from "./archive";
import {askNotes} from "./send-command";
import {turnAuthorKey,turnMixedKey,turnParticipantsKey} from "./delete-command";
import {canInvokeGroup, contextMediaPrefix, releaseGroupAlbums, type GroupAlbumScope, type GroupTopicPolicy, type Ingress} from "./ingress";
import type {SavedTelegramFile} from "./telegram-files";
import type {GroupExample} from "./ingress";
import {withoutDeleted} from "./deleted";
import {PartlySent,TelegramFailure,type Store,type Telegram} from "./model";
import {DISCLOSURE,accessModeKey,agentBots,hasAccess,authorStatus,activeGroupSettings,groupSettingsLog,peopleNote,permissionModeFor,rulesNote,senderRole,type PermissionMode} from "./rights";
import {aboutNote,dataByPeople} from "./channels/about";
import {forumName} from "./forum-defaults";
import {NON_LEADER_WAIT_MS,anyBotRepliedAfter,decideUnaddressed,type FastDecideChooser} from "./fast-decide";
import {voiceHeader,acknowledge,reactByMeaning,react,SERVICE_REACTIONS,stepLabel,firstLine,progressText,DEFAULT_REACTION_OPTIONS,type ReactionChooser,type ReactionOption,type Stage} from "./turn-feedback";

type GroupInput = Extract<Ingress,{kind:"group"}>;
/** A submitted message without a turn for this long, while its thread is idle, is lost. */
export const LOST_SUBMIT_MS=15*60_000;
/** A message lost longer ago than this is closed silently, with a line in the log: nobody is told about it in the chat. */
export const LOST_OLD_MS=24*3600_000;
/** The agent's own message into its conversation's chat during a turn (send): the final answer is then not repeated. */
/** С113: once a day per chat, the curator (or, unreachable, the owner) learns that the agent cannot answer in a chat and why. */
export async function tellCannotAnswer(store:Store,bot:number,owner:number,r:{chatId:number;senderName?:string},code:string,
  transport:(chat:number)=>Telegram,now=Date.now()) {
  const key=`group:cannot-answer:${bot}:${r.chatId}`;
  const last=store.get<number>(key);
  if (last!==undefined && now-last<86400_000) return;
  const title=store.get<{title?:string}>(`visibility:${bot}:group:${r.chatId}`)?.title ?? String(r.chatId);
  const messenger=messengerName();
  const text=code==="files"
    ? `В «${title}» у меня нет права отправлять файлы и фото: ответ${r.senderName ? " для "+r.senderName : ""} ушёл текстом, без вложений. Нужно право на медиа (настройки группы → Разрешения или права администратора).`
    : `Не могу ответить в «${title}»: ${code==="telegram_rights" ? messenger+" не даёт мне писать там — нужно право отправлять сообщения (настройки группы → Разрешения или права администратора)"
      : messenger+" отказал: меня там нет или мне запрещено писать"}. Сообщение${r.senderName ? " от "+r.senderName : ""} осталось без ответа.`;
  for (const to of [...curators(store).filter(id=>id!==owner),owner]) {
    // Marked only once it reached someone: a line nobody got is tried again with the next refusal.
    try { await transport(to)("sendMessage",{chat_id:to,text}); store.put(key,now); return; } catch { /* the next one */ }
  }
}

/** The message to reply to was deleted. */
const replyGone=(error:TelegramFailure)=>/message to be replied not found/i.test(error.detail);
/**
 * 0.9.79: a number for a job the bridge makes itself (a further labelled answer, a watched final): negative, so it never
 * meets a Telegram update, unique, and growing in time — the queue goes by number, so later answers go later.
 */
export function nextSyntheticId(store:Store) {
  const n=(store.get<number>("group:synthetic-seq") ?? 0)+1;
  store.put("group:synthetic-seq",n);
  return -(1e15-n);
}

export const sentInTurnKey=(threadId:string)=>"group:sent-in-turn:"+threadId;
/**
 * С50: slow work (a voice transcription, a file download) started once per key and taken when ready. Returns
 * undefined while it still runs, so the worker goes on with the other chats instead of waiting.
 */
const slowWork=new Map<string,{done?:{value:unknown}|{error:unknown}}>();
export async function settled(key:string,start:()=>Promise<unknown>,keep=false):Promise<{value:unknown}|{error:unknown}|undefined> {
  let entry=slowWork.get(key);
  if (!entry) {
    const fresh:{done?:{value:unknown}|{error:unknown}}={};
    slowWork.set(key,fresh);
    entry=fresh;
    start().then(value=>{fresh.done={value};},error=>{fresh.done={error};});
    await new Promise(resolve=>setTimeout(resolve,SLOW_WORK_GRACE_MS));
  }
  if (!entry.done) return undefined;
  if (!keep) slowWork.delete(key);
  return entry.done;
}
/** Quick work finishes within this grace and is used in the same pass, as before. */
export let SLOW_WORK_GRACE_MS=1_500;
export function setSlowWorkGrace(ms:number) { SLOW_WORK_GRACE_MS=ms; }
/** С106: the bot's own message this conversation edited during the turn; the turn's answer goes as a reply to it. */
export const editedInTurnKey=(threadId:string)=>"group:edited-in-turn:"+threadId;

/**
 * 0.9.75: the messages one person sent in a row in a topic, each within the window of the previous one. The earliest
 * pending one is the anchor; the chain waits while a window is open or a voice is still being transcribed.
 */
export function collectChain(store:Store,botId:number,job:Job) {
  const r=job.route;
  const same=store.list<Job>(`group:in:${botId}:`).filter(({value:j})=>j.state==="pending" && !j.retryAfterPlugin && j.ownerId===job.ownerId &&
    j.revision===job.revision && j.route.chatId===r.chatId && j.route.topicId===r.topicId && j.route.threadId===r.threadId &&
    j.route.senderId===r.senderId && j.route.arrivedAt!==undefined && j.route.updateId>0)
    .sort((a,b)=>a.value.route.updateId-b.value.route.updateId);
  const anchor=same[0];
  const members:{key:string;job:Job}[]=[];
  let until=anchor?.value.route.collectUntil ?? 0, waiting=Date.now()<until;
  for (const s of same.slice(1)) {
    if ((s.value.route.arrivedAt ?? Infinity)>until) break;
    members.push({key:s.key,job:s.value});
    until=Math.max(until,s.value.route.collectUntil ?? 0);
    if (Date.now()<until || s.value.route.voice) waiting=true;
  }
  return {anchorKey:anchor?.key,members,waiting};
}

/** "Typing" for a submitted message stops after this long. */
export const TYPING_MAX_MS=10*60_000;

type Job = {
  route: GroupInput; ownerId:number; revision?:string;
  state:"pending"|"submitted"|"ready"|"sending"|"done"|"revoked";
  taskId?:string; progressId?:number|null;
  /** A deferred task the bridge gives itself (no person waits for this turn's answer). */
  followUp?:true;
  /** Telegram refused a file here for lack of rights: the answer goes as text only. */
  /** Media are forbidden here: the answer goes as text. */ noFiles?:true;
  /** The set was not taken as one: its files go one by one. */ noAlbum?:true;
  /** Some file of the answer was refused. */ filesRefused?:true;
  /** Files of the answer that are in the chat already. */ filesWent?:string[];
  /** 0.9.75: this message went into the turn of an earlier one of the same person. */
  mergedInto?:number;
  /** С106: the edited message this answer replies to. */
  replyTo?:number;
  /** When the message was given to the thread; a submitted message without a turn does not live forever. */
  /** The turn read last and when it took its first request: what was sent before it is another turn's. */
  turnSeen?:{turn:string;at:number};
  /** BB never took this message, so the bot's own «⏳» line under it is not an answer. */ untaken?:true;
  /** For a press: the last reply under the question before the press was given to the agent. */ repliedBefore?:number;
  submittedAt?:number; resubmitted?:boolean; started?:boolean; refusedNotified?:boolean;
  /** Something joined the turn after the answer was written: a later NO_REPLY is about that, not about the answer. */
  joined?:true;
  /** Where in the thread's events the answer was written. */
  answerSeq?:number;
  /** Its turn ended with the final given to another message that joined it: the message waits to be closed. */
  turnEndedAt?:number;
  executionToken?:string; executorRetryAt?:number; verifyRetryAt?:number; verifyFailures?:number; verifyFirstAt?:number;
  /** The answer certainly did not leave: when to send it again, and since when it is being tried. */
  sendRetryAt?:number; sendFirstAt?:number;
  fastDecideState?:"waiting"|"pass"|"drop"; fastDecideWaitUntil?:number;
  pdfIndex?:number; failedPdfs?:string[];
  albumSent?:number[];
  imageIndex?:number; failedImages?:string[];
  opaqueFiles?:SavedTelegramFile[]; captionSent?:true;
  cursor?:number; turnId?:string; answer?:string; part?:number;
  /** Sent into a running turn: the selector of its separate answer; busyOnce — the plain retry is under way. */
  busyLabel?:string; busyOnce?:true;
  /** The message goes again because its answer did not reach the person: the agent is told so. */
  resendLost?:true;
  /** The turn it joined ended with no answer of its own to it: given once more, and the agent may hold it answered. */
  unanswered?:true;
  /** С158: its turn failed and BB repeats it: the message stays, and the repeat's answer is its answer. */
  broken?:{turn:string;at:number;limit?:true;until?:number;/** Something else was asked for since. */newer?:true;/** BB asked for the repeat; its machine has not taken it yet. */begins?:number;lookAt?:number;goneAt?:number};
  /** The first request of the chain BB repeats for this message. */ carried?:string;
  /** Kept back while the limit is closed; `openAt` — it is open, the thread's repeat goes first. */ waited?:true; openAt?:number;
  /** Given again after a turn that was cut off. */ resume?:true;
  /** When this message was first seen here. */ seenAt?:number;
  /** The bridge's line that the limit is used up: no answer to the message. 0 — sent, its number is not known. */ limitLine?:number;
  /** Its «⏳» lines of attempts the limit ended, and earlier lines about the limit: no answer either. */ oldProgress?:number[];
  /** Kept back: not looked at again before this. */ checkAt?:number;
  /** The mark of this message in BB: found in its queue, the message is waiting there, not lost. */
  token?:string; queuedAt?:number;
  /** A previous labelled reply is not a receipt for the final displaced by a plugin. */
  retryAfterPlugin?:true;
  /** С45/С46: the visible sign and the live status of this message. */
  /** 0.9.77: the agent worked on after its message; a later message makes that one interim, not the answer. */
  interim?:true;
  acked?:true; stage?:Stage; stageShown?:true; guest?:boolean;
  agentLine?:string; step?:string; startedAt?:number; progressAt?:number; progressText?:string;
  voiceFeedback?:true; voiceEchoId?:number;
};
/** A file with the agent's formatted caption; if Telegram rejects the formatting — the same caption as plain words. */
async function sendCaptioned(tg:Telegram,payload:(html:boolean)=>{method:string;body:Record<string,unknown>},formatted:boolean):Promise<any> {
  const first=payload(true);
  return tg(first.method,first.body).catch(error=>{
    if (formatted && error instanceof TelegramFailure && error.code==="telegram_400") {const plain=payload(false); return tg(plain.method,plain.body);}
    throw error;
  });
}
type TurnWatch={threadId:string;turn:string;afterSeq:number;route:GroupInput;ownerId:number;revision?:string;at:number;
  final?:string; labelAt?:number; taskId?:string; replyTo?:number;
  /** 0.9.79: the label of the message this watch follows and the last labelled answer already given to it. */
  label?:string; labelled?:string};
const GROUP_TOOL_ITEMS=new Set(["commandExecution","mcpToolCall","toolCall","fileChange","webSearch"]);
/** Said with a message sent again because the answer to it did not reach the person, so the agent does not take its
 * earlier answer for delivered and stay silent. */
export const RESEND_LOST_NOTE="Это сообщение передаётся повторно: ответ на него до человека не дошёл. Если ты уже отвечал на него, "+
  "тот ответ не доставлен — ответь на него заново обычным итогом.";
/** The turn it joined is over and said nothing for it apart: only the agent knows whether the turn's answer covers it. */
export const UNANSWERED_NOTE="Это сообщение пришло, пока ты работал, и отдельного ответа на него не было. Из той работы в чат ушёл только её последний ответ; "+
  "написанное по ходу и блоки с неверной меткой не доставлены. Если сам последний ответ полностью отвечает и на это сообщение, итог этого хода — ровно NO_REPLY. "+
  "Иначе ответь на него обычным итогом; просит что-то сделать, а оно не сделано, — сделай. Сделанное не повторяй.";

// Keep thread ownership after disconnect: history may already contain group messages.
export const groupTaskNote = (taskId:string) =>
  "Group taskId: " + taskId + ". Include this ID in internal approval requests to the owner coordinator. " +
  "Файл для отправки в этот чат клади в outputs/" + taskId.slice(0,8) + "/ — оттуда он уходит и ссылкой в ответе, и командой send --file; " +
  "старый файл (сделанный раньше) сначала скопируй в эту папку.";

export function validateGroupTopicBinding(store: Store, policy: GroupTopicPolicy, projectId: string) {
  const {chatId,topicId,threadId}=policy;
  const key=`group:policy:${chatId}:${topicId}`;
  const privateBindings=store.list<{projectId:string;threadId?:string}>("chat:binding:");
  // A personal assistant keeps the owner's private project out of groups. An employee is one
  // zone of trust: its private chat and groups share one folder, one memory and one set of rules.
  const employee=store.get<string>("rights:install-kind")==="employee";
  const previous=store.get<GroupTopicPolicy>(key);
  if (policy.ownerTopicManagerProjectId && (policy.ownerSharedProject || policy.topicId<2 || !policy.ownerId))
    throw Error("work_forum_binding_required");
  if (policy.ownerSharedProject || policy.ownerTopicManagerProjectId) {
    const otherTopics=store.list<GroupTopicPolicy>(`group:policy:${chatId}:`)
      .filter(({key:stored})=>stored!==key);
    if (otherTopics.some(({value})=>policy.ownerSharedProject ? !!value.ownerTopicManagerProjectId : !!value.ownerSharedProject))
      throw Error("forum_mode_conflict");
  }
  if (policy.ownerSharedProject) {
    if (!isSharedOwnerPolicy(policy) || employee || store.get("group:project:"+projectId) ||
        (previous && !previous.ownerSharedProject) ||
        (store.get("group:thread:"+threadId) && !store.get(sharedGroupThreadKey(threadId))))
      throw Error("private_owner_forum_binding_required");
  } else if (previous?.ownerSharedProject || store.get(sharedGroupThreadKey(threadId)) ||
      store.get(sharedGroupScopeKey(chatId,topicId)) || store.get("group:shared-project:"+projectId)) {
    throw Error("shared_owner_thread_cannot_change_audience");
  }
  if (privateBindings.some(({value})=>value.threadId===threadId) || store.get("chat:thread-project:"+threadId) ||
      store.list<{threadId?:string}>("reply:watch:").some(({value})=>value.threadId===threadId) ||
      (!policy.ownerSharedProject && !employee && (privateBindings.some(({value})=>value.projectId===projectId) ||
        store.list<string>("chat:thread-project:").some(row=>row.value===projectId) || store.get("private:project:"+projectId))))
    throw Error("private_thread_or_project");
  const claim=store.get<string>("group:thread:"+threadId);
  if (claim && claim!==key) throw Error("thread_belongs_to_other_topic");
  return previous;
}

export function bindGroupTopic(store: Store, policy: GroupTopicPolicy, projectId: string) {
  const {chatId,topicId,threadId}=policy;
  const key=`group:policy:${chatId}:${topicId}`;
  store.atomic(()=>{
    const previous=validateGroupTopicBinding(store,policy,projectId);
    if (policy.ownerSharedProject) {
      store.put(sharedGroupThreadKey(threadId),true);
      store.put(sharedGroupScopeKey(chatId,topicId),true);
      store.put("group:shared-project:"+projectId,true);
    } else if (!policy.privateChat && !policy.inOwnerProject) store.put("group:project:"+projectId,true);
    const prev=previous;
    // С141: another thread takes this conversation over — the former one's schedules will follow it.
    conversationMoved(store,{channel:"telegram",chat:chatId,topic:topicId},prev?.threadId,threadId);
    if (prev && prev.projectId === projectId && !!prev.isolated === !!policy.isolated && prev.acceptAfterSecond !== undefined && prev.threadId===threadId && prev.ownerOnly===policy.ownerOnly && prev.ownerTopic===policy.ownerTopic && prev.ownerSharedProject===policy.ownerSharedProject &&
        prev.ownerTopicManagerProjectId===policy.ownerTopicManagerProjectId &&
        JSON.stringify(prev.deliverySources??[])===JSON.stringify(policy.deliverySources??[]) &&
        prev.requireMention===policy.requireMention && prev.addressName===policy.addressName && prev.botId===policy.botId &&
        !!prev.retainFullHistory===!!policy.retainFullHistory && !!prev.searchableHistory===!!policy.searchableHistory && !!prev.includeTopicContext===!!policy.includeTopicContext &&
        JSON.stringify(prev.allowedSenderIds??[])===JSON.stringify(policy.allowedSenderIds??[]) &&
        prev.ownerId===policy.ownerId && prev.botUsername===policy.botUsername) return;
    if (prev) {
      for (const row of store.list(`group:recent-files:${prev.botId}:${chatId}:${topicId}:`)) store.del(row.key);
      for (const row of store.list(contextMediaPrefix(prev.botId,chatId,topicId))) store.del(row.key);
    }
    const sameAudience = prev && prev.threadId===threadId && prev.ownerId===policy.ownerId &&
      prev.botId===policy.botId && prev.ownerOnly===policy.ownerOnly &&
      JSON.stringify(prev.allowedSenderIds??[])===JSON.stringify(policy.allowedSenderIds??[]);
    for (const row of store.list<Record<string,unknown>>(historyPrefix(chatId,topicId))) {
      if (sameAudience && prev.searchableHistory && policy.searchableHistory) {
        store.put(row.key,{...row.value,permanent:policy.retainFullHistory===true});
      } else store.del(row.key);
    }
    store.del(`group:context:${chatId}:${topicId}`);
    store.put("group:thread:"+threadId,key);
    store.put(key,{...policy,projectId,acceptAfterSecond:policy.acceptAfterSecond ?? (policy.privateChat ? 0 : Math.floor(Date.now()/1000))});
  });
}

// The owner manages the bridge from the private thread or an administrator
// terminal. Group workers, including children in a group project, only need
// the search command; its handler separately checks the bound topic.
export function groupCliRestricted(store: Store, projectId?: string, threadId?: string) {
  return Boolean((projectId && store.get("group:project:" + projectId)) ||
    (threadId && store.get("group:thread:" + threadId)));
}

// Telegram clears typing on delivery or expiry. Renew it independently of long
// transcription, file downloads and BB turns. Status failures never block work.
export function groupTyping(store:Store, owner:()=>number|undefined, bot:()=>number|undefined,
  transport:(chatId:number)=>Telegram, signal:AbortSignal) {
  let timer:ReturnType<typeof setTimeout>|undefined;
  let running=false;
  async function pulse() {
    if (signal.aborted || running || timer) return;
    const ownerId=owner(), botId=bot();
    if (!ownerId || !botId) return;
    const topics=new Map<string,GroupInput>();
    for (const {value:job} of store.list<Job>(`group:in:${botId}:`)) {
      if (job.state!=="pending" && job.state!=="submitted") continue;
      // "Typing" only while the message is fresh: a lost submission never shows it for hours.
      if (job.state==="submitted" && Date.now()-(job.submittedAt ?? 0)>TYPING_MAX_MS) continue;
      if (job.state==="pending" && threadAway(store,job.route.threadId)) continue;
      if (job.broken || (job.state==="pending" && job.waited)) continue;   // nobody works on it now
      const r=job.route;
      if (r.waitUntil && !r.voice && Date.now()<r.waitUntil) continue;
      if (r.fastDecide && job.fastDecideState!=="pass") continue;
      const key=`group:policy:${r.chatId}:${r.topicId}`;
      const policy=store.get<GroupTopicPolicy>(key);
      if (policy?.botId===botId && job.ownerId===ownerId && (policy.ownerId===undefined || policy.ownerId===ownerId) &&
          policy.revision===job.revision && policy.threadId===r.threadId && (policy.isolated===true ? canInvokeGroup(policy,ownerId,r.senderId) : senderRole(store,botId,ownerId,r.chatId,r.senderId)!=="none"))
        topics.set(key,r);
    }
    if (!topics.size) return;
    running=true;
    const started=Date.now();
    try {
      await Promise.allSettled([...topics.values()].map(r=>transport(r.chatId)("sendChatAction",{
        chat_id:r.chatId,message_thread_id:r.topicId || undefined,action:"typing"
      })));
    } finally {
      running=false;
      if (!signal.aborted) timer=setTimeout(()=>{timer=undefined;void pulse().catch(()=>{});},
        Math.max(500,3600-(Date.now()-started)));
    }
  }
  signal.addEventListener("abort",()=>clearTimeout(timer),{once:true});
  return ()=>pulse().catch(()=>{});
}

// Called serially by the chat service. Never retry a send with an unknown outcome.
export async function processGroupInputs(store:Store, sdk:BbPluginApi["sdk"],
  owner:number, botId:number, transport:(chatId:number)=>Telegram, signal:AbortSignal,
  transcribe?:(voice:NonNullable<GroupInput["voice"]>)=>Promise<string>, fileHostId?:string,
  receiveExample?:(example:GroupExample,route:GroupInput)=>Promise<SavedTelegramFile|ImageAttachment>, visibleProgress=false,
  verifyOwnerForum?:(policy:GroupTopicPolicy)=>Promise<boolean|"retry">,
  reactions?:()=>{chooser?:ReactionChooser;options:ReactionOption[]},
  /** The rules in force for a project and their fingerprint, from the platform plugin (0.4.4); null outside an organization. */
  turnRules?:(projectId:string)=>Promise<{version:string;text:string}|null>,
  /** The employee is paused (platform 0.4.7 pauseStatus); no call means not paused. */
  paused?:()=>Promise<boolean>,
  /** A group's or a person's conversation attaches only its own files (see server insideConversationFolder). */
  mayAttach?:(threadId:string,route:{chatId:number;topicId:number;privateChat:boolean},path:string)=>Promise<boolean>,
  /** С103: one line — whether the agent has written in this chat and topic today, and the local time. */
  todayOf?:(chatId:number,topicId:number)=>string,
  /** С105: the bot's own messages in this chat and topic after this message (number and what it replies to). */
  botMessagesAfter?:(chatId:number,topicId:number,messageId:number)=>{message:number;replyTo?:number}[],
  /** 0.9.83: quick decision runtime for unaddressed group messages. */
  fastDecide?:{
    choose?:FastDecideChooser;
    agentName?:string;
    agentRole?:string;
    agentZones?:string[];
    recentTopicText?:(chatId:number,topicId:number,before:number)=>string[];
    anyAgentWroteAfter?:(chatId:number,topicId:number,messageId:number)=>boolean;
    nonLeaderWaitMs?:number;
  },
  /** A line for the plugin's log (bb.log in the service); the console when none is given. */
  logLine:(line:string)=>void=line=>console.warn(line),
  /** С158: the organization's time zone, and when the platform lets this thread's broken turn go on (null — not known). */
  carryOn:{zone?:()=>string;returnAt?:(threadId:string)=>Promise<number|null>}={}) {
  // С105 (narrow, until the incoming ledger): answered — the bot replied to this very message. Any other later message
  // of the bot proves nothing: several messages may wait, and an answer to one is not an answer to another.
  type Asked={chatId:number;topicId:number;messageId:number;updateId:number;click?:true};
  const replies=(r:Asked)=>botMessagesAfter!(r.chatId,r.topicId,r.messageId).filter(m=>m.replyTo===r.messageId);
  // A press carries the number of the question, and what stood under the question before the press is no answer to it.
  const own=(r:Asked,job:Job|undefined)=>{
    const all=(r.click ? replies(r).filter(m=>job?.repliedBefore!==undefined && m.message>job.repliedBefore) : replies(r)).filter(m=>!job?.oldProgress?.includes(m.message));
    if (job?.limitLine===undefined) return all;
    const line=job.limitLine || Math.min(...all.map(m=>m.message));
    return all.filter(m=>m.message!==line);
  };
  const answered=(r:Asked)=>{
    try {
      // Only a real Telegram message can be answered already: what the bridge itself gives (a deferred task, a
      // subthread's result — a synthetic update) carries the original message's number and must still run.
      if (!(r.updateId>0) || !(r.messageId>0) || !botMessagesAfter) return false;
      const job=store.get<Job>(`group:in:${botId}:${r.updateId}`);
      // The agent never saw this press: whatever stands under the question answers something else.
      if (r.click && job?.untaken) return false;
      return own(r,job).some(m=>m.message!==job?.voiceEchoId && !((job?.voiceFeedback || job?.untaken) && m.message===job.progressId));
    } catch {return false;}
  };
  // The bot replied to this message with something other than its own live «⏳» line.
  const answeredBeyond=(r:Asked,progressId?:number|null)=>{
    try {
      if (!(r.updateId>0) || !(r.messageId>0) || !botMessagesAfter) return false;
      return own(r,store.get<Job>(`group:in:${botId}:${r.updateId}`)).some(m=>m.message!==progressId);
    } catch {return false;}
  };
  const routes=new ReplyRoutes(store);
  let pausedNow:boolean|undefined;
  const isPaused=async()=>pausedNow??=(paused ? await paused().catch(()=>false) : false);
  type Cleanup={chatId:number;messageId:number;retryAt?:number};
  for (const {key,value} of store.list<Cleanup>(`group:cleanup:${botId}:`)) {
    if (signal.aborted) return;
    if ((value.retryAt??0)>Date.now()) continue;
    try {
      await transport(value.chatId)("deleteMessage",{chat_id:value.chatId,message_id:value.messageId});
      store.del(key);
    } catch (error) {
      if (error instanceof TelegramFailure && ["telegram_400","telegram_403"].includes(error.code)) store.del(key);
      else store.put(key,{...value,retryAt:Date.now()+1000*(error instanceof TelegramFailure ? error.retryAfter : 30)});
    }
  }
  releaseGroupAlbums(store,owner,botId);
  await deliverAlbumWarnings<GroupAlbumScope>(store,`group:album-warning:${botId}:${owner}:`,
    chatId=>async (method,body)=>{
      const end=beginTopicSend(store,botId,chatId,Number(body.message_thread_id??0));
      try {return await transport(chatId)(method,body);} finally {end();}
    },async (scope,target)=>{
    const policy=store.get<GroupTopicPolicy>(`group:policy:${target.chatId}:${target.topicId}`);
    return !!policy && policy.botId===botId && policy.revision===scope.revision &&
      (policy.ownerId===undefined || policy.ownerId===owner) &&
      !isTopicPaused(store,botId,target.chatId,target.topicId) &&
      canInvokeGroup(policy,owner,scope.senderId) &&
      (!policy.ownerSharedProject || (await verifyOwnerForum?.(policy).catch(()=>"retry"))===true);
  },signal);
  // A busy job starts observing at submission, possibly midway through a BB turn.
  // Its first locally observed acceptance is insufficient proof of who started that turn.
  async function* earlierEvents(threadId:string,before:number,types:Parameters<typeof sdk.threads.events.list>[0]["types"]) {
    while (true) {
      const page=await sdk.threads.events.list({threadId,beforeSeq:String(before),order:"desc",limit:"100",types,signal});
      const events=page.filter(e=>e.seq<before).sort((a,b)=>b.seq-a.seq);
      yield* events;
      if (events.length<100) return;
      before=events[events.length-1].seq;
    }
  }
  async function acceptRequest(threadId:string,turn:string,id:string,seq:number) {
    // A queued tell can be requested before our submission cursor, then accepted into our turn.
    if (!routes.routeOf(threadId,id)) await readRequest(threadId,id,seq);
    routes.accept(threadId,turn,id);
  }
  async function readRequest(threadId:string,id:string,seq:number) {
    for await (const e of earlierEvents(threadId,seq,["client/turn/requested"]))
      if (e.type==="client/turn/requested" && e.data.requestId===id) return requested(threadId,e.data,e.seq);
  }
  /** A repeat goes on with the turn that broke: what began that turn may have been asked before we looked at this thread. */
  async function requested(threadId:string,data:Parameters<typeof routes.requested>[1],seq:number) {
    const of=data.retryOfRequestId;
    if (of && !routes.routeOf(threadId,data.requestId)) {
      const start=await startOfRequest(args=>sdk.threads.events.list({...args,signal}) as Promise<any[]>,threadId,of);
      if (start!==of) {
        routes.joined(threadId,of,start);
        if (!routes.routeOf(threadId,start)) await readRequest(threadId,start,seq);
      }
    }
    routes.requested(threadId,data);
  }
  // A plugin can request work before our cursor and join it later. Only requests
  // actually accepted by this turn can claim its unlabelled reply.
  async function pluginJoined(threadId:string,turn:string,through:number) {
    const joined=new Set(routes.requestIds(threadId,turn).slice(1));
    if (!joined.size) return false;
    for await (const e of earlierEvents(threadId,through+1,["client/turn/requested"])) {
      if (e.type!=="client/turn/requested" || !joined.delete(e.data.requestId)) continue;
      const req=e.data;
      // The person's answer to Codex's question continues this very task: it has the task's own route.
      if (req.originPluginId && req.originPluginId!=="telegram-projects" && routes.routeOf(threadId,req.requestId)?.kind!=="telegram" &&
          !(req.initiator==="system" && req.systemMessageKind?.startsWith("child-"))) return true;
      if (!joined.size) break;
    }
    return false;
  }
  function requestFinal(source:Pick<Job,"route"|"ownerId"|"revision"|"taskId"|"replyTo">):Job {
    return {route:source.route,ownerId:source.ownerId,revision:source.revision,taskId:source.taskId,
      replyTo:source.replyTo,state:"pending",acked:true,retryAfterPlugin:true};
  }
  // ---- С158: what the model's limit broke goes on when it opens ----
  const limit=new LimitWait({store,sdk,signal}), zone=()=>carryOn.zone?.() || "Europe/Moscow";
  /** Nobody asked the agent by this message, or it is a colleague: no service line under it. */
  const spokenTo=(r:GroupInput)=>r.updateId>0 && r.messageId>0 && !r.ownerUnaddressed && !r.leaderUnaddressed && (!r.quietAck || r.chatId>0) && !agentBots(store).includes(r.senderId);
  /**
   * One line to a person in a place for one closing of the limit. `cut` — when the turn it is about was broken: if that was
   * before the time named in the last line, it is the same closing, however long the repeats then take to go one by one.
   */
  async function tellLimit(key:string,job:Job,until:number|undefined,cut:number) {
    const r=job.route, now=Date.now(), lineKey=`limit:line:${botId}:${r.chatId}:${r.topicId}:${r.senderId}`;
    if (mayAskForOwner(botId+":"+r.threadId,now) || job.broken) {
      await tellOwnerLimit({store,sdk,bot:botId,owner,transport,signal},r.threadId,true,until,cut).catch(()=>undefined);
    }
    if (!spokenTo(r)) return;
    const told=store.get<{at:number;until:number}>(lineKey);
    if (told && (told.until>now || cut<told.until)) return;
    const own=until===undefined ? undefined : answersAt({owner:r.senderId===owner,wrote:job.seenAt ?? now},until,zone());
    const at=job.broken && r.senderId!==owner ? await carryOn.returnAt?.(r.threadId).catch(()=>null) ?? own : own;
    // Before the call: an answer Telegram lost must not bring the line twice.
    store.put(lineKey,{at:now,until:until ?? now+6*3600_000});
    // An earlier line under this message stays no answer to it.
    if (job.limitLine!==undefined) {
      const was=job.limitLine || Math.min(...replies(r).map(m=>m.message).filter(m=>!job.oldProgress?.includes(m)));
      if (Number.isFinite(was)) job.oldProgress=[...job.oldProgress ?? [],was];
    }
    job.limitLine=0; store.put(key,job);
    try {
      const end=beginTopicSend(store,botId,r.chatId,r.topicId);
      try {
        const sent=await transport(r.chatId)("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,
          reply_parameters:{message_id:r.messageId},text:carriedOnLine(at)});
        if (Number.isSafeInteger(sent?.message_id)) {job.limitLine=sent.message_id; store.put(key,job);}
      } finally {end();}
    } catch (error) {if (error instanceof TelegramFailure && (error.notSent || !error.ambiguous)) {store.del(lineKey); delete job.limitLine; store.put(key,job);}}
  }
  /** The message is given to the thread anew: its turn was cut off, and BB will not repeat it. */
  const again=(job:Job)=>{
    for (const field of ["broken","carried","token","busyLabel","busyOnce","submittedAt","turnSeen","turnId","turnEndedAt","answer","answerSeq","interim","joined",
      "started","untaken","queuedAt","openAt","checkAt"] as const) delete job[field];
    job.state="pending"; job.waited=true; job.resume=true;
  };
  function dropProgress(job:Job) {
    const r=job.route;
    if (job.progressId) {
      store.put(`group:cleanup:${botId}:${r.updateId}`,{chatId:r.chatId,messageId:job.progressId});
      job.oldProgress=[...job.oldProgress ?? [],job.progressId];
    }
    if (job.progressId!==null) delete job.progressId;
    delete job.progressText; delete job.progressAt;
  }
  /** Its turn failed and will be repeated: the message waits for that, with no sign of work under it. */
  async function keepBroken(key:string,job:Job,turn:string,e:{seq:number;createdAt?:number},next:{original:string;limit:boolean;at?:number}) {
    const r=job.route, mine=job.token && routes.requestOf(job.token);
    if (mine) routes.carry(r.threadId,mine,next.original);
    for (const field of ["turnId","turnEndedAt","answer","answerSeq","interim","joined","started","step","agentLine"] as const) delete job[field];
    job.carried=next.original;
    job.broken={turn,at:e.createdAt ?? Date.now(),...(next.limit && {limit:true as const}),...(next.at && {until:next.at})};
    dropProgress(job);
    if (!next.limit) return;
    limit.broke(r.threadId,turn);
    await tellLimit(key,job,next.at,job.broken.at);
  }
  /**
   * The message was given while an earlier turn of the thread was still going (a new topic's opening words, a schedule), and
   * the limit cut that turn off: BB keeps the message behind its repeat, and nobody is told. It is taken back and waits here
   * like those that came later. Only what BB has not begun can be taken out of its queue, so it is never given twice.
   */
  async function takeBack(job:Job):Promise<boolean> {
    const r=job.route, now=Date.now();
    // Other turns of the thread may begin and break meanwhile: that its words are still in BB's queue is what counts.
    if (!job.token || job.broken || job.turnId || now<(job.checkAt ?? 0)) return false;
    job.checkAt=now+5_000;
    const row=(await limit.repeats(r.threadId))?.find(x=>x.limit && !x.overtaken);
    if (!row || !await limit.shut(r.threadId,row)) return false;
    try {
      const mine=(await sdk.threads.queuedMessages.list({threadId:r.threadId}) as unknown as {id:string;payload?:{kind?:string}|null}[])
        .find(x=>x.payload?.kind!=="retry" && JSON.stringify(x).includes(job.token!));
      if (!mine) return false;
      await sdk.threads.queuedMessages.delete({threadId:r.threadId,queuedMessageId:mine.id});
    } catch {return false;}
    dropProgress(job);
    again(job); delete job.resume;
    return true;
  }
  /** Looks what became of the repeat a message waits for. */
  async function watchRepeat(job:Job) {
    const b=job.broken!, r=job.route, now=Date.now();
    if (now<(b.lookAt ?? 0)) return;
    b.lookAt=now+LOOK_MS;
    const rows=await limit.repeats(r.threadId), row=rows?.find(x=>x.original===job.carried);
    if (!rows) return;
    if (row && !row.overtaken) {delete b.goneAt; delete b.begins; return;}
    // Out of the queue because it is starting: a machine that is away or slow takes it later.
    if (!row && b.begins!==undefined && now-b.begins<LOST_SUBMIT_MS) {delete b.goneAt; return;}
    // Overtaken before the agent got the words: nobody would send it. Taken out of the queue, it cannot be sent twice.
    if (row) {if (await limit.take(r.threadId,row)) again(job); return;}
    b.goneAt??=now;
    if (now-b.goneAt<GONE_MS) return;
    if (b.newer) {again(job); return;}
    // Somebody took the repeat off by hand.
    job.answer=await failedTurnLine({store,sdk,bot:botId,owner,transport,signal},r.threadId,b.turn); job.stage="failed"; job.state="ready";
    delete job.broken;
  }
  /** May this message be given to the thread now? While the thread's repeat waits for the limit, nothing newer may take its place. */
  async function mayGive(key:string,job:Job):Promise<boolean> {
    const r=job.route, now=Date.now();
    const quiet=()=>!!job.waited && quietFor({owner:r.senderId===owner,wrote:job.seenAt ?? now},now,zone());
    const wait=()=>{job.waited=true; job.checkAt=now+5_000; return false;};
    if (job.waited && now<(job.checkAt ?? 0)) return false;
    const rows=await limit.repeats(r.threadId);
    if (!rows) return job.waited ? wait() : true;
    const row=rows.find(x=>x.limit && !x.overtaken);
    if (!row) return quiet() ? wait() : true;
    if (await limit.shut(r.threadId,row)) {delete job.openAt; await tellLimit(key,job,row.at,row.since ?? now); return wait();}
    if (job.waited) {
      job.openAt??=now;
      if (now-job.openAt<TURN_MS || quiet()) return wait();
    }
    // The limit is open and the repeat still waits for its turn or for the morning. BB would drop it for this message, so
    // the messages it answers are taken over and given again.
    const kept=store.list<Job>(`group:in:${botId}:`).filter(({key:other,value:j})=>other!==key && j.broken && j.carried===row.original && j.route.threadId===r.threadId);
    if (!kept.length) return true;
    if (!await limit.take(r.threadId,row)) return wait();
    for (const {key:other,value:j} of kept) {again(j); store.put(other,j);}
    return true;
  }
  /** Everything the same person wrote here while the limit was closed goes as one message and gets one answer. */
  function takeWaited(key:string,job:Job) {
    const r=job.route;
    if (r.updateId<=0 || r.click || job.followUp) return;
    // Hours may lie between them: forwarded words never become the person's own by standing next to them.
    const others=(m:GroupInput)=>!!m.forwarded && !m.typedComment, silent=(m:GroupInput)=>!!(m.ownerUnaddressed || m.leaderUnaddressed || m.quietAck);
    const same=store.list<Job>(`group:in:${botId}:`).filter(({key:other,value:j})=>other!==key && j.state==="pending" && j.waited && !j.retryAfterPlugin && !j.followUp &&
      !j.route.click && !j.route.voice && j.route.updateId>0 && j.route.senderId===r.senderId && j.route.chatId===r.chatId && j.route.topicId===r.topicId &&
      j.route.threadId===r.threadId && j.ownerId===job.ownerId && j.revision===job.revision && others(j.route)===others(r) &&
      !answered(j.route) && !store.channel?.deleted?.(j.route.chatId,j.route.messageId)).sort((a,b)=>a.value.route.updateId-b.value.route.updateId);
    if (!same.length) return;
    const before=same.filter(m=>m.value.route.updateId<r.updateId), after=same.filter(m=>m.value.route.updateId>r.updateId);
    const text=(m:{value:Job})=>`[Сообщение №${m.value.route.messageId} того же человека]\n`+m.value.route.text;
    r.text=[...before.map(text),before.length ? `[Сообщение №${r.messageId}]\n`+r.text : r.text,...after.map(text)].join("\n\n");
    const examples=[...before,{value:job},...after].flatMap(m=>m.value.route.examples ?? []);
    if (examples.length) r.examples=examples.slice(0,maxGroupAttachments);
    if (examples.length>maxGroupAttachments) r.text+=`\n\n[Последние вложения не поместились: ${examples.length-maxGroupAttachments}. Нужны — попроси прислать их ещё раз.]`;
    for (const {value:{route:m,resume}} of same) {
      if (m.forwarded && !r.forwarded) {r.forwarded=true; r.typedComment=true;}
      if (r.windowUpTo!==undefined || m.windowUpTo!==undefined) r.windowUpTo=Math.max(r.windowUpTo ?? 0,m.windowUpTo ?? 0,m.messageId);
      if (resume) job.resume=true;
    }
    // One of them asked the agent: the whole is a request, whatever was said by the way.
    if (![r,...same.map(m=>m.value.route)].every(silent)) {delete r.ownerUnaddressed; delete r.leaderUnaddressed; delete r.quietAck;}
    const last=after.at(-1); if (last) job.replyTo??=last.value.route.messageId;
    job.waited=true;
    store.atomic(()=>{store.put(key,job); for (const m of same) store.put(m.key,{...m.value,state:"ready",answer:NO_REPLY,mergedInto:r.updateId});});
  }
  /** The turn that runs was asked for by this very person: the message joins it, and one final answers all. Others may have
   *  joined it by a label; whose rights the turn has is counted elsewhere (sendParticipants, turnAskers). */
  async function joinsOwn(r:GroupInput) {
    const turn=(await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"1",types:["turn/started"],signal}))[0];
    if (turn?.scope.kind!=="turn") return false;
    const requests=routes.taskRequestIds(r.threadId,turn.scope.turnId);
    return requests.length>0 && requests.every(id=>{
      const to=routes.routeOf(r.threadId,id);
      return to?.kind==="telegram" && to.chatId===r.chatId && to.topicId===r.topicId && to.updateId>0 && !routes.cancelled(to) &&
        store.get<number>(turnAuthorKey(r.threadId,to.updateId))===r.senderId;
    });
  }
  const starters=new Map<string,string|undefined>();
  async function starterRequest(threadId:string,turn:string,through:number) {
    const key=JSON.stringify([threadId,turn]);
    if (starters.has(key)) return starters.get(key);
    let first:string|undefined;
    for await (const e of earlierEvents(threadId,through+1,["turn/input/accepted","turn/completed"])) {
      if (e.scope.kind!=="turn") continue;
      if (e.type==="turn/completed" && e.scope.turnId!==turn) break;
      if (e.type==="turn/input/accepted" && e.scope.turnId===turn) first=e.data.clientRequestId;
    }
    starters.set(key,first);
    return first;
  }
  const destinationOf=(r:GroupInput)=>({kind:"telegram" as const,chatId:r.chatId,topicId:r.topicId,
    updateId:r.updateId,messageId:r.messageId,...(r.forwarded && !r.typedComment && {forwardedOnly:true as const})});
  // Separate messages from one verified group author can share one final. This
  // is a delivery decision only; it confers no permissions or delegated claims.
  async function finalFor(r:GroupInput,turn:string,through:number) {
    const dest=destinationOf(r);
    const first=await starterRequest(r.threadId,turn,through);
    const owners=routes.taskRequestIds(r.threadId,turn);
    if (!first || first!==owners[0]) return;
    const exact=routes.destination(r.threadId,turn);
    if (exact) return routes.sameTask(exact,dest) ? "deliver" : undefined;
    if (owners.length<2 || r.updateId<=0) return;
    let latest=0, included=false;
    for (const id of owners) {
      const route=routes.routeOf(r.threadId,id);
      if (route?.kind!=="telegram" || route.chatId!==r.chatId || route.topicId!==r.topicId ||
          !route.messageId || route.updateId<=0 || routes.cancelled(route) ||
          store.get<number>(turnAuthorKey(r.threadId,route.updateId))!==r.senderId) return;
      latest=Math.max(latest,route.messageId);
      if (routes.sameTask(route,dest)) included=true;
    }
    if (included) return r.messageId===latest ? "deliver" : "covered";
  }
  for (const {key,value:w} of store.list<TurnWatch>(`group:turn-watch:${botId}:`)) {
    if (signal.aborted) return;
    if (Date.now()-w.at>6*3600_000) {store.del(key);continue;}
    let events;
    try {
      events=await sdk.threads.events.list({threadId:w.threadId,afterSeq:String(w.afterSeq),order:"asc",limit:"100",signal,
        types:["client/turn/requested","turn/input/accepted","item/completed","turn/completed"]});
    } catch {continue;}
    let done=false;
    for (const e of events as any[]) {
      const previous=w.afterSeq;
      w.afterSeq=Math.max(w.afterSeq,e.seq);
      if (e.type==="client/turn/requested") await requested(w.threadId,e.data,e.seq);
      if (e.scope?.kind!=="turn" || e.scope.turnId!==w.turn) continue;
      if (e.type==="turn/input/accepted") await acceptRequest(w.threadId,w.turn,e.data.clientRequestId,e.seq);
      // The text outside answer blocks is the turn's own answer, also when it shares the message with a block.
      const rest=e.type==="item/completed" && e.data.item?.type==="agentMessage" && !e.data.item.parentToolCallId ?
        splitBusyAnswers(e.data.item.text).rest : "";
      if (rest) w.final=rest;
      // 0.9.79: another answer with the same label in this turn («прочитаю и пришлю», then the result) goes too, as a
      // reply to the same message; only a word-for-word repeat of the last one is dropped.
      const again=w.label && e.type==="item/completed" && e.data.item?.type==="agentMessage" && !e.data.item.parentToolCallId ?
        busyAnswerText(e.data.item.text,w.label) : undefined;
      if (again && sameWords(again)!==sameWords(w.labelled ?? "")) {
        w.labelled=again;
        if (w.label) markPromiseDelivered(store,w.threadId,w.label,again);
        const updateId=nextSyntheticId(store);
        store.put(`group:in:${botId}:${updateId}`,{ownerId:w.ownerId,revision:w.revision,state:"ready",turnId:w.turn,
          answer:again,...(w.replyTo && {replyTo:w.replyTo}),route:{...w.route,updateId}} satisfies Job);
      }
      if (e.type==="turn/completed") {
        const said=stripTelegramMarkers(w.final ?? "").replace(/<!--[\s\S]*?-->/g,"").trim();
        const ownsFinal=await finalFor(w.route,w.turn,e.seq)==="deliver";
        // Already sent into this place by command during the turn: no second copy.
        const wrote=store.get<{chat:number;topic:number;sent?:{at:number}[]}>(sentInTurnKey(w.threadId));
        const sentHere=!!wrote && wrote.chat===w.route.chatId && wrote.topic===(w.route.topicId ?? 0) &&
          (wrote.sent ?? []).some(x=>x.at>=(w.labelAt ?? w.at) && (e.createdAt===undefined || x.at<=e.createdAt));
        // Of several watches of this turn the one that has its final decides; none — the last of them.
        if (ownsFinal || !store.list<TurnWatch>(`group:turn-watch:${botId}:${w.threadId}:${w.turn}`).some(o=>o.key!==key && o.value.turn===w.turn))
          store.waiting?.completed(w.threadId,w.turn,ownsFinal && sentHere && e.data.status==="completed");
        if (ownsFinal && !sentHere && e.data.status==="completed" && said && said!==NO_REPLY) {
          if (await pluginJoined(w.threadId,w.turn,e.seq)) {
            const retryKey=`group:in:${botId}:${w.route.updateId}`;
            // Finish sending the labelled reply before reusing its job key.
            if (store.get(retryKey)) {w.afterSeq=previous;break;}
            store.atomic(()=>{store.put(retryKey,requestFinal(w));store.del(key);});
          } else {
            const updateId=nextSyntheticId(store);
            store.put(`group:in:${botId}:${updateId}`,{ownerId:w.ownerId,revision:w.revision,state:"ready",turnId:w.turn,
              answer:w.final,route:{...w.route,updateId}} satisfies Job);
          }
        }
        done=true; break;
      }
    }
    // A turn that never ends (cut off, the thread idle for long): stop watching.
    if (!done && !events.length && Date.now()-w.at>30*60_000) {
      const status=await sdk.threads.get({threadId:w.threadId,signal}).then((t:any)=>t.status).catch(()=>undefined);
      if (status && status!=="active") done=true;
    }
    if (done) store.del(key); else store.put(key,w);
  }
  const pending=store.list<Job>(`group:in:${botId}:`);
  pending.sort((a,b)=>a.value.route.updateId-b.value.route.updateId);
  // 0.9.81: watch non-Telegram turns on group/topic threads for explicit [telegram-answer:<label>] replies (24h TTL).
  // Unlabelled finals of such turns never leave for Telegram.
  for (const {key,value:w} of store.list<PromiseWatch>(`promise:watch:${botId}:`)) {
    if (signal.aborted) return;
    if (Date.now()-w.at>6*3600_000) {store.del(key);continue;}
    const policyKey=store.get<string>("group:thread:"+w.threadId);
    const policy=policyKey ? store.get<GroupTopicPolicy>(policyKey) : undefined;
    if (!policy || policy.botId!==botId || (policy.ownerId!==undefined && policy.ownerId!==owner) ||
        policy.chatId!==w.chatId || policy.topicId!==w.topicId || isTopicPaused(store,botId,w.chatId,w.topicId)) {
      store.del(key); continue;
    }
    let events;
    try {
      events=await sdk.threads.events.list({threadId:w.threadId,afterSeq:String(w.cursor),order:"asc",limit:"100",signal,
        types:["item/completed","turn/completed"]});
    } catch {continue;}
    let completed=false;
    for (const e of events as any[]) {
      w.cursor=Math.max(w.cursor,e.seq);
      const prevSeq=store.get<number>("group:last-seq:"+w.threadId) ?? 0;
      if (e.seq>prevSeq) store.put("group:last-seq:"+w.threadId,e.seq);
      if (e.type==="item/completed" && e.data.item?.type==="agentMessage" && !e.data.item.parentToolCallId) {
        for (const ans of extractPromiseAnswers(String(e.data.item.text ?? ""))) {
          // An answer to a message that joined a running turn is sent by that message's own task, still waiting for it.
          if (store.list<Job>(`group:in:${botId}:`).some(({value:j})=>j.busyLabel===ans.label && j.state==="submitted")) continue;
          const entry=resolvePromiseLabel(store,w.threadId,ans.label,{
            chatId:policy.chatId,topicId:policy.topicId,botId,ownerId:owner,kind:"group",
          });
          if (entry && e.seq>(entry.afterSeq ?? 0) &&
              !routes.cancelled({kind:"telegram",chatId:entry.chatId,topicId:entry.topicId,updateId:entry.updateId,messageId:entry.messageId}) &&
              normalizePromiseWords(ans.body)!==entry.lastDeliveredWords) {
            markPromiseDelivered(store,w.threadId,ans.label,ans.body);
            const updateId=nextSyntheticId(store);
            store.put(`group:in:${botId}:${updateId}`,{
              ownerId:owner,revision:policy.revision,state:"ready",turnId:e.scope?.turnId,
              answer:ans.body,replyTo:entry.messageId,
              route:{kind:"group",chatId:entry.chatId,topicId:entry.topicId,senderId:owner,
                threadId:w.threadId,messageId:entry.messageId,updateId,text:""},
            } satisfies Job);
          }
        }
      }
      if (e.type==="turn/completed") completed=true;
    }
    if (completed) {
      let stillActive=false;
      try { stillActive=(await sdk.threads.get({threadId:w.threadId,signal}) as {status?:string}).status==="active"; } catch {}
      if (!stillActive) {store.del(key); continue;}
    }
    store.put(key,w);
  }
  const passAt=Date.now();   // one time for the pass: a chat's later message never gets ahead of the one that waits
  await tellUnsure(store,botId,owner,transport);
  jobs: for (const {key} of pending) {
    const job=store.get<Job>(key);
    if (!job) continue;
    if (signal.aborted) return;
    const r=job.route;
    if (isTopicPaused(store,botId,r.chatId,r.topicId)) continue;
    let sourceDenied=false;
    const finish=(state:"done"|"revoked"|"sending", sentId?:number, closed?:"lost_old"|"thread_gone")=>{
      store.atomic(()=>{
        const receiptKey=`group:receipt:${botId}:${r.updateId}`;
        // An interrupted Telegram send requires the original payload for reconciliation.
        store.put(receiptKey,state==="sending"?job:{state,...(sourceDenied && {reason:"source_unavailable"}),...(closed && {reason:closed}),chatId:r.chatId,topicId:r.topicId,
          messageId:r.messageId,senderId:r.senderId,...(r.click && {click:true}),threadId:r.threadId,turnId:job.turnId,sentId,...(job.albumSent && {albumMessageIds:job.albumSent})});
        const unsure=`group:unsure:${botId}:${r.updateId}`;
        if (job.filesRefused && state==="done" && !store.get(unsure))
          store.put(unsure,{chatId:r.chatId,...(r.senderName && {senderName:r.senderName}),at:Date.now(),refused:"files"} satisfies Unsure);
        if (job.progressId) store.put(`group:cleanup:${botId}:${r.updateId}`,{chatId:r.chatId,messageId:job.progressId});
        store.del(`group:examples:${botId}:${r.updateId}`);
        store.del(key);
      });
    };
    if (job.state==="done" || job.state==="revoked" || job.state==="sending") {
      if (job.state==="sending") store.put(`group:unsure:${botId}:${r.updateId}`,{chatId:r.chatId,...(r.senderName && {senderName:r.senderName}),at:Date.now()} satisfies Unsure);
      finish(job.state);
      continue;
    }
    if (job.verifyRetryAt!==undefined && job.verifyRetryAt>Date.now()) continue;
    if (waitsForThread(store,r.threadId,job.state==="pending",passAt)) continue;
    if (job.state==="ready" && (job.sendRetryAt ?? 0)>Date.now()) continue;
    const allowed=()=>{
      const p=store.get<GroupTopicPolicy>(`group:policy:${r.chatId}:${r.topicId}`);
      sourceDenied=!sourcesVisible(p?.deliverySources,botId,r.chatId,r.topicId);
      return !isTopicPaused(store,botId,r.chatId,r.topicId) && !albumChanged(store,r.albumKey) && !sourceDenied && p?.botId===botId && p.revision===job.revision && (p.ownerId===undefined || p.ownerId===owner) && p.chatId===r.chatId && p.topicId===r.topicId && p.threadId===r.threadId &&
        owner===job.ownerId && (p.isolated===true || p.ownerTopic || p.ownerSharedProject ? canInvokeGroup(p,owner,r.senderId) : senderRole(store,botId,owner,r.chatId,r.senderId)!=="none");
    };
    if (!allowed()) {finish("revoked");continue;}
    const topicKey = `group:policy:${r.chatId}:${r.topicId}`;
    const policy=store.get<GroupTopicPolicy>(topicKey)!;
    const checkSafeToSend=async():Promise<"ok"|"revoked"|"retry">=>{
      if (!allowed()) return "revoked";
      if (!policy.ownerSharedProject) return "ok";
      let verdict:boolean|"retry";
      try { verdict=verifyOwnerForum ? await verifyOwnerForum(policy) : false; }
      catch { verdict="retry"; }
      if (verdict==="retry") return "retry";
      return verdict && allowed() ? "ok" : "revoked";
    };
    const VERIFY_RETRY_MAX_MS=24*3600_000;
    const deferVerify=()=>{
      const now=Date.now();
      const first=job.verifyFirstAt ?? now;
      if (now-first>=VERIFY_RETRY_MAX_MS) {
        console.warn(`verifyOwnerForum: retry limit (24h) reached for chat=${r.chatId} topic=${r.topicId} msg=${r.messageId}; closing as revoked`);
        finish("revoked");
        return;
      }
      const failures=(job.verifyFailures ?? 0)+1;
      job.verifyFirstAt=first;
      job.verifyFailures=failures;
      job.verifyRetryAt=now+Math.min(300_000,5_000*2**(failures-1));
      store.put(key,job);
    };
    const clearVerify=()=>{
      if (job.verifyFailures!==undefined || job.verifyRetryAt!==undefined || job.verifyFirstAt!==undefined) {
        delete job.verifyFailures; delete job.verifyRetryAt; delete job.verifyFirstAt;
        store.put(key,job);
      }
    };
    const executor=policy.isolated ? groupExecutor(r.chatId,r.topicId) : undefined;
    if (policy.isolated && (!executor || executor.projectId!==policy.projectId || executor.threadId!==r.threadId)) {
      finish("revoked");continue;
    }
    const belongsToGroup = (thread: Awaited<ReturnType<typeof sdk.threads.get>>) => {
      const binding = store.get<GroupTopicPolicy>(topicKey);
      return allowed() && thread.id === r.threadId && !thread.deletedAt &&
        thread.visibility === "visible" && !!thread.projectId &&
        !!binding && (!binding.ownerSharedProject || !thread.parentThreadId || binding.conversationBoundTopic) &&
        groupThreadMatches(store,binding,thread.projectId);
    };
    // The chat's thread for a message a person is waiting on; an archived one is returned (after the access checks).
    const live = async (thread: Awaited<ReturnType<typeof sdk.threads.get>>) => {
      if (!threadIsAway(store,thread)) return thread;
      const safe=await checkSafeToSend();
      if (safe==="revoked") {finish("revoked");return;}
      if (safe==="retry") {deferVerify();return;}
      const now=await returnedThread(sdk,store,thread,signal);
      if (!now) await tellOwnerStillAway(store,botId,owner,r,transport);
      return now;
    };
    try {
    // 0.9.83: unaddressed message in a group with fast-decision enabled — decide via quick decision service before ack or model turn.
    if (job.state==="pending" && r.fastDecide && job.fastDecideState!=="pass") {
      if (job.fastDecideState==="waiting") {
        if (anyBotRepliedAfter(store,botId,r.chatId,r.topicId,r.messageId,fastDecide?.anyAgentWroteAfter)) {
          job.fastDecideState="drop";
          finish("done");
          continue;
        }
        if (Date.now()<(job.fastDecideWaitUntil ?? 0)) continue;
        job.fastDecideState="pass";
        delete job.fastDecideWaitUntil;
        store.put(key,job);
      } else {
        const recent=fastDecide?.recentTopicText?.(r.chatId,r.topicId,r.messageId) ??
          (store.get<{id:number;text:string}[]>(`group:context:${r.chatId}:${r.topicId}`) ?? [])
            .filter(line=>line.id<r.messageId).slice(-6).map(line=>line.text);
        const chatTitle=store.get<{title?:string}>(`visibility:${botId}:group:${r.chatId}`)?.title ?? String(r.chatId);
        const topicTitle=forumName(store,botId,r.chatId,r.topicId) ?? (r.topicId ? `тема ${r.topicId}` : "General");
        const leaderBy=!r.fastDecide.isLeader
          ? (topicMode(store,botId,r.chatId,r.topicId).record?.by ?? store.get<TopicModeRecord>(chatModeKey(botId,r.chatId))?.by)
          : undefined;
        const leaderName=leaderBy && agentBots(store).includes(leaderBy) ? store.get<string>(agentNameKey(leaderBy)) : undefined;
        const verdict=await decideUnaddressed({
          chatTitle,
          chatId:r.chatId,
          topicTitle,
          topicId:r.topicId,
          messageText:String(r.ownText ?? r.text ?? ""),
          senderName:r.senderName ?? (r.senderId===owner ? "Владелец" : String(r.senderId)),
          senderKind:r.senderId===owner ? "владелец" : "участник",
          mentions:r.fastDecide.mentions ?? [],
          recentMessages:recent,
          isLeader:r.fastDecide.isLeader,
          leaderName,
          agentName:fastDecide?.agentName || policy.botUsername,
          agentRole:fastDecide?.agentRole ?? "",
          agentZones:fastDecide?.agentZones ?? [],
        }, fastDecide?.choose, r.fastDecide.fallbackPass, signal);
        if (signal.aborted) return;
        if (!allowed()) {finish("revoked");continue;}
        if (verdict==="drop") {
          job.fastDecideState="drop";
          finish("done");
          continue;
        }
        if (verdict==="wait") {
          if (anyBotRepliedAfter(store,botId,r.chatId,r.topicId,r.messageId,fastDecide?.anyAgentWroteAfter)) {
            job.fastDecideState="drop";
            finish("done");
            continue;
          }
          job.fastDecideState="waiting";
          job.fastDecideWaitUntil=Date.now()+(fastDecide?.nonLeaderWaitMs ?? NON_LEADER_WAIT_MS);
          store.put(key,job);
          continue;
        }
        job.fastDecideState="pass";
        store.put(key,job);
      }
    }
    const dest=destinationOf(r);
    const reactionKey=`group:reaction:${botId}:${r.updateId}`;
    // Lazy: a transport that cannot be built must not break the job (the reaction is best effort).
    const reactTg:Telegram=(method,body)=>transport(r.chatId)(method,body);
    // С45: every message that reached this agent gets a visible sign at once: 👀, then the chosen reaction.
    // A message of the owner without a mention may not be for the agent (С55): no sign until it answers.
    // С74: no reaction is chosen for an agent bot's message.
    if (r.updateId>0 && !job.acked && !r.ownerUnaddressed && !r.leaderUnaddressed && !r.quietAck && !agentBots(store).includes(r.senderId)) {
      job.acked=true; job.startedAt??=Date.now(); store.put(key,job);
      const set=reactions?.();
      // A voice has no words yet: 👀 now, the reaction by meaning after its transcript (below).
      void acknowledge(reactTg,r.chatId,r.messageId,r.voice ? "" : r.ownText ?? r.text,set?.chooser,set?.options ?? DEFAULT_REACTION_OPTIONS,
        ()=>!!store.get(reactionKey),[],signal).catch(()=>{});
    }
    // С46: one live status message: the agent's first line and the current step; guests see the step only.
    const updateProgress=async()=>{
      // A message nobody addressed to the agent shows nothing while it works: its answer (if any) is the only sign.
      if ((!job.voiceFeedback && (!visibleProgress || policy.ownerSharedProject || r.ownerUnaddressed ||
          r.leaderUnaddressed || r.quietAck)) || r.updateId<=0 || job.progressId===null) return;
      const text=progressText({agentLine:job.agentLine,step:job.step,guest:job.guest,
        startedAt:job.startedAt ?? Date.now(),...(job.voiceFeedback && {quietMs:0})});
      if (!text || text===job.progressText || Date.now()-(job.progressAt ?? 0)<5000) return;
      try {
        if (job.voiceFeedback && await checkSafeToSend()!=="ok") return;
        const end=beginTopicSend(store,botId,r.chatId,r.topicId);
        try {
          const tg=transport(r.chatId);
          if (job.progressId) await tg("editMessageText",{chat_id:r.chatId,message_id:job.progressId,text});
          else {
            // A lost Telegram acknowledgement must not create a second status on restart.
            job.progressId=null; store.put(key,job);
            const sent=await tg("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,
              reply_parameters:{message_id:r.messageId},text,disable_notification:true});
            if (Number.isSafeInteger(sent?.message_id)) job.progressId=sent.message_id;
          }
          job.progressText=text; job.progressAt=Date.now(); store.put(key,job);
        } finally { end(); }
      } catch { /* A status failure must not stop the actual reply. */ }
    };
    const finalUnavailable="Не удалось получить итог по вашему сообщению.";
    if (job.retryAfterPlugin && job.state==="pending") {
      const thread=await sdk.threads.get({threadId:r.threadId,signal});
      const provider=thread.providerId;
      const role=senderRole(store,botId,owner,r.chatId,r.senderId,provider);
      if (thread.deletedAt) throw Error("thread_not_found");
      if (executor || role==="none" || !belongsToGroup(thread)) {finish("revoked");continue;}
      if (!await live(thread)) continue;
      const latest=await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"1",signal});
      {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");continue;} if (safe==="retry") {deferVerify();continue;} clearVerify();}
      const {token,label}=routes.labelledIngress(r.threadId,dest);
      job.token=token; job.busyLabel=label; job.cursor=latest[0]?.seq ?? 0;
      job.state="submitted"; job.submittedAt=Date.now();
      // Persist before send: even an uncertain SDK receipt must never trigger another request.
      store.put(key,job);
      await sdk.threads.send({threadId:r.threadId,mode:"queue-if-active",
        permissionMode:permissionModeFor(role,provider,store.get<PermissionMode>(accessModeKey)),
        input:[{type:"text",mentions:[],text:`Итог по сообщению №${r.messageId} не доставлен человеку. Дай готовый итог одним сообщением: начни отдельной строкой [telegram-answer:${label}] и закончи строкой [/telegram-answer]. Работу не повторяй.`},routeMarker(token)]});
    }
    if (job.state==="pending" && r.voice) {
      // С50: a long transcription in one chat never holds the others — it runs in the background and is taken
      // on a later pass.
      const voice=r.voice;
      const ready=await settled(key+":voice",()=>Promise.resolve().then(()=>transcribe?.(voice)));
      if (!ready) continue;
      try {
        if ("error" in ready) throw ready.error;
        const transcript = (ready.value as string|undefined)?.trim();
        if (!transcript) throw Error("voice_unavailable");
        if (!allowed()) {finish("revoked");continue;}
        if (r.searchBefore!==undefined) {
          const matches=store.findTopicHistory?.(historyPrefix(r.chatId,r.topicId),transcript,r.searchBefore)??[];
          r.text=topicPassages(matches,r.chatId)+r.text;
        }
        r.text += "\n" + voiceHeader(r.voice.duration,"Голосовое обращение") + transcript;
        r.voiceText = voiceHeader(r.voice.duration,"Голосовое обращение") + transcript;
        voiceTranscripts.observe?.(r.chatId, r.messageId, transcript);
        if (job.acked && r.updateId>0) {
          const set=reactions?.();
          void reactByMeaning(reactTg,r.chatId,r.messageId,transcript,set?.chooser,set?.options ?? DEFAULT_REACTION_OPTIONS,
            ()=>!!store.get(reactionKey),[],signal).catch(()=>{});
        }
        delete r.voice;
        // С129: private conversations keep their own feedback; a group echo is always a reply to this voice.
        if (!policy.privateChat && r.updateId>0 && r.messageId>0 && !answered(r)) {
          job.voiceFeedback=true;
          // Persist before the Telegram call: an uncertain receipt must not replay the echo.
          store.put(key,job);
          try {
            if (await checkSafeToSend()==="ok") {
              const end=beginTopicSend(store,botId,r.chatId,r.topicId);
              try {
                const body="🎙 Распознано:\n"+transcript;
                const text=body.length<=4096 ? body : body.slice(0,4095).replace(/[\uD800-\uDBFF]$/u,"")+"…";
                const sent=await transport(r.chatId)("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,
                  reply_parameters:{message_id:r.messageId},text,disable_notification:true});
                if (Number.isSafeInteger(sent?.message_id)) {job.voiceEchoId=sent.message_id;store.put(key,job);}
              } finally { end(); }
            }
          } catch { /* An echo failure must not stop the actual reply. */ }
        }
      } catch {
        if (signal.aborted) return;
        job.answer = "Голосовое не удалось распознать. Пришлите правки текстом в ответ на исходное сообщение.";
        job.state = "ready"; job.stage = "failed";
      }
      store.put(key,job);
      if (!allowed()) {finish("revoked");continue;}
    }
    // 0.9.75: several messages of one person in a row (forwards and a comment) where the agent answers without a
    // mention are one turn. The earliest waits for its window; a later one waits for the earliest to take it.
    if (job.state==="pending" && r.arrivedAt!==undefined) {
      const chain=collectChain(store,botId,job);
      if (chain.anchorKey!==key) continue;                 // an earlier message of the same person takes this one
      if (chain.waiting) continue;                         // a window is still open or a voice is not yet transcribed
      for (const m of chain.members) {
        const mr=m.job.route;
        if (mr.forwarded) r.forwarded=true;
        if (mr.typedComment) r.typedComment=true;
        r.text += "\n\n"+(r.forwarded && mr.typedComment ? "[Собственный комментарий отправителя]\n" : "")+(mr.ownText ?? mr.text)+(mr.ownText!==undefined && mr.voiceText ? "\n"+mr.voiceText : "");
        if (mr.examples?.length) r.examples=[...(r.examples ?? []),...mr.examples];
        // Topic window: the merged messages are in this turn — the next turn does not bring them again as new.
        if (r.windowUpTo!==undefined) r.windowUpTo=Math.max(r.windowUpTo,mr.messageId);
        store.put(m.key,{...m.job,state:"ready",answer:NO_REPLY,mergedInto:r.updateId});
      }
      if (chain.members.length || r.collectUntil!==undefined) {delete r.collectUntil; delete r.arrivedAt; store.put(key,job);}
    }
    if (job.state==="pending" && r.ambiguousMedia) {
      job.answer="В этой теме несколько подходящих сообщений с вложениями. Ответьте на нужное фото или файл и отметьте бота.";
      job.state="ready"; job.stage="question";
    }
    if (job.state==="pending" && !executor) {
      job.seenAt??=Date.now();
      if (!answered(r)) {
        const go=await mayGive(key,job);
        if (signal.aborted) return;
        if (!go) {store.put(key,job); continue;}
        if (!allowed()) {finish("revoked");continue;}
        takeWaited(key,job);
      }
    }
    if (job.state==="pending") {
      delete r.precedingExamples;
      if (r.waitUntil!==undefined) {delete r.waitUntil;store.put(key,job);}
    }
    let isolatedResult:Awaited<ReturnType<NonNullable<typeof executor>["read"]>>|undefined;
    if (executor && (job.state==="pending" || job.state==="submitted") && job.executorRetryAt!==undefined) {
      if (job.executorRetryAt>Date.now()) continue;
      if (job.state==="pending" && job.executionToken) {
        try {
          isolatedResult=await executor.read(job.executionToken,signal);
          if (isolatedResult.state!=="missing") {
            if (!allowed()) {finish("revoked");continue;}
            delete r.examples;
            job.state="submitted"; job.submittedAt=Date.now();
            store.put(key,job);
          } else isolatedResult=undefined;
        } catch {
          if (signal.aborted) return;
          job.executorRetryAt=Date.now()+15000;
          store.put(key,job);
          continue;
        }
      }
    }
    const localInputs:(ImageAttachment|ReturnType<typeof localFileInput>|ReturnType<typeof opaqueAttachmentInput>)[]=[];
    const remoteInputs:IsolatedAttachment[]=[];
    let waiting=false;
    if (job.state==="pending" && r.examples?.length) {
      try {
        if (!receiveExample) throw Error("missing_receiver");
        if (r.examples.length>maxGroupAttachments) throw Error("attachment_too_large");
        let imageSize=0;
        for (const example of r.examples) {
          if (!allowed()) break;
          const got=await settled(key+":file:"+example.messageId,()=>receiveExample(example,r),true);
          if (!got) {waiting=true; break;}
          if ("error" in got) throw got.error;
          const received=got.value as Awaited<ReturnType<typeof receiveExample>>;
          if (!allowed()) break;
          const image="type" in received ? received : example.image
            ? await readSavedImage(received,signal).catch(err=>{if (!example.document) throw err;})
            : undefined;
          if (image) {
            imageSize+=image.url.length;
            if (imageSize>maxEncodedImages) throw Error("attachment_too_large");
            if (executor) remoteInputs.push(image);
            else localInputs.push(image);
          }
          if (!("type" in received) && (!image || example.document)) {
            if (executor) remoteInputs.push(isolatedFile(await executor.upload(received,signal),!example.pdf));
            // Any file, any format: the agent gets the saved file and reads it with its own tools.
            else localInputs.push(localFileInput(received,fileHostId));
          }
        }
        if (!allowed()) {finish("revoked");continue;}
        // С50: a file of this message is still downloading — other chats go on; this one resumes on a later pass.
        if (waiting) continue;
        for (const k of [...slowWork.keys()]) if (k.startsWith(key+":file:")) slowWork.delete(k);
      } catch {
        if (signal.aborted) return;
        if (!allowed()) {finish("revoked");continue;}
        delete job.opaqueFiles;
        job.answer="Не удалось получить все файлы. Ответьте на исходное сообщение и приложите материалы ещё раз.";
        job.state="ready"; job.stage="failed";
        store.put(key,job);
      }
    }
    if (job.state==="pending" && !job.taskId && !job.executionToken && policy.revision && policy.projectId) {
      job.taskId=randomUUID();
      if (executor) job.executionToken=randomUUID();
      store.atomic(()=>{
        store.put(`group:task-message:${botId}:${r.chatId}:${r.topicId}:${r.messageId}`,job.taskId);
        store.put("group:origin:"+job.taskId,{owner,bot:botId,sender:r.senderId,chatId:r.chatId,
          topicId:r.topicId,messageId:r.messageId,threadId:r.threadId,revision:policy.revision,projectId:policy.projectId,
          executionToken:job.executionToken});
        awaitProjectProposal(store,job.taskId!,r.chatId,r.topicId,policy.projectId!);
        store.put(key,job);
      });
    }
    const taskNote=job.taskId ? groupTaskNote(job.taskId) : "";
    if (executor && (job.state==="pending" || job.state==="submitted")) {
      try {
        if (job.state==="pending") {
          job.executionToken ??= randomUUID();
          store.put(key,job);
          await executor.submit(job.executionToken,[r.text,taskNote].filter(Boolean).join("\n"),signal,remoteInputs);
          markHanded(store,r.threadId,r.windowUpTo);
          delete r.examples;
          job.state="submitted"; job.submittedAt=Date.now();
          store.put(key,job);
        }
        if (!job.executionToken) {finish("revoked");continue;}
        const result=isolatedResult ?? await executor.read(job.executionToken,signal);
        if (result.state==="waiting") continue;
        job.answer=result.state==="finished" ? result.text : "Не уверен, что это сделано, — проверьте, пожалуйста, или повторите просьбу.";
        if (result.state!=="finished") job.stage="failed";
        job.state="ready";
        store.put(key,job);
      } catch {
        if (signal.aborted) return;
        job.executorRetryAt=Date.now()+15000;
        store.put(key,job);
        continue;
      }
    }
    // С105: a message the bot has already replied to — after a pause, a restart or a late delivery — is not given again.
    // A press not given yet cannot be answered: what came under the question meanwhile answers another press.
    if (job.state==="pending" && !(r.click && !job.submittedAt && !job.resubmitted) && answered(r)) {job.answer=NO_REPLY; job.state="ready";}
    if (job.state==="pending" && r.click && !job.submittedAt && (!job.resubmitted || job.untaken) && botMessagesAfter) {
      // Taken anew until the press is given: an answer to another one may come while it waits.
      try {const before=Math.max(0,...replies(r).map(m=>m.message)); if (job.repliedBefore!==before) {job.repliedBefore=before; store.put(key,job);}} catch {/* the archive is not needed to give the press */}
    }
    if (job.state==="pending") {
      let thread = await sdk.threads.get({threadId:r.threadId,signal});
      if (thread.deletedAt) throw Error("thread_not_found");
      if (!belongsToGroup(thread)) {finish("revoked");continue;}
      const provider=(thread as {providerId?:string}).providerId;
      const role=senderRole(store,botId,owner,r.chatId,r.senderId,provider);
      if (role==="none") {finish("revoked");continue;}
      const returned=await live(thread);
      if (!returned) continue;
      if (!belongsToGroup(returned)) {finish("revoked");continue;}
      thread=returned;
      // Whose word this message's turn carries; a turn the bridge gives without a message (the bot added) has none.
      // An answer to this conversation's question is its answerer's word even with no message to reply to (С137).
      if (r.messageId>0 || answerOfUpdate(store,r.threadId,r.updateId)) store.put(turnAuthorKey(r.threadId,r.updateId),r.senderId);
      job.guest=role==="member" || !!policy.isolated;
      const settings=activeGroupSettings(store,botId,r.chatId);
      const title=store.get<{title?:string}>(`visibility:${botId}:group:${r.chatId}`)?.title ?? "эта группа";
      const senderName=r.senderName ?? "участник";
      const asks=askNotes(store,botId,r.chatId,r.topicId);
      const rulesBase=policy.privateChat
        ? `Личный чат в ${messengerName()}: пишет ${senderName}, у него есть доступ к тебе и он может тебе поручать. Отвечай ему здесь.\n${DISCLOSURE}`
        : rulesNote({title,settings,role,senderName,sender:r.senderId,status:authorStatus(store,botId,owner,r.senderId),
            byPeople:!!store.channel && dataByPeople(store,botId,r.chatId)});
      const people=policy.privateChat ? "" : peopleNote(store,botId,owner,r.senderId);
      // С55: the owner wrote without a mention; the agent decides whether the message is meant for it.
      const unaddressed=r.ownerUnaddressed ? "Владелец написал в группе без отметки. Если реплика обращена не к тебе (он говорит с другими людьми), ничего не делай и ответь ровно "+NO_REPLY+"." : "";
      const leader=r.leaderUnaddressed ? "Сообщение в теме без отметки; ты ведёшь эту тему. Если оно обращено не к тебе или ответ не нужен, ничего не делай и ответь ровно "+NO_REPLY+"." : "";
      // Agents in chats (items 5 and 7): who leads the topic, which colleagues are here, a colleague called once.
      const topic=topicNote(store,policy,agentBots(store),id=>store.get<string>(`chat:agent-name:${id}`),
        agentBots(store).includes(r.senderId));
      const day=todayOf ? (()=>{try {return todayOf(r.chatId,r.topicId);} catch {return "";}})() : "";
      // 0.9.77: a person changed how the agent answers here since its last turn — one line, so it is not surprised.
      const seenKey="group:settings-seen:"+r.threadId;
      const replyChanges=groupSettingsLog(store,botId,r.chatId).filter(c=>c.at>Math.max(store.get<number>(seenKey) ?? 0,Date.now()-86400_000) && c.changes.reply && !c.by.startsWith("мост"));
      const lastReply=replyChanges.at(-1);
      const modeChanged=lastReply ? `Режим ответа в этом чате сменил ${lastReply.by}: теперь ${lastReply.changes.reply[1]==="mention" ? "только по отметке или ответу на твоё сообщение" : "отвечаешь сам, когда к тебе по делу"}.` : "";
      store.put(seenKey,Date.now());
      const rules=[rulesBase,policy.privateChat ? "" : aboutNote(store,r.chatId),people,asks,unaddressed,leader,topic,day,modeChanged].filter(Boolean).join("\n");
      // A running session keeps the rules it started with: the rules in force come with the turn — in full once per edit,
      // otherwise one line (0.9.59).
      const rulesVersionKey="group:rules-version:"+r.threadId;
      const inForce=policy.projectId && turnRules ? await turnRules(policy.projectId).catch(()=>null) : null;
      const placeRule="Итог хода в этом разговоре уходит человеку, чьё сообщение начало ход; ответ другому треду отправляй командой bb thread tell, не итогом.";
      const rulesVersion=JSON.stringify([inForce?.version,placeRule]);
      const changedRules=store.get<string>(rulesVersionKey)!==rulesVersion;
      const rulesInForce=changedRules ? [inForce && `Правила обновлены (версия ${inForce.version}). Прежние формулировки правил в этом разговоре отменены — следуй этим:\n\n${inForce.text}`,placeRule].filter(Boolean).join("\n") :
        inForce ? `Правила организации без изменений (версия ${inForce.version}).` : "";
      const permissionMode=permissionModeFor(role,provider,store.get<PermissionMode>(accessModeKey));
      const latest=await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"1",signal});
      {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");continue;} if (safe==="retry") {deferVerify();continue;} clearVerify();}
      // A message that arrives while the thread works goes into the running turn and gets its own answer
      // there, as in the owner's chat. If that turn ends without it, the message is sent again in turn order.
      // С147: a schedule whose result has its own address keeps its turn to itself: the message waits and is answered next.
      const planned=(thread as {status?:string}).status==="active" && addressedRunActive(store,r.threadId);
      // Deleted by its author while this was being prepared: the question is dropped, a line of it goes out of the question.
      if (store.channel?.deleted) {
        if (r.messageId>0 && !r.click && store.channel.deleted(r.chatId,r.messageId)) {finish("revoked"); continue;}
        const left=withoutDeleted(r,id=>store.channel!.deleted!(r.chatId,id));
        if (left!==r) {store.put(key,{...job,route:left}); continue;}
      }
      if (planned && r.messageId>0 && !r.ownerUnaddressed && !r.leaderUnaddressed && !r.quietAck) holdForSchedule(store,{thread:r.threadId,chat:r.chatId,topic:r.topicId,message:r.messageId});
      const busy=(thread as {status?:string}).status==="active" && !job.busyOnce && !planned;
      const submission=destinationOf(r);
      const sameTask=busy && !!job.waited && r.updateId>0 && !r.click && await joinsOwn(r);
      const metadata=busy && !sameTask ? routes.busyIngress(r.threadId,submission,undefined,senderName) : [routes.ingress(r.threadId,submission)];
      if (sameTask) routes.markFollowUp(metadata[0]);
      job.token=/route:([^\]]+)/.exec(metadata[0]?.text ?? "")?.[1];
      if (busy && !sameTask) job.busyLabel=/\[telegram-answer:([a-f0-9-]+)\]/.exec(metadata[1]?.text ?? "")?.[1];
      else delete job.busyLabel;
      // A message joining a running turn lowers that turn's rights to its author's before the agent sees it (review 0.9.77).
      if (busy && (r.senderId!==owner || submission.forwardedOnly)) {
        const running=(await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"1",types:["turn/started"],signal}))[0];
        // The least trusted of those who joined stays: the owner, then people with access, then anyone else.
        const trust=(id:number)=>id===owner ? 2 : hasAccess(store,botId,owner,id) ? 1 : 0;
        const key=running?.scope.kind==="turn" ? turnMixedKey(r.threadId,running.scope.turnId) : undefined;
        if (running?.scope.kind==="turn") {
          if (submission.forwardedOnly) routes.markForwardedTurn(r.threadId,running.scope.turnId);
          const participants=turnParticipantsKey(r.threadId,running.scope.turnId);
          const ids=store.get<number[]>(participants) ?? [];
          if (!ids.includes(r.senderId)) store.put(participants,[...ids,r.senderId]);
        }
        const before=key ? store.get<number>(key) : undefined;
        if (key && (before===undefined || trust(r.senderId)<trust(before))) store.put(key,r.senderId);
      }
      job.cursor=latest[0]?.seq ?? 0;
      if (job.cursor>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,job.cursor);
      if (r.updateId>0 && r.messageId>0) {
        recordPromiseLabel(store,{
          label:job.busyLabel,threadId:r.threadId,chatId:r.chatId,topicId:r.topicId,
          messageId:r.messageId,updateId:r.updateId,botId,ownerId:owner,revision:job.revision,
          senderName,excerpt:String(r.ownText ?? r.text ?? ""),afterSeq:job.cursor,kind:"group",
        });
      }
      delete r.examples;
      job.state="submitted"; job.submittedAt=Date.now();
      store.put(key,job);
      // The mode persists for later messages of the thread, so every group message sets it.
      await sdk.threads.send({threadId:r.threadId,mode:busy ? "steer-if-active" : "queue-if-active",permissionMode,
        input:[{type:"text",text:r.text,mentions:[]},...localInputs,...metadata,{type:"text" as const,visibility:"agent-only" as const,text:rules,mentions:[]},
          ...(rulesInForce ? [{type:"text" as const,visibility:"agent-only" as const,text:rulesInForce,mentions:[]}] : []),
          ...(taskNote ? [{type:"text" as const,visibility:"agent-only" as const,text:taskNote,mentions:[]}] : []),
          ...(job.unanswered && !job.resendLost ? [{type:"text" as const,visibility:"agent-only" as const,text:UNANSWERED_NOTE,mentions:[]}] : []),
          ...(job.resendLost ? [{type:"text" as const,visibility:"agent-only" as const,text:RESEND_LOST_NOTE,mentions:[]}] : []),
          ...(job.resume || job.waited ? [{type:"text" as const,visibility:"agent-only" as const,mentions:[],
            text:[job.resume ? RESUME_NOTE : WAITED_NOTE,...(sameTask ? [SAME_PERSON_NOTE] : [])].join("\n")}] : [])]});
      if (job.voiceFeedback) await updateProgress();
      if (changedRules) store.put(rulesVersionKey,rulesVersion);
      markHanded(store,r.threadId,r.windowUpTo);
    }
    if (job.state==="submitted") {
      const events=await sdk.threads.events.list({threadId:r.threadId,afterSeq:String(job.cursor??0),limit:"100",signal,
        types:["client/turn/requested","turn/input/accepted","item/started","item/completed","turn/completed"]});
      for (const e of events) {
        if (e.type==="client/turn/requested") {
          await requested(r.threadId,e.data,e.seq);
          if (job.broken) {
            if ((e.data as {retryOfRequestId?:string}).retryOfRequestId===job.carried) job.broken.begins=e.createdAt ?? Date.now();
            else job.broken.newer=true;
          }
        }
        if (e.scope.kind==="turn") {
          const turn=e.scope.turnId;
          if (e.type==="turn/input/accepted") {
            await acceptRequest(r.threadId,turn,e.data.clientRequestId,e.seq);
            // Its repeat has begun: work goes on under this message.
            if (job.broken && routes.repeatOf(r.threadId,e.data.clientRequestId)===job.carried) {
              delete job.broken; job.queuedAt=e.createdAt ?? Date.now(); job.startedAt=Date.now();
            }
            if (job.turnSeen?.turn!==turn) job.turnSeen={turn,at:e.createdAt ?? 0};
            if (job.turnId===turn && job.answer!==undefined && !job.interim) job.joined=true;
          }
          const chain=e.type==="turn/completed" ? new Map(routes.requestIds(r.threadId,turn).map(id=>[id,routes.repeatOf(r.threadId,id) ?? id])) : undefined;
          const here=(request=job.token && routes.requestOf(job.token))=>!!chain && (!!request && chain.has(request) || !!job.carried && [...chain.values()].includes(job.carried));
          if (e.type==="turn/completed" && e.data.status==="failed" && here()) {
            const next=await limit.after(r.threadId,chain!,e.createdAt ?? Date.now());
            if (signal.aborted) return;
            if (next==="later") {store.put(key,job); continue jobs;}   // BB decides about a repeat in a moment: read again
            if (next) {
              await keepBroken(key,job,turn,e,next);
              job.cursor=e.seq; if (e.seq>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,e.seq);
              continue;
            }
          }
          if (e.type==="turn/completed" && e.data.status==="completed" && here()) limit.worked(r.threadId);
          const label=job.busyLabel;
          if (job.retryAfterPlugin) {
            if (label && routes.sameTask(routes.busyAnswer(r.threadId,turn,label),dest)) {
              const item=e.type==="item/completed" ? e.data.item : undefined;
              const body=item?.type==="agentMessage" && !item.parentToolCallId ? busyAnswerText(item.text,label) : undefined;
              const result=body && stripTelegramMarkers(body).trim();
              if (result && result!==NO_REPLY) {
                job.answer=body; job.turnId=turn; job.state="ready";
              } else if (e.type==="turn/completed") {
                job.answer=finalUnavailable; job.stage="failed"; job.state="ready";
              }
            }
            job.cursor=e.seq; if (e.seq>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,e.seq);
            if (job.state==="ready") break;
            continue;
          }
          const exact=routes.destination(r.threadId,turn);
          let ownsFinal=routes.sameTask(exact,dest);
          if (r.updateId>0 && (label || !exact) && (e.type==="turn/completed" || e.type==="item/completed")) {
            const disposition=await finalFor(r,turn,e.seq);
            ownsFinal=disposition==="deliver";
            if (disposition==="covered" && e.type==="turn/completed") {
              job.turnId=turn; job.answer=NO_REPLY; job.state="ready";
            }
          }
          if (label && routes.busyAnswer(r.threadId,turn,label)) {
            // This message joined a running turn: its answer is the enclosed one.
            const enclosed=e.type==="item/completed" && e.data.item.type==="agentMessage" && !e.data.item.parentToolCallId ?
              busyAnswerText(e.data.item.text,label) : undefined;
            // The same message may carry the turn's own answer outside the block: the watch keeps it as the final.
            const outside=enclosed && e.type==="item/completed" && e.data.item.type==="agentMessage" ? splitBusyAnswers(e.data.item.text).rest : "";
            if (enclosed) {
              markPromiseDelivered(store,r.threadId,label,enclosed);
              job.turnId=turn; job.answer=enclosed; job.state="ready";
              // The turn goes on after this answer: if a subthread's completion joins it, its final is that result.
              // The watch follows the rest of the turn: further answers with this label always; the unlabelled final
              // only when the turn is this message's (checked again when the turn ends).
              // Every message has a watch of its own: the answer to the next one does not end the waiting for this one's result.
              store.put(`group:turn-watch:${botId}:${r.threadId}:${turn}:${label}`,{threadId:r.threadId,turn,afterSeq:e.seq,
                route:r,ownerId:job.ownerId,revision:job.revision,at:Date.now(),labelAt:e.createdAt,taskId:job.taskId,replyTo:job.replyTo,
                label,labelled:enclosed,...(stripTelegramMarkers(outside).trim() && {final:outside})} satisfies TurnWatch);
            }
            else if (e.type==="turn/completed" && !ownsFinal) {
              // The turn ended without that answer: send the message again, in turn order — unless the bot has already
              // replied to it (С105): then it is answered and not given twice.
              // The bot's own «⏳» line under the message is not an answer to it. A turn stopped by a person is not taken up again.
              if (answeredBeyond(r,job.progressId) ||
                  e.data.status==="interrupted" && await stoppedByPerson(args=>sdk.threads.events.list({...args,signal}),r.threadId,e.seq)) {job.turnId=turn; job.answer=NO_REPLY; job.state="ready";}
              else {
                dropProgress(job); job.busyOnce=true; delete job.busyLabel; job.state="pending";
                // Only the last answer of a turn asked for from this very place comes here: another thread's or an event's stays
                // unseen. Who began the turn is read from BB: the bridge may know only what joined it.
                const first=e.data.status==="completed" ? await starterRequest(r.threadId,turn,e.seq) : undefined, from=first ? routes.routeOf(r.threadId,first) : undefined;
                const told=from?.kind==="telegram" && !routes.cancelled(from) && from.chatId===r.chatId && (from.topicId ?? 0)===(r.topicId ?? 0);
                if (told) job.unanswered=true; else job.resendLost=true;
              }
            }
          }
          if (job.state==="submitted" && ownsFinal) {
            job.started=true;
            if (e.type==="item/started" && GROUP_TOOL_ITEMS.has(e.data.item.type)) {
              job.step=stepLabel(e.data.item as never);
              // 0.9.77: work went on after the agent's message — if it writes again, that message was interim.
              if (job.turnId===turn && job.answer!==undefined) job.interim=true;
            }
            if (e.type==="item/completed" && e.data.item.type==="agentMessage" && !e.data.item.parentToolCallId) {
              const text=e.data.item.text;
              const {answers,rest}=splitBusyAnswers(text);
              if (!job.agentLine && (r.updateId<=0 || answers.length>0 || !await pluginJoined(r.threadId,turn,e.seq)))
                job.agentLine=firstLine(stripTelegramMarkers(text).replace(/\[\/?telegram-answer(?::[a-f0-9-]+)?\]/g,"").trim()) || undefined;
              // Answers to other messages that joined this turn are not this message's answer; the text outside their
              // blocks is, wherever the blocks stand (a block and the answer often come as one message). A message of
              // blocks only leaves the answer as it was.
              const own=label ? busyAnswerText(text,label) : undefined;
              const mine=own ?? (rest===text ? text : stripTelegramMarkers(rest).trim() ? rest : undefined);
              if (job.interim) {delete job.answer; delete job.interim; delete job.joined;}
              const silent=(answer:string|undefined)=>[NO_REPLY,""].includes(stripTelegramMarkers(answer ?? "").trim());
              if (mine && !(job.joined && silent(mine) && !silent(job.answer))) {job.turnId=turn; job.answer=mine; job.answerSeq=e.seq; delete job.joined;}
            }
            if (e.type==="turn/completed") {
              const wrote=store.get<{chat:number;topic:number;at:number;sent?:{t:string;at:number}[]}>(sentInTurnKey(r.threadId));
              const here=!!wrote && wrote.chat===r.chatId && wrote.topic===(r.topicId ?? 0);
              const final=job.turnId===turn ? sameWords(stripTelegramMarkers(job.answer ?? "").replace(/\[\/?telegram-answer(?::[a-f0-9-]+)?\]/g,"")) : "";
              // The final answer repeats what the agent already sent here in this turn: no second copy. An interim
              // message («взял, будет готово через 10 минут») never hides the real result («Готово.»): a part only
              // counts as a repeat for a long answer, and only texts sent during this task count.
              // Only an exact repeat (words, without spacing and formatting) of what the agent sent here during this
              // very turn is skipped; a lost answer is worse than a double one, so any doubt publishes.
              const since=Math.max(job.submittedAt ?? 0,job.turnSeen?.turn===turn ? job.turnSeen.at : 0);
              const sentNow=(wrote?.sent ?? []).filter(x=>x.at>=since);
              // A deferred task the bridge started itself (no person waiting): any send here in it is the answer.
              // The owner's answer to a group's question is a person's turn: only an exact repeat is skipped.
              const repeated=(here && (job.followUp ? sentNow.length>0 : !!final && sentNow.some(x=>x.t===final))) ||
                (!!final && !localArtifacts(job.answer ?? "",{relative:true}).length && (ownSends(store,r.threadId,{chat:r.chatId,topic:r.topicId},job.submittedAt).includes(final) ||
                  sameWords(promisedWords(store,r.threadId,r,job.submittedAt) ?? "")===final));
              if (e.data.status!=="completed") {job.answer=await failedTurnLine({store,sdk,bot:botId,owner,transport,signal},r.threadId,turn); job.stage="failed";}
              else if (repeated) job.answer=NO_REPLY;
              // С79: no service line; the reaction stays. Silence only when the agent gave this message nothing: its
              // text outside other messages' answer blocks is taken above, so a mixed message never ends here.
              else if (job.turnId!==turn || !job.answer?.trim()) job.answer=NO_REPLY;
              // An answer written before the notice came is this message's own: it goes as it is.
              else if (r.updateId>0 && job.answer.trim()!==NO_REPLY && await pluginJoined(r.threadId,turn,job.answerSeq ?? e.seq)) {
                store.put(key,{...requestFinal(job),progressId:job.progressId});
                continue jobs;
              }
              store.waiting?.completed(r.threadId,turn,e.data.status==="completed" && here && job.answer===NO_REPLY);
              job.state="ready";
            }
          }
          // Its own turn ended, but another message that joined the turn took the final: this one is closed below once
          // the thread has been quiet a while (19.12: such a message stayed «in work» for three weeks).
          else if (job.state==="submitted" && !label && e.type==="turn/completed" && job.turnId===turn)
            job.turnEndedAt=e.createdAt ?? Date.now();
          // It had joined the turn that failed, and the repeat ended with the final of another message. The same person's
          // final answered both; anybody else's message is given again.
          if (job.state==="submitted" && !label && !ownsFinal && job.carried && !job.broken && e.type==="turn/completed" && e.data.status==="completed" && here()) {
            const to=routes.routeOf(r.threadId,job.carried);
            if (answered(r) || to?.kind==="telegram" && store.get<number>(turnAuthorKey(r.threadId,to.updateId))===r.senderId) {
              job.turnId=turn; job.answer=NO_REPLY; job.state="ready";
            } else again(job);
          }
        }
        job.cursor=e.seq; if (e.seq>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,e.seq);
        if (job.state!=="submitted") break;
      }
      if (job.state==="submitted" && events.length<100 && await takeBack(job)) {store.put(key,job); continue;}
      if (job.broken && job.state==="submitted") {
        if (events.length<100) await watchRepeat(job);
        store.put(key,job);
        if (job.state==="submitted") continue;
      }
      // A message the thread never took up (no turn, the thread idle) is given once more, then closed honestly.
      if (job.retryAfterPlugin && job.state==="submitted" && events.length<100 && Date.now()-(job.submittedAt ?? 0)>LOST_SUBMIT_MS) {
        // Still in BB's queue behind a schedule's run: not lost, it will be answered.
        const queue=job.token ? await sdk.threads.queuedMessages?.list({threadId:r.threadId}).catch(()=>null) : undefined;
        if (queue===null) continue;
        if (queue?.some(row=>JSON.stringify(row).includes(job.token!))) {job.submittedAt=Date.now(); store.put(key,job); continue;}
        job.answer=finalUnavailable; job.stage="failed"; job.state="ready";
      }
      // A message never taken up, or whose turn ended with no answer of its own (its final went to another message of
      // the same turn), is closed once the thread has been quiet a while: never left «in work» for good.
      const quietSince=Math.max(job.submittedAt ?? 0,job.turnEndedAt ?? 0,job.queuedAt ?? 0);
      if (!job.retryAfterPlugin && job.state==="submitted" && events.length<100 && (!job.turnId || !job.busyLabel) &&
          Date.now()-quietSince>LOST_SUBMIT_MS) {
        const t=await sdk.threads.get({threadId:r.threadId,signal}).catch(()=>undefined);
        // On the employee's pause the thread is quiet by design: nothing is lost, nothing is closed.
        const queue=job.token && !job.turnId ? await sdk.threads.queuedMessages?.list({threadId:r.threadId}).catch(()=>null) : undefined;
        if (queue===null) continue;   // not known whether it waits there: asked again on the next pass
        if (queue?.some(row=>JSON.stringify(row).includes(job.token!))) {job.queuedAt=Date.now(); store.put(key,job); continue;}
        if (t && (t as {status?:string}).status!=="active" && !await isPaused()) {
          // A day and more: closed silently with a line in the log — nobody is written to about an old message.
          if (Date.now()-(job.submittedAt ?? 0)>LOST_OLD_MS) {
            logLine(`group message closed without its own answer: chat=${r.chatId} topic=${r.topicId} message=${r.messageId} `+
              `thread=${r.threadId} given=${new Date(job.submittedAt ?? 0).toISOString()} replied=${answered(r)}; older than a day, nothing said in the chat`);
            delete job.progressId;   // its old «⏳» line stays as it is: the chat is not touched
            finish("done",undefined,"lost_old");
            continue;
          }
          // Given into a running turn, a message has no turn of its own: BB is asked whether it has the request at all.
          if (job.untaken) {delete job.untaken; store.put(key,job);}
          if (!job.turnId && job.token) {
            const asked=await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"100",signal,types:["client/turn/requested"]}).catch(()=>null);
            if (!asked) continue;   // not known: asked again on the next pass
            // Claimed only when everything asked since the message was given has been read.
            const oldest=asked.at(-1), whole=asked.length<100 || (oldest!.createdAt ?? Infinity)<(job.submittedAt ?? 0);
            if (whole && !asked.some(e=>JSON.stringify(e.data ?? null).includes(job.token!))) {job.untaken=true; store.put(key,job);}
          }
          // The bot's own «⏳» line under the message is not an answer to it.
          if (job.turnId ? answeredBeyond(r,job.progressId) : answered(r)) {job.answer=NO_REPLY; job.state="ready";}
          else if (!job.resubmitted) {
            job.resubmitted=true; job.busyOnce=true; job.resendLost=true; delete job.busyLabel; delete job.submittedAt;
            delete job.turnId; delete job.turnEndedAt; delete job.answer; delete job.interim; delete job.started; job.state="pending";
          }
          else {job.answer="Это сообщение у меня потерялось и осталось без ответа — повторите его, пожалуйста."; job.stage="failed"; job.state="ready";}
        }
      }
      store.put(key,job);
      // On the employee's pause a message waiting for its end shows only the «seen» sign; the live line comes when
      // its turn really starts.
      if (job.state==="submitted" && !job.retryAfterPlugin && (job.started || !await isPaused())) await updateProgress();
    }
    // С45: the bridge's service reaction over the chosen one: a question, a refusal or a failure.
    if (job.state==="ready" && job.stage && !job.stageShown && r.updateId>0) {
      store.put(reactionKey,job.stage); job.stageShown=true; store.put(key,job);
      await react(reactTg,r.chatId,r.messageId,SERVICE_REACTIONS[job.stage]);
    }
    // NO_REPLY means "say nothing" in any group turn, not only in a scheduled check: the reaction stays as the sign.
    if (job.state==="ready" && stripTelegramMarkers(job.answer ?? "").trim()===NO_REPLY) {
      if (job.unanswered) logLine(`group message ${r.messageId}, put to the agent again: ${answeredBeyond(r,job.progressId) ? "answered" : "the agent holds it answered already"}`);
      finish("done");continue;
    }
    let sendingFiles=true;   // the answer's files go first; a refusal there may be about media only
    let onWay:{paths:string[];image?:boolean;set?:true}|undefined;   // the file, or the set, that is being sent
    const went=(path:string)=>{job.filesWent=[...(job.filesWent??[]),path];};
    if (job.state==="ready") try {
      // Ready jobs may be resumed long after submission, including between reply parts.
      if (!allowed()) {finish("revoked");continue;}
      if (!executor) {
        // An archived thread's ready answer still goes out: a person waits for it, and the thread is not needed for that.
        const thread=await sdk.threads.get({threadId:r.threadId,signal});
        if (thread.deletedAt) throw Error("thread_not_found");
        if (!belongsToGroup(thread)) {finish("revoked");continue;}
      }
      const outputRoot=async()=>{
        const thread=await sdk.threads.get({threadId:r.threadId,signal});
        if (!belongsToGroup(thread) || !thread.environmentId) throw Error("missing_environment");
        const env=await sdk.environments.get({environmentId:thread.environmentId,signal});
        // Without a configured file host the thread's own environment is used: the bridge reads it locally.
        if (!env.path || (fileHostId && env.hostId!==fileHostId)) throw Error("group_export_host_mismatch");
        return env.path;
      };
      let text=stripTelegramMarkers(job.answer!);
      // A link relative to the thread's folder (outputs/<task>/…, as the task note says) is that folder's file: it is
      // resolved there, never sent on as a bare local path (19.12: a picture reached the topic as its file name only).
      if (!executor && localArtifacts(text,{relative:true}).some(link=>link.relative)) {
        const root=await outputRoot().then(path=>realpath(path)).catch(()=>"");
        if (root) text=absoluteArtifactLinks(text,root,path=>{try {return statSync(path).isFile();} catch {return false;}});
      }
      // Files are forbidden here but text is not: the answer goes as text, its attachments named as not sent.
      if (job.noFiles) for (const link of localArtifacts(text)) text=job.filesWent?.includes(link.path) ? withoutArtifactLink(text,link) : text.replace(link.markdown,(link.label ? link.label+" " : "")+"(вложение не отправлено: нет права на файлы)");
      // A link to a file not of this conversation is not attached: the agent is told where to copy it and sends it
      // itself (the owner's own forum is not limited).
      const refused:string[]=[];
      if (mayAttach && !executor && !policy.ownerSharedProject)
        for (const link of localArtifacts(text))
          if (!await mayAttach(r.threadId,{chatId:r.chatId,topicId:r.topicId,privateChat:!!policy.privateChat},link.path)) {
            refused.push(link.path); text=text.replace(link.markdown,link.label || "");
          }
      if (refused.length && !job.refusedNotified) {
        job.refusedNotified=true; store.put(key,job);
        const dir=job.taskId ? "outputs/"+job.taskId.slice(0,8)+"/" : "outputs/ (новым файлом в этом ходе)";
        const target=policy.privateChat ? "--person "+r.chatId : "--chat "+r.chatId+(r.topicId ? " --topic "+r.topicId : "");
        await sdk.threads.send({threadId:r.threadId,mode:"queue-if-active",input:[{type:"text",mentions:[],text:
          `[Мост ${messengerName()}] Файл(ы) из ответа не ушли в чат: они не из этого разговора — `+refused.join(", ")+
          ". Скопируй их в "+dir+" и пришли командой bb telegram-projects send "+target+" --file <путь>. Ответ человеку не повторяй."}]}).catch(()=>undefined);
      }
      const artifacts=localArtifacts(text);
      const caption=routedCaption(text,artifacts);
      // С106: after an edit in this turn, in this chat and topic, the answer is a reply to the edited message.
      const edited=store.get<{chat:number;topic:number;message:number;at:number}>(editedInTurnKey(r.threadId));
      const afterEdit=edited && edited.chat===r.chatId && edited.topic===r.topicId && edited.at>=(job.submittedAt ?? 0) ? edited.message : undefined;
      // Kept on the job, so the rest of a delivery resumed on the next pass also replies to the edited message.
      if (afterEdit) {job.replyTo??=afterEdit; store.put(key,job); store.del(editedInTurnKey(r.threadId));}
      // A turn the bridge gave without a message (the bot was just added) is a plain message, not a reply.
      const reply={chatId:r.chatId,topicId:r.topicId,replyTo:job.replyTo ?? (r.messageId>0 ? r.messageId : undefined)};
      const byPath=new Map(artifacts.map(link=>[link.path,link]));
      const unique=[...byPath.values()];
      const links=artifacts.filter(link=>routedArtifactKind(byPath.get(link.path)!)!=="image");
      const paths=[...unique.filter(link=>routedArtifactKind(link)==="pdf"),
        ...unique.filter(link=>routedArtifactKind(link)==="document").slice(0,job.noAlbum ? 10 : 3)].map(link=>link.path);
      const albumType=albumKind(unique,link=>routedArtifactKind(link)==="image"?"photo":"document");
      if (albumType && !job.noAlbum && (job.albumSent || (!job.pdfIndex && !job.imageIndex))) {
        if (!job.albumSent) {
          const files:AlbumMedia[]=[];
          try {
            const workspace=executor ? undefined : await outputRoot();
            for (const link of unique) {
              if (!allowed()) break;
              const kind=routedArtifactKind(link);
              const path=link.path;
              const source=kind==="document" ? job.opaqueFiles?.find(file=>opaqueFileReference(file)===path) : undefined;
              const result=executor ? await executor[kind](job.executionToken!,path,signal) :
                kind==="image" ? await readGroupImage(workspace!,path) :
                kind==="pdf" ? await readGroupPdf(workspace!,path) :
                source ? {name:source.name,document:new Blob([new Uint8Array((await readOpaqueAttachment(source)).bytes)],
                  {type:"application/octet-stream"})} : await readGroupDocument(workspace!,path);
              files.push({kind:albumType,name:result.name,data:"photo" in result ? result.photo : result.document,
                caption:albumCaption(link.label,result.name)});
            }
          } catch {
            if (signal.aborted) return;
          }
          {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");continue;} if (safe==="retry") {deferVerify();continue;} clearVerify();}
          if (files.length!==unique.length) {
            job.answer="Не удалось подготовить все вложения альбома.";
            store.put(key,job);
            continue;
          }
          const end=beginTopicSend(store,botId,r.chatId,r.topicId);
          try {
            store.put(key,{...job,state:"sending"});
            onWay={paths:unique.map(link=>link.path),set:true};
            const sent=await sendAlbum(transport(r.chatId),{...reply,replyTo:reply.replyTo ?? 0},files);
            job.albumSent=sent.messageIds;
            store.put(key,job);
          } finally {end();}
        }
        text=withoutArtifactLinks(text,artifacts).trim();
        if (!text) {finish("done",job.albumSent.at(-1));continue;}
      }
      for (let i=job.albumSent ? paths.length : job.pdfIndex??0;i<paths.length;i++) {
        let document;
        const path=paths[i];
        if (job.filesWent?.includes(path)) {job.pdfIndex=i+1; continue;}
        const kind=routedArtifactKind(byPath.get(path)!);
        try {
          if (executor) {
            if (!job.executionToken) throw Error("missing_isolated_receipt");
            document=await executor[kind==="pdf"?"pdf":"document"](job.executionToken,path,signal);
          } else if (kind==="pdf") document=await readGroupPdf(await outputRoot(),path);
          else {
            const source=job.opaqueFiles?.find(file=>opaqueFileReference(file)===path);
            if (source) {
              const {bytes}=await readOpaqueAttachment(source);
              document={name:source.name,document:new Blob([new Uint8Array(bytes)],{type:"application/octet-stream"})};
            } else document=await readGroupDocument(await outputRoot(),path);
          }
        } catch {
          if (signal.aborted) return;
          job.failedPdfs=[...(job.failedPdfs??[]),paths[i]];
          job.pdfIndex=i+1;
          store.put(key,job);
          continue;
        }
        {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");break;} if (safe==="retry") {deferVerify();continue jobs;} clearVerify();}
        store.put(key,{...job,state:"sending"});
        const docPayload=(html:boolean)=>outboundMessagePayload({...reply,text:caption!==undefined ? (html ? caption : plainFromHtml(caption)) :
          (kind==="pdf" && artifacts.length>1 ? document.name.slice(0,900) : undefined),html:html && caption!==undefined,
          file:{kind:"document",name:document.name,data:document.document}});
        onWay={paths:[path]};
        const sent=await sendCaptioned(transport(r.chatId),docPayload,caption!==undefined);
        if (!Number.isSafeInteger(sent?.message_id) || !sent.document?.file_id) throw Error("missing_document_receipt");
        job.pdfIndex=i+1; went(path);
        if (caption) {job.captionSent=true;store.waiting?.delivered(r.chatId,r.topicId,sent.message_id,plainFromHtml(caption));}
        store.atomic(()=>{
          if (kind==="pdf" && job.taskId) store.put("group:completed-pdf:"+job.taskId,sent.message_id);
          if (kind==="pdf" && "sha256" in document && "path" in document) store.put(`group:pdf:${botId}:${r.chatId}:${r.topicId}:${sent.message_id}`,{
            owner,threadId:r.threadId,path:document.path,sha256:document.sha256,fileId:sent.document.file_id});
          store.put(key,job);
        });
      }
      if (!store.get(key)) continue;
      if (!allowed()) {finish("revoked");continue;}
      // Not sent: a link inside a sentence keeps its words with a note; a link on its own line becomes the note.
      const unsent=(link:typeof artifacts[number],what:string)=>(inline:boolean)=>
        inline && artifactWords(link) ? artifactWords(link)+" ("+what.toLowerCase().replace(/\.$/,"")+")" : what;
      for (const link of links) text=withoutArtifactLink(text,link,
        !paths.includes(link.path) || job.failedPdfs?.includes(link.path) ? unsent(link,"Вложение недоступно для отправки.") : undefined);
      const imageLinks=artifacts.filter(link=>routedArtifactKind(byPath.get(link.path)!)==="image");
      const images=[...new Set(imageLinks.map(link=>link.path))];
      for (let i=job.albumSent ? images.length : job.imageIndex??0;i<images.length;i++) {
        if (job.filesWent?.includes(images[i])) {job.imageIndex=i+1; continue;}
        let image;
        try {
          if (executor) {
            if (!job.executionToken) throw Error("missing_isolated_receipt");
            image=await executor.image(job.executionToken,images[i],signal);
          } else {
            image=await readGroupImage(await outputRoot(),images[i]);
          }
        } catch {
          if (signal.aborted) return;
          job.failedImages=[...(job.failedImages??[]),images[i]];
          job.imageIndex=i+1;
          store.put(key,job);
          continue;
        }
        {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");break;} if (safe==="retry") {deferVerify();continue jobs;} clearVerify();}
        store.put(key,{...job,state:"sending"});
        const photoPayload=(html:boolean)=>outboundMessagePayload({...reply,text:caption!==undefined && !html ? plainFromHtml(caption) : caption,
          html:html && caption!==undefined,file:{kind:"photo",name:image.name,data:image.photo}});
        onWay={paths:[images[i]],image:true};
        const sent=await sendCaptioned(transport(r.chatId),photoPayload,caption!==undefined);
        if (!Number.isSafeInteger(sent?.message_id) || !sent.photo?.length) throw Error("missing_photo_receipt");
        job.imageIndex=i+1; went(images[i]);
        if (caption) {job.captionSent=true;store.waiting?.delivered(r.chatId,r.topicId,sent.message_id,plainFromHtml(caption));}
        store.put(key,job);
      }
      if (!store.get(key)) continue;
      if (!allowed()) {finish("revoked");continue;}
      for (const link of imageLinks) text=withoutArtifactLink(text,link,
        job.failedImages?.includes(link.path) ? unsent(link,"Изображение недоступно для отправки.") : undefined);
      if (job.captionSent || !text.trim()) {finish("done");continue;}
      sendingFiles=false; onWay=undefined;
      // The same formatting as a private chat: bold, italic, lists, code and links; plain words if Telegram rejects it.
      const parts=renderTelegramParts(cleanAssistantText(text).trim());
      for (let i=job.part??0;i<parts.length;i++) {
        {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");break;} if (safe==="retry") {deferVerify();continue jobs;} clearVerify();}
        store.put(key,{...job,state:"sending",part:i});
        const send=(html:boolean)=>{
          const {method,body}=outboundMessagePayload({...reply,replyTo:i===0 ? reply.replyTo : undefined,text:html ? parts[i] : plainFromHtml(parts[i]),html});
          return transport(r.chatId)(method,body);
        };
        const sent=await send(true).catch(error=>{
          if (error instanceof TelegramFailure && error.code==="telegram_400") return send(false);
          throw error;
        });
        if (job.taskId && Number.isSafeInteger(sent?.message_id))
          store.put(`group:task-message:${botId}:${r.chatId}:${r.topicId}:${sent.message_id}`,job.taskId);
        if (i+1===parts.length) {finish("done",sent?.message_id);store.waiting?.delivered(r.chatId,r.topicId,sent?.message_id,text);}
        else {job.part=i+1; store.put(key,{...job,state:"ready",part:i+1});}
      }
    } catch (error) {
      // Certainly not sent (asked to wait, or no connection was made): `job` still holds what is left to send. For a day.
      if (sendLater(error) && store.get(key)
          && Date.now()-(job.sendFirstAt ??= Date.now())<86400_000) {
        job.sendRetryAt=Date.now()+1000*error.retryAfter;
        store.put(key,job);
        continue;
      }
      // A set that was not taken as one, or only its beginning: the rest goes one by one, what is there is not repeated.
      if (error instanceof TelegramFailure && onWay?.set && store.get(key) && (error instanceof PartlySent ||
          !error.ambiguous && !["telegram_rights","telegram_403"].includes(error.code) && !replyGone(error))) {
        if (error instanceof PartlySent) onWay.paths.slice(0,error.went).forEach(went);
        job.noAlbum=true; store.put(key,job);
        continue;
      }
      // Refused for good: it certainly did not arrive, and the same words would be refused again.
      if (error instanceof TelegramFailure && (error.notSent || !error.ambiguous || error instanceof PartlySent) && !["telegram_rights","telegram_403"].includes(error.code) && store.get(key)) {
        // The question was deleted by its author meanwhile: nobody waits for the answer.
        const gone=replyGone(error);
        if (!gone && !onWay) store.put(`group:unsure:${botId}:${r.updateId}`,{chatId:r.chatId,...(r.senderName && {senderName:r.senderName}),at:Date.now(),
          refused:error.code} satisfies Unsure);
        if (!gone && onWay) {
          // This file only; the others and the words still go. It is told once, when the answer is over (finish).
          job.filesRefused=true;
          const [path]=onWay.paths;
          if (onWay.image) {job.failedImages=[...(job.failedImages??[]),path]; job.imageIndex=(job.imageIndex??0)+1;}
          else {job.failedPdfs=[...(job.failedPdfs??[]),path]; job.pdfIndex=(job.pdfIndex??0)+1;}
          store.put(key,job); continue;
        }
        finish("done");
        continue;
      }
      // С113: Telegram does not let the bot write here (no right to post, removed from the chat) — the answer cannot be
      // delivered, and retrying forever helps nobody: one line to the curator (or the owner) says what is missing.
      if (!(error instanceof TelegramFailure) || error.ambiguous || !["telegram_rights","telegram_403"].includes(error.code)) throw error;
      // Only media may be forbidden (photos or documents) while text is allowed: once more as text, without files.
      if (error.code==="telegram_rights" && sendingFiles && !job.noFiles) {
        job.noFiles=true; store.put(key,job);
        if (r.chatId<0) await tellCannotAnswer(store,botId,owner,r,"files",transport);
        continue;
      }
      if (r.chatId<0) await tellCannotAnswer(store,botId,owner,r,error.code,transport);   // a private chat: the person blocked the bot
      finish("done");
    }
    } catch (error) {
      // The chat's thread is lost: this job can never go on, and one chat's loss must not stop the others.
      if (signal.aborted || !(error instanceof ThreadLost) && (!threadMissing(error) || !await threadGone(sdk,r.threadId,signal))) throw error;
      if (!store.channel) { if (await tellOwnerGone(store,botId,owner,r,transport)) finish("revoked",undefined,"thread_gone"); continue; }
      // A channel's chat goes on in a new conversation. What waited for the lost one is closed with it and counted in the line.
      const others=store.list<Job>(`group:in:${botId}:`).filter(row=>row.key!==key && row.value.route.threadId===r.threadId);
      // An answer made before the loss goes first, but only while the thread itself is there: a deleted one lets no answer out,
      // and two ready answers would wait for each other for ever.
      const goes=error instanceof ThreadLost;
      if (others.some(({value:o})=>o.state==="sending" || goes && o.state==="ready")) continue;
      const waiting=others.filter(({value:o})=>o.state==="pending" || o.state==="submitted" || o.state==="ready");
      if (!await tellOwnerGone(store,botId,owner,r,transport,`Следующее ${r.chatId<0 ? "обращение ко мне" : "сообщение"} там начнёт новый разговор.`,waiting.length)) continue;
      // All at once: closed messages with the old conversation still bound would close the next one without a word.
      store.atomic(()=>{ finish("revoked",undefined,"thread_gone"); for (const {key:other,value:{route:w,progressId}} of waiting) {
        store.put(`group:receipt:${botId}:${w.updateId}`,{state:"revoked",reason:"thread_gone",chatId:w.chatId,topicId:w.topicId,messageId:w.messageId,threadId:w.threadId});
        if (progressId) store.put(`group:cleanup:${botId}:${w.updateId}`,{chatId:w.chatId,messageId:progressId});
        store.del(`group:examples:${botId}:${w.updateId}`); store.del(other);
      } forgetLostThread(store,botId,r); });
    }
  }
}
