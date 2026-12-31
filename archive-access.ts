import {ADD_REFUSED, peopleClosed} from "./people-gate";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import type {Store} from "./model";
import type {GroupTopicPolicy} from "./ingress";
import type {Archive,ArchiveQuery} from "./archive";
import {normalize} from "./archive";
import {currentGroup} from "./group-migration";
import {isTopicPaused} from "./topic-lifecycle";
import {accessList,groupOnModeration,groupSettings,hasAccess,installKind,ownerMemoryChoiceKey,saveGroupSettings,setAccess} from "./rights";

// Who may read what in the conversation archive. The calling conversation comes from the thread
// BB reports for the tool call, never from the agent: a subthread belongs to the conversation of
// its nearest bound ancestor.
//
// - The owner's private chat reads every group and the owner's own chat; never another person's private chat.
// - A group with its own memory ("separate") reads only itself, all its topics.
// - A group with shared memory has only the owner in it: it reads like the owner's private chat.
// - A person's private chat reads itself, the shared groups and the groups that person writes in.

export type Conversation={kind:"owner"}|{kind:"group";chat:number;topic?:number;/** С163: that topic has been deleted. */deleted?:true}|{kind:"person";subject:number};
/** Employee guest DMs default to their own chat. The owner's cross-chat search is unchanged. */
export function archiveSearchScope(query:ArchiveQuery, conversation:Conversation) {
  const named=query.chat?.trim();
  if (conversation.kind==="person" && !named)
    return {query:{...query,chat:String(conversation.subject)},whereSearched:"Где искал: только в этой личке. Для поиска по группе укажи её название или ID."};
  if (conversation.kind==="owner") return {query};
  const place=named && named!=="*" ? "в указанном чате, если он доступен этому разговору" : "в чатах, доступных этому разговору";
  return {query,whereSearched:`Где искал: ${place}.`};
}

export type GroupMemory="shared"|"separate";

/** The group's memory setting, or the default: a personal assistant's groups share, an employee's are separate. */
export function groupMemory(store:Store,bot:number,chat:number):GroupMemory {
  const saved=(groupSettings(store,bot,chat) as {memory?:GroupMemory}|undefined)?.memory;
  return saved ?? (installKind(store)==="assistant" ? "shared" : "separate");
}

type Stranger={id:number;name:string;channel?:true};
type GroupGuard={chat:number;title:string;unknown:Stranger[]};
/** Everyone not approved who joined or wrote in a group since it turned guest: approving one does not clear the rest. */
const unknownKey=(bot:number,chat:number)=>`gm:unknown:${bot}:${chat}`;
/** A group whose «separate» memory predates the reason being kept: the owner is asked once, never switched silently. */
const askedRestoreKey=(bot:number,chat:number)=>`gm:asked-restore:${bot}:${chat}`;
const personName=(u:any)=>[u.first_name,u.last_name].filter(Boolean).join(" ").slice(0,64) || (u.username ? "@"+u.username : "новый участник");

/**
 * A group is the owner's own conversation when its memory is shared: only the owner, people he approved and the agent
 * are there. A person nobody approved (who joined or wrote, or wrote on behalf of his own channel) makes it a guest
 * conversation at once (memory becomes "separate"); every such person is kept until approved. An anonymous admin
 * (on behalf of the group itself) and the linked channel's automatic forward are not a person.
 * Returns what to tell the owner: a guest group (once, with everyone unknown), or — for a group made separate before
 * reasons were kept — a one-time question whether to return the shared memory now that the writer is approved.
 */
export function guardGroupMemory(store:Store,bot:number,owner:number,update:any):
  ({kind:"guest"}&GroupGuard)|{kind:"restore?";chat:number;title:string}|undefined {
  const m=update?.message;
  if (!m || !["group","supergroup"].includes(m.chat?.type) || !(m.chat.id<0)) return;
  const chat=m.chat.id, title=String(m.chat.title??"группа");
  const strange=(u:any)=>u && Number.isSafeInteger(u.id) && !u.is_bot && !hasAccess(store,bot,owner,u.id);
  const found:Stranger[]=(Array.isArray(m.new_chat_members) ? m.new_chat_members : []).filter(strange).map((u:any)=>({id:u.id,name:personName(u)}));
  if (m.sender_chat) {
    if (m.sender_chat.id!==chat && !m.is_automatic_forward) found.push({id:m.sender_chat.id,name:String(m.sender_chat.title ?? "канал").slice(0,64),channel:true});
  } else if (strange(m.from)) found.push({id:m.from.id,name:personName(m.from)});
  const key=unknownKey(bot,chat);
  // Someone who left is no longer there: off the list (the memory stays as it is until the owner decides).
  const before=store.get<Stranger[]>(key) ?? [];
  if (m.left_chat_member && before.some(k=>k.id===m.left_chat_member.id)) store.put(key,before.filter(k=>k.id!==m.left_chat_member.id));
  const known=store.get<Stranger[]>(key) ?? [];
  if (found.length) {
    const all=[...known,...found.filter(f=>!known.some(k=>k.id===f.id))];
    store.put(key,all);
    if (groupMemory(store,bot,chat)!=="shared") return;
    saveGroupSettings(store,bot,chat,{memory:"separate"},"мост: в группе незнакомый человек");
    return {kind:"guest",chat,title,unknown:all};
  }
  // An approved person wrote in a group made separate before reasons were kept (no list): ask the owner once.
  const settings=groupSettings(store,bot,chat) as {memory?:GroupMemory;version?:number}|undefined;
  if (!m.from || m.from.is_bot || !hasAccess(store,bot,owner,m.from.id) || store.get(key)!==undefined) return;
  if (settings?.memory!=="separate" || (settings.version ?? 1)<2 || store.get(askedRestoreKey(bot,chat)) ||
      store.get(ownerMemoryChoiceKey(bot,chat))==="separate") return;
  store.put(askedRestoreKey(bot,chat),Date.now());
  return {kind:"restore?",chat,title};
}

const approveButton=(chat:number,p:Stranger)=>({text:`Одобрить ${p.name} (доступ к боту)`.slice(0,60),callback_data:`gm:ok:${chat}:${p.id}`});
const pending=(unknown:Stranger[])=>unknown.map(p=>p.name).join(", ");

/** The owner's message: who came, what changed, and what he can do. */
export function groupMemoryNotice(event:NonNullable<ReturnType<typeof guardGroupMemory>>) {
  if (event.kind==="restore?") return {text:`В «${event.title}» все, кто сейчас пишет, одобрены. Вернуть группе общую память?`,
    reply_markup:{inline_keyboard:[[{text:"Вернуть",callback_data:`gm:back:${event.chat}`},{text:"Оставить отдельной",callback_data:`gm:keep:${event.chat}`}]]}};
  const people=event.unknown.filter(p=>!p.channel);
  const one=event.unknown.length===1;
  return {text:`В «${event.title}» ${one ? "появился" : "есть люди, которых я не знаю:"} ${pending(event.unknown)}${one ? " — я его не знаю" : ""}. `+
      `Пока ${one ? "он" : "они"} в группе, я использую там только переписку этой группы, без общей памяти.`+
      (people.length ? " «Одобрить» даёт человеку доступ к боту, как в списке допуска." : ""),
    reply_markup:{inline_keyboard:[...people.slice(0,5).map(p=>[approveButton(event.chat,p)]),[{text:"Оставить так",callback_data:`gm:keep:${event.chat}`}]]}};
}

/**
 * The owner's buttons. «Одобрить X» adds X to access and takes him off the group's unknown list; the shared memory
 * comes back only when nobody unknown is left. «Вернуть» (an old separate group) returns it; «Оставить» keeps it.
 */
export function groupMemoryAnswer(store:Store,bot:number,owner:number,update:any):
  {callbackId:string;text:string;chat:number;message:number;reply_markup?:{inline_keyboard:unknown[][]}}|undefined {
  const q=update?.callback_query;
  const m=/^gm:(ok|keep|back):(-\d+)(?::(\d+))?$/.exec(String(q?.data ?? ""));
  if (!m || q.from?.id!==owner || !q.message) return;
  const chat=Number(m[2]);
  const reply={callbackId:String(q.id),chat:q.message.chat.id,message:q.message.message_id};
  if (m[1]==="keep") return {...reply,text:"Оставил так: в этой группе — только её переписка."};
  const ownChoice=store.get(ownerMemoryChoiceKey(bot,chat))==="separate";
  if (m[1]==="back") {
    if (ownChoice) return {...reply,text:"Не вернул: память этой группы вы сами сделали отдельной в настройках."};
    const now=(store.get<Stranger[]>(unknownKey(bot,chat)) ?? []).filter(p=>!hasAccess(store,bot,owner,p.id));
    if (now.length) return {...reply,text:`Не вернул: в группе появились не одобренные — ${pending(now)}.`};
    saveGroupSettings(store,bot,chat,{memory:"shared"},"владелец (кнопка «Вернуть»)");
    return {...reply,text:"Готово: в группе снова общая память."};
  }
  const key=unknownKey(bot,chat);
  const unknown=store.get<Stranger[]>(key) ?? [];
  const id=Number(m[3]);
  const person=unknown.find(p=>p.id===id);
  const name=person?.name ?? String(id);
  if (peopleClosed(store)) return {...reply,text:ADD_REFUSED};
  if (!accessList(store,bot).some(p=>p.id===id)) setAccess(store,bot,[...accessList(store,bot),{id,name}]);
  const left=unknown.filter(p=>p.id!==id && !hasAccess(store,bot,owner,p.id));
  store.put(key,left);
  if (left.length) return {...reply,text:`${name} одобрен. В группе ещё не одобрены: ${pending(left)} — общая память пока выключена.`,
    reply_markup:{inline_keyboard:[...left.filter(p=>!p.channel).slice(0,5).map(p=>[approveButton(chat,p)]),[{text:"Оставить так",callback_data:`gm:keep:${chat}`}]]}};
  if (ownChoice) return {...reply,text:`Готово: ${name} одобрен. Память группы остаётся отдельной — так вы выбрали в настройках.`};
  saveGroupSettings(store,bot,chat,{memory:"shared"},`владелец (кнопка «Одобрить ${name}»)`);
  return {...reply,text:`Готово: ${name} одобрен, в группе снова общая память.`};
}

/** A previous thread of the owner's private chat or topic (/new, a moved folder) whose answers the bridge still
 *  delivers there: until it is archived it stays the owner's, so schedules and subthreads set up in it keep reading. */
function formerOwnerThread(store:Store,threadId:string) {
  const owner=store.get<number>("owner:id");
  return Boolean(owner) && store.list<{threadId?:string;owner?:number}>("reply:watch:")
    .some(({value})=>value.threadId===threadId && value.owner===owner);
}

export function conversationOfThread(store:Store,threadId:string):Conversation|undefined {
  if (store.list<{threadId?:string}>("chat:binding:").some(({value})=>value.threadId===threadId)) return {kind:"owner"};
  const scope=store.get<string>("group:thread:"+threadId);
  const policy=scope ? store.get<GroupTopicPolicy>(scope) : undefined;
  if (!policy || policy.threadId!==threadId) return scope || !formerOwnerThread(store,threadId) ? undefined : {kind:"owner"};
  return policy.privateChat ? {kind:"person",subject:policy.chatId} : {kind:"group",chat:policy.chatId,topic:policy.topicId};
}

/** A thread of a deleted topic, and its subthreads, keep that topic's rights: never those of a thread above it. */
export function deletedTopicOf(store:Store,threadId:string):Conversation|undefined {
  const m=/^group:deleted:(-\d+):(\d+)$/.exec(String(store.get("group:thread:"+threadId) ?? ""));
  return m ? {kind:"group",chat:currentGroup(store,Number(m[1])),topic:Number(m[2]),deleted:true} : undefined;
}

export async function conversationOf(store:Store,threads:Pick<BbPluginApi["sdk"]["threads"],"get">,threadId:string,signal?:AbortSignal) {
  let current:string|undefined=threadId;
  // A subthread is never taken for an ordinary thread (which may write to the owner) just for being deep.
  for (const passed=new Set<string>();current;) {
    if (passed.has(current) || passed.size>=200) throw Error("thread_origin_unknown");
    passed.add(current);
    const found=conversationOfThread(store,current) ?? deletedTopicOf(store,current);
    if (found) return found;
    // Its conversation moved to another thread: what stands above it is not its place.
    if (movedConversationOfThread(store,current)) return undefined;
    const thread=await threads.get({threadId:current,signal}) as {parentThreadId?:string|null};
    current=thread.parentThreadId ?? undefined;
  }
  return undefined;
}

/** Exact, current binding for platform maintenance. Never inherit a parent's archive or another topic. */
export function archiveRefreshScope(store:Store,bot:number,owner:number,threadId:string,projectId:string) {
  const dm=store.get<{threadId?:string;projectId?:string;revision?:string}>("chat:binding:0");
  if (store.get("conversation:closed:"+threadId)) return;
  if (dm?.threadId===threadId && dm.projectId===projectId) return {chat:owner,topic:0,revision:dm.revision};
  const scope=store.get<string>("group:thread:"+threadId);
  const p=scope ? store.get<GroupTopicPolicy>(scope) : undefined;
  if (!p || p.threadId!==threadId || p.projectId!==projectId || p.botId!==bot ||
      (p.ownerId!==undefined && p.ownerId!==owner) || scope!==`group:policy:${p.chatId}:${p.topicId}`) return;
  if (p.privateChat ? p.topicId!==0 || p.chatId<=0 || !hasAccess(store,bot,owner,p.chatId)
      : p.chatId>=0 || groupOnModeration(store,bot,p.chatId) || isTopicPaused(store,bot,p.chatId,p.topicId)) return;
  return {chat:p.chatId,topic:p.topicId,revision:p.revision};
}

/**
 * A thread that was the conversation of a group or a person until the binding moved to another thread: it keeps its
 * claim but no longer acts for that place. Says where the conversation went, so the refusal can name it.
 */
export function movedConversationOfThread(store:Store,threadId:string):{chatId:number;topicId:number;threadId:string;privateChat:boolean}|undefined {
  const scope=store.get<string>("group:thread:"+threadId);
  const policy=scope ? store.get<GroupTopicPolicy>(scope) : undefined;
  if (!policy || !policy.threadId || policy.threadId===threadId) return;
  return {chatId:policy.chatId,topicId:policy.topicId,threadId:policy.threadId,privateChat:!!policy.privateChat};
}

export async function movedConversationOf(store:Store,threads:Pick<BbPluginApi["sdk"]["threads"],"get">,threadId:string,signal?:AbortSignal) {
  let current:string|undefined=threadId;
  // A subthread is never taken for an ordinary thread (which may write to the owner) just for being deep.
  for (const passed=new Set<string>();current;) {
    if (passed.has(current) || passed.size>=200) throw Error("thread_origin_unknown");
    passed.add(current);
    if (conversationOfThread(store,current)) return;
    const moved=movedConversationOfThread(store,current);
    if (moved) return moved;
    const thread=await threads.get({threadId:current,signal}) as {parentThreadId?:string|null};
    current=thread.parentThreadId ?? undefined;
  }
  return undefined;
}

/** The refusal for a thread whose conversation moved: in words, with where to pass the work. */
export function movedConversationRefusal(moved:{chatId:number;topicId:number;threadId:string;privateChat:boolean},title?:string) {
  const place=moved.privateChat ? "лички" : "группы «"+(title ?? "группа")+"»"+(moved.topicId ? ", тема "+moved.topicId : "");
  return "conversation_moved: этот тред больше не ведёт разговор "+place+" — его ведёт тред "+moved.threadId+
    ". Отправка туда и список адресатов отсюда недоступны. Передай дело тому треду: bb thread tell "+moved.threadId+" '…' (что сделать и где лежит результат).";
}

export function readableChats(store:Store,archive:Pick<Archive,"groupsOf">,bot:number,owner:number,c:Conversation) {
  const open=(chat:number)=>!groupOnModeration(store,bot,chat);
  const asOwner=(chat:number)=>open(chat) && (chat<0 || chat===owner);
  if (c.kind==="owner") return asOwner;
  if (c.kind==="group") {
    if (groupMemory(store,bot,c.chat)==="separate") return (chat:number)=>chat===c.chat && open(chat);
    // Shared memory: only the owner is there, so it reads like the owner's private chat.
    return (chat:number)=>open(c.chat) && asOwner(chat);
  }
  const member=new Set(archive.groupsOf(bot,c.subject));
  const shared=(chat:number)=>chat<0 && groupMemory(store,bot,chat)==="shared";
  return (chat:number)=>open(chat) && (chat===c.subject || shared(chat) || member.has(chat));
}

export type ArchiveMemberLookup = (chat: number, person: number) => Promise<{ status: string; is_member?: boolean }>;

export function isActiveGroupMember(member: { status?: string; is_member?: boolean } | undefined): boolean {
  if (!member) return false;
  return (
    member.status === "creator" ||
    member.status === "administrator" ||
    member.status === "member" ||
    (member.status === "restricted" && member.is_member === true)
  );
}

export type MembershipCache = {
  get: (bot: number, chat: number, person: number) => boolean | undefined;
  set: (bot: number, chat: number, person: number, ok: boolean) => void;
  clear: () => void;
};

/** Short in-memory cache of confirmed Telegram group membership (default 60 s). Transient API errors are never cached. */
export function createMembershipCache(ttlMs = 60_000, now: () => number = Date.now): MembershipCache {
  const entries = new Map<string, { ok: boolean; expiresAt: number }>();
  const key = (bot: number, chat: number, person: number) => `${bot}:${chat}:${person}`;
  return {
    get(bot, chat, person) {
      const k = key(bot, chat, person);
      const hit = entries.get(k);
      if (!hit) return undefined;
      if (now() >= hit.expiresAt) {
        entries.delete(k);
        return undefined;
      }
      return hit.ok;
    },
    set(bot, chat, person, ok) {
      if (entries.size >= 2000) {
        const t = now();
        for (const [k, v] of entries) if (t >= v.expiresAt) entries.delete(k);
        if (entries.size >= 2000) entries.clear();
      }
      entries.set(key(bot, chat, person), { ok, expiresAt: now() + ttlMs });
    },
    clear() {
      entries.clear();
    },
  };
}

/**
 * 0.9.85: live membership check (getChatMember) for a non-owner person reading the archive (search, exact message ID,
 * attachment download, reactions). Silent new members see their group; removed/left members lose access even if they
 * wrote there earlier; API failures fail closed; owner and group conversations keep their existing rules without calls.
 */
export async function resolveReadableChats(
  store: Store,
  archive: Pick<Archive, "groupsOf">,
  bot: number,
  owner: number,
  c: Conversation,
  lookup?: ArchiveMemberLookup,
  cache?: MembershipCache,
  onlyChats?: number[],
): Promise<(chat: number) => boolean> {
  if (c.kind !== "person") return readableChats(store, archive, bot, owner, c);
  if (!lookup) return (chat: number) => chat === c.subject;

  const candidates = new Set<number>();
  if (onlyChats) {
    for (const id of onlyChats) if (Number.isSafeInteger(id) && id < 0) candidates.add(id);
  } else {
    for (const { value: g } of store.list<{ chat: number }>(`visibility:${bot}:group:`)) {
      if (Number.isSafeInteger(g.chat) && g.chat < 0) candidates.add(g.chat);
    }
    for (const { value: p } of store.list<GroupTopicPolicy>("group:policy:")) {
      if (p.botId === bot && Number.isSafeInteger(p.chatId) && p.chatId < 0) candidates.add(p.chatId);
    }
    for (const id of archive.groupsOf(bot, c.subject)) {
      if (Number.isSafeInteger(id) && id < 0) candidates.add(id);
    }
  }

  const allowed = new Set<number>();
  await Promise.all(
    [...candidates].map(async (chat) => {
      if (groupOnModeration(store,bot,chat)) return;
      const cached = cache?.get(bot, chat, c.subject);
      if (cached !== undefined) {
        if (cached) allowed.add(chat);
        return;
      }
      try {
        const res = await lookup(chat, c.subject);
        const ok = isActiveGroupMember(res);
        cache?.set(bot, chat, c.subject, ok);
        if (ok) allowed.add(chat);
      } catch {
        // Fail closed on API error and do not cache the transient failure.
      }
    }),
  );
  return (chat: number) => chat === c.subject || (allowed.has(chat) && !groupOnModeration(store,bot,chat));
}

/**
 * Mycelium step 1 («не вижу ≠ нет»): where a search looked and that places of the agent's memory are closed to this
 * conversation. A search used to drop closed chats silently, and an empty answer read as «there was no answer».
 * The owner's conversation gets the closed places of the query's period and chat by kind, number and title. Any other
 * conversation gets only that some places are closed — computed over the whole archive, not the query, so it learns
 * nothing about who talked when or which chat titles exist. No text and no matches of closed places anywhere.
 */
export type SearchCoverage={complete:boolean;searched:{groups:number;privates:number};
  closed?:{privates:number;groups:number;titles:string[]};note?:string};

export function searchCoverage(chats:{chat:number;type?:string;title?:string}[],readable:(chat:number)=>boolean,
  c:Conversation,found:number):SearchCoverage {
  const isGroup=(x:{chat:number})=>x.chat<0;
  const open=chats.filter(x=>readable(x.chat)), shut=chats.filter(x=>!readable(x.chat));
  const cov:SearchCoverage={complete:!shut.length,
    searched:{groups:open.filter(isGroup).length,privates:open.filter(x=>!isGroup(x)).length}};
  if (!shut.length) return cov;
  let where="в личках и других группах";
  if (c.kind==="owner") {
    cov.closed={privates:shut.filter(x=>!isGroup(x)).length,groups:shut.filter(isGroup).length,
      titles:shut.map(x=>(x.title||String(x.chat)).slice(0,64))};
    where=[cov.closed.privates ? `в личках (${cov.closed.privates})` : "",cov.closed.groups ? `в других группах (${cov.closed.groups})` : ""]
      .filter(Boolean).join(" и ");
  }
  cov.note=(found ? "Поиск неполный" : "Поиск неполный, пустой ответ не значит «нет»")+
    `: ${where} этому разговору не видно. Отвечая «нет / не сделано / не поступало», скажи, где не видишь `+
    "(«в личке не вижу, видел только …»), и проверь следы дел: bb personal-assistant trace find.";
  return cov;
}

/**
 * The places a search's coverage is counted over. A chat named by number: exactly that place (the asker named it), so
 * rights and «closed» are worked out for the same set; for anyone but the owner whether or not it exists. By title —
 * only the owner gets the matching places; anyone else, with or without a title, the whole archive, so a search
 * reveals no titles and no activity.
 */
export function coverageScope(chatsIn:(q:{from?:string;to?:string;timeZone?:string})=>{chat:number;type:string;title:string}[],
  c:Conversation,query:{chat?:string;from?:string;to?:string;timeZone?:string}) {
  const named=query.chat?.trim();
  if (named!==undefined && /^-?\d+$/.test(named)) {
    // Anyone but the owner: the named place as it is, known or not — a closed chat and a number that does not exist
    // answer alike (its rights decide), so a search tells no one which chats there are.
    if (c.kind!=="owner") return [{chat:Number(named),type:"",title:""}];
    return chatsIn(query).filter(x=>x.chat===Number(named));
  }
  if (c.kind!=="owner") return chatsIn({});
  const chats=chatsIn(query);
  return named===undefined ? chats : chats.filter(x=>normalize(x.title??"").includes(normalize(named)));
}
