import {randomUUID} from "node:crypto";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {conversationOf,conversationOfThread,type Conversation} from "./archive-access";
import {starterOfTurn,turnMixedKey,turnStartedByMessage} from "./delete-command";
import {forumDefaults,forumName,forumOptOutKey,inheritedForumPolicy,rememberForumName} from "./forum-defaults";
import {bindGroupTopic,validateGroupTopicBinding} from "./group-worker";
import type {GroupTopicPolicy} from "./ingress";
import {TelegramFailure,type Store,type Telegram} from "./model";
import {checkOwnerForum} from "./owner-topic";
import {PROMISE_NOTE_MARKER} from "./promise-labels";
import {ReplyRoutes} from "./reply-routing";
import {sourcesVisible} from "./source-access";
import {isTopicPaused,topicHasSends} from "./topic-lifecycle";
import {rememberTopicIcon} from "./topic-icon";

const scopeKey=(chat:number,topic:number)=>`group:policy:${chat}:${topic}`;
const alreadyBound="thread_already_has_telegram_conversation: у разговора уже есть тема или личка — заведи подтред и привяжи тему к нему";

export function assertTopicThreadFree(store:Store,threadId:string,chat:number,topic:number) {
  const claim=store.get<string>("group:thread:"+threadId);
  if ((claim && claim!==scopeKey(chat,topic)) || store.get("chat:thread-project:"+threadId) ||
      store.list<{threadId?:string}>("reply:watch:").some(({value})=>value.threadId===threadId) ||
      store.list<{threadId?:string}>("chat:binding:").some(({value})=>value.threadId===threadId) ||
      store.list<GroupTopicPolicy>("group:policy:").some(({key,value})=>value.threadId===threadId && key!==scopeKey(chat,topic)))
    throw Error(alreadyBound);
}

type Events=BbPluginApi["sdk"]["threads"]["events"];

/** A direct BB user request, a proven Telegram owner turn, or an authenticated BB tell from such a turn.
 * Names in prompts and agent-generated text confer no authority. */
export async function topicOwnerWord(store:Store,events:Events,threadId:string,owner:number,signal:AbortSignal) {
  async function prove(thread:string, before:number, seen:Set<string>):Promise<boolean> {
    if (seen.has(thread) || seen.size>=4) return false;
    seen.add(thread);
    const rows=(await events.list({threadId:thread,order:"desc",limit:"100",signal,
      types:["client/turn/requested","turn/started","turn/completed","turn/input/accepted"]}))
      .filter(e=>e.createdAt<=before);
    const start=rows.find(e=>e.type==="turn/started" || e.type==="turn/completed");
    if (start?.type!=="turn/started" || start.scope.kind!=="turn") return false;
    const turn=start.scope.turnId;
    const accepted=rows.filter(e=>e.type==="turn/input/accepted" && e.scope.kind==="turn" && e.scope.turnId===turn);
    const first=accepted.at(-1);
    if (first?.type!=="turn/input/accepted" || new ReplyRoutes(store).hasForwardedInput(thread,turn)) return false;
    const request=rows.find(e=>e.type==="client/turn/requested" && e.data.requestId===first.data.clientRequestId);
    if (request?.type!=="client/turn/requested") return false;
    const {initiator,originPluginId,senderThreadId}=request.data;
    if (originPluginId==="telegram-projects") {
      const privateOwner=conversationOfThread(store,thread)?.kind==="owner" ? owner : undefined;
      const joined=store.get<number>(turnMixedKey(thread,turn));
      return turnStartedByMessage(store,thread,turn) && starterOfTurn(store,thread,turn,privateOwner)===owner && (joined===undefined || joined===owner);
    }
    // A native bridge note injected into a BB turn is not an input from another person. Anything else with an
    // uncertain author (including a genuine Telegram message joining that turn) cannot borrow the initial authority.
    const trustedAddition=(id:string)=>rows.some(r=>{
      if (r.type!=="client/turn/requested" || r.data.requestId!==id) return false;
      if (r.data.initiator==="user" && !r.data.originPluginId && !r.data.senderThreadId) return true;
      return r.data.originPluginId==="telegram-projects" && r.data.input?.length===1 && r.data.input.every(item=>
        item.type==="text" && item.visibility==="agent-only" && item.text.startsWith(PROMISE_NOTE_MARKER));
    });
    if (accepted.some(e=>e.type==="turn/input/accepted" && e!==first && !trustedAddition(e.data.clientRequestId))) return false;
    if (initiator==="user" && !originPluginId && !senderThreadId) return true;
    return initiator==="agent" && !originPluginId && !!senderThreadId && await prove(senderThreadId,request.createdAt,seen);
  }
  return prove(threadId,Date.now(),new Set());
}

/** One door for creating a topic (owner, 19.12): the owner's own conversation and its subthreads act for the owner,
 * whoever started the turn (voice from BB, a schedule), except a turn brought by a forward only; anywhere else the turn
 * must be started by the owner's own message ({@link topicOwnerWord}). */
export async function topicAuthority(store:Store,threads:Pick<BbPluginApi["sdk"]["threads"],"get">,events:Events,
  threadId:string,owner:number,signal:AbortSignal) {
  if ((await conversationOf(store,threads,threadId,signal))?.kind==="owner") {
    // Nor a turn handed down from one: a subthread started by a forwarded-only turn has no more authority than it.
    const routes=new ReplyRoutes(store);
    const notForwarded=async (thread:string,before:number,seen:Set<string>):Promise<boolean>=>{
      if (seen.has(thread) || seen.size>=4) return false;
      seen.add(thread);
      const rows=(await events.list({threadId:thread,order:"desc",limit:"100",signal,
        types:["client/turn/requested","turn/started","turn/completed","turn/input/accepted"]})).filter(e=>e.createdAt<=before);
      const start=rows.find(e=>e.type==="turn/started" || e.type==="turn/completed");
      const turn=start?.type==="turn/started" && start.scope.kind==="turn" ? start.scope.turnId : undefined;
      if (routes.hasForwardedInput(thread,turn)) return false;
      const first=rows.filter(e=>e.type==="turn/input/accepted" && e.scope.kind==="turn" && e.scope.turnId===turn).at(-1);
      const request=first?.type==="turn/input/accepted" ?
        rows.find(e=>e.type==="client/turn/requested" && e.data.requestId===first.data.clientRequestId) : undefined;
      const from=request?.type==="client/turn/requested" && request.data.initiator==="agent" ? request.data.senderThreadId : undefined;
      return from ? notForwarded(from,request!.createdAt,seen) : true;
    };
    return notForwarded(threadId,Date.now(),new Set());
  }
  return topicOwnerWord(store,events,threadId,owner,signal);
}

type Request={caller?:Conversation;callerId:string;threadId:string;ownerWord:boolean;chat:number} &
  ({action:"create";name:string;icon?:{emoji:string;id:string};ownerOnly?:true}|{action:"bind";topic:number});

type Dependencies={store:Store;threads:Pick<BbPluginApi["sdk"]["threads"],"get">;bot:number;owner:number;
  signal:AbortSignal;tg:Telegram;current:()=>boolean;isolated:(chat:number,topic:number)=>boolean;
  /** A topic was made without an icon: called once, nobody waits for it. */
  created?:(topic:number,name:string)=>void};

// Both the CLI and the owner tools change the same route. A different thread requires verified owner authority.
export function topicRouter(store:Store) {
  const busy=new Set<string>();
  return async (d:Omit<Dependencies,"store">,r:Request) => {
    const {threads,bot,owner,signal,tg}=d;
    const {chat,threadId,caller,action}=r;
    const topic=action==="bind" ? r.topic : 0;
    if (caller?.kind==="person" && !r.ownerWord) throw Error("topics_not_available_in_a_private_chat");
    if (!r.ownerWord && (caller?.kind!=="group" || caller.chat!==chat)) throw Error("topic_requires_owner_or_own_group");
    if (threadId!==r.callerId && !r.ownerWord) throw Error("topic_target_thread_requires_owner");
    if (!Number.isSafeInteger(chat) || chat>=0 || (action==="bind" && (!Number.isSafeInteger(topic) || topic<2)))
      throw Error("forum_topic_required");
    const key=scopeKey(chat,topic);
    const locks=[`thread:${threadId}`,`topic:${chat}:${topic}`];
    if (locks.some(k=>busy.has(k))) throw Error("topic_binding_in_progress");
    for (const k of locks) busy.add(k);
    try {
      assertTopicThreadFree(store,threadId,chat,topic || -1);
      const existing=action==="bind" ? store.get<GroupTopicPolicy>(key) : undefined;
      if (existing && existing.threadId!==threadId && !r.ownerWord) throw Error("topic_rebind_requires_owner");
      if (action==="bind" && !existing && !forumName(store,bot,chat,topic)) throw Error("topic_unknown");
      const own=caller?.kind==="group" && caller.chat===chat ? store.get<GroupTopicPolicy>(scopeKey(chat,caller.topic??0)) : undefined;
      const seen=(p:GroupTopicPolicy|undefined):p is GroupTopicPolicy=>!!p && p.chatId===chat && p.botId===bot &&
        (p.ownerId===owner || p.ownerId===undefined) && !p.privateChat;
      const base=existing ?? (seen(own) ? own : undefined) ?? forumDefaults(store,bot,owner,chat)?.source ??
        store.list<GroupTopicPolicy>(`group:policy:${chat}:`).map(row=>row.value).find(seen);
      if (!seen(base)) throw Error("connected_forum_required");
      if ((base.ownerOnly || base.ownerTopicManagerProjectId) && !r.ownerWord) throw Error("topic_requires_owner");
      if (base.isolated || (action==="bind" && d.isolated(chat,topic))) throw Error("isolated_thread_required");
      if (!sourcesVisible(base.deliverySources,bot,chat,existing?.topicId ?? base.topicId)) throw Error("forum_topic_unavailable");
      const thread=await threads.get({threadId,signal});
      if (thread.id!==threadId || !thread.projectId || !thread.environmentId || thread.visibility!=="visible" || thread.archivedAt || thread.deletedAt)
        throw Error("thread_unavailable");
      const projectId=thread.projectId;
      // The topic's working folder and shared/private boundary must not be changed by this operation.
      if (base.projectId && projectId!==base.projectId && (!r.ownerWord || base.ownerSharedProject || base.ownFolder || base.inOwnerProject))
        throw Error("topic_target_requires_conversation_project");
      const {username}=await checkOwnerForum(tg,chat,owner,bot,base.ownerSharedProject ? {shared:true} : {work:true});
      const current=()=>{
        signal.throwIfAborted();
        if (!d.current() || store.get<GroupTopicPolicy>(scopeKey(chat,base.topicId))?.threadId!==base.threadId ||
            store.get<GroupTopicPolicy>(scopeKey(chat,base.topicId))?.revision!==base.revision ||
            (action==="bind" && (store.get<GroupTopicPolicy>(key)?.revision!==existing?.revision ||
              store.get<GroupTopicPolicy>(key)?.threadId!==existing?.threadId))) throw Error("topic_binding_changed");
        if (action==="bind" && (isTopicPaused(store,bot,chat,topic) || topicHasSends(store,bot,chat,topic)))
          throw Error("forum_topic_unavailable: закончи текущую отправку и проверь, что тема открыта");
      };
      current();
      const revision=randomUUID();
      const makePolicy=(id:number):GroupTopicPolicy=>({
        ...(existing ? {...existing,threadId,projectId,revision} : inheritedForumPolicy(base,id,{threadId,projectId},revision)),
        botUsername:username,ownerId:owner,
        ...(action==="create" && r.ownerOnly && {ownerOnly:true,ownerTopic:true,allowedSenderIds:undefined}),
        ...(base.ownerSharedProject && {conversationBoundTopic:true}),
        // No messages from before the creation should be taken as work. Moving a topic keeps its existing boundary.
        acceptAfterSecond:action==="create" ? Math.floor(Date.now()/1000) : existing?.acceptAfterSecond ?? Math.floor(Date.now()/1000),
      });
      if (action==="bind") {
        if (existing?.threadId===threadId) return {topic,threadId,changed:false};
        assertTopicThreadFree(store,threadId,chat,topic);
        bindGroupTopic(store,makePolicy(topic),projectId);
        store.del(forumOptOutKey(bot,chat,topic));
        return {topic,threadId,changed:true,previousThreadId:existing?.threadId};
      }
      assertTopicThreadFree(store,threadId,chat,-1);
      // Validate before Telegram mutation. Keep the reservation on an uncertain creation instead of retrying it.
      validateGroupTopicBinding(store,makePolicy(Number.MAX_SAFE_INTEGER),projectId);
      const journal=`group:conversation-topic-create:${bot}:${threadId}`;
      if (store.get(journal)) throw Error("topic_creation_unconfirmed: сначала проверь создание темы в Telegram");
      const now=Math.floor(Date.now()/1000);
      store.put(journal,{chat,name:r.name,at:now});
      let made:{message_thread_id:number};
      try { made=await tg("createForumTopic",{chat_id:chat,name:r.name,...(r.icon && {icon_custom_emoji_id:r.icon.id})}); }
      catch (error) {
        if (error instanceof TelegramFailure && !error.ambiguous) store.del(journal);
        throw error;
      }
      const id=made?.message_thread_id;
      if (!Number.isSafeInteger(id) || id<2) throw Error("topic_creation_unconfirmed");
      store.put(journal,{chat,topic:id,name:r.name,at:now});
      rememberForumName(store,bot,chat,id,r.name,store.get<number>("ingress:offset") ?? 0,true,now);
      rememberTopicIcon(store,bot,chat,id,r.icon?.emoji);
      if (!r.icon) d.created?.(id,r.name);
      current();
      assertTopicThreadFree(store,threadId,chat,id);
      if (store.get(scopeKey(chat,id))) throw Error("topic_binding_changed");
      bindGroupTopic(store,{...makePolicy(id),acceptAfterSecond:now},projectId);
      store.del(journal);
      return {topic:id,threadId,changed:true};
    } finally {for (const k of locks) busy.delete(k);}
  };
}
