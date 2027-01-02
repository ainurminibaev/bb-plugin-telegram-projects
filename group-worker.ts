import {repliedLine,type Replied} from "./replied";
import {startOfRequest} from "./repeat-start";
import {answersFor,answerTo,carryOn as carryOnTurn,endOf,entryOf,finalOf,follow,joinNote,labelFor,noteJoined,RESULT_RULE,RESUME_MS,isWork,unsaid,unsaidNote,type Said,type Unsaid} from "./turn-entry";
import {carriedOnLine,failedTurnLine,tellOwnerLimit} from "./limit-notice";
import {answersAt,GONE_MS,LimitWait,lateNote,LOOK_MS,mayAskForOwner,quietFor,RESUME_NOTE,TURN_MS,WAITED_NOTE,type Next} from "./limit-wait";
import {ThreadLost,forgetLostThread,returnedThread,tellOwnerGone,tellOwnerStillAway,threadAway,threadBack,threadGone,threadIsAway,threadMissing,waitsForThread} from "./archived-thread";
import {messengerName} from "./channels/scope";
import {addressedRunActive,holdForSchedule} from "./schedule-delivery";
import {agentNameKey,chatModeKey,curators,otherAgentsInChat,topicMode,topicNote,type TopicModeRecord} from "./topic-mode";
import {DELETED,FAILED_CHECK_MS,LATER,UNSURE_CHECK_MS,saidNo,requestWith,tookIt,beginAnew,beginInstead,insteadOfDeleted,mayReplaceDeleted,type NewThread,clearLost,handoverNote,handoverWaits,TAIL_CHARS,handoverRead,keepRefusal,mayBeginAnew,noteRefusal,ownerDue,probing,refusal,refusalOver,leftAsIs,lostIn,sessionLost,succeed,successor,leadsAgain,UNNAMED,cleanWhy,whyWords,worthTelling,type Refusal} from "./lost-session";
import type {TailLine} from "./archive";
import {conversationMoved} from "./conversation-address";
import {handover,markHanded,markHandover,type TopicLine} from "./turn-window";
import {albumCaption,albumChanged,albumKind,deliverAlbumWarnings,sendAlbum,videoTypeOf,type AlbumMedia} from "./media-album";
import {beginTopicSend,isTopicPaused} from "./topic-lifecycle";
import {lineKey,lineOf,notHeld,startLine,takeLine} from "./late-line";
import {groupThreadMatches,isSharedOwnerPolicy,sharedGroupScopeKey,sharedGroupThreadKey} from "./group-binding";
import {isolatedFile,localFileInput,maxEncodedImages,maxGroupAttachments,readSavedImage,opaqueAttachmentInput,opaqueFileReference,readOpaqueAttachment,type ImageAttachment,type IsolatedAttachment} from "./group-attachments";
import {awaitProjectProposal} from "./owner-selection";
import {answerOfUpdate,groupAnswerAuthors} from "./owner-ask";
import {NO_REPLY} from "./group-result";
import {sendLater, tellUnsure, type Unsure} from "./unsure";
import {ownSends,sameWords,sentHere} from "./own-send";
import {sourcesVisible} from "./source-access";
import {randomUUID} from "node:crypto";
import {statSync} from "node:fs";
import {realpath} from "node:fs/promises";
import {groupExecutor} from "./isolated-client";
import {historyPrefix,topicPassages} from "./topic-search";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {absoluteArtifactLinks,artifactWords,cleanAssistantText,localArtifacts,renderTelegramParts,withoutArtifactLink,withoutArtifactLinks} from "./telegram-ux";
import {readGroupImage,readGroupPdf,readGroupDocument} from "./group-pdf";
import {asksColleague,outboundMessagePayload,plainFromHtml,videoOrFile,videoReceipt} from "./outbound-message";
import {hasColleagues,NO_RELAY_NOTE,NOT_PASSED,ofPerson,ofTurn,turnMayAsk} from "./colleague-ask";
import {leastTrusted,mayAskColleague,noteRepeat} from "./turn-askers";
import {holdRepeat} from "./repeat-people";
import {routedArtifactKind,routedCaption} from "./routed-message";
import {ReplyRoutes, splitBusyAnswers, stripTelegramMarkers} from "./reply-routing";
import {extractPromiseAnswers, markPromiseDelivered, normalizePromiseWords, promisedWords, resolvePromiseLabel, type PromiseWatch} from "./promise-labels";
import {voiceTranscripts} from "./archive";
import {askNotes} from "./send-command";
import {turnAuthorKey} from "./delete-command";
import {addToText, canInvokeGroup, contextMediaPrefix, withoutAdded, releaseGroupAlbums, type GroupAlbumScope, type GroupTopicPolicy, type Ingress} from "./ingress";
import type {SavedTelegramFile} from "./telegram-files";
import type {GroupExample} from "./ingress";
import {withoutDeleted} from "./deleted";
import {PartlySent,TelegramFailure,type Store,type Telegram} from "./model";
import {DISCLOSURE,accessModeKey,agentBots,agentRank,authorStatus,channelRule,activeGroupSettings,groupSettingsLog,peopleNote,permissionModeFor,rulesNote,effectiveGroupPolicy,senderRole,type PermissionMode} from "./rights";
import {aboutNote,dataByPeople} from "./channels/about";
import {forumName} from "./forum-defaults";
import {NON_LEADER_WAIT_MS,anyBotRepliedAfter,decideUnaddressed,type FastDecideChooser} from "./fast-decide";
import {voiceHeader,acknowledge,reactByMeaning,react,SERVICE_REACTIONS,stepLabel,firstLine,progressText,DEFAULT_REACTION_OPTIONS,type ReactionChooser,type ReactionOption,type Stage} from "./turn-feedback";

type GroupInput = Extract<Ingress,{kind:"group"}>;
/** The role its sender has in this chat. For an answer from another group its authors are judged, by this chat's settings: the least of them counts for all. */
function roleHere(store:Store,botId:number,owner:number|undefined,r:GroupInput,provider?:string) {
  const roles=(groupAnswerAuthors(store,r.threadId,{update:r.updateId}) ?? [r.senderId]).map(id=>senderRole(store,botId,owner,r.chatId,id,provider));
  return roles.find(role=>role==="none") ?? roles.find(role=>role==="member") ?? "access";
}
/** One rank for everybody whose words these are, or none. */
const rankOf=(store:Store,ids:readonly number[])=>{const [first,...rest]=ids.map(id=>agentRank(store,id)); return rest.every(one=>one===first) ? first : undefined;};
/** Its work was cut off in a thread that no longer leads the chat. */
const CUT_OFF="Работа по этому сообщению началась и оборвалась, а разговор пришлось начать новый. Что успело сделаться, я не вижу: проверьте и, если ещё нужно, напишите снова.";
/** A submitted message without a turn for this long, while its thread is idle, is lost. */
export const LOST_SUBMIT_MS=15*60_000;
/** The call that gave the message failed: BB is asked this soon whether it has it. Without an answer of BB itself the call may still be on its way. */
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

/**
 * The owner, or a group's curator, hears what goes wrong with a place. False: nobody got it. The owner hears it too when
 * the words for a curator only send there for the reason.
 */
export async function tellKeepers(store:Store,owner:number,chatId:number,text:(owner:boolean)=>string,transport:(chat:number)=>Telegram) {
  let told=false;
  for (const to of [...(chatId<0 ? curators(store).filter(id=>id!==owner) : []),owner]) {
    const words=text(to===owner);
    if (told && (to!==owner || !text(false).includes(UNNAMED))) continue;
    try { await transport(to)("sendMessage",{chat_id:to,text:words}); told=true; } catch { /* the next one */ }
  }
  return told;
}
export const placeWords=(store:Store,bot:number,r:{chatId:number;senderName?:string})=>r.chatId>0 ? `личном чате${r.senderName ? " с "+r.senderName : ""}`
  : `«${store.get<{title?:string}>(`visibility:${bot}:group:${r.chatId}`)?.title ?? String(r.chatId)}»`;
const tellWhy=(store:Store,bot:number,owner:number,r:{chatId:number;senderName?:string},what:(owner:boolean)=>string,transport:(chat:number)=>Telegram)=>
  tellKeepers(store,owner,r.chatId,own=>`Не могу ответить в ${placeWords(store,bot,r)}: ${what(own)}`,transport);

/** The message to reply to was deleted. */
const replyGone=(error:TelegramFailure)=>/message to be replied not found/i.test(error.detail);
/** Every message the job's answer is for. */
const asksOf=(job:Job)=>[...new Set([job.route.messageId,...(job.asks ?? [])])].filter(id=>id>0);
const alsoFor=(job:Job,ids:number[])=>{const all=[...new Set([...asksOf(job),...ids])]; if (all.length>1) job.asks=all;};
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
  const same=store.list<Job>(`group:in:${botId}:`).filter(({value:j})=>j.state==="pending" && j.ownerId===job.ownerId &&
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
  /** The message this answer goes under, when it is not its own: the latest of several, or one the agent edited (С106). */
  replyTo?:number;
  /** The other messages this answer is for: when the one it goes under is deleted, it goes under the latest of the rest. */
  asks?:number[];
  /** Of those, the ones Telegram no longer has. */
  deleted?:number[];
  /** When the message was given to the thread; a submitted message without a turn does not live forever. */
  /** The turn read last and when it took its first request: what was sent before it is another turn's. */
  turnSeen?:{turn:string;at:number};
  /** BB never took this message, so the bot's own «⏳» line under it is not an answer. */ untaken?:true;
  /** For a press: the last reply under the question before the press was given to the agent. For a request that waited for
   * its author's access: the last of the bridge's own lines under it. */ repliedBefore?:number;
  /** Asked before its author had access (access-ask.ts): when it was written. */ late?:number;
  /** A colleague agent's message that waited for a person's decision (agent-chain.ts). */ held?:true;
  /** The call that gave it to BB failed: when, why, and whether BB itself said so. */ giveFailed?:{at:number;why:string;said?:true;next?:number};
  submittedAt?:number; resubmitted?:boolean; started?:boolean; refusedNotified?:boolean;
  executionToken?:string; executorRetryAt?:number; verifyRetryAt?:number; verifyFailures?:number; verifyFirstAt?:number;
  /** The answer certainly did not leave: when to send it again, and since when it is being tried. */
  sendRetryAt?:number; sendFirstAt?:number;
  fastDecideState?:"waiting"|"pass"|"drop"; fastDecideWaitUntil?:number;
  pdfIndex?:number; failedPdfs?:string[];
  albumSent?:number[];
  imageIndex?:number; failedImages?:string[];
  opaqueFiles?:SavedTelegramFile[]; captionSent?:true;
  cursor?:number; turnId?:string; answer?:string; part?:number; /** The answer says that a colleague was not asked. */ notPassed?:true;
  /** It joined a running turn: the turn's one «⏳» line is under the message that began it. */ joined?:true;
  /** Since when a turn that is only starting is waited for, to join it. */ entryAt?:number;
  /** The message goes again because its answer did not reach the person: the agent is told so. */
  resendLost?:true;
  /** Its turn ended in silence after words that went nowhere: the message goes once more, with a question about them. */ unsaid?:Unsaid;
  /** An answer to a question the agent did not get: the first request of the turn that asked, it goes on with that one. */ goesOn?:string;
  /** С158: its turn failed and BB repeats it: the message stays, and the repeat's answer is its answer. */
  broken?:{turn:string;at:number;limit?:true;until?:number;/** Something else was asked for since. */newer?:true;/** BB asked for the repeat; its machine has not taken it yet. */begins?:number;lookAt?:number;goneAt?:number};
  /** The first request of the chain BB repeats for this message. */ carried?:string;
  /** Kept back while the limit is closed; `openAt` — it is open, the thread's repeat goes first. */ waited?:true; openAt?:number;
  /** Given again after a turn that was cut off. */ resume?:true;
  /** When this message was first seen here. */ seenAt?:number;
  /** The bridge's line that the limit is used up: no answer to the message. 0 — sent, its number is not known. */ limitLine?:number;
  /** Its «⏳» lines of attempts the limit ended, and earlier lines about the limit: no answer either. */ oldProgress?:number[];
  /** The turn was cut off while Telegram was still taking its «⏳» line: the number, when it comes, goes to oldProgress. */ lateLine?:true;
  /** Kept back: not looked at again before this. */ checkAt?:number;
  /** The mark of this message in BB: found in its queue, the message is waiting there, not lost. */
  token?:string; queuedAt?:number;
  /** С45/С46: the visible sign and the live status of this message. */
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
/** Said with a message sent again because the answer to it did not reach the person, so the agent does not take its
 * earlier answer for delivered and stay silent. */
export const RESEND_LOST_NOTE="Это сообщение передаётся повторно: ответ на него до человека не дошёл. Если ты уже отвечал на него, "+
  "тот ответ не доставлен — ответь на него заново обычным итогом.";
/** What the agent has said in a turn, read by whichever message of the turn comes first, and whose message its final answers. */
type TurnSaid=Said&{upTo:number;since?:number;holder?:number;at0:number;/** When BB was asked to carry the turn on. */asked?:number};
const turnSaidKey=(threadId:string,turn:string)=>`group:said:${threadId}:${turn}`;
/** A turn that is only starting is waited for this long, to join it; then the message goes by itself. */
const ENTRY_WAIT_MS=10_000;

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
    leadsAgain(store,threadId);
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

/**
 * The same conversation led by another thread, because the former one's session is lost. Only the thread changes: the
 * people, their rights, the settings, the remembered context and the waiting messages are what they were, so the
 * revision stays too. bindGroupTopic is for a binding somebody chose anew.
 */
export function handTopicTo(store:Store,policy:GroupTopicPolicy,threadId:string) {
  const key=`group:policy:${policy.chatId}:${policy.topicId}`, next={...policy,threadId};
  store.atomic(()=>{
    validateGroupTopicBinding(store,next,policy.projectId!);
    conversationMoved(store,{channel:"telegram",chat:policy.chatId,topic:policy.topicId},policy.threadId,threadId);
    if (policy.ownerSharedProject) store.put(sharedGroupThreadKey(threadId),true);
    store.put("group:thread:"+threadId,key);
    store.put(key,next);
    const own=`employee:conversation:thread:${policy.botId}:${policy.chatId}:${policy.topicId}`, made=store.get<{threadId?:string}>(own);
    if (made?.threadId===policy.threadId) store.put(own,{...made,threadId});
    succeed(store,policy.threadId,threadId);
  });
}

/** The conversation of a lost session goes on: in the same thread with a new session, else in a new thread. False: not now. */
export async function leaveLost({store,sdk,signal,logLine,moved}:{store:Store;sdk:BbPluginApi["sdk"];signal:AbortSignal;logLine:(line:string)=>void;moved?:(chatId:number)=>void},
  policy:GroupTopicPolicy,at:number) {
  const from=policy.threadId, topicKey=`group:policy:${policy.chatId}:${policy.topicId}`;
  if (successor(store,from)!==from) return true;
  if (policy.isolated || !policy.projectId) return false;
  const cleared=await clearLost(store,sdk.threads,from,at);
  if (cleared==="cleared") {logLine(`the session of ${from} is lost: the thread goes on with a new one`); return true;}
  if (cleared==="later" || cleared==="left") return false;
  const thread=await sdk.threads.get({threadId:from,signal});
  if (thread.deletedAt || !groupThreadMatches(store,policy,thread.projectId)) return false;
  if (!mayBeginAnew(store,from)) return false;
  const to=await beginAnew(store,sdk.threads,thread,"accept-edits",signal);
  const now=store.get<GroupTopicPolicy>(topicKey);
  if (!to || signal.aborted || now?.threadId!==from || now.revision!==policy.revision || now.projectId!==policy.projectId) return false;
  handTopicTo(store,now,to);
  logLine(`the session of ${from} is lost: the conversation of chat=${policy.chatId} topic=${policy.topicId} goes on in ${to}`);
  moved?.(policy.chatId);
  return true;
}

type Replacing={store:Store;sdk:BbPluginApi["sdk"];signal:AbortSignal;logLine:(line:string)=>void;moved?:(chatId:number)=>void;
  /** The new thread for this place, as for a new conversation. */ anew?:(policy:GroupTopicPolicy)=>Promise<NewThread>;
  verifyOwnerForum?:(policy:GroupTopicPolicy)=>Promise<boolean|"retry">};
/**
 * The conversation's thread was deleted in BB: another one takes its place, the binding stays what it was. An archived thread
 * is not deleted, and a place without a binding has no conversation to go on. "wait": it is being begun already; it throws when there is no new one.
 */
export async function replaceDeleted({store,sdk,signal,logLine,moved,anew,verifyOwnerForum}:Replacing,policy:GroupTopicPolicy):Promise<"done"|"wait"|"no"> {
  const from=policy.threadId, topicKey=`group:policy:${policy.chatId}:${policy.topicId}`;
  if (successor(store,from)!==from) return "done";
  if (policy.isolated || !policy.projectId || !anew) return "no";
  if (!mayReplaceDeleted(store,from)) throw Error("its replacements disappear too");
  if (policy.ownerSharedProject && await verifyOwnerForum?.(policy)!==true) throw Error("private_owner_forum_unconfirmed");
  const to=await beginInstead(store,sdk.threads,from,()=>anew(policy),signal);
  const now=store.get<GroupTopicPolicy>(topicKey);
  if (!to || signal.aborted || now?.threadId!==from || now.revision!==policy.revision || now.projectId!==policy.projectId) return "wait";
  store.atomic(()=>{handTopicTo(store,now,to); insteadOfDeleted(store,from,to); threadBack(store,from);});
  logLine(`the thread ${from} was deleted: the conversation of chat=${policy.chatId} topic=${policy.topicId} goes on in ${to}`);
  moved?.(policy.chatId);
  return "done";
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
      if (job.state==="pending" && (threadAway(store,job.route.threadId) || refusal(store,job.route.threadId))) continue;
      if (job.broken || (job.state==="pending" && job.waited)) continue;   // nobody works on it now
      const r=job.route;
      if (r.waitUntil && !r.voice && Date.now()<r.waitUntil) continue;
      if (r.fastDecide && job.fastDecideState!=="pass") continue;
      const key=`group:policy:${r.chatId}:${r.topicId}`;
      const policy=store.get<GroupTopicPolicy>(key);
      if (policy?.botId===botId && job.ownerId===ownerId && (policy.ownerId===undefined || policy.ownerId===ownerId) &&
          policy.revision===job.revision && policy.threadId===successor(store,r.threadId) && (policy.isolated===true ? canInvokeGroup(policy,ownerId,r.senderId) : roleHere(store,botId,ownerId,r)!=="none"))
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
  carryOn:{zone?:()=>string;returnAt?:(threadId:string)=>Promise<number|null>;
    /** What stands in the chat before a message, the agent's own among it. */ tail?:(chatId:number,topicId:number,before:number)=>TailLine[];
    /** Another thread leads this conversation now. */ moved?:(chatId:number)=>void;
    /** What to begin in place of a deleted thread. */ anew?:(policy:GroupTopicPolicy)=>Promise<NewThread>}={},
  /** С182: the line about an answered message that is more than words; `given` — files this turn has anyway. */
  repliedNote?:(route:GroupInput,replied:Replied,given:number[])=>Promise<string>) {
  // С105 (narrow, until the incoming ledger): answered — the bot replied to this very message. Any other later message
  // of the bot proves nothing: several messages may wait, and an answer to one is not an answer to another.
  type Asked={chatId:number;topicId:number;messageId:number;updateId:number;click?:true};
  const replies=(r:Asked)=>botMessagesAfter!(r.chatId,r.topicId,r.messageId).filter(m=>m.replyTo===r.messageId);
  // A press carries the number of the question, and what stood under the question before the press is no answer to it.
  // The number of a «⏳» line is in its record before the archive knows the message, so the line is never taken for an answer.
  const lateLine=(r:Asked)=>lineOf(store,lineKey(botId,r.updateId))?.id;
  const own=(r:Asked,job:Job|undefined)=>{
    const late=lateLine(r);
    const all=(r.click || job?.late || job?.held ? replies(r).filter(m=>job?.repliedBefore!==undefined && m.message>job.repliedBefore) : replies(r)).filter(m=>!job?.oldProgress?.includes(m.message) && m.message!==late);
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
      return own(r,job).some(m=>m.message!==job?.voiceEchoId && !((job?.voiceFeedback || job?.untaken || job?.resubmitted) && m.message===job.progressId));
    } catch {return false;}
  };
  // The bot replied to this message with something other than its own live «⏳» line.
  const answeredBeyond=(r:Asked,progressId?:number|null)=>{
    try {
      if (!(r.updateId>0) || !(r.messageId>0) || !botMessagesAfter) return false;
      const job=store.get<Job>(`group:in:${botId}:${r.updateId}`);
      if (r.click && job?.untaken && !job.turnId) return false;
      // Nor is what the bridge heard in a voice message.
      return own(r,job).some(m=>m.message!==progressId && m.message!==job?.voiceEchoId);
    } catch {return false;}
  };
  // A press carries the number of the question, not of the person's own message.
  const authorOf=(r:GroupInput)=>r.click || !(r.messageId>0) ? undefined : {[r.messageId]:r.senderId};
  /** The bridge's own words to the one who wrote. */
  const bridgeLine=(r:GroupInput)=>ofPerson(transport(r.chatId),r.chatId,r.senderId,authorOf(r));
  /** What the turn of this message says. */
  const spoken=(r:GroupInput,job:Job)=>job.turnId ? ofTurn(transport(r.chatId),r.chatId,r.threadId,job.turnId,authorOf(r)) : bridgeLine(r);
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
  const askers={store,bot:botId,owner,threads:sdk.threads,signal};
  async function acceptRequest(threadId:string,turn:string,id:string,seq:number) {
    // A queued tell can be requested before our submission cursor, then accepted into our turn.
    if (!routes.routeOf(threadId,id)) await readRequest(threadId,id,seq);
    routes.accept(threadId,turn,id,seq);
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
      const was=job.limitLine || Math.min(...replies(r).map(m=>m.message).filter(m=>!job.oldProgress?.includes(m) && m!==job.progressId && m!==lateLine(r)));
      if (Number.isFinite(was)) job.oldProgress=[...job.oldProgress ?? [],was];
    }
    job.limitLine=0; store.put(key,job);
    try {
      const end=beginTopicSend(store,botId,r.chatId,r.topicId);
      try {
        const sent=await bridgeLine(r)("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,
          reply_parameters:{message_id:r.messageId},text:carriedOnLine(at)});
        if (Number.isSafeInteger(sent?.message_id)) {job.limitLine=sent.message_id; store.put(key,job);}
      } finally {end();}
    } catch (error) {if (error instanceof TelegramFailure && (error.notSent || !error.ambiguous)) {store.del(lineKey); delete job.limitLine; store.put(key,job);}}
  }
  /** The message is given to the thread anew: its turn was cut off, and BB will not repeat it. */
  const again=(job:Job)=>{
    for (const field of ["broken","carried","token","submittedAt","turnSeen","turnId","answer","joined","entryAt",
      "started","untaken","queuedAt","openAt","checkAt","giveFailed"] as const) delete job[field];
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
    if (lineOf(store,lineKey(botId,r.updateId))) {job.lateLine=true; delete job.progressId; oldLine(job);}
  }
  /** The «⏳» line of a turn that was cut off: its number has come — it is removed and is no answer. */
  function oldLine(job:Job) {
    const r=job.route, way=lineKey(botId,r.updateId);
    if (!job.lateLine) return;
    const id=takeLine(store,way);
    if (id) {
      store.put(`group:cleanup:${botId}:${r.updateId}:${id}`,{chatId:r.chatId,messageId:id});
      job.oldProgress=[...job.oldProgress ?? [],id];
    }
    if (!lineOf(store,way)) delete job.lateLine;
  }
  /** Its thread's session was lost and another thread leads the conversation: what was not begun goes there. */
  function rehome(key:string,job:Job) {
    const r=job.route, to=successor(store,r.threadId);
    if (to===r.threadId) return;
    const originKey="group:origin:"+job.taskId, origin=job.taskId ? store.get<Record<string,unknown>>(originKey) : undefined;
    r.threadId=to;
    store.atomic(()=>{if (origin) store.put(originKey,{...origin,threadId:to}); store.put(key,job);});
  }
  /**
   * Somebody chose the place another thread by hand while the former one refused: what the agent never saw goes there. Who may
   * call is asked anew, as for a new message; whoever may not any more, their message is closed as for any new binding.
   * Work that had begun and was cut off does not go to an agent who knows nothing of it: it could be done twice. The person,
   * who was promised an answer, is told so.
   */
  function followBinding(key:string) {
    const job=store.get<Job>(key);
    if (!job || job.state!=="pending" || job.turnId || job.submittedAt || job.executionToken) return;
    const r=job.route, p=store.get<GroupTopicPolicy>(`group:policy:${r.chatId}:${r.topicId}`);
    if (!p || p.revision===job.revision || p.isolated || p.botId!==botId || !(job.untaken || refusal(store,r.threadId))) return;
    if (!canInvokeGroup(effectiveGroupPolicy(store,p,owner),owner,r.senderId)) return;
    logLine(`group message not taken by ${r.threadId} ${job.resume ? "was begun there and is not given" : "goes"} to ${p.threadId}: chat=${r.chatId} topic=${r.topicId} message=${r.messageId}`);
    if (job.resume && p.threadId===r.threadId) {   // the same thread, only a setting was changed: it may still go on by itself
      const originKey="group:origin:"+job.taskId, origin=job.taskId ? store.get<Record<string,unknown>>(originKey) : undefined;
      job.revision=p.revision;
      store.atomic(()=>{if (origin) store.put(originKey,{...origin,revision:p.revision}); store.put(key,job);});
      return;
    }
    withoutAdded(r); r.threadId=p.threadId; job.revision=p.revision;
    store.atomic(()=>{
      leaveTask(job);
      if (job.resume) cutOff(job);
      store.put(key,job);
    });
  }
  function leaveTask(job:Job) {   // of the former thread
    if (job.taskId) {store.del("group:origin:"+job.taskId); store.del("selection:await-proposal:"+job.taskId); delete job.taskId;}
  }
  const cutOff=(job:Job)=>{job.state="ready"; job.stage="question"; job.answer=CUT_OFF;};
  /** The chat's thread was deleted in BB. True: this message has its way on, or waits for it. */
  async function goneOn(key:string,job:Job,policy:GroupTopicPolicy):Promise<boolean> {
    const r=job.route, held=refusal(store,r.threadId);
    if (held && held.next>Date.now()) return true;
    let how:"done"|"wait"|"no";
    try {how=await replaceDeleted({store,sdk,signal,logLine,moved:carryOn.moved,anew:carryOn.anew,verifyOwnerForum},policy);}
    catch (error) {
      if (signal.aborted) return true;
      const why=String((error as Error)?.message ?? error);
      logLine(`no new thread in place of the deleted ${r.threadId}: ${cleanWhy(why)}`);
      const row=noteRefusal(store,r.threadId,DELETED+why,true);
      if (job.state==="pending") {dropProgress(job); store.put(key,job); await tellLater(key,job,row);}
      return true;
    }
    if (how==="no") return false;
    if (how==="wait") return true;
    // What the agent was at work on is not done a second time by one who knows nothing of it; an answer that is ready goes out.
    if (job.state==="submitted" || job.state==="pending" && (job.resume || job.turnId)) {
      r.threadId=successor(store,r.threadId);
      store.atomic(()=>{leaveTask(job); cutOff(job); store.put(key,job);});
    } else rehome(key,job);
    return true;
  }
  /** Does BB have the request of this message? "perhaps": not all since then was read. Undefined: BB does not say. */
  const requestIn=(job:Job)=>requestWith(sdk.threads,job.route.threadId,job.token!,job.submittedAt ?? 0,{signal});
  /** BB refused the message before any turn: the agent never saw it, and it goes again — in a new thread when this one is lost, else later. */
  async function notTaken(key:string,job:Job,policy:GroupTopicPolicy,why:string,sure=false,at=Date.now()) {
    const r=job.route;
    if (job.broken) again(job);
    else {
      for (const field of ["token","submittedAt","turnSeen","turnId","answer","joined","entryAt","started","queuedAt","checkAt","giveFailed"] as const) delete job[field];
      job.state="pending"; job.untaken=true;
    }
    store.put(key,job);
    logLine(`group message not taken: chat=${r.chatId} topic=${r.topicId} message=${r.messageId} thread=${r.threadId}: ${cleanWhy(why)}`);
    if (lostIn(store,r.threadId,why)) try {
      if (await leaveLost({store,sdk,signal,logLine,moved:carryOn.moved},policy,at)) {rehome(key,job); return;}
    } catch (error) {
      if (signal.aborted) return;
      logLine(`no new thread in place of ${r.threadId}: ${cleanWhy(String((error as Error)?.message ?? error))}`);
    }
    const row=noteRefusal(store,r.threadId,why,sure || lostIn(store,r.threadId,why) && !mayBeginAnew(store,r.threadId));
    dropProgress(job); store.put(key,job);
    await tellLater(key,job,row);
  }
  /** While the thread refuses: one line to each person who waits, and the reason to the owner or the curator. */
  async function tellLater(key:string,job:Job,row:Refusal) {
    const r=job.route, now=Date.now();
    if (!worthTelling(row)) return;
    if (ownerDue(row,now)) {
      const waiting=store.list<Job>(`group:in:${botId}:`).filter(({value:j})=>j.state==="pending" && j.route.threadId===r.threadId).length;
      if (await tellWhy(store,botId,owner,r,own=>`${whyWords(row.why,own,leftAsIs(store,r.threadId))}. Сообщения храню (сейчас ждёт: ${waiting}) и пробую снова сам, отвечу, когда получится.`,transport)) {
        row={...row,ownerAt:now}; keepRefusal(store,r.threadId,row);
      }
    }
    if (!spokenTo(r) || row.told.includes(r.senderId)) return;
    // Before the call: a line Telegram lost must not come twice.
    row={...row,told:[...row.told,r.senderId]}; keepRefusal(store,r.threadId,row);
    try {
      const end=beginTopicSend(store,botId,r.chatId,r.topicId);
      try {
        const sent=await bridgeLine(r)("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,reply_parameters:{message_id:r.messageId},text:LATER});
        // No answer to the message.
        if (Number.isSafeInteger(sent?.message_id)) job.oldProgress=[...job.oldProgress ?? [],sent.message_id];
      } finally {end();}
    } catch (error) {
      if (error instanceof TelegramFailure && (error.notSent || !error.ambiguous)) keepRefusal(store,r.threadId,{...row,told:row.told.filter(id=>id!==r.senderId)});
      else job.limitLine??=0;   // it may stand there, its number is not known
    }
    store.put(key,job);
  }
  /** Its turn failed and will be repeated: the message waits for that, with no sign of work under it. */
  async function keepBroken(key:string,job:Job,turn:string,e:{seq:number;createdAt?:number},next:{original:string;limit:boolean;at?:number}) {
    const r=job.route, mine=job.token && routes.requestOf(job.token);
    if (mine) routes.carry(r.threadId,mine,next.original);
    for (const field of ["turnId","answer","started","step","agentLine"] as const) delete job[field];
    job.carried=next.original;
    job.broken={turn,at:e.createdAt ?? Date.now(),...(next.limit && {limit:true as const}),...(next.at && {until:next.at})};
    dropProgress(job);
    if (!next.limit) return;
    limit.broke(r.threadId,turn);
    await tellLimit(key,job,next.at,job.broken.at);
  }
  /** A restart of BB cut the turn off: BB carries it on by itself, or is asked to, once. */
  async function resumed(said:TurnSaid,saidKey:string,threadId:string,chain:ReadonlyMap<string,string>,e:{seq:number;createdAt?:number;data:{status?:string}}):Promise<Next> {
    const rows=await limit.repeats(threadId), row=rows?.find(x=>[...chain.values()].includes(x.original));
    if (row) return {original:row.original,limit:row.limit,...(row.at && {at:row.at})};
    const after=await sdk.threads.events.list({threadId,afterSeq:String(e.seq),order:"asc",limit:"100",types:["client/turn/requested"],signal}).catch(()=>undefined);
    if (!rows || !after) return "later";
    const again=after.flatMap(x=>x.type==="client/turn/requested" && x.data.retryOfRequestId && [...chain.keys(),...chain.values()].includes(x.data.retryOfRequestId) ? [x.data.retryOfRequestId] : [])[0];
    if (again) return {original:again,limit:false};
    // Something else has begun since: BB would refuse, and the message is given again by itself.
    if (after.length) return {original:[...chain.values()].at(-1)!,limit:false};
    if (Date.now()-(e.createdAt ?? 0)<RESUME_MS) return "later";
    // The program went down again in the repeat itself: this work may be what brings it down.
    if (e.data.status==="failed" && [...chain].some(([id,original])=>id!==original)) return undefined;
    if (said.asked!==undefined) return Date.now()-said.asked<GONE_MS ? "later" : undefined;
    said.asked=Date.now(); store.put(saidKey,said);
    return await carryOnTurn(sdk.threads,threadId) ? "later" : undefined;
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
    const same=store.list<Job>(`group:in:${botId}:`).filter(({key:other,value:j})=>other!==key && j.state==="pending" && j.waited && !j.followUp &&
      !j.route.click && !j.route.voice && j.route.updateId>0 && j.route.senderId===r.senderId && j.route.chatId===r.chatId && j.route.topicId===r.topicId &&
      j.route.threadId===r.threadId && j.ownerId===job.ownerId && j.revision===job.revision && others(j.route)===others(r) &&
      !answered(j.route) && !store.channel?.deleted?.(j.route.chatId,j.route.messageId)).sort((a,b)=>a.value.route.updateId-b.value.route.updateId);
    if (!same.length) return;
    const before=same.filter(m=>m.value.route.updateId<r.updateId), after=same.filter(m=>m.value.route.updateId>r.updateId);
    const text=(m:{value:Job})=>`[Сообщение №${m.value.route.messageId} того же человека]\n`+m.value.route.text;
    r.text=[...before.map(text),before.length ? `[Сообщение №${r.messageId}]\n`+r.text : r.text,...after.map(text)].join("\n\n");
    const examples=[...before,{value:job},...after].flatMap(m=>m.value.route.examples ?? []);
    if (examples.length) r.examples=examples.slice(0,maxGroupAttachments);
    const replied=[...before,{value:job},...after].flatMap(m=>m.value.route.replied ?? []);
    if (replied.length) r.replied=replied;
    if (examples.length>maxGroupAttachments) r.text+=`\n\n[Последние вложения не поместились: ${examples.length-maxGroupAttachments}. Нужны — попроси прислать их ещё раз.]`;
    for (const {value:{route:m,resume}} of same) {
      if (m.forwarded && !r.forwarded) {r.forwarded=true; r.typedComment=true;}
      if (m.window) {
        // Of those given to this thread before, the earliest beginning: all their lines come again.
        const begun=[r.window,m.window].flatMap(w=>w?.after!==undefined && w.thread===r.threadId ? [w.after] : []);
        r.window={own:[...r.window?.own ?? [r.messageId],...m.window.own],...(begun.length && {after:Math.min(...begun),thread:r.threadId})};
      }
      if (r.windowUpTo!==undefined || m.windowUpTo!==undefined) r.windowUpTo=Math.max(r.windowUpTo ?? 0,m.windowUpTo ?? 0,m.messageId);
      if (resume) job.resume=true;
      if (m.added) r.added=[...r.added ?? [],...m.added];
    }
    // One of them asked the agent: the whole is a request, whatever was said by the way.
    if (![r,...same.map(m=>m.value.route)].every(silent)) {delete r.ownerUnaddressed; delete r.leaderUnaddressed; delete r.quietAck;}
    if (after.length) job.replyTo=Math.max(job.replyTo ?? 0,...after.flatMap(m=>asksOf(m.value)));
    alsoFor(job,same.flatMap(m=>asksOf(m.value)));
    job.waited=true;
    store.atomic(()=>{store.put(key,job); for (const m of same) store.put(m.key,{...m.value,state:"ready",answer:NO_REPLY,mergedInto:r.updateId});});
  }
  const destinationOf=(r:GroupInput)=>({kind:"telegram" as const,chatId:r.chatId,topicId:r.topicId,
    updateId:r.updateId,messageId:r.messageId,...(r.forwarded && !r.typedComment && {forwardedOnly:true as const})});
  for (const {key,value} of store.list<TurnSaid>("group:said:")) if (Date.now()-value.at0>86400_000) store.del(key);
  /** Answers apart, by the label of a message: they go at once, whichever turn they are written in. */
  function promised(threadId:string,policy:Pick<GroupTopicPolicy,"chatId"|"topicId"|"revision">,e:{seq:number;turn?:string;text:string}) {
    for (const ans of extractPromiseAnswers(e.text)) {
      const entry=resolvePromiseLabel(store,threadId,ans.label,{chatId:policy.chatId,topicId:policy.topicId,botId,ownerId:owner,kind:"group"});
      if (!entry || e.seq<=(entry.afterSeq ?? 0) || normalizePromiseWords(ans.body)===entry.lastDeliveredWords ||
          ["",NO_REPLY].includes(stripTelegramMarkers(ans.body).trim()) ||
          routes.cancelled({kind:"telegram",chatId:entry.chatId,topicId:entry.topicId,updateId:entry.updateId,messageId:entry.messageId})) continue;
      markPromiseDelivered(store,threadId,ans.label,ans.body);
      const updateId=nextSyntheticId(store);
      store.put(`group:in:${botId}:${updateId}`,{
        ownerId:owner,revision:policy.revision,state:"ready",turnId:e.turn,
        answer:ans.body,replyTo:entry.messageId,
        route:{kind:"group",chatId:entry.chatId,topicId:entry.topicId,senderId:owner,
          threadId,messageId:entry.messageId,updateId,text:""},
      } satisfies Job);
    }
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
        promised(w.threadId,policy,{seq:e.seq,turn:e.scope?.turnId,text:String(e.data.item.text ?? "")});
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
  for (const {key} of pending) followBinding(key);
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
    if (job.lateLine) store.atomic(()=>{oldLine(job); store.put(key,job);});
    if (job.verifyRetryAt!==undefined && job.verifyRetryAt>Date.now()) continue;
    if (waitsForThread(store,r.threadId,job.state==="pending",passAt)) continue;
    if (job.state==="ready" && (job.sendRetryAt ?? 0)>Date.now()) continue;
    const allowed=()=>{
      const p=store.get<GroupTopicPolicy>(`group:policy:${r.chatId}:${r.topicId}`);
      sourceDenied=!sourcesVisible(p?.deliverySources,botId,r.chatId,r.topicId);
      return !isTopicPaused(store,botId,r.chatId,r.topicId) && !albumChanged(store,r.albumKey) && !sourceDenied && p?.botId===botId && p.revision===job.revision && (p.ownerId===undefined || p.ownerId===owner) && p.chatId===r.chatId && p.topicId===r.topicId && p.threadId===successor(store,r.threadId) &&
        owner===job.ownerId && (p.isolated===true || p.ownerTopic || p.ownerSharedProject ? canInvokeGroup(p,owner,r.senderId) : roleHere(store,botId,owner,r)!=="none");
    };
    if (!allowed()) {finish("revoked");continue;}
    if ((job.late || job.held) && job.repliedBefore===undefined && botMessagesAfter) {
      // «No access yet» is no answer, and nothing else stands under it: the request comes to the agent only now.
      try {job.repliedBefore=Math.max(0,...replies(r).map(m=>m.message)); store.put(key,job);} catch {/* the archive is not needed to give it */}
    }
    const topicKey = `group:policy:${r.chatId}:${r.topicId}`;
    const policy=store.get<GroupTopicPolicy>(topicKey)!;
    if (job.state==="pending" && !policy.isolated) {
      rehome(key,job);
      const held=refusal(store,r.threadId);
      if (held && held.next>Date.now()) {await tellLater(key,job,held); continue;}
    }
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
      if (job.lateLine) store.atomic(()=>{oldLine(job); store.put(key,job);});
      const way=lineKey(botId,r.updateId), came=takeLine(store,way);
      if (came) {job.progressId=came; store.put(key,job);}
      // A message nobody addressed to the agent shows nothing while it works: its answer (if any) is the only sign.
      if ((!job.voiceFeedback && (!visibleProgress || policy.ownerSharedProject || r.ownerUnaddressed ||
          r.leaderUnaddressed || r.quietAck)) || r.updateId<=0 || job.progressId===null || job.joined || lineOf(store,way)) return;
      const text=progressText({agentLine:job.agentLine,step:job.step,guest:job.guest,
        startedAt:job.startedAt ?? Date.now(),...(job.voiceFeedback && {quietMs:0})});
      if (!text || text===job.progressText || Date.now()-(job.progressAt ?? 0)<5000) return;
      try {
        if (job.voiceFeedback && await checkSafeToSend()!=="ok") return;
        const end=beginTopicSend(store,botId,r.chatId,r.topicId), tg=spoken(r,job);
        let going:Promise<unknown>=Promise.resolve();
        try {
          if (job.progressId) going=tg("editMessageText",{chat_id:r.chatId,message_id:job.progressId,text});
          else {
            // A lost Telegram acknowledgement must not create a second status on restart.
            job.progressId=null; store.put(key,job);
            going=startLine(store,way,{chat:r.chatId,text,from:r.messageId,job:key},()=>tg("sendMessage",{chat_id:r.chatId,
              message_thread_id:r.topicId||undefined,reply_parameters:{message_id:r.messageId},text,disable_notification:true}));
          }
          // The answer does not wait for the line: late, it is taken here on a later pass or removed by settleLines.
          await notHeld(going);
          job.progressId=takeLine(store,way) ?? job.progressId;
          job.progressText=text; job.progressAt=Date.now(); store.put(key,job);
        } finally { void notHeld(going,15_000).catch(()=>{}).finally(end); }
      } catch { /* A status failure must not stop the actual reply. */ }
    };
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
          addToText(r,topicPassages(matches,r.chatId));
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
                const sent=await bridgeLine(r)("sendMessage",{chat_id:r.chatId,message_thread_id:r.topicId||undefined,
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
        if (mr.replied?.length) r.replied=[...(r.replied ?? []),...mr.replied];
        // Topic window: the merged messages are in this turn — the next turn does not bring them again as new.
        if (r.windowUpTo!==undefined) r.windowUpTo=Math.max(r.windowUpTo,mr.messageId);
        if (r.window) r.window.own.push(mr.messageId);
        store.put(m.key,{...m.job,state:"ready",answer:NO_REPLY,mergedInto:r.updateId});
        job.replyTo=Math.max(job.replyTo ?? 0,mr.messageId); alsoFor(job,asksOf(m.job));   // one answer for all of them, under the latest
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
    const repliedLines:string[]=[];
    if (job.state==="pending" && r.replied?.length) {
      // An answered message that is itself in this turn needs no line.
      for (const one of r.replied.filter((one,i,all)=>!job.asks?.includes(one.message) && all.findIndex(other=>other.message===one.message)===i).slice(0,maxGroupAttachments)) {
        // An isolated conversation opens no files of the server: what it was, without them.
        const got=executor || !repliedNote ? {value:repliedLine(one,[])} :
          await settled(key+":file:replied-"+one.message,()=>repliedNote(r,one,(r.examples ?? []).map(e=>e.messageId)),true);
        if (!got) {waiting=true; break;}
        repliedLines.push("value" in got ? String(got.value) : repliedLine(one,[]));
      }
      if (!allowed()) {finish("revoked");continue;}
      if (waiting) continue;
      for (const k of [...slowWork.keys()]) if (k.startsWith(key+":file:")) slowWork.delete(k);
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
      const role=roleHere(store,botId,owner,r,provider), authors=groupAnswerAuthors(store,r.threadId,{update:r.updateId});
      // The owner among them is not named as the one who writes: this is no word of his here.
      const least=authors && leastTrusted(store,botId,owner,[...authors]),writer=least===undefined || least===owner ? r.senderId : least;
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
        ? `Личный чат в ${messengerName()}: пишет ${senderName}, у него есть доступ к тебе и он может тебе поручать. Отвечай ему здесь.${(rule=>rule && " "+rule)(channelRule(store,botId,owner,r.senderId))}\n${DISCLOSURE}`
        : rulesNote({title,settings,role,senderName,sender:writer,status:authorStatus(store,botId,owner,writer),rank:rankOf(store,authors ?? [writer]),channelRule:channelRule(store,botId,owner,writer),
            byPeople:!!store.channel && dataByPeople(store,botId,r.chatId)});
      const people=policy.privateChat ? "" : peopleNote(store,botId,owner,writer);
      // С55: the owner wrote without a mention; the agent decides whether the message is meant for it.
      // С105: a message that comes while the thread works joins the turn when that opens nothing more to anybody, else has its own.
      // С147: a schedule whose result has its own address keeps its turn to itself: the message waits and is answered next.
      const active=(thread as {status?:string}).status==="active", planned=active && addressedRunActive(store,r.threadId);
      // A question about a turn that is over: a turn of its own, with the rights of everyone who was in that one.
      const goesOn=job.unsaid?.of ?? job.goesOn;
      if (goesOn && holdRepeat(store,r.threadId,goesOn,await noteRepeat(askers,r.threadId,goesOn))) {store.put(key,job); continue;}
      const submission=destinationOf(r);
      const entry=active && !planned && !job.unsaid && r.updateId>0 ? await entryOf(askers,routes,r.threadId,{chatId:r.chatId,topicId:r.topicId,senderId:r.senderId,forwarded:!!submission.forwardedOnly}) : undefined;
      if (entry?.to==="later" && Date.now()-(job.entryAt??=Date.now())<ENTRY_WAIT_MS) {store.put(key,job); continue;}
      const joins=entry?.to==="join" ? entry.turn : undefined;
      const leave=joins ? "не учитывай его" : "ничего не делай и ответь ровно "+NO_REPLY;
      const unaddressed=r.ownerUnaddressed ? "Владелец написал в группе без отметки. Если сообщение обращено не к тебе (он говорит с другими людьми), "+leave+"." : "";
      const leader=r.leaderUnaddressed ? "Сообщение в теме без отметки; ты ведёшь эту тему. Если оно обращено не к тебе или ответ не нужен, "+leave+"." : "";
      // Agents in chats (items 5 and 7): who leads the topic, which colleagues are here, a colleague called once.
      const passes=policy.privateChat || !otherAgentsInChat(store,botId,r.chatId,agentBots(store)).length || (authors ?? [r.senderId]).every(id=>mayAskColleague(store,botId,owner,r.chatId,id));
      const topic=topicNote(store,policy,agentBots(store),id=>store.get<string>(`chat:agent-name:${id}`),
        agentBots(store).includes(writer),passes);
      const relay=passes ? "" : NO_RELAY_NOTE;
      const day=todayOf ? (()=>{try {return todayOf(r.chatId,r.topicId);} catch {return "";}})() : "";
      // 0.9.77: a person changed how the agent answers here since its last turn — one line, so it is not surprised.
      const seenKey="group:settings-seen:"+r.threadId;
      const replyChanges=groupSettingsLog(store,botId,r.chatId).filter(c=>c.at>Math.max(store.get<number>(seenKey) ?? 0,Date.now()-86400_000) && c.changes.reply && !c.by.startsWith("мост"));
      const lastReply=replyChanges.at(-1);
      const modeChanged=lastReply ? `Режим ответа в этом чате сменил ${lastReply.by}: теперь ${lastReply.changes.reply[1]==="mention" ? "только по отметке или ответу на твоё сообщение" : "отвечаешь сам, когда к тебе по делу"}.` : "";
      store.put(seenKey,Date.now());
      const rules=[rulesBase,policy.privateChat ? "" : aboutNote(store,r.chatId),people,asks,unaddressed,leader,topic,relay,day,modeChanged].filter(Boolean).join("\n");
      // A running session keeps the rules it started with: the rules in force come with the turn — in full once per edit,
      // otherwise one line (0.9.59).
      const rulesVersionKey="group:rules-version:"+r.threadId;
      const inForce=policy.projectId && turnRules ? await turnRules(policy.projectId).catch(()=>null) : null;
      const placeRule=RESULT_RULE+" Ответ другому треду отправляй командой bb thread tell, не итогом.";
      const rulesVersion=JSON.stringify([inForce?.version,placeRule]);
      const changedRules=store.get<string>(rulesVersionKey)!==rulesVersion;
      const rulesInForce=changedRules ? [inForce && `Правила обновлены (версия ${inForce.version}). Прежние формулировки правил в этом разговоре отменены — следуй этим:\n\n${inForce.text}`,placeRule].filter(Boolean).join("\n") :
        inForce ? `Правила организации без изменений (версия ${inForce.version}).` : "";
      const permissionMode=permissionModeFor(role,provider,store.get<PermissionMode>(accessModeKey));
      const latest=await sdk.threads.events.list({threadId:r.threadId,order:"desc",limit:"1",signal});
      {const safe=await checkSafeToSend(); if (safe==="revoked") {finish("revoked");continue;} if (safe==="retry") {deferVerify();continue;} clearVerify();}
      // Deleted by its author while this was being prepared: the question is dropped, a line of it goes out of the question.
      if (store.channel?.deleted) {
        if (r.messageId>0 && !r.click && store.channel.deleted(r.chatId,r.messageId)) {finish("revoked"); continue;}
        const left=withoutDeleted(r,id=>store.channel!.deleted!(r.chatId,id));
        if (left!==r) {store.put(key,{...job,route:left}); continue;}
      }
      if (planned && r.messageId>0 && !r.ownerUnaddressed && !r.leaderUnaddressed && !r.quietAck) holdForSchedule(store,{thread:r.threadId,chat:r.chatId,topic:r.topicId,message:r.messageId});
      const marker=routes.ingress(r.threadId,submission), aside=!!(r.ownerUnaddressed || r.leaderUnaddressed || r.quietAck && r.chatId<0);
      routes.markIngress(marker,{by:r.senderId,...(joins && {joins}),...(aside && {aside:true as const}),...(goesOn && {again:goesOn})});
      job.token=/route:([^\]]+)/.exec(marker.text)?.[1];
      if (joins) {job.joined=true; noteJoined(askers,routes,r.threadId,joins,r.senderId,!!submission.forwardedOnly);} else delete job.joined;
      delete job.entryAt;
      job.cursor=latest[0]?.seq ?? 0;
      if (job.cursor>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,job.cursor);
      const label=r.updateId>0 && r.messageId>0 ? labelFor(store,{
        threadId:r.threadId,chatId:r.chatId,topicId:r.topicId,
        messageId:r.messageId,updateId:r.updateId,botId,ownerId:owner,revision:job.revision,
        senderName,excerpt:String(r.ownText ?? r.text ?? ""),afterSeq:job.cursor,kind:"group",
      }) : undefined;
      // The topic's lines are put together only now (0.9.128): what earlier messages of the queue have brought is not brought again.
      // A turn given again because the first giving was lost or cut off begins where that one began.
      // A new conversation: the lines the bridge kept went away with the former one, so they come from the chat itself.
      const tail=handoverWaits(store,r.threadId) ? carryOn.tail?.(r.chatId,r.topicId,r.messageId>0 ? r.messageId : Number.MAX_SAFE_INTEGER) ?? [] : [];
      const kept=store.get<TopicLine[]>(`group:context:${r.chatId}:${r.topicId}`) ?? [];
      const stood=tail.filter(l=>!l.own && l.text.trim() && !kept.some(k=>k.id===l.id))
        .map(l=>({id:l.id,sender:l.sender ?? 0,name:l.name,date:l.date,text:l.text.slice(0,TAIL_CHARS)}));
      const lines=r.window && handover(store,r.threadId,r.window.own,[...stood,...kept].sort((a,b)=>a.id-b.id),{
        archive:store.topicArchive?.(r.threadId,r.chatId,r.topicId),bots:policy.agentBots,files:[...r.examples ?? [],...r.precedingExamples ?? []].map(e=>e.messageId),
        ...((job.resendLost || job.resume || job.unsaid) && r.window.thread===r.threadId && {after:r.window.after}),deleted:message=>!!store.channel?.deleted?.(r.chatId,message)});
      if (lines) Object.assign(r.window!,{after:lines.handed.after,thread:r.threadId});
      const words=lines?.text ? `${lines.text}Текущее обращение от пользователя ${r.senderId}:\n${r.text}` : r.text;
      // The window has told of the people; what is left for the note of a new conversation is the agent's own words.
      const before=handoverNote(store,r.threadId,{tail,people:!lines && (!!policy.includeTopicContext || !!policy.privateChat),
        named:!!policy.ownerSharedProject || !!policy.ownerTopic,known:words});
      // The attachments stay until the turn begins: a message BB does not take goes again with them.
      job.state="submitted"; job.submittedAt=Date.now();
      store.put(key,job);
      probing(store,r.threadId);
      // The mode persists for later messages of the thread, so every group message sets it.
      await sdk.threads.send({threadId:r.threadId,mode:joins ? "steer-if-active" : "queue-if-active",permissionMode,
        input:[{type:"text",text:words,mentions:[]},...localInputs,marker,
          ...(repliedLines.length ? [{type:"text" as const,visibility:"agent-only" as const,text:repliedLines.join("\n"),mentions:[]}] : []),{type:"text" as const,visibility:"agent-only" as const,text:rules,mentions:[]},
          ...(rulesInForce ? [{type:"text" as const,visibility:"agent-only" as const,text:rulesInForce,mentions:[]}] : []),
          ...(taskNote ? [{type:"text" as const,visibility:"agent-only" as const,text:taskNote,mentions:[]}] : []),
          ...(before ? [{type:"text" as const,visibility:"agent-only" as const,text:before,mentions:[]}] : []),
          ...(joins && label ? [{type:"text" as const,visibility:"agent-only" as const,mentions:[],text:joinNote({messageId:r.messageId,name:senderName,label})}] : []),
          ...(job.resendLost ? [{type:"text" as const,visibility:"agent-only" as const,text:RESEND_LOST_NOTE,mentions:[]}] : []),
          ...(job.unsaid ? [{type:"text" as const,visibility:"agent-only" as const,text:"Это сообщение передаётся повторно. "+unsaidNote(job.unsaid),mentions:[]}] : []),
          ...(job.resume || job.waited ? [{type:"text" as const,visibility:"agent-only" as const,mentions:[],
            text:job.resume ? RESUME_NOTE : WAITED_NOTE}] : []),
          ...(job.late ? [{type:"text" as const,visibility:"agent-only" as const,mentions:[],text:lateNote(job.late)}] : [])]}).catch(error=>{
        if (!signal.aborted) {
          job.giveFailed={at:Date.now(),why:String((error as Error)?.message ?? error),...(saidNo(error) && {said:true as const})};
          store.put(key,job);
        }
        throw error;
      });
      if (job.voiceFeedback) await updateProgress();
      if (changedRules) store.put(rulesVersionKey,rulesVersion);
      markHanded(store,r.threadId,r.windowUpTo);
      markHandover(store,r.threadId,lines?.handed);
    }
    if (job.state==="submitted") {
      const events=await sdk.threads.events.list({threadId:r.threadId,afterSeq:String(job.cursor??0),limit:"100",signal,
        types:["client/turn/requested","client/turn/rejected","turn/input/accepted","item/started","item/completed","turn/completed"]});
      const seen=(seq:number)=>{if (seq>(store.get<number>("group:last-seq:"+r.threadId) ?? 0)) store.put("group:last-seq:"+r.threadId,seq);};
      for (const e of events) {
        if (e.type==="client/turn/requested") {
          await requested(r.threadId,e.data,e.seq);
          if (job.broken) {
            if ((e.data as {retryOfRequestId?:string}).retryOfRequestId===job.carried) job.broken.begins=e.createdAt ?? Date.now();
            else job.broken.newer=true;
          }
        }
        if (e.type==="client/turn/rejected") {
          const its=e.data.requestId;
          job.cursor=e.seq; seen(e.seq);
          if (job.broken ? routes.repeatOf(r.threadId,its)===job.carried && sessionLost(e.data.message) : !job.turnId && !!job.token && routes.requestOf(job.token)===its) {
            await notTaken(key,job,policy,e.data.message,false,e.createdAt);
            continue jobs;
          }
          continue;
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
          }
          const chain=new Map(routes.requestIds(r.threadId,turn).map(id=>[id,routes.repeatOf(r.threadId,id) ?? id]));
          const here=(request=job.token && routes.requestOf(job.token))=>!!request && chain.has(request) || !!job.carried && [...chain.values()].includes(job.carried);
          if (!here()) {job.cursor=e.seq; seen(e.seq); continue;}
          if (!job.started) {delete r.examples; refusalOver(store,r.threadId); handoverRead(store,r.threadId);}
          job.turnId=turn; job.started=true;
          // Read once for the turn, whichever of its messages comes first.
          const saidKey=turnSaidKey(r.threadId,turn), said=store.get<TurnSaid>(saidKey) ?? {upTo:0,at0:Date.now()};
          const text=e.type==="item/completed" && e.data.item.type==="agentMessage" && !e.data.item.parentToolCallId ? e.data.item.text : undefined;
          if (e.type==="item/started" && isWork(e.data.item)) job.step=stepLabel(e.data.item as never);
          const {rest}=splitBusyAnswers(text ?? ""), words=stripTelegramMarkers(rest).trim();
          if (words) job.agentLine??=firstLine(words) || undefined;
          if (e.seq>said.upTo) {
            if (e.type==="turn/input/accepted") said.since??=e.createdAt;
            if (text!==undefined) promised(r.threadId,policy,{seq:e.seq,turn,text});
            follow(said,e as never,words ? rest : undefined);
            said.upTo=e.seq; store.put(saidKey,said);
          }
          if (e.type==="turn/completed") {
            // A message that joined earlier may not have read this far yet: the turn is closed in the order they came.
            if (store.list<Job>(`group:in:${botId}:`).some(({key:other,value:j})=>other!==key && j.state==="submitted" && j.route.threadId===r.threadId && j.turnId===turn &&
                j.route.updateId<r.updateId && (j.cursor ?? 0)<e.seq && !job.broken)) {store.put(key,job); continue jobs;}
            const how=await endOf(args=>sdk.threads.events.list({...args,signal}),r.threadId,e);
            if (how==="failed" || how==="cut") {
              const next=how==="failed" ? await limit.after(r.threadId,chain,e.createdAt ?? Date.now()) : await resumed(said,saidKey,r.threadId,chain,e);
              if (signal.aborted) return;
              if (next==="later") {store.put(key,job); continue jobs;}   // BB decides about a repeat in a moment: read again
              if (next) {
                await keepBroken(key,job,turn,e,next);
                job.cursor=e.seq; seen(e.seq);
                continue;
              }
            }
            if (how==="done") limit.worked(r.threadId);
            const since=said.since ?? job.submittedAt;
            const final=how==="done" ? finalOf(said,sentHere(store,r.threadId,{chat:r.chatId,topic:r.topicId},since,e.createdAt).length>0) : undefined;
            if (said.holder===undefined) {
              const live=(update:number)=>{const j=store.get<Job>(`group:in:${botId}:${update}`); return update===r.updateId || j?.state==="submitted";};
              const to=answerTo(store,routes,r.threadId,turn,{before:final?.seq,since,skip:route=>!live(route.updateId)}) ?? routes.destination(r.threadId,turn);
              said.holder=to?.kind==="telegram" && live(to.updateId) ? to.updateId : 0; store.put(saidKey,said);
              if (!said.holder) logLine(`group turn ${turn} of ${r.threadId} is over: no message is left to answer`);
            }
            // Something the bridge does not know joined: the turn has no address any more, and each of its people is told.
            if (final && !routes.destination(r.threadId,turn) && routes.lostTask(r.threadId,turn)) {
              if (answeredBeyond(r,job.progressId)) job.answer=NO_REPLY;
              else {job.answer="Ответ на это сообщение не отправился из-за сбоя. Напишите, пожалуйста, ещё раз."; job.stage="failed";}
            }
            // The turn's one final is under another message, and it answers for this one too.
            else if (said.holder!==r.updateId) {
              job.answer=NO_REPLY;
              // It broke down: each of its people is told, once, under the latest of what they still wait for.
              if ((how==="failed" || how==="cut") && !promisedWords(store,r.threadId,r,since)) {
                const from=(update:number)=>store.get<Job>(`group:in:${botId}:${update}`)?.route.senderId;
                const open=answersFor(store,routes,r.threadId,turn,{since}).map(route=>route.updateId);
                if (open.includes(r.updateId) && !open.some(update=>update>r.updateId && from(update)===r.senderId)) {
                  job.answer=await failedTurnLine({store,sdk,bot:botId,owner,transport,signal},r.threadId,turn); job.stage="failed";
                }
              }
            }
            else {
              const wrote=store.get<{chat:number;topic:number;at:number;sent?:{t:string;at:number}[]}>(sentInTurnKey(r.threadId));
              const inPlace=!!wrote && wrote.chat===r.chatId && wrote.topic===(r.topicId ?? 0), spoken=final && sameWords(stripTelegramMarkers(final.text));
              // The final answer repeats what the agent already sent here in this turn: no second copy. An interim
              // message («взял, будет готово через 10 минут») never hides the real result («Готово.»).
              // Only an exact repeat (words, without spacing and formatting) of what the agent sent here during this
              // very turn is skipped; a lost answer is worse than a double one, so any doubt publishes.
              const sentNow=(wrote?.sent ?? []).filter(x=>x.at>=(since ?? 0));
              // The same in a deferred task the bridge started itself: a short note by command may leave a question for the end.
              const repeated=(inPlace && !!spoken && sentNow.some(x=>x.t===spoken)) ||
                (!!spoken && !localArtifacts(final!.text,{relative:true}).length && (ownSends(store,r.threadId,{chat:r.chatId,topic:r.topicId},since).includes(spoken) ||
                  sameWords(promisedWords(store,r.threadId,r,since) ?? "")===spoken));
              alsoFor(job,answersFor(store,routes,r.threadId,turn,{before:final?.seq,since}).flatMap(route=>route.messageId ?? []));
              if (how==="stopped") job.answer="Остановлено.";
              else if (how!=="done") {job.answer=await failedTurnLine({store,sdk,bot:botId,owner,transport,signal},r.threadId,turn); job.stage="failed";}
              // С79: no service line; the reaction stays.
              else if (repeated || !final?.text.trim()) job.answer=NO_REPLY;
              else job.answer=final.text;
              store.waiting?.completed(r.threadId,turn,how==="done" && inPlace && job.answer===NO_REPLY);
              const own=ownSends(store,r.threadId,{chat:r.chatId,topic:r.topicId},since), apart=sameWords(promisedWords(store,r.threadId,r,since) ?? "");
              const open=how==="done" && !final && !job.unsaid && !job.followUp && r.updateId>0 && !agentBots(store).includes(r.senderId) &&
                unsaid(said,[...new Set([...own,...inPlace ? sentNow.map(x=>x.t) : [],...apart ? [apart] : []])],!spokenTo(r));
              // Whose words that turn had is read from its first request: unknown — nothing is asked.
              const of=routes.requestIds(r.threadId,turn)[0];
              if (open && of) {
                job.unsaid={...open,of}; job.state="pending"; dropProgress(job);
                for (const field of ["joined","submittedAt","turnId","answer","started","step","agentLine","token"] as const) delete job[field];
              }
            }
            if (job.state!=="pending") job.state="ready";
          }
        }
        job.cursor=e.seq; seen(e.seq);
        if (job.state!=="submitted") break;
      }
      if (job.state==="submitted" && events.length<100 && await takeBack(job)) {store.put(key,job); continue;}
      if (job.broken && job.state==="submitted") {
        if (events.length<100) await watchRepeat(job);
        store.put(key,job);
        if (job.state==="submitted") continue;
      }
      // The call that gave it failed, and BB has neither the request nor the message in its queue: it goes again after the thread's growing pauses.
      if (job.giveFailed && (job.turnId || job.broken)) delete job.giveFailed;
      if (job.state==="submitted" && job.giveFailed && job.token && events.length<100 &&
          Date.now()>=(job.giveFailed.next ?? job.giveFailed.at+(job.giveFailed.said ? FAILED_CHECK_MS : UNSURE_CHECK_MS))) {
        const failed=job.giveFailed, has=await tookIt(sdk.threads,r.threadId,job.token,job.submittedAt ?? 0,{signal});
        if (has===false) {await notTaken(key,job,policy,failed.why); continue;}
        if (has===undefined) job.giveFailed={...failed,next:Date.now()+5_000}; else delete job.giveFailed;
        store.put(key,job);
      }
      // A message the thread never took up (no turn, the thread idle) is given once more, then closed honestly.
      const quietSince=Math.max(job.submittedAt ?? 0,job.queuedAt ?? 0);
      if (job.state==="submitted" && events.length<100 && Date.now()-quietSince>LOST_SUBMIT_MS) {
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
            const has=await requestIn(job);
            if (has===undefined) continue;   // not known: asked again on the next pass
            if (has===false) {job.untaken=true; store.put(key,job);}
          }
          // The bot's own «⏳» line under the message is not an answer to it.
          if (answeredBeyond(r,job.progressId)) {job.answer=NO_REPLY; job.state="ready";}
          else if (!job.resubmitted) {
            job.resubmitted=true; job.resendLost=true; delete job.joined; delete job.submittedAt;
            delete job.turnId; delete job.answer; delete job.started; job.state="pending";
          }
          else if (job.turnId || !job.untaken) {
            // Work on it began twice, or may have (BB has the request and does not say what became of it), and twice went without an end: a third time could do the same thing again.
            const told=await tellWhy(store,botId,owner,r,()=>"работа над сообщением дважды обрывалась без ответа. Сам больше не повторяю, чтобы не сделать одно и то же дважды.",transport);
            job.answer="Не смог ответить: работа над этим сообщением дважды оборвалась."+(told && r.senderId!==owner ? " Владельцу сообщил." : "");
            job.stage="failed"; job.state="ready";
          }
          else {await notTaken(key,job,policy,"ход так и не начался",true); continue;}
        }
      }
      store.put(key,job);
      // On the employee's pause a message waiting for its end shows only the «seen» sign; the live line comes when
      // its turn really starts.
      if (job.state==="submitted" && (job.started || !await isPaused())) await updateProgress();
    }
    // С45: the bridge's service reaction over the chosen one: a question, a refusal or a failure.
    if (job.state==="ready" && job.stage && !job.stageShown && r.updateId>0) {
      store.put(reactionKey,job.stage); job.stageShown=true; store.put(key,job);
      await react(reactTg,r.chatId,r.messageId,SERVICE_REACTIONS[job.stage]);
    }
    // NO_REPLY means "say nothing" in any group turn, not only in a scheduled check: the reaction stays as the sign.
    if (job.state==="ready" && stripTelegramMarkers(job.answer ?? "").trim()===NO_REPLY) {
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
      // The call to a colleague is taken off on its way (colleague-ask.ts): people are told so, once.
      if (job.turnId && !job.notPassed && hasColleagues() && asksColleague(r.chatId,text) && !await turnMayAsk(r.chatId,r.threadId,job.turnId)) {
        job.notPassed=true; job.answer=job.answer!+"\n\n"+NOT_PASSED; text=text.trim()+"\n\n"+NOT_PASSED; store.put(key,job);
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
        ...unique.filter(link=>routedArtifactKind(link)==="document").slice(0,job.noAlbum || unique.some(videoTypeOf) ? 10 : 3)].map(link=>link.path);
      // A clip goes by itself, as in a private chat: it plays in place.
      const albumType=albumKind(unique,link=>routedArtifactKind(link)==="image"?"photo":videoTypeOf(link)?undefined:"document");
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
            const sent=await sendAlbum(spoken(r,job),{...reply,replyTo:reply.replyTo ?? 0},files);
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
        const clip=kind==="document" ? videoTypeOf(byPath.get(path)!) : undefined;
        const docPayload=(file:{kind:"video"|"document";name:string;data:Blob})=>(html:boolean)=>outboundMessagePayload({...reply,text:caption!==undefined ? (html ? caption : plainFromHtml(caption)) :
          (kind==="pdf" && artifacts.length>1 ? document.name.slice(0,900) : undefined),html:html && caption!==undefined,file});
        onWay={paths:[path]};
        const sent=await videoOrFile({kind:clip ? "video" as const : "document" as const,name:document.name,data:clip ? document.document.slice(0,document.document.size,clip) : document.document},
          file=>sendCaptioned(spoken(r,job),docPayload(file),caption!==undefined));
        if (!Number.isSafeInteger(sent?.message_id) || !(clip ? videoReceipt(sent) : sent.document?.file_id)) throw Error("missing_document_receipt");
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
        const sent=await sendCaptioned(spoken(r,job),photoPayload,caption!==undefined);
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
          return spoken(r,job)(method,body);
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
        // The question was deleted by its author meanwhile: nobody waits for the answer, unless it is for other messages too.
        const gone=replyGone(error);
        if (gone) {
          (job.deleted ??= []).push(job.replyTo ?? r.messageId);
          const left=asksOf(job).filter(id=>!job.deleted!.includes(id));
          if (left.length) {job.replyTo=Math.max(...left); store.put(key,job); continue;}
        }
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
      if (!store.channel && (!(error instanceof ThreadLost) || await threadGone(sdk,r.threadId,signal)) && await goneOn(key,job,policy)) continue;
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
