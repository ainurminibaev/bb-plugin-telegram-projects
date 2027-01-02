import {peopleClosed, PEOPLE_CLOSED} from "./people-gate";
import {successor} from "./successor";
import {randomUUID} from "node:crypto";
import {basename} from "node:path";
import type {Store} from "./model";
import type {ReplyRoute} from "./reply-routing";
import type {Conversation} from "./archive-access";
import {accessList,hasAccess} from "./rights";
import {forumName} from "./forum-defaults";
import {privatePolicyKey} from "./employee-private";
import {currentGroup} from "./group-migration";
import {isSharedOwnerPolicy} from "./group-binding";
import type {GroupTopicPolicy} from "./ingress";

// The agent's ordinary send: a topic of any group the bot is in, or the private chat of a person
// with access. No confirmation card: sending is a normal step of the agent's work.
// Who may send where follows the calling conversation:
// - the owner's conversation: any group and topic, any person with access;
// - a group: its own topics, and people with access who write in this group;
// - approved authors of a Telegram message: other groups where they are current members;
// - a person's private chat: also itself;
// - any conversation: back to the conversation whose open question it is answering.
// A question sent for another conversation is remembered, so the answer can go back there.

export type SendTarget={chat:number;topic:number};
/** The agent's own words on the two buttons of a question; the answer inside is «да» or «нет» whatever they say. */
export type AskLabels={yes:string;no:string};
export type Ask={id:string;target:number;origin:SendTarget;question:string;at:number;
  labels?:AskLabels;
  /** The message in the asking conversation the answer goes under (the request this question came from). */
  replyTo?:number;
  /** Exact asking thread when the owner receives the question in another Telegram conversation. */
  originThread?:string;
  /** The thread that leads the asking conversation of the owner now, when it is another one (moveAsks). */
  asker?:string;
  postedChat?:number;
  postedTopic?:number;
  /** The question's own message in the target chat: the record of where it was asked. */
  message?:number;
  /** `--whom`: the one person a question in a group is for. It only tells whose later message there may be an answer; it gives them no right. */
  whom?:{id:number;name:string};
  /** Where a question in a group stands, by Telegram's own answer to the sending. `blind` — the bot did not get ordinary messages there then. */
  posted?:{chat:number;topic?:number;messages:number[];blind?:true};
  /** Asked in an ordinary turn of the owner's chat: the answer's turn tells him what was answered and what comes next. */
  tellOwner?:true;
  /** The owner's own request it was asked in: the final of the answer's turn goes to that chat, while the thread leads it. An address, never a right. */
  task?:Extract<ReplyRoute,{kind:"telegram"}>;
  /** At whose request it was asked, when that is one known person. */
  askedBy?:number;
  /** Somebody without access to the agent has answered, and the answer was not passed on: when, never the words. */
  outsider?:number;
  /** When the asking conversation hears that there is no answer yet, once (`late` — it has heard). */
  until?:number;
  late?:true;
  /** Telling it did not work: how many times, and when to try again. */
  lateTries?:number;
  lateNext?:number;
  /** С183: did it reach the person; absent — a question from before this was kept. */
  delivered?:true|"no"|"unknown";
  /** The person wrote, but there is nothing to tell the asking conversation: asked to keep even that, or nothing of substance yet. Never said which. */
  nothing?:true;
  /** С187: a reaction in place of an answer. `at` — its turn was given, once; `clarified` — what that turn asked, once, and under which number. */
  seen?:{at?:number;thread?:string;tries?:number;next?:number;clarified?:{at:number;message?:number}}};
/** С183, the words the owner's curator set: neither «ответил» nor «ответа нет». */
export const NOTHING_YET="По этому вопросу сообщить пока нечего";
export function markNothing(store:Store,bot:number,id:string) {
  const ask=store.get<Ask>(askPrefix(bot)+id);
  if (ask) store.put(askPrefix(bot)+id,{...ask,nothing:true} satisfies Ask);
}
/** The answer of somebody who may not write to the agent there was not passed on: the question stays open, `--status` tells of it. */
export function markOutsider(store:Store,bot:number,id:string,now=Date.now()) {
  const ask=store.get<Ask>(askPrefix(bot)+id);
  if (ask) store.put(askPrefix(bot)+id,{...ask,outsider:now} satisfies Ask);
}
/** С183: a question that takes no answer any more: answered or taken back, and when. The answer itself is not kept. */
export type ClosedAsk={ask:Ask;at:number;withdrawn?:true;/** Answered, the words stay with who answered (`--kept`). */kept?:true};
/** What the asking conversation gets instead of words that the person asked not to pass on: the fact, and whom to ask. */
export const keptAnswer=(who:string)=>`(Ответ получен, самих слов здесь не будет. Там, где спрашивали, напиши ровно это: «Ответ получен. Решение уточните у <кого — ${who}, имя в нужном падеже>» — `+
  "и ничего не добавляй: ни причины, ни догадок. Не переспрашивай.)";
/** The same for a chat that gets the words themselves and not a turn. */
export const keptLine=(who:string)=>`Ответ получен. Решение можно уточнить напрямую: ${who}.`;
export function markKept(store:Store,bot:number,id:string) {
  const closed=store.get<ClosedAsk>(closedAskPrefix(bot)+id);
  if (closed) store.put(closedAskPrefix(bot)+id,{...closed,kept:true} satisfies ClosedAsk);
}
export const ASK_DAYS=7;
/** After its term a question still takes an answer for this long: the asking conversation was told that a later one comes back too. */
export const LATE_ANSWER_DAYS=3;
/** Until when a question takes an answer. */
export const openUntil=(a:Ask)=>Math.max(a.at+ASK_DAYS*86400_000,a.until===undefined ? 0 : a.until+LATE_ANSWER_DAYS*86400_000);
export const askPrefix=(bot:number)=>`send:ask:${bot}:`;
export const closedAskPrefix=(bot:number)=>`ask:closed:${bot}:`;
export const CLOSED_ASK_DAYS=30;

export function openAsks(store:Store,bot:number,target:number,now=Date.now()) {
  return store.list<Ask>(askPrefix(bot)).map(r=>r.value).filter(a=>a.target===target && now<openUntil(a));
}

/** A person, by Telegram ID or part of a name, among people with access. */
export function findPerson(store:Store,bot:number,who:string) {
  if (/^\d+$/.test(who.trim())) return Number(who.trim());
  const hits=matchPeople(accessList(store,bot),who);
  if (hits.length===1) return hits[0].id;
  throw Error(hits.length ? "person_ambiguous: "+hits.map(p=>p.name).join(", ") :
    "person_unknown; people with access: "+accessList(store,bot).map(p=>p.name).join(", "));
}
/** By part of a name; `every` — each word of what was asked is in the name, so «Анна Белова» is not any other Анна. */
export function matchPeople<P extends {name:string}>(people:readonly P[],who:string,every=false):P[] {
  const q=norm(who);
  // Names come in any case form ("Виктору", "Алисе"): a query word matches the stem of a name word.
  const stem=(w:string)=>w.length>4 ? w.slice(0,-2) : w.length>3 ? w.slice(0,-1) : w;
  const words=q.split(" ").filter(w=>w.length>2);
  const fits=(name:string,x:string)=>name.split(" ").some(w=>w.length>2 && x.startsWith(stem(w)));
  return !q ? [] : people.filter(p=>norm(p.name).includes(q) ||
    !!words.length && (every ? words.every(x=>fits(norm(p.name),x)) : words.some(x=>fits(norm(p.name),x))));
}

/** A group the bot is in, by chat ID or part of its title. */
export function findGroup(store:Store,bot:number,what:string) {
  if (/^-\d+$/.test(what.trim())) return currentGroup(store,Number(what.trim()));
  const q=norm(what);
  const groups=store.list<{chat:number;title?:string}>(`visibility:${bot}:group:`).map(r=>r.value);
  let hits=groups.filter(g=>norm(String(g.title??"")).includes(q));
  // Not found as a phrase: every word of the name is in the title (an agent may drop or reorder punctuation).
  if (!hits.length && q) hits=groups.filter(g=>{const t=norm(String(g.title??"")).split(" "); return q.split(" ").every(w=>t.includes(w));});
  // A group upgraded to a supergroup is one group under two numbers.
  hits=[...new Map(hits.map(g=>[currentGroup(store,g.chat),g])).entries()].map(([chat,g])=>({...g,chat}));
  if (hits.length===1) return hits[0].chat;
  const known=store.list<{title?:string}>(`visibility:${bot}:group:`).map(r=>r.value.title).join(", ");
  // Same titles are told apart by number: the agent repeats with --chat NUMBER.
  throw Error(hits.length ? "group_ambiguous: "+hits.map(g=>`${g.title} (--chat ${g.chat})`).join(", ") : "group_unknown; known groups: "+known);
}

// Quotes, brackets, dashes and other punctuation do not matter in a name: «Стенд — прогоны (только боты)» = стенд прогоны только боты.
const norm=(v:string)=>v.toLowerCase().replaceAll("ё","е").replace(/[«»"'“”„()\[\]{}<>.,:;!?·•|\/\\_\-–—]+/g," ").replace(/\s+/g," ").trim();
const groupTitle=(store:Store,bot:number,chat:number)=>
  String(store.get<{title?:string}>(`visibility:${bot}:group:${chat}`)?.title ?? chat);

/** Topics the bridge knows in a group: named ones and bound ones. */
export function groupTopics(store:Store,bot:number,chat:number) {
  const ids=new Set<number>([
    ...store.list<{name?:string}>(`group:topic-name:${bot}:${chat}:`).map(r=>Number(r.key.split(":").at(-1))),
    ...store.list<{topicId:number}>(`group:policy:${chat}:`).map(r=>r.value.topicId)]);
  // General (topic 0) of a forum is a target like any topic; in a group without topics 0 is the group itself.
  const forum=[...ids].some(t=>t>1);
  return [...ids].filter(t=>Number.isSafeInteger(t) && (t>0 || (t===0 && forum)))
    .map(t=>({topic:t,name:forumName(store,bot,chat,t) ?? (t<=1 ? "General" : "")}));
}

/** A topic by ID or part of its name, in one group or, without a group, in every group the bot is in. */
export function findTopic(store:Store,bot:number,chat:number|undefined,what:string):SendTarget {
  const groups=chat!==undefined ? [chat] :
    store.list<{chat:number}>(`visibility:${bot}:group:`).map(r=>r.value.chat);
  if (/^\d+$/.test(what.trim())) {
    if (chat===undefined) throw Error("group_required_for_topic_number");
    return {chat,topic:Number(what.trim())};
  }
  const q=norm(what);
  const all=groups.flatMap(g=>groupTopics(store,bot,g).map(t=>({chat:g,...t})));
  const exact=all.filter(t=>norm(t.name)===q);
  const hits=exact.length ? exact : all.filter(t=>t.name && norm(t.name).includes(q));
  if (hits.length===1) return {chat:hits[0].chat,topic:hits[0].topic};
  const list=(hits.length ? hits : all).map(t=>`${groupTitle(store,bot,t.chat)} / ${t.name||t.topic}`).join("; ");
  throw Error((hits.length ? "topic_ambiguous: " : "topic_unknown; known topics: ")+list);
}

// С62: a person with access who started the bot (a conversation, or an approved request) can be written to first.
export const reachable=(store:Store,bot:number,owner:number,person:number)=>
  hasAccess(store,bot,owner,person) && (!!store.get(privatePolicyKey(person)) ||
    store.get<{state?:string}>(`employee:private:access:${bot}:${owner}:${person}`)?.state==="approved");

/** Undefined when allowed, otherwise the reason. */
type MembershipLookup=(chat:number,person:number)=>Promise<{status:string;is_member?:boolean}>;

export const scheduleRequesterKey = (bot: number, threadId: string, automationId: string) =>
  `schedule:req:${bot}:${threadId}:${automationId}`;

/** Д4: only the verified requester's first binding may be written; same requester retry is idempotent. */
export function recordScheduleRequester(
  store: Store, bot: number, owner: number, threadId: string, requesterId: number | undefined, automationId: string,
): boolean {
  if (!threadId || !automationId || !requesterId || !Number.isSafeInteger(requesterId) || requesterId <= 0) return false;
  if (requesterId !== owner && !hasAccess(store, bot, owner, requesterId)) return false;
  const key = scheduleRequesterKey(bot, threadId, automationId);
  let accepted = false;
  store.atomic(() => {
    const previous = store.get<number>(key);
    if (previous !== undefined) {
      accepted = previous === requesterId;
      return;
    }
    store.put(key, requesterId);
    accepted = true;
  });
  return accepted;
}

/** Schedule IDs stay the same when BB moves a target thread; moving must not drop edit protection. */
export function scheduleRequesterForEdit(store: Store, bot: number, automationId: string): number | undefined {
  const bindings=store.list<number>(`schedule:req:${bot}:`).filter(({key})=>key.endsWith(`:${automationId}`));
  const requester=bindings[0]?.value;
  return Number.isSafeInteger(requester) && requester>0 && bindings.every(({value})=>value===requester) ? requester : undefined;
}

export function resolveScheduleRequester(
  store: Store, bot: number, owner: number, caller: Conversation | undefined, threadId: string, automationId?: string,
  /** Who is written with the schedule's place: the same person, for a schedule whose own record was lost. */
  recorded?: number,
): number | undefined {
  if (!caller || !automationId) return undefined;
  if (caller.kind === "owner") return owner;
  const bound = store.get<number>(scheduleRequesterKey(bot, threadId, automationId)) ?? recorded;
  if (!bound || !Number.isSafeInteger(bound) || bound <= 0) return undefined;
  if (caller.kind === "person" && bound !== caller.subject) return undefined;
  return hasAccess(store, bot, owner, bound) ? bound : undefined;
}

export async function sendRefusal(store:Store,bot:number,owner:number,caller:Conversation|undefined,target:SendTarget,
  groupsOf:(person:number)=>number[],askId?:string,author?:number,ask?:boolean,ownMessage=true,lookup?:MembershipLookup,participants?:number[],scheduled=false):Promise<string|undefined> {
  if (target.chat!==owner && peopleClosed(store)) return PEOPLE_CLOSED;
  // П28: an ordinary thread of this BB writes to the owner only (a group or a person stays a Telegram conversation's business).
  if (!caller) return target.chat===owner && !askId ? undefined : "send_only_from_a_telegram_conversation: an ordinary thread writes only to the owner (--person owner)";
  if (askId) {
    const ask=store.get<Ask>(askPrefix(bot)+askId);
    const own=caller.kind==="person" ? caller.subject : caller.kind==="group" ? caller.chat : owner;
    if (!ask || ask.target!==own || ask.origin.chat!==target.chat || ask.origin.topic!==target.topic) return "no_open_question_for_this_answer";
    if (caller.kind==="group" && target.chat===owner && ownerForumPolicy(store,bot,caller.chat,caller.topic ?? 0)?.ownerId===owner)
      return "owner_question_requires_card_reply: ответы из личной темы идут в исходный тред по кнопке или ответу на карточку. Старый вопрос без привязки карточки нужно задать снова.";
    return;
  }
  if (target.chat<0) {
    if (!store.get(`visibility:${bot}:group:${target.chat}`)) return "bot_is_not_in_this_group";
    if (caller.kind==="owner") return ownMessage ? undefined : "group_not_allowed_from_forward";
    if (caller.kind==="group" && caller.chat===target.chat) return;
    // С113: on the owner's own request («представься там») a group's conversation (a coordination chat) writes to any
    // group the bot is in — the first message to a new group included.
    if (caller.kind==="group" && author===owner && ownMessage) return;
    const authors=participants ?? (author===undefined ? [] : [author]);
    if (ownMessage && authors.length && authors.every(id=>hasAccess(store,bot,owner,id)) &&
        (caller.kind!=="person" || authors.includes(caller.subject))) {
      const title=groupTitle(store,bot,target.chat);
      for (const id of authors) {
        if (id===owner) continue;
        const name=accessList(store,bot).find(p=>p.id===id)?.name ?? String(id);
        const member=await lookup?.(target.chat,id).catch(()=>undefined);
        if (member && (["member","administrator","creator"].includes(member.status) ||
            (member.status==="restricted" && member.is_member===true))) continue;
        if (member && (["left","kicked"].includes(member.status) || (member.status==="restricted" && member.is_member===false)))
          return `писать в «${title}» по просьбе ${name} нельзя: его нет в этой группе`;
        return `не удалось проверить, состоит ли ${name} в «${title}»`;
      }
      return;
    }
    return "group_not_allowed_from_this_conversation: написать в другую группу может попросить владелец или одобренный участник той группы своим сообщением";
  }
  // Any conversation may ask the owner (С43): a question whose answer comes back here. A group's conversation may also
  // send the owner a short report («отпиши мне потом»): text only, marked with the group, see OWNER_REPORT_GAP_MS.
  if (target.chat===owner) return caller.kind==="owner" || ask || caller.kind==="group" ? undefined :
    "owner_only_with_a_question: send --person owner --ask --text '<what is asked, yes or no; what you can do yourself — «Разрешите сделать X?»>' [--request <number of the request message in this chat> | --asked-by '<who, in words>']; the answer comes back here";
  if (!reachable(store,bot,owner,target.chat))
    return "person_has_not_started_the_bot: mention them in a group instead and tell who asked why";
  if (caller.kind==="owner") return;
  // From a group a person's private chat is written only on the owner's own request (С44): the author decides, not the place.
  // From a group: on the owner's request («спишись с X») any approved person, even one who has not written there yet;
  // a person may ask to be written to privately themselves. Anyone else is answered in the group with a mention.
  // Д4: on a scheduled run from a group to the requester's DM, re-verify bot access and live group membership.
  if (caller.kind==="group" && author===owner) return;
  if (caller.kind==="group" && author===target.chat) {
    if (!scheduled) return;
    if (!hasAccess(store,bot,owner,author)) return "schedule_requester_lost_access: доступ к боту отозван";
    const member=await lookup?.(caller.chat,author).catch(()=>undefined);
    if (member && (["member","administrator","creator"].includes(member.status) ||
        (member.status==="restricted" && member.is_member===true))) return;
    if (member && (["left","kicked"].includes(member.status) || (member.status==="restricted" && member.is_member===false)))
      return "schedule_requester_left_group: участник вышел из группы, доставка в личку остановлена";
    return "schedule_membership_check_failed: не удалось проверить участие в группе";
  }
  if (caller.kind==="group" && groupsOf(target.chat).includes(caller.chat))
    return "person_only_on_the_owners_request_from_a_group: answer in this group and mention them";
  if (caller.kind==="person" && caller.subject===target.chat) return;
  return "person_not_allowed_from_this_conversation";
}

/** Where this conversation may send, for the agent to pick names from. */
export async function sendTargets(store:Store,bot:number,owner:number,caller:Conversation|undefined,groupsOf:(person:number)=>number[],author?:number|((chat:number)=>number|undefined),ownMessage=true,lookup?:MembershipLookup,participants?:number[]) {
  // Whose turn it is may depend on the target: beside a colleague agent the owner's word does not reach external chats.
  const authorFor=(chat:number)=>typeof author==="function" ? author(chat) : author;
  const groups=[];
  for (const {value:g} of store.list<{chat:number;title?:string}>(`visibility:${bot}:group:`)) {
    if (!await sendRefusal(store,bot,owner,caller,{chat:g.chat,topic:0},groupsOf,undefined,authorFor(g.chat),false,ownMessage,lookup,participants))
      groups.push({chat:g.chat,title:g.title ?? String(g.chat),topics:groupTopics(store,bot,g.chat)});
  }
  const people=[];
  for (const p of accessList(store,bot)) {
    const open=reachable(store,bot,owner,p.id);
    if (!open || !await sendRefusal(store,bot,owner,caller,{chat:p.id,topic:0},groupsOf,undefined,authorFor(p.id)))
      people.push({id:p.id,name:p.name,...(!open && {note:"has not started the bot: mention them in a group"})});
  }
  return {groups,people};
}

export function rememberAsk(store:Store,bot:number,target:number,origin:SendTarget,question:string,
  route:Pick<Ask,"originThread" | "postedChat" | "postedTopic" | "labels" | "whom" | "tellOwner" | "task" | "askedBy"> = {}) {
  // The same question to the same person from the same place stays one open question: one answer comes back once.
  const same=openAsks(store,bot,target).find(a=>a.origin.chat===origin.chat && a.origin.topic===origin.topic &&
    a.question===question && a.originThread===route.originThread && a.postedChat===route.postedChat && a.postedTopic===route.postedTopic && a.whom?.id===route.whom?.id &&
    a.labels?.yes===route.labels?.yes && a.labels?.no===route.labels?.no);   // other buttons may mean another thing by «да»
  if (same) { store.put(askPrefix(bot)+same.id,{...same,asker:undefined,nothing:undefined,seen:undefined,outsider:undefined,task:route.task,
    askedBy:same.askedBy===route.askedBy ? same.askedBy : undefined,at:Date.now()}); return same; }
  const ask:Ask={id:randomUUID().slice(0,8),target,origin,question:question,at:Date.now(),...route};
  store.put(askPrefix(bot)+ask.id,ask);
  return ask;
}

/** The open question that message N of a person's private chat is, by the bridge's own record of the sending. */
export const sentQuestion=(store:Store,bot:number,chat:number,message:number,now=Date.now())=>
  openAsks(store,bot,chat,now).find(a=>a.message===message || a.seen?.clarified?.message===message);

/** Questions to people whose term came without an answer. Each is told once; the answer still comes back if it comes later. */
export function lateAsks(store:Store,bot:number,owner:number,now=Date.now()) {
  return store.list<Ask>(askPrefix(bot)).map(r=>r.value)
    .filter(a=>a.target!==owner && a.target>0 && a.until!==undefined && !a.late && now>=(a.lateNext ?? a.until) && now<openUntil(a));
}
/** False: there is nothing to tell any more — answered, asked again or told already. */
export function markLate(store:Store,bot:number,ask:Ask,now=Date.now()) {
  const kept=store.get<Ask>(askPrefix(bot)+ask.id);
  if (!kept || kept.late || kept.until===undefined || kept.until>now) return false;
  store.put(askPrefix(bot)+ask.id,{...kept,late:true});
  return true;
}
/** The telling was refused: again after a while, a few times; a conversation that never takes it is left alone. */
const LATE_RETRY_MINUTES=[1,10,60,360];
export function lateRefused(store:Store,bot:number,ask:Ask,now=Date.now()) {
  const kept=store.get<Ask>(askPrefix(bot)+ask.id), tries=kept?.lateTries ?? 0;
  if (kept?.late && tries<LATE_RETRY_MINUTES.length)
    store.put(askPrefix(bot)+ask.id,{...kept,late:undefined,lateTries:tries+1,lateNext:now+LATE_RETRY_MINUTES[tries]*60_000});
}

/** «24h», «90m», «3d» or a moment in UTC: when to say that there is no answer. Null — not understood, past, or beyond ASK_DAYS. */
export function askTerm(value:string,now=Date.now()):number|null {
  const m=/^(\d{1,4})(m|h|d)$/.exec(value.trim());
  const at=m ? now+Number(m[1])*{m:60_000,h:3600_000,d:86400_000}[m[2] as "m"|"h"|"d"]
    : /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(Z|[+-]\d\d:\d\d)$/.test(value.trim()) ? Date.parse(value.trim()) : NaN;
  return Number.isFinite(at) && at>now && at<=now+ASK_DAYS*86400_000 ? at : null;
}

/** Words that wait for an answer: a question mark outside links, or a request to tell, choose or clarify. */
export function looksLikeQuestion(text:string) {
  const words=text.replace(/https?:\/\/\S+/g," ");
  return /\?/.test(words) || /(?<!\p{L})(уточни|подскажи|ответь|сообщи|напиши|скажи|подтверди|пришли|выбери|дай знать)(те)?(?!\p{L})/iu.test(words);
}

/** The question is over. What became of it is kept for the conversation that asked (С183). */
export function closeAsk(store:Store,bot:number,id:string,withdrawn=false,now=Date.now()) {
  const ask=store.get<Ask>(askPrefix(bot)+id);
  store.del(askPrefix(bot)+id);
  if (!ask) return;
  for (const {key,value} of store.list<ClosedAsk>(closedAskPrefix(bot))) if (now-value.at>=CLOSED_ASK_DAYS*86400_000) store.del(key);
  store.put(closedAskPrefix(bot)+id,{ask,at:now,...(withdrawn && {withdrawn:true as const})} satisfies ClosedAsk);
}
/** Whether the question reached the person. A later failure to send it again does not undo that it did. */
export function askDelivered(store:Store,bot:number,id:string,delivered:NonNullable<Ask["delivered"]>) {
  const ask=store.get<Ask>(askPrefix(bot)+id);
  if (ask && ask.delivered!==true) store.put(askPrefix(bot)+id,{...ask,delivered} satisfies Ask);
}
/** С168: the thread of the conversation that asked, also after that conversation got a new one. */
export const askingNow=(store:Store,ask:Ask)=>ask.asker ?? askingThread(store,ask);
/** The conversation that asked and gets the answer as a turn. */
export function askingThread(store:Store,ask:Ask) {
  return ask.originThread ? successor(store,ask.originThread) : store.get<{threadId?:string}>(`group:policy:${ask.origin.chat}:${ask.origin.topic}`)?.threadId;
}

/** One line per open question for this conversation's turn notes. */
/** Questions to the owner from other conversations, for the owner's own turn: the answer goes back with --answer. */
export function ownerAskNotes(store:Store,owner:number,now=Date.now(),replyTo?:number) {
  const asks=store.list<Ask>("send:ask:").map(r=>r.value).filter(a=>a.target===owner && now-a.at<ASK_DAYS*86400_000);
  if (!asks.length) return "";
  // A reply to the question message itself names the question; otherwise several open questions are never guessed.
  const replied=replyTo===undefined ? undefined : store.list<string>("send:ask-msg:").find(r=>r.key.endsWith(":"+replyTo))?.value;
  const own=replied ? asks.find(a=>a.id===replied) : undefined;
  if (own) return `Владелец ответил на вопрос из другого разговора: «${own.question.slice(0,300)}». Передай его ответ туда: `+
    `bb telegram-projects send --answer ${own.id} --text "<ответ владельца его словами>"`;
  // 0.9.77 (owner, case 35: «это же просто чат»): a text without a reply to a question's card is this chat's own
  // message — open questions of other conversations are never glued to it. They are answered by a button or a reply.
  return "";
}

export function ownerForumPolicy(store: Store, bot: number, chat: number, topic: number) {
  const policy = chat < 0 ? store.get<GroupTopicPolicy>(`group:policy:${chat}:${topic}`) : undefined;
  return policy && policy.botId===bot && isSharedOwnerPolicy(policy) ? policy : undefined;
}

export function askNotes(store:Store,bot:number,target:number,topic=0) {
  // Owner cards are resolved by ingress; an ordinary topic turn never inherits an open question.
  if (ownerForumPolicy(store,bot,target,topic)) return "";
  const asks=openAsks(store,bot,target);
  // С183: an answer that is kept here must not look like silence there.
  return [...asks.map(a=>
    `Открытый вопрос по просьбе другого разговора: «${a.question}». Когда получишь ответ, передай его туда: `+
    `bb telegram-projects send --answer ${a.id} --text "…"`),
    ...(asks.length ? ["Ответил, но просил содержание туда не передавать — вместо --text поставь --kept: там узнают только, что ответ получен и у кого уточнить; "+
      "иначе там решат, что ответа нет. Просил не говорить и о самом ответе или отозвался на этот вопрос без сути («ок, посмотрю») — поставь --nothing-yet: "+
      `там скажут «${NOTHING_YET}», а разрешит или ответит позже — передашь обычным --text. Написал о другом, вопроса не касаясь, — это не ответ: ничего не ставь.`] : [])].join("\n");
}

/** A group conversation's plain report to the owner: at most one per this gap per conversation. */
export const OWNER_REPORT_GAP_MS=3*60_000;

/** A group conversation's report to the owner: the text marked with the place, or why it does not go. */
export function ownerReport(store:Store,bot:number,caller:{kind:"group";chat:number;topic?:number},body:string,hasFile:boolean,now=Date.now()):
  {text:string}|{error:string} {
  if (hasFile) return {error:"owner_report_text_only: a report to the owner from a group is text only; put the file in this group or ask with --ask"};
  const text=body.trim();
  if (!text) return {error:"text_required"};
  const gapKey=`send:owner-report:${bot}:${caller.chat}:${caller.topic ?? 0}`;
  if (now-(store.get<number>(gapKey) ?? 0)<OWNER_REPORT_GAP_MS)
    return {error:"owner_report_too_soon: one report to the owner per "+OWNER_REPORT_GAP_MS/60_000+" minutes from this conversation; put everything in one message"};
  const title=store.get<{title?:string}>(`visibility:${bot}:group:${caller.chat}`)?.title ?? "группа";
  const topicName=caller.topic ? groupTopics(store,bot,caller.chat).find(t=>t.topic===caller.topic)?.name : undefined;
  store.put(gapKey,now);
  return {text:`Из группы «${title}»${caller.topic ? ", тема «"+(topicName || caller.topic)+"»" : ""}:\n${text}`};
}

/** agents-in-chats п.6: the agent's curator as the addressee of a question (consent on work); undefined target with the reason otherwise. */
export function curatorTarget(curatorIds:number[],ask:boolean):{chat:number;topic:number}|{error:string} {
  const curator=curatorIds[0];
  if (!curator) return {error:"no_curator: у этого агента куратор не назначен — спроси владельца (--person owner --ask)"};
  if (!ask) return {error:"curator_only_with_a_question: куратору — вопрос с --ask; ответ вернётся сюда"};
  return {chat:curator,topic:0};
}

/**
 * A file a group's or a person's conversation may send: received from Telegram in this very chat (its inbox and
 * memory-download folders) or made by this conversation's own tasks (outputs/<task number>/). Paths are real paths.
 */
export function conversationMayAttach(real:string,where:{inboxRoots:string[];bot:number;chat:number;taskDirs:string[]}) {
  const under=(dir:string)=>real.startsWith(dir.replace(/\/+$/,"")+"/");
  return where.inboxRoots.some(root=>under(`${root}/groups/${where.bot}/${where.chat}`) || under(`${root}/archive/${where.bot}/${where.chat}`)) ||
    where.taskDirs.some(under);
}

export type ChildThread = {id:string; parentThreadId?:string|null; environmentId?:string|null; createdAt?:number; deletedAt?:number|null};
/**
 * С142: a file a subthread of this conversation made — under its own folder's outputs/, after the subthread was
 * created — and named in its own answer. The conversation relays the subthread's result with that file.
 */
export async function childMadeFile(real:string,threadId:string,deps:{
  children:()=>Promise<ChildThread[]>; root:(environmentId:string)=>Promise<string>;
  mtime:(path:string)=>Promise<number>; said:(childId:string)=>Promise<string>;
}) {
  const name=basename(real);
  for (const child of await deps.children().catch(()=>[] as ChildThread[])) {
    if (child.parentThreadId!==threadId || child.deletedAt || !child.environmentId || !child.createdAt) continue;
    const root=(await deps.root(child.environmentId).catch(()=>"")).replace(/\/+$/,"");
    if (!root || !real.startsWith(root+"/outputs/")) continue;
    if (await deps.mtime(real).catch(()=>0)<child.createdAt-1000) continue;
    if ((await deps.said(child.id).catch(()=>"")).includes(name)) return true;
  }
  return false;
}

/** The named target is the conversation's own chat and topic. */
export function toOwnChat(store:Store,bot:number,caller:Conversation,opt:{chat?:string;topic?:string;person?:string}) {
  try {
    if (caller.kind==="person") return !!opt.person && findPerson(store,bot,opt.person)===caller.subject;
    if (caller.kind!=="group" || opt.person || (!opt.chat && !opt.topic)) return false;
    const chat=opt.chat ? findGroup(store,bot,opt.chat) : caller.chat;
    const topic=opt.topic ? findTopic(store,bot,chat,opt.topic).topic : 0;
    return chat===caller.chat && (topic<=1 ? 0 : topic)===((caller.topic ?? 0)<=1 ? 0 : caller.topic);
  } catch { return false; }
}
