import {basename} from "node:path";
import {startOfRequest} from "./repeat-start";
import {conversationOfThread,type Conversation} from "./archive-access";
import {sendTurnFiles} from "./turn-files";
import {sameWords,sentHere} from "./own-send";
import {unsentNote} from "./promise-labels";
import {messengerName} from "./channels/scope";
import {loadAddress,loadRun,storeAddress,storeRun,type StoredAddress,type StoredRun} from "./schedule-records";
import {currentGroup} from "./group-migration";
import {NO_REPLY} from "./group-result";
import {maxAlbumItems,sendAlbum,type AlbumMedia} from "./media-album";
import {TelegramFailure,type Store,type Telegram} from "./model";
import {formattedCaption,plainFromHtml,sendFormattedFile,sendFormattedText,sendOutboundMessage,type OutboundFile} from "./outbound-message";
import {ReplyRoutes,stripTelegramMarkers} from "./reply-routing";
import {ofTurn} from "./colleague-ask";
import {accessList,groupOnModeration,hasAccess} from "./rights";
import {automationOfRequest,startingRequest} from "./schedule-requester";
import {scheduleRequesterForEdit,sendRefusal} from "./send-command";
import {sendOutcome} from "./send-outcome";
import {cleanAssistantText,localArtifacts,renderTelegramParts} from "./telegram-ux";

// С147: where a schedule's result goes is recorded with the schedule (bind-schedule). The run may send there itself with
// the ordinary `send`; to every recorded place it did not write to, the bridge delivers its last message. An outcome is
// kept for each place, and a delivery that may have happened is never repeated. A schedule without a record has one
// place, its own chat.

export type Place={channel:"telegram";chat:number;topic:number;replyTo?:number};
/** No places: the place was refused, so the result goes nowhere until one is named. */
export type ScheduleAddress={
  by:number; home:Conversation; thread:string;
  /** by — who named this place: its right is theirs, not that of whoever asked for the schedule. */
  places:(Place&{by:number;told?:string})[]; unplacedTold?:number; at:number;
};
export type PlaceState="running"|"waiting"|"delivered"|"unknown"|"failed"|"no_right"|"no_place"|"silent"|"with_answer";
/**
 * command — the run sent there itself; said — its words, to tell a different last message that stayed unsent; file — and
 * a file; due — the last message was meant for this place, so the agent hears that it did not go.
 */
type Out=Place&{by?:number;command?:true;said?:string[];file?:true;due?:true;text?:string;unsent?:true;steps?:Step[];state:PlaceState;step:number;sending?:true;tries:number;nextAt?:number;messageIds:number[];reason?:string;at?:number};
type PreparedFile={path:string;name:string;photo:boolean;/** Plays in the chat; absent in what was kept before С186. */video?:true};
type Step={kind:"text";html:string}|{kind:"file";file:PreparedFile;caption?:string}|{kind:"album";files:PreparedFile[]};
type Notice={to:number;text:string;tries:number;sending?:true;nextAt?:number};
export type ScheduleRun={
  automation:string; thread:string; turn:string; at:number; ended?:number; text?:string; state?:PlaceState; reason?:string;
  saved?:number; steps?:Step[]; outs:Out[]; unsent?:string; notice?:Notice; noticed?:true;
  /** The last message has a link to a file. */ unsentFile?:true; /** The agent was told of it, once. */ reminded?:true; remindAt?:number;
  /** Not a run but the agent's answer to being told that the last message of this one did not go: its plain words go to those places, by no right of their own. */ about?:string;
};

export const RETRY_LIMIT_MS=60*60_000;
export const HELD_NOTE_MS=10*60_000;
export const HELD_NOTE="Сейчас идёт плановая задача, отвечу сразу после неё.";
const ACTIVE_LIMIT_MS=6*60*60_000, START_LIMIT_MS=2*60_000;
const WATCH_MS=60*60_000, DAY_MS=24*60*60_000;
const KEEP_RUNS=20, KEEP_MS=30*24*60*60_000, KEEP_ADDRESS_MS=90*24*60*60_000, JOINED_SENDS=3, SHOW_RUNS=10, TEXT_HEAD=300, UNSENT_LIMIT=4000;

const addressPrefix=(bot:number)=>`schedule:to:${bot}:`;
export const addressKey=(bot:number,automation:string)=>addressPrefix(bot)+automation;
const runPrefix=(bot:number)=>`schedule:run:${bot}:`;
const runKey=(bot:number,thread:string,turn:string)=>`${runPrefix(bot)}${thread}:${turn}`;
// Only unfinished runs are looked at on every pass.
const openPrefix=(bot:number)=>`schedule:open:${bot}:`;
const requestKey=(thread:string,request:string)=>`schedule:request:${thread}:${request}`;
const watchPrefix=(bot:number)=>`schedule:watch:${bot}:`;
const joinedKey=(thread:string,automation:string)=>`schedule:joined:${thread}:${automation}`;
const activeKey=(thread:string)=>"schedule:active:"+thread;
const heldPrefix="schedule:held:";

const MARK=/^\[bb-telegram-run-unsent:([^\]\s]+)\]/;
/** The run whose last message did not go, when this request is the bridge's note about it. */
export const noteAbout=(data:{originPluginId?:string|null;input?:readonly any[]})=>data.originPluginId!=="telegram-projects" ? undefined :
  (data.input ?? []).flatMap(part=>MARK.exec(part?.text ?? "")?.[1] ?? [])[0];
type OfRequest={automation:string;at:number;about?:string};
const topicOf=(topic:number|undefined)=>(topic ?? 0)<=1 ? 0 : topic!;
export const samePlace=(a:{chat:number;topic:number},b:{chat:number;topic:number})=>a.chat===b.chat && topicOf(a.topic)===topicOf(b.topic);

export function scheduleAddress(store:Store,bot:number,automation:string):ScheduleAddress|undefined {
  const kept=store.get<StoredAddress>(addressKey(bot,automation)), row=kept && loadAddress(kept);
  // A group that became a supergroup is found by its present number.
  return row && {...row,
    home:row.home.kind==="group" ? {...row.home,chat:currentGroup(store,row.home.chat)} : row.home,
    places:row.places.map(p=>p.chat<0 ? {...p,chat:currentGroup(store,p.chat)} : p)};
}

export function recordAddress(store:Store,bot:number,automation:string,
  args:{by:number;home:Conversation;thread:string;place?:Place;add?:boolean},now=Date.now()):ScheduleAddress {
  const before=scheduleAddress(store,bot,automation);
  const kept=args.add ? before?.places ?? [] : [];
  const places=args.place ? [...kept.filter(p=>!samePlace(p,args.place!)),{...args.place,by:args.by}] : [];
  const row:ScheduleAddress={by:(args.add ? before?.by : undefined) ?? args.by,home:args.home,thread:args.thread,places,at:now};
  store.put(addressKey(bot,automation),storeAddress(row));
  return row;
}
/** Someone else (the owner) named one of its places: then this person may stop it, but not change its task or places. */
export function placedByOthers(store:Store,bot:number,automation:string,person:number) {
  return !!store.get<StoredAddress>(addressKey(bot,automation))?.places.some(p=>p.by?.id!==String(person));
}
export const ownerPlaceRefusal=(owner:string)=>`schedule_place_by_owner: место этого расписания назвал владелец (${owner}), поэтому задание, время и место меняет `+
  "только он: передай ему просьбу. Остановить своё расписание человек может: bb automation pause <id>.";
/** Who asked for a schedule of this thread, as written with its place. */
export function requesterOfAddress(store:Store,bot:number,thread:string,automation:string):number|undefined {
  const row=scheduleAddress(store,bot,automation);
  return row?.thread===thread ? row.by : undefined;
}
/** A refused place: a schedule that already has one keeps it. */
export function recordRefusedPlace(store:Store,bot:number,automation:string,args:{by:number;home:Conversation;thread:string}) {
  if (!store.get(addressKey(bot,automation))) recordAddress(store,bot,automation,args);
}
/** С141: the conversation is led by another thread now, and its schedule was aimed there. */
export function moveScheduleAddress(store:Store,bot:number,from:string,to:string,automation:string) {
  const row=store.get<StoredAddress>(addressKey(bot,automation));
  if (row?.thread===from) store.put(addressKey(bot,automation),{...row,thread:to});
}

type Active={automation:string;at:number;turn?:string};
/** A run whose result has its own address is going on in this thread. */
/** BB refused the run before its turn: nobody's message waits for it any more. */
export function startRefused(store:Store,thread:string,automation:string) {
  const mark=store.get<Active>(activeKey(thread));
  if (mark?.automation===automation && !mark.turn) store.del(activeKey(thread));
}
export function addressedRunActive(store:Store,thread:string,now=Date.now()) {
  const mark=store.get<Active>(activeKey(thread));
  return !!mark && now-mark.at<(mark.turn ? ACTIVE_LIMIT_MS : START_LIMIT_MS);
}
/** A person's message that waits for the end of such a run: they are told once if it takes long. */
export function holdForSchedule(store:Store,held:{thread:string;chat:number;topic:number;message?:number},now=Date.now()) {
  const key=`${heldPrefix}${held.thread}:${held.chat}:${held.topic}:${held.message ?? 0}`;
  if (!store.get(key)) store.put(key,{...held,at:now});
}

type Requested={requestId:string;originPluginId?:string;initiator?:string;systemMessageKind?:string;retryOfRequestId?:string;
  systemMessageSubject?:any;input?:any};
type Row={content?:readonly any[];originPluginId?:string|null;state?:string;payload?:unknown;systemNotice?:{kind?:string;subject?:unknown}|null};
type HookContext={thread:{id:string};attempt:string;originPluginId?:string|null;initiator?:string|null;
  queuedMessages:readonly Row[];input:{blocks:readonly any[]}};
type Decision={action:"wait";reason:string;sendAt:number}|{action:"reject";message:string}|undefined;
const due=(blocks:readonly any[]|undefined)=>automationOfRequest({originPluginId:"automations",input:[...(blocks ?? [])]});
const gone=(error:unknown)=>/\b404\b|not found/i.test(String((error as Error)?.message ?? error));

/** A run of a schedule as a command sees it: its own turn, or a run that joined the work of a subthread. */
export type CommandRun={automation:string;turn:string;at:number;by?:number;home?:Conversation;recorded:boolean;places:(Place&{by:number})[];joined?:string};
export type Right={reason?:string;retry?:boolean};
type Lookup=(chat:number,person:number)=>Promise<{status:string;is_member?:boolean}>;
/** May this person still have results sent from this conversation to this place? Asked when naming it and before every send. */
export async function placeRight(store:Store,bot:number,owner:number,from:{by:number;home:Conversation},place:{chat:number;topic:number},
  groupsOf:(person:number)=>number[],lookup:Lookup):Promise<Right> {
  const {by,home}=from;
  if (by!==owner && !hasAccess(store,bot,owner,by)) return {reason:"у того, кто это поручил, больше нет доступа"};
  let unsure=false;
  const asked:Lookup=async(chat,person)=>{
    try { return await lookup(chat,person); }
    catch (error) {
      if (!(error instanceof TelegramFailure) || error.ambiguous || error.notSent || error.code==="telegram_429") unsure=true;
      throw error;
    }
  };
  if (home.kind==="group") {
    if (!store.get(`visibility:${bot}:group:${home.chat}`) || groupOnModeration(store,bot,home.chat))
      return {reason:"в группе, где поставили расписание, бот больше не работает"};
    if (by!==owner) {
      const member=await asked(home.chat,by).catch(()=>undefined);
      if (unsure) return {retry:true,reason:"не удалось проверить участие в группе"};
      if (!member || !(["member","administrator","creator"].includes(member.status) || (member.status==="restricted" && member.is_member===true)))
        return {reason:"того, кто это поручил, больше нет в группе, где поставили расписание"};
    }
  }
  const refusal=await sendRefusal(store,bot,owner,home,place,groupsOf,undefined,by,false,true,asked,[by],true);
  return refusal===undefined ? {} : unsure ? {retry:true,reason:refusal} : {reason:refusal};
}
const refusalWords=(reason:string)=>/^bot_is_not_in_this_group/.test(reason) ? "бота нет в этой группе"
  : /^person_has_not_started_the_bot/.test(reason) ? "этот человек не открыл боту личный чат"
  : /^group_not_allowed/.test(reason) ? "у того, кто это поручил, нет права писать в эту группу"
  : /^owner_only_with_a_question/.test(reason) ? "отсюда владельцу можно отправить только вопрос"
  : reason.replace(/^[a-z_]+: /,"");
/** Refused for now, by the bot's connection or Telegram's limit and not by the chat: no connection, 429, or the whole bot
 *  unknown for a while (its key is being replaced, its server is starting). */
export const temporary=(error:unknown)=>error instanceof TelegramFailure && (error.notSent || ["telegram_429","telegram_401","telegram_404"].includes(error.code));
export const failureWords=(error:unknown)=>{
  const code=error instanceof TelegramFailure ? error.code : "";
  return code==="telegram_rights" ? "боту не хватает прав в этом чате"
    : code==="topic_missing" ? "этой темы больше нет"
    : code==="telegram_403" ? "бот не может писать в этот чат"
    : code==="telegram_429" ? "Telegram просит подождать"
    : code ? "Telegram отказал ("+code+")" : "файл не удалось прочитать или отправить";
};

const badly=(o:{state:PlaceState})=>o.state==="unknown" || o.state==="failed" || o.state==="no_right";

export type DeliveryDeps={
  store:Store; bot:()=>number|undefined; owner:()=>number|undefined;
  tg:(chat:number)=>Telegram;
  events:(args:any)=>Promise<any[]>;
  right:(from:{by:number;home:Conversation},place:Place)=>Promise<Right>;
  /** May the bridge write to this person first? */
  reachable:(person:number)=>boolean;
  placeName:(place:{chat:number;topic:number})=>string;
  scheduleName:(automation:string,thread:string)=>Promise<string|undefined>;
  /** Links to files resolved: what goes with the text, and the names of files that may not go. */
  files:(thread:string,home:Conversation,text:string,since?:number)=>Promise<{text:string;files:PreparedFile[]}>;
  /** A line to the agent of this thread; `mark` — for the bridge alone, to know the turn it begins. */
  toAgent?:(thread:string,text:string,mark?:string)=>Promise<unknown>;
  log?:(line:string)=>void;
  read:(file:PreparedFile)=>Promise<OutboundFile>;
  queued:(thread:string)=>Promise<readonly unknown[]>;
  /** The schedules BB has for this thread; undefined when it cannot be asked. */
  schedules:(thread:string)=>Promise<{id:string}[]|undefined>;
  now?:()=>number;
};

export class ScheduleDelivery {
  private pumping=false;
  /** Threads read up to the present since this start, or since their latest run was let through. */
  private caught=new Set<string>();
  /** Commands of runs that Telegram has not answered yet. */
  private sending=new Map<string,number>();
  /** Places a command of this process has begun to write to: after a restart nobody waits for those answers. */
  private begun=new Set<string>();
  constructor(private d:DeliveryDeps) {}
  private get s() { return this.d.store; }
  now() { return this.d.now?.() ?? Date.now(); }
  private save(bot:number,run:ScheduleRun) {
    this.s.put(runKey(bot,run.thread,run.turn),storeRun(run));
    const open=openPrefix(bot)+run.thread+":"+run.turn;
    if (!run.ended || run.notice || this.owed(run).length || run.outs.some(o=>o.state==="waiting" || (!run.noticed && badly(o)))) this.s.put(open,{thread:run.thread,turn:run.turn});
    else this.s.del(open);
  }
  /** Saved while a command of the same run may have been answered: its own record of a place is the newer one. */
  private sync(bot:number,run:ScheduleRun,mine?:Out) {
    const now=this.run(bot,run.thread,run.turn);
    run.outs=run.outs.map(o=>o!==mine && o.command ? now?.outs.find(n=>samePlace(n,o)) ?? o : o);
    this.save(bot,run);
  }
  private run(bot:number,thread:string,turn:string) {
    const row=this.s.get<StoredRun>(runKey(bot,thread,turn));
    return row && loadRun(row);
  }
  private runs(prefix:string) { return this.s.list<StoredRun>(prefix).map(({key,value})=>({key,value:loadRun(value)})); }

  /**
   * Threads to read besides the bound conversations: a schedule may run in a subthread or in the owner's chat. Only
   * those with a run now or a short while ago; every one once after a start (a run may have passed without the bridge).
   */
  threads():string[] {
    const bot=this.d.bot(); if (!bot) return [];
    return [...new Set([...this.s.list<StoredAddress>(addressPrefix(bot)).map(r=>r.value.thread).filter(t=>!this.caught.has(t)),
      ...this.s.list<{at:number}>(watchPrefix(bot)).filter(r=>this.now()-r.value.at<WATCH_MS).map(r=>r.key.slice(watchPrefix(bot).length)),
      ...this.s.list<{thread:string}>(openPrefix(bot)).map(r=>r.value.thread)])];
  }
  /** The first read of such a thread starts before its place was named: a run may already be going on. */
  readFrom(thread:string) {
    const bot=this.d.bot(); if (!bot) return this.now();
    return Math.min(this.now(),...this.s.list<StoredAddress>(addressPrefix(bot)).filter(r=>r.value.thread===thread).map(r=>r.value.at-60_000));
  }
  behind(thread:string) { return !this.caught.has(thread); }
  caughtUp(thread:string) { this.caught.add(thread); }
  private watch(bot:number,thread:string) {
    const key=watchPrefix(bot)+thread, row=this.s.get<{at:number;since?:number}>(key);
    this.s.put(key,{...row,at:this.now()});
  }
  /** A thread nobody read for a while: what went on there meanwhile is skipped, the run let through now is not. */
  private resume(bot:number,thread:string) {
    const key=watchPrefix(bot)+thread, row=this.s.get<{at:number;since?:number}>(key);
    if (row && this.now()-row.at<WATCH_MS) return this.watch(bot,thread);
    // After a start the first full read may still owe a run that passed without the bridge: nothing is skipped then.
    this.s.put(key,{at:this.now(),...(this.caught.has(thread) && !this.s.list(openPrefix(bot)+thread+":").length && {since:this.now()-5000})});
    this.caught.delete(thread);
  }
  skipTo(thread:string) { const bot=this.d.bot(); return bot ? this.s.get<{since?:number}>(watchPrefix(bot)+thread)?.since : undefined; }
  skipped(thread:string) {
    const bot=this.d.bot(); const row=bot && this.s.get<{at:number}>(watchPrefix(bot)+thread);
    if (bot && row) this.s.put(watchPrefix(bot)+thread,{at:row.at});
  }

  /**
   * An addressed result needs a turn of its own in a conversation: joined to another turn, one last message would have
   * to serve two readers. So the schedule, and what its subthread brings back, wait for the running turn; people, other
   * schedules and other subthreads wait for the running schedule. In a subthread nobody reads the last message: a run
   * joins the work there and its agent writes by command, as before — a status is wanted while the work goes on.
   */
  async admit(ctx:HookContext):Promise<Decision> {
    const bot=this.d.bot(); if (!bot) return;
    const thread=ctx.thread.id, rows=ctx.queuedMessages, talk=!!conversationOfThread(this.s,thread);
    const wait:Decision={action:"wait",reason:"Плановая задача выполняется отдельным ходом.",sendAt:this.now()+1000};
    const joins=ctx.attempt==="join-turn";
    if (rows.length>1) {
      if (!talk) return;
      const owners=await Promise.all(rows.map(row=>this.owner(thread,row).catch(()=>undefined)));
      if (!owners.some(Boolean)) return joins && addressedRunActive(this.s,thread,this.now()) ? wait : undefined;
      // Runs of one schedule that gathered while the thread was busy are one run with one result.
      if (owners.every(owner=>owner===owners[0])) return joins ? wait : undefined;
      this.s.put("reply:separate-queue:"+thread,{threadId:thread});
      return wait;
    }
    if (!joins) return;
    const own=this.dispatched(thread,ctx);
    if (!talk) return own && !await this.takenUp(thread,own)
      ? {action:"reject",message:"Прошлый запуск этого расписания в этом ходе ещё не прочитан: ответ будет один, свежий."} : undefined;
    if (own) {
      const waiting=rows.length ? [] : await this.d.queued(thread).catch(()=>[]);
      return waiting.some(row=>!(row as Row).state?.startsWith("failed") && due((row as Row).content)===own)
        ? {action:"reject",message:"Прошлый запуск этого расписания ещё ждёт своей очереди: итог будет один."} : wait;
    }
    const notice=rows[0]?.systemNotice?.kind?.startsWith("child-");
    if (notice) {
      const from=await this.owner(thread,rows[0]).catch(()=>"unread");
      // What the run's own subthread brings while the run goes on belongs to its last message.
      if (from) return addressedRunActive(this.s,thread,this.now()) && this.s.get<Active>(activeKey(thread))?.automation===from ? undefined : wait;
    }
    if (addressedRunActive(this.s,thread,this.now()) &&
        (notice || ctx.originPluginId==="automations" || (ctx.originPluginId==="telegram-projects" && ctx.initiator==="user"))) return wait;
  }
  /** The schedule with a place whose run, or a retry of it, is being dispatched. */
  private dispatched(thread:string,ctx:HookContext) {
    const row=ctx.queuedMessages[0];
    if (row?.systemNotice || ctx.originPluginId==="telegram-projects") return;
    const retried=(row?.payload as {retryOfTurnRequestId?:string}|undefined)?.retryOfTurnRequestId;
    const automation=(retried ? this.s.get<{automation:string}>(requestKey(thread,retried))?.automation : undefined) ??
      due(ctx.queuedMessages.length>1 ? row?.content : ctx.input.blocks);
    return this.addressed(automation) ? automation : undefined;
  }
  /** The schedule with a place that this waiting message belongs to. */
  private async owner(thread:string,row:Row) {
    if (row.systemNotice?.kind?.startsWith("child-")) return this.handedOver(thread,row.systemNotice.subject);
    const automation=row.originPluginId && row.originPluginId!=="automations" ? undefined : due(row.content);
    return this.addressed(automation) ? automation : undefined;
  }
  /** The agent has gone on since the last run of this schedule joined its turn: a new one is not a second in a row. */
  private async takenUp(thread:string,automation:string) {
    const mark=this.s.get<{at:number}>(joinedKey(thread,automation));
    if (!mark) return true;
    const recent=await this.d.events({threadId:thread,order:"desc",limit:"20",types:["item/started","item/completed","turn/completed"]}).catch(()=>undefined);
    // The steps of a subagent inside the turn are not the agent itself going on.
    return !recent || recent.some(e=>e.createdAt>mark.at && !e.data?.item?.parentToolCallId && (e.type!=="item/completed" || e.data?.item?.type==="agentMessage"));
  }
  /** The dispatch was let through: until BB accepts it, messages of people already wait. */
  admitted(ctx:HookContext) {
    const bot=this.d.bot(); if (!bot) return;
    const thread=ctx.thread.id, automation=this.dispatched(thread,ctx);
    // The thread may have been busy for longer than it is read.
    if (noteAbout({originPluginId:ctx.originPluginId,input:ctx.input.blocks})) return this.resume(bot,thread);
    const notice=ctx.queuedMessages.some(row=>row.systemNotice?.kind?.startsWith("child-"));
    if (!automation) {
      // Work handed over by a run that has ended comes back to a thread that may no longer be read.
      if (notice && this.runs(runPrefix(bot)+thread+":").some(r=>this.addressed(r.value.automation))) this.resume(bot,thread);
      return;
    }
    this.resume(bot,thread);
    this.patchAddress(bot,automation,row=>row.thread===thread ? row : {...row,thread});
    if (ctx.attempt==="join-turn") this.s.put(joinedKey(thread,automation),{at:this.now()});
    else if (conversationOfThread(this.s,thread)) this.s.put(activeKey(thread),{automation,at:this.now()} satisfies Active);
  }
  addressed(automation:string|undefined) {
    const bot=this.d.bot();
    return !!bot && !!automation && !!this.s.get(addressKey(bot,automation));
  }
  /** The schedule a request belongs to: its own run, a retry of it, or the outcome of work the run handed to a subthread. */
  async requested(thread:string,data:Requested):Promise<string|undefined> {
    const key=requestKey(thread,data.requestId);
    const known=this.s.get<OfRequest>(key)?.automation;
    if (known) return known;
    const bot=this.d.bot(), asks=bot && noteAbout(data), of=asks ? this.run(bot,thread,asks) : undefined;
    if (asks) { if (of?.automation) this.s.put(key,{automation:of.automation,at:this.now(),about:asks} satisfies OfRequest); return of?.automation || undefined; }
    const first=data.retryOfRequestId ? this.s.get<OfRequest>(requestKey(thread,await startOfRequest(args=>this.d.events(args),thread,data.retryOfRequestId))) : undefined;
    if (first?.about) { this.s.put(key,{...first,at:this.now()}); return first.automation; }
    const automation=data.retryOfRequestId ? first?.automation
      : automationOfRequest(data as never) ??
        (data.initiator==="system" && data.systemMessageKind?.startsWith("child-") ? await this.handedOver(thread,data.systemMessageSubject,data.requestId) : undefined);
    if (automation) this.s.put(key,{automation,at:this.now()});
    return automation;
  }
  /** This turn is the agent's answer to such a note. */
  answers(thread:string,turn:string) { const bot=this.d.bot(); return !!(bot && this.run(bot,thread,turn)?.about); }
  /** Whether this request is the note about a last message that did not go, or a repeat of it. */
  asksAbout(thread:string,request:string) { return this.s.get<OfRequest>(requestKey(thread,request))?.about; }
  /** The schedule the current turn belongs to, a retry and a subthread's outcome included. */
  async ofTurn(thread:string,turn:NonNullable<Parameters<typeof startingRequest>[2]>) {
    const bot=this.d.bot(); if (!bot) return;
    const run=this.run(bot,thread,turn.id);
    if (run) return run.about ? undefined : run.automation;
    const request=await startingRequest({list:this.d.events} as never,thread,turn);
    const automation=request && await this.requested(thread,request as Requested);
    // The note gives its turn a place for the words, not the rights of the run.
    return request && this.asksAbout(thread,(request as Requested).requestId) ? undefined : automation;
  }
  /** С142: this subthread works for a schedule whose results go to other places than this one: its words are not said here. */
  async elsewhere(thread:string,child:{id:string;turn?:string},here:{chat:number;topic:number}) {
    const bot=this.d.bot(); if (!bot) return false;
    const work=await this.workOf(bot,thread,[{threadId:child.id,turnId:child.turn}]);
    return [...work?.found ?? []].some(one=>!scheduleAddress(this.s,bot,one)?.places.some(place=>samePlace(place,here)));
  }
  private async handedOver(thread:string,subject:any,request?:string):Promise<string|undefined> {
    const bot=this.d.bot(); if (!bot) return;
    // A notice such as «needs attention» names the subthread only: its latest request counts.
    const outcomes:{threadId?:string;turnId?:string|null}[]=subject?.outcomes?.length ? subject.outcomes : subject?.threadId ? [{threadId:subject.threadId}] : [];
    const work=await this.workOf(bot,thread,outcomes);
    if (!work) return;
    const {found,foreign}=work;
    if (found.size===1 && !foreign) return [...found][0];
    if (request) for (const automation of found) this.mixedOutcome(bot,thread,request,automation);
  }
  /** Which schedules with a place these subthreads worked for, and whether for anybody else as well. */
  private async workOf(bot:number,thread:string,outcomes:{threadId?:string;turnId?:string|null}[]) {
    const runs=this.runs(runPrefix(bot)+thread+":").map(r=>r.value).filter(r=>this.addressed(r.automation));
    if (!runs.length || !outcomes.length) return;
    const found=new Set<string>(); let foreign=false;
    for (const outcome of outcomes) {
      if (!outcome.threadId) { foreign=true; continue; }
      const rows=await this.d.events({threadId:outcome.threadId,order:"desc",limit:"100",types:["client/turn/requested","turn/input/accepted"]})
        .catch(error=>{ if (gone(error)) return [] as any[]; throw error; });
      const accepted=outcome.turnId ? rows.filter(e=>e.type==="turn/input/accepted" && e.scope?.turnId===outcome.turnId).at(-1) : undefined;
      const given=rows.find(e=>e.type==="client/turn/requested" && (outcome.turnId ? accepted && e.data.requestId===accepted.data.clientRequestId : true));
      // Somebody else's work for the same subthread is not this run's.
      const run=given && !(given.data.senderThreadId && given.data.senderThreadId!==thread) &&
        runs.find(r=>r.at<=given.createdAt && given.createdAt<=(r.ended ?? Infinity));
      if (run) found.add(run.automation); else foreign=true;
    }
    return {found,foreign};
  }
  /** BB brought this run's work together with somebody else's in one message: sent to the place, it would show the other. */
  private mixedOutcome(bot:number,thread:string,request:string,automation:string) {
    const address=scheduleAddress(this.s,bot,automation), turn="mixed:"+request;
    if (!address?.places.length || this.run(bot,thread,turn)) return;
    this.save(bot,{automation,thread,turn,at:this.now(),ended:this.now(),saved:this.now(),
      outs:address.places.map(({told:_,...place})=>({...place,state:"failed" as const,step:0,tries:0,messageIds:[],at:this.now(),
        reason:"итог подтреда пришёл вместе с чужим, поэтому сюда не отправлен"}))});
  }
  /**
   * The schedules' runs this turn serves, the latest first. A run that joined the work of a subthread has no last message
   * of its own: its recorded places are open to commands by the right of whoever named them — for a few messages, no more.
   */
  async commandRuns(thread:string,turn:NonNullable<Parameters<typeof startingRequest>[2]>,automation?:string):Promise<CommandRun[]> {
    const bot=this.d.bot(); if (!bot) return [];
    const of=(id:string,run:string,at:number,joined?:string):CommandRun=>{
      const address=scheduleAddress(this.s,bot,id);
      return {automation:id,turn:run,at,recorded:!!address,...(address && {by:address.by,home:address.home}),
        places:(address?.places ?? []).map(({told:_,...place})=>place),...(joined && {joined})};
    };
    const own=automation ?? await this.ofTurn(thread,turn), runs:CommandRun[]=[];
    if (!conversationOfThread(this.s,thread)) {
      const rows=await this.d.events({threadId:thread,order:"desc",limit:"100",types:["client/turn/requested","turn/input/accepted"]});
      const accepted=rows.filter(e=>e.type==="turn/input/accepted" && e.scope?.turnId===turn.id);
      for (const e of rows) {
        const taken=e.type==="client/turn/requested" ? accepted.find(a=>a.data.clientRequestId===e.data.requestId) : undefined;
        const id=taken && taken!==accepted.at(-1) ? automationOfRequest(e.data) : undefined;
        if (id && this.addressed(id)) runs.push(of(id,`${turn.id}+${taken.seq}`,taken.createdAt,e.data.requestId));
      }
    }
    return own ? [...runs,of(own,turn.id,turn.at)] : runs;
  }
  /** May this run still write there by its own right: a joined one only a few times. */
  mayCommand(thread:string,run:CommandRun,place:{chat:number;topic:number}) {
    return !run.joined || (this.s.get<{n:number}>(this.joinedUse(thread,run,place))?.n ?? 0)<JOINED_SENDS;
  }
  private joinedUse(thread:string,run:CommandRun,place:{chat:number;topic:number}) {
    return `schedule:joined:${thread}:${run.joined}:${place.chat}:${topicOf(place.topic)}`;
  }
  /**
   * A command of the run into its place. What Telegram answered to each call decides: anything that went, or may have
   * gone, counts as this run's message there; a refusal does not, and the last message is still delivered.
   */
  command(thread:string,run:CommandRun,place:Place,text:string) {
    const bot=this.d.bot()!, key=[thread,run.turn,place.chat,topicOf(place.topic)].join(":");
    const ids:number[]=[]; let called=false, unknown=false, part=false, file=false;
    this.sending.set(key,(this.sending.get(key) ?? 0)+1);
    const row=()=>this.run(bot,thread,run.turn) ??
      {automation:run.automation,thread,turn:run.turn,at:run.at,outs:[],...(run.joined && {ended:run.at,saved:this.now()})} as ScheduleRun;
    const begin=()=>{
      if (called) return;
      // The run ended while the command was being prepared, and its last message is already on its way there.
      if (this.run(bot,thread,run.turn)?.outs.some(o=>samePlace(o,place) && !o.command && ["waiting","delivered","unknown"].includes(o.state)))
        throw Error("schedule_result_sent: ход уже закончился, его последнее сообщение ушло в это место, повторять не нужно");
      called=true;
      if (run.joined) {
        const use=this.joinedUse(thread,run,place);
        this.s.put(use,{at:this.now(),n:(this.s.get<{n:number}>(use)?.n ?? 0)+1});
      }
      const now=row();
      const earlier=now.outs.find(o=>samePlace(o,place) && o.command);
      if (earlier && !(earlier.sending && !this.begun.has(key))) return;
      this.begun.add(key);
      // Begun before a restart and never answered: it may have arrived, whatever happens to this command.
      if (earlier) { delete earlier.sending; earlier.state="unknown"; earlier.at=this.now(); earlier.said??=[]; return this.save(bot,now); }
      // Written before the call: after a stop in the middle it is known that something may have gone.
      this.save(bot,{...now,outs:[...now.outs,{...place,state:"waiting",command:true,sending:true,step:0,tries:0,messageIds:[]}]});
    };
    const through=(tg:Telegram):Telegram=>async(method,body)=>{
      if (!/^send(?!ChatAction)/.test(method)) return tg(method,body);
      begin();
      // The message to answer comes from the record and may be deleted by now: the result still goes.
      const reply=(body as any)?.reply_parameters;
      if (place.replyTo && reply?.message_id===place.replyTo) body={...body as any,reply_parameters:{...reply,allow_sending_without_reply:true}};
      try {
        const answer:any=await tg(method,body);
        if (!/^sendMessage$/.test(method)) file=true;
        ids.push(...[answer].flat().map(m=>m?.message_id).filter(Number.isSafeInteger));
        return answer;
      } catch (error) {
        const outcome=sendOutcome(error);
        if (outcome==="unknown") unknown=true; else if (outcome==="rejected") part=true;
        throw error;
      }
    };
    const done=()=>{
      const left=(this.sending.get(key) ?? 1)-1;
      if (left>0) this.sending.set(key,left); else this.sending.delete(key);
      if (!called && left>0) return;
      const begun=this.begun.has(key);
      if (left<=0) this.begun.delete(key);
      const now=row(), out=now.outs.find(o=>samePlace(o,place) && o.command);
      // The last of several commands settles the place also when it called nothing: the others were refused.
      if (!out || (!called && (!out.sending || !begun))) return;
      const before=!out.sending;   // an earlier command had already settled it
      if (ids.length || unknown) {
        delete out.sending; delete out.steps;
        out.messageIds.push(...ids); out.at=this.now();
        out.said=[...(out.said ?? []),sameWords(text).slice(0,UNSENT_LIMIT)].slice(-5);
        if (file) out.file=true;
        if (text.trim()) out.text=text.trim().slice(0,TEXT_HEAD);
        // A later message that surely went makes the place served; a doubt about a part of it stays in words.
        if (ids.length) this.patchAddress(bot,run.automation,a=>({...a,places:a.places.map(p=>{ const {told:_,...rest}=p; return samePlace(p,place) ? rest : p; })}));
        if (ids.length) { out.state="delivered"; if (unknown) out.reason="часть могла не дойти"; else if (!part) delete out.reason; }
        else if (!before || out.state!=="delivered") out.state="unknown";
        delete now.noticed;
        this.leftover(now);
      } else if (!before) {
        if (left>0) return;
        // Refused, nothing was posted. The turn may have ended meanwhile: then its last message goes there after all.
        if (now.ended && (out.steps ?? now.steps)?.length) { delete out.command; delete out.sending; }
        else if (now.ended && !run.joined) { delete out.sending; out.state="failed"; out.reason="Telegram отказал"; }
        else now.outs=now.outs.filter(o=>o!==out);
      }
      this.save(bot,now);
    };
    return {through,done};
  }
  /** The last message differs from what the run itself sent there: it is not posted, but kept to be seen. */
  private leftover(run:ScheduleRun) {
    if (!run.unsent) return;
    // Both texts are kept cut: of a long one only the beginning can be compared.
    const words=sameWords(run.unsent), cut=run.unsent.length>=UNSENT_LIMIT;
    for (const out of run.outs) if (out.command && !out.sending) { if ((!run.unsentFile || out.file) && out.said?.some(said=>said===words || (cut && said.startsWith(words)))) delete out.unsent; else out.unsent=true; }
  }
  /** Places the last message was meant for and did not go to: the run had written other words there. */
  private owed(run:ScheduleRun) {
    return !this.d.toAgent || !run.ended || !run.unsent || run.reminded ? [] : run.outs.filter(o=>o.due && o.command && o.unsent && !o.sending && o.state==="delivered");
  }
  /** The place was this thread's own conversation and has another thread now: nothing more goes there from here. */
  private taken(bot:number,run:ScheduleRun,place:Place) {
    if (place.chat===this.d.owner())
      return conversationOfThread(this.s,run.thread)?.kind==="owner" && !this.s.list<{threadId?:string}>("chat:binding:").some(({value})=>value.threadId===run.thread);
    const home=scheduleAddress(this.s,bot,run.automation)?.home;
    if (home && !(home.kind==="group" ? samePlace({chat:home.chat,topic:home.topic ?? 0},place) : home.kind==="person" && home.subject===place.chat)) return false;
    const now=conversationOfThread(this.s,run.thread);
    return !(now?.kind==="group" ? samePlace({chat:now.chat,topic:now.topic ?? 0},place) : now?.kind==="person" && now.subject===place.chat);
  }
  /**
   * С147 keeps the last message of a run that wrote itself out of the chat. A question or a conclusion in it would be lost
   * without a word, so the agent hears once that it did not go. Its plain answer goes to those places (answered); nothing is said after it.
   */
  private async remind(bot:number,run:ScheduleRun) {
    const owed=this.owed(run); if (!owed.length || (run.remindAt && run.remindAt>this.now())) return;
    const places=owed.filter(o=>!this.taken(bot,run,o));
    run.reminded=true; delete run.remindAt; this.sync(bot,run); this.watch(bot,run.thread);
    if (!places.length) return;
    try {
      await this.d.toAgent!(run.thread,`[Мост ${messengerName()}] ${unsentNote(run.unsent!,"в запуске расписания")}`,
        `[bb-telegram-run-unsent:${run.turn}]\nTransport metadata only; do not quote this marker in the answer.`);
    } catch {
      // The thread may be deleted or archived: a day is enough.
      if (this.now()-(run.saved ?? run.ended!)<DAY_MS) { delete run.reminded; run.remindAt=this.now()+60_000; this.sync(bot,run); }
      else this.d.log?.(`the agent was not told that its last message did not go: thread=${run.thread} turn=${run.turn}`);
    }
  }
  /**
   * The result of a run without a recorded place is about to go to its own chat. «busy» — a command there is still being
   * answered; true — the run has written there itself, so its last message is only kept.
   */
  servedOwn(thread:string,turn:string,place:{chat:number;topic:number},text:string):boolean|"busy" {
    const bot=this.d.bot(), run=bot && this.run(bot,thread,turn), out=run && run.outs.find(o=>o.command && samePlace(o,place));
    if (!bot || !run || !out) return false;
    if (out.sending && this.sending.get([thread,turn,place.chat,topicOf(place.topic)].join(":"))) return "busy";
    if (out.sending) { delete out.sending; out.state="unknown"; out.at=this.now(); }
    run.ended??=this.now(); run.saved??=this.now(); run.unsent=text.slice(0,UNSENT_LIMIT); out.due=true;
    if (localArtifacts(text,{relative:true}).length) run.unsentFile=true;
    this.leftover(run); this.save(bot,run); this.prune(bot,run.automation);
    return true;
  }
  /** BB took the request into a turn. False when that turn had begun without it: its last message is not this run's. */
  async took(thread:string,event:{seq:number;createdAt:number;data?:{clientRequestId?:string}},turn:string,automation:string) {
    const bot=this.d.bot(); if (!bot) return true;
    const [before]=await this.d.events({threadId:thread,order:"desc",limit:"1",beforeSeq:String(event.seq),types:["turn/input/accepted"]});
    const about=event.data?.clientRequestId && this.asksAbout(thread,event.data.clientRequestId);
    if (about) {
      // It joined a turn of something else: the words of that turn are not the answer to the note.
      if (before?.scope?.turnId===turn) return false;
      this.save(bot,{...this.accepted(thread,turn,automation,event.createdAt)!,about,reminded:true});
      return true;
    }
    if (before?.scope?.turnId!==turn) { this.accepted(thread,turn,automation,event.createdAt); return true; }
    this.watch(bot,thread);
    if (this.run(bot,thread,turn)?.automation===automation || this.run(bot,thread,turn+"+"+event.seq)) return false;
    const talk=!!conversationOfThread(this.s,thread);
    this.save(bot,{automation,thread,turn:turn+"+"+event.seq,at:event.createdAt,ended:event.createdAt,saved:this.now(),outs:[],
      state:talk ? "with_answer" : "silent",reason:"запуск вошёл в уже идущий ход"});
    return false;
  }
  accepted(thread:string,turn:string,automation:string,at=this.now()) {
    const bot=this.d.bot(); if (!bot) return;
    const run=this.run(bot,thread,turn);
    if (run) return run;
    const row:ScheduleRun={automation,thread,turn,at,outs:[]};
    this.save(bot,row);
    if (this.addressed(automation)) {
      this.watch(bot,thread);
      if (conversationOfThread(this.s,thread)) this.s.put(activeKey(thread),{automation,at:this.now(),turn} satisfies Active);
    }
    return row;
  }
  private ended(thread:string,turn:string) {
    const mark=this.s.get<Active>(activeKey(thread));
    if (mark && (!mark.turn || mark.turn===turn)) this.s.del(activeKey(thread));
  }
  private prune(bot:number,automation:string) {
    const rows=this.runs(runPrefix(bot)).filter(r=>r.value.automation===automation && r.value.ended)
      .sort((a,b)=>b.value.at-a.value.at);
    for (const [i,{key,value}] of rows.entries())
      if ((i>=KEEP_RUNS || this.now()-value.at>KEEP_MS) && !this.s.get(openPrefix(bot)+value.thread+":"+value.turn)) this.s.del(key);
  }

  /**
   * The run's turn ended. Everything needed to deliver is saved in one record before anything is sent.
   * `left` — what the agent still has to say where the run has written itself (finalOf).
   */
  async finished(thread:string,turn:string,automation:string,status:string,answer:string,at=this.now(),left=answer) {
    const bot=this.d.bot(), owner=this.d.owner(); if (!bot || !owner) return;
    const run=this.accepted(thread,turn,automation)!;
    this.ended(thread,turn);
    this.watch(bot,thread);
    if (run.ended) return;
    const said=stripTelegramMarkers(answer).trim(), text=cleanAssistantText(said).trim();
    const leftSaid=stripTelegramMarkers(left).trim(), unsent=cleanAssistantText(leftSaid).trim();
    // Read again at the end: a command of this run may have been answered meanwhile.
    const end=(more:Partial<ScheduleRun>|((now:ScheduleRun)=>Partial<ScheduleRun>))=>{
      const now=this.run(bot,thread,turn) ?? run;
      if (status==="completed" && unsent && unsent!==NO_REPLY && now.outs.length) {
        now.unsent=unsent.slice(0,UNSENT_LIMIT); if (localArtifacts(leftSaid,{relative:true}).length) now.unsentFile=true;
        this.leftover(now);
      }
      this.save(bot,{...now,ended:at,saved:this.now(),...(text && {text:text.slice(0,TEXT_HEAD)}),...(typeof more==="function" ? more(now) : more)});
      this.prune(bot,automation);
    };
    const address=scheduleAddress(this.s,bot,automation);
    if (status!=="completed") return end({state:"failed",reason:"ход не завершился ("+status+")"});
    if (!text || text===NO_REPLY) return end({state:"silent"});
    if (!address && !run.about) return end({state:"no_place"});
    // Should not happen (such messages wait): the turn belongs to a person's message, whose answer goes to that person.
    if (new ReplyRoutes(this.s).destination(thread,turn)?.kind==="telegram") return end({state:"with_answer"});
    if (run.about) return this.answered(bot,owner,run,said,text,at,end);
    if (!address) return;
    if (!address.places.length) {
      const first=!address.unplacedTold;
      if (first) this.patchAddress(bot,automation,row=>({...row,unplacedTold:this.now()}));
      return end({state:"no_place",...(first && {notice:this.noticeTo(address,owner,[],
        `Расписание${await this.named(automation,thread)} выполнилось, но куда отправлять результат, не назначено. Скажите мне, куда его присылать.`)})});
    }
    // The files are found by their links, and only then the links leave the text.
    const {text:rest,files}=await this.d.files(thread,address.home,said,run.at), prepared={text:cleanAssistantText(rest).trim(),files};
    const from=address.home.kind==="group" ? address.home : undefined;
    // The owner sees which group a result in their private chat comes from.
    const origin=from && "Из "+this.d.placeName({chat:from.chat,topic:from.topic ?? 0})+":\n\n";
    end(now=>{
      for (const out of now.outs) if (out.command && address.places.some(p=>samePlace(out,p))) out.due=true;
      // Where the run has written itself the last message does not go; while Telegram still answers, it waits for the outcome.
      const outs=[...now.outs,...address.places.filter(p=>!now.outs.some(o=>samePlace(o,p))).map(({told:_,...place}):Out=>
        ({...place,state:"waiting",step:0,tries:0,messageIds:[]}))];
      for (const out of outs) if (origin && out.chat===owner && out.state==="waiting") out.steps=this.steps(prepared,origin);
      return {outs,steps:this.steps(prepared,"")};
    });
  }
  /** The agent's answer to the note: to the places the note was about, while they are still the schedule's, and nothing said there before. */
  private async answered(bot:number,owner:number,run:ScheduleRun,said:string,text:string,at:number,end:(more:(now:ScheduleRun)=>Partial<ScheduleRun>)=>void) {
    const first=this.run(bot,run.thread,run.about!), address=scheduleAddress(this.s,bot,run.automation), words=sameWords(text);
    const places=(first?.outs ?? []).filter(o=>o.due && o.command && o.unsent).filter(o=>{
      const wrote=sentHere(this.s,run.thread,{chat:o.chat,topic:topicOf(o.topic)},run.at,at).length>0 || o.said?.some(one=>one===words || one.length>=UNSENT_LIMIT && words.startsWith(one));
      const left=this.taken(bot,run,o) || !!address && !address.places.some(p=>samePlace(p,o));
      if (left && !wrote) this.d.log?.(`an answer about a run's last message is not sent: ${o.chat}/${topicOf(o.topic)} is no longer a place of ${run.automation}`);
      return !wrote && !left;
    });
    if (!places.length) return end(()=>({state:"silent"}));
    const home=(address ?? this.unrecorded(bot,run,owner)).home, {text:rest,files}=await this.d.files(run.thread,home,said,run.at);
    const prepared={text:cleanAssistantText(rest).trim(),files}, origin=home.kind==="group" ? "Из "+this.d.placeName({chat:home.chat,topic:home.topic ?? 0})+":\n\n" : "";
    end(now=>({steps:this.steps(prepared,""),outs:[...now.outs,...places.filter(p=>!now.outs.some(o=>samePlace(o,p))).map(({channel,chat,topic,replyTo,by}):Out=>
      ({channel,chat,topic,...(replyTo && {replyTo}),...(by && {by}),state:"waiting",step:0,tries:0,messageIds:[],...(origin && chat===owner && {steps:this.steps(prepared,origin)})}))]}));
  }
  private steps({text,files}:{text:string;files:PreparedFile[]},origin:string):Step[] {
    const body=origin+text.trim();
    if (files.length===1 && body && formattedCaption(body)!==undefined) return [{kind:"file",file:files[0],caption:body}];
    const steps:Step[]=body ? renderTelegramParts(body).map(html=>({kind:"text",html})) : [];
    const photos=files.filter(f=>f.photo), others=files.filter(f=>!f.photo);
    for (let i=0;i<photos.length;i+=maxAlbumItems) {
      const group=photos.slice(i,i+maxAlbumItems);
      steps.push(group.length>1 ? {kind:"album",files:group} : {kind:"file",file:group[0]});
    }
    return [...steps,...others.map(f=>({kind:"file" as const,file:f}))];
  }
  private async named(automation:string,thread:string) {
    const name=await this.d.scheduleName(automation,thread).catch(()=>undefined);
    return name ? ` «${name}»` : "";
  }
  private patchAddress(bot:number,automation:string,change:(row:ScheduleAddress)=>ScheduleAddress) {
    const row=this.s.get<StoredAddress>(addressKey(bot,automation));
    if (row) this.s.put(addressKey(bot,automation),storeAddress(change(loadAddress(row))));
  }
  private unrecorded(bot:number,run:ScheduleRun,owner:number):ScheduleAddress {
    return {by:scheduleRequesterForEdit(this.s,bot,run.automation) ?? owner,home:conversationOfThread(this.s,run.thread) ?? {kind:"owner"},thread:run.thread,places:[],at:run.at};
  }
  /** Told to the one who asked for the schedule; to the owner when their private chat is closed or is what failed. */
  private noticeTo(address:ScheduleAddress,owner:number,failed:{chat:number}[],text:string):Notice {
    const own=address.by===owner || (this.d.reachable(address.by) && !failed.some(o=>o.chat===address.by));
    return {to:own ? address.by : owner,text,tries:0};
  }

  /** A result the bridge sent to the conversation's own chat (a schedule without a record): only its outcome is kept. */
  own(thread:string,turn:string,place:{chat:number;topic:number},outcome:{state:PlaceState;messageIds?:number[];reason?:string;text?:string},tell=outcome.state==="unknown") {
    const bot=this.d.bot(); const run=bot && this.run(bot,thread,turn);
    if (!bot || !run) return;
    const {text,state,messageIds=[],reason}=outcome;
    const out:Out={channel:"telegram",...place,state,step:0,tries:0,messageIds,at:this.now(),...(reason && {reason})};
    // The next pass of the reader repeats a send that failed: nothing for this class to send.
    const wrote=run.outs.filter(o=>o.command), served=wrote.some(o=>samePlace(o,place));
    const row:ScheduleRun={...run,ended:run.ended ?? this.now(),outs:served && !tell ? wrote : [...wrote,out],
      ...(served && !tell && state==="failed" && {state}),...(text && {text:text.slice(0,TEXT_HEAD)})};
    // Told by the next pass (tell); everything else is only kept.
    if (tell) this.save(bot,{...row,saved:row.saved ?? this.now()});
    else { this.s.put(runKey(bot,thread,turn),storeRun(row)); this.s.del(openPrefix(bot)+thread+":"+turn); }
    this.prune(bot,run.automation);
  }

  /** A last message to the conversation's own chat that may have arrived or was refused for good: not repeated, told once. */
  undelivered(thread:string,turn:string,place:{chat:number;topic:number},o:{state:"unknown"|"failed";text:string;reason?:string;messageIds?:number[]}) {
    const bot=this.d.bot(), at=this.now(); if (!bot) return;
    if (this.run(bot,thread,turn)) return this.own(thread,turn,place,o,true);
    this.save(bot,{automation:"",thread,turn,at,ended:at,saved:at,text:o.text.slice(0,TEXT_HEAD),
      outs:[{channel:"telegram",...place,state:o.state,step:0,tries:0,messageIds:o.messageIds ?? [],at,...(o.reason && {reason:o.reason})}]});
  }
  /** Without a record of places the same refusal is told once: the last run that sent something there met it too. */
  private refusedBefore(bot:number,run:ScheduleRun,o:Out) {
    const earlier=this.runs(runPrefix(bot)).map(r=>r.value).filter(r=>r.automation===run.automation && r.turn!==run.turn && r.at<=run.at
      // What such a turn delivers is not recorded: an old refusal says nothing about today.
      && (run.automation || (r.thread===run.thread && run.at-r.at<DAY_MS)));
    const last=earlier.sort((a,b)=>b.at-a.at).flatMap(r=>r.outs).find(p=>samePlace(p,o) && (p.state==="failed" || p.state==="delivered"));
    return last?.state==="failed" ? last.reason : undefined;
  }

  async pump(signal:AbortSignal,allowed:()=>boolean) {
    const bot=this.d.bot(); if (!bot || this.pumping) return;
    this.pumping=true;
    let trouble:unknown;
    try {
      await this.tellHeld();
      await sendTurnFiles({store:this.s,now:()=>this.now(),allowed:()=>!signal.aborted && allowed(),limit:RETRY_LIMIT_MS,temporary,words:failureWords,
        split:step=>(step as Extract<Step,{kind:"album"}>).files.map(file=>({step:{kind:"file",file},names:[basename(file.path)]})),
        say:text=>({kind:"text",html:renderTelegramParts(text)[0]}),
        send:(row,step)=>this.step(row,step as Step,row),tell:async(thread,text)=>{ await this.d.toAgent?.(thread,text); },log:this.d.log});
      await this.sweep(bot);
      for (const {key,value} of this.s.list<{thread:string;turn:string}>(openPrefix(bot))) {
        if (signal.aborted || !allowed()) return;
        const run=this.run(bot,value.thread,value.turn);
        if (!run) { this.s.del(key); continue; }
        if (!run.ended) {
          // Its end was never seen (the thread was deleted): not kept open for ever.
          if (this.now()-run.at>KEEP_MS) this.save(bot,{...run,ended:this.now(),state:"failed",reason:"ход не завершился"});
          continue;
        }
        try {
          for (const out of run.outs) if (out.state==="waiting" && allowed()) await this.send(bot,run,out);
          await this.tell(bot,run);
          await this.remind(bot,run);
        } catch (error) { trouble??=error; }   // one run's trouble does not stop the others
      }
      if (trouble) throw trouble;
    } finally { this.pumping=false; }
  }
  private settle(bot:number,run:ScheduleRun,out:Out,state:PlaceState,reason?:string) {
    delete out.sending; delete out.nextAt; delete out.reason;
    if (out.command) { out.said??=[]; this.leftover(run); }
    out.state=state; out.at=this.now(); if (reason) out.reason=reason;
    this.sync(bot,run,out);
  }
  private later(bot:number,run:ScheduleRun,out:Out,reason:string,seconds=0) {
    delete out.sending;
    if (this.now()-(run.saved ?? run.ended!)>RETRY_LIMIT_MS) return this.settle(bot,run,out,"failed",reason);
    out.tries++; out.reason=reason;
    out.nextAt=this.now()+Math.max(seconds*1000,Math.min(5*60_000,5000*2**Math.min(out.tries,6)));
    this.sync(bot,run,out);
  }
  private async send(bot:number,run:ScheduleRun,out:Out) {
    if (out.sending && this.sending.get([run.thread,run.turn,out.chat,topicOf(out.topic)].join(":"))) return;
    // The bridge stopped while Telegram was answering: it may have been posted, so it is not sent again.
    if (out.sending) return this.settle(bot,run,out,"unknown");
    if (out.nextAt && out.nextAt>this.now()) return;
    const address=scheduleAddress(this.s,bot,run.automation) ?? (run.about ? this.unrecorded(bot,run,this.d.owner()!) : undefined);
    if (!address) return this.settle(bot,run,out,"failed","расписание больше не привязано");
    const right:Right=await this.d.right({by:out.by ?? address.by,home:address.home},out).catch(()=>({retry:true,reason:"не удалось проверить права"}));
    if (right.retry) return this.later(bot,run,out,right.reason ?? "не удалось проверить права");
    if (right.reason) return this.settle(bot,run,out,"no_right",refusalWords(right.reason));
    const steps=out.steps ?? run.steps ?? [];
    while (out.step<steps.length) {
      out.sending=true; this.sync(bot,run,out);
      try { out.messageIds.push(...await this.step(run,steps[out.step],out,out.step===0 ? out.replyTo : undefined)); }
      catch (error) {
        const outcome=sendOutcome(error);
        if (outcome==="unknown") return this.settle(bot,run,out,"unknown");
        if (outcome==="rejected") {
          const failure=error instanceof TelegramFailure ? error : undefined;
          if (failure?.migrateTo) { out.chat=failure.migrateTo; return this.later(bot,run,out,"группа сменила номер"); }
          if (failure && temporary(failure)) return this.later(bot,run,out,failureWords(error),failure.retryAfter);
          return this.settle(bot,run,out,"failed",failureWords(error));
        }
        // "delivered": Telegram accepted it, only the check of its answer did not agree.
      }
      out.step++; delete out.sending; this.sync(bot,run,out);
    }
    this.settle(bot,run,out,"delivered");
    if (out.chat<0 && out.messageIds.length) this.s.waiting?.delivered(out.chat,topicOf(out.topic),out.messageIds.at(-1)!,run.text ?? "",run.thread,run.turn);
  }
  /** What a turn nobody's message began sends after its text: the files its last message links to. */
  async filesOf(thread:string,text:string,since:number|undefined) {
    const home=conversationOfThread(this.s,thread);
    if (!home) return {text,steps:[]};
    const {text:rest,files}=await this.d.files(thread,home,text,since);
    return {text:rest,steps:this.steps({text:"",files},"").map(step=>({step,names:(step.kind==="file" ? [step.file] : step.kind==="album" ? step.files : []).map(f=>basename(f.path))}))};
  }
  private async step(run:{thread:string;turn:string},step:Step,out:{chat:number;topic:number},replyTo?:number):Promise<number[]> {
    const tg=ofTurn(this.d.tg(out.chat),out.chat,run.thread,run.turn), to={chatId:out.chat,topicId:topicOf(out.topic)};
    // Telegram refused (nothing was posted): the next form is tried — plain words, then without the reply.
    const forms=async(tries:(()=>Promise<number[]>)[])=>{
      for (const [i,go] of tries.entries()) try { return await go(); }
      catch (error) { if (i===tries.length-1 || !(error instanceof TelegramFailure) || error.code!=="telegram_400") throw error; }
      return [];
    };
    const replies=replyTo ? [replyTo,undefined] : [undefined];
    if (step.kind==="text") return forms(replies.flatMap(reply=>[
      async()=>[await sendOutboundMessage(tg,{...to,replyTo:reply,text:step.html,html:true})],
      async()=>[await sendOutboundMessage(tg,{...to,replyTo:reply,text:plainFromHtml(step.html)})]]));
    if (step.kind==="file") {
      const file=await this.d.read(step.file);
      return forms(replies.map(reply=>async()=>{ const ids:number[]=[]; await sendFormattedFile(tg,{...to,replyTo:reply,markdown:step.caption,file},ids); return ids; }));
    }
    const media:AlbumMedia[]=[];
    for (const f of step.files) { const file=await this.d.read(f); media.push({kind:"photo",name:file.name,data:file.data}); }
    return forms(replies.map(reply=>async()=>(await sendAlbum(tg,{...to,replyTo:reply ?? 0},media)).messageIds));
  }

  /** One message about a run, after every place is settled; the same lasting refusal is not told again. */
  private async tell(bot:number,run:ScheduleRun) {
    const owner=this.d.owner(); if (!owner) return;
    if (!run.notice && !run.noticed && run.outs.length && run.outs.every(o=>o.state!=="waiting")) {
      const failed=run.outs.filter(badly);
      // Without a record: a doubt and a refused last message. A refused command has already told the run itself.
      const recorded=scheduleAddress(this.s,bot,run.automation);
      const address=recorded ?? (failed.some(o=>o.state==="unknown" || !o.command) ? this.unrecorded(bot,run,owner) : undefined);
      const told=(o:Out)=>recorded ? recorded.places.find(p=>samePlace(p,o))?.told : this.refusedBefore(bot,run,o);
      const fresh=failed.filter(o=>o.state==="unknown" || told(o)!==o.reason);
      run.noticed=true;
      if (address && fresh.length) {
        const begins=(fresh[0].text ?? run.text ?? "").replace(/\s+/g," ").slice(0,120);
        const lines=fresh.map(o=>`— ${this.d.placeName(o)}: `+(o.state==="unknown"
          ? "Telegram не ответил, сообщение могло дойти. Проверьте чат, сам я его не повторю."
          : (o.messageIds.length ? "ушла только часть: " : "не отправлено: ")+(o.reason ?? "ошибка")+"."));
        run.notice=this.noticeTo(address,owner,failed,`${run.automation ? `Результат расписания${await this.named(run.automation,run.thread)} дошёл` : "Сообщение дошло"} не везде.\n${lines.join("\n")}`);
        // Words written to a person are not quoted to anyone else.
        if (!failed.some(o=>o.chat>0 && o.chat!==run.notice!.to)) run.notice.text+=`\nНачало сообщения: «${begins}»`;
      }
      this.patchAddress(bot,run.automation,row=>({...row,places:row.places.map(p=>{
        const out=run.outs.find(o=>samePlace(o,{chat:currentGroup(this.s,p.chat),topic:p.topic}));
        const {told:before,...rest}=p;
        const now=!out ? before : out.state==="failed" || out.state==="no_right" ? out.reason : out.state==="delivered" ? undefined : before;
        return now ? {...rest,told:now} : rest;
      })}));
      this.sync(bot,run);
    }
    const notice=run.notice;
    if (!notice || (notice.nextAt && notice.nextAt>this.now())) return;
    const done=()=>{ delete run.notice; this.sync(bot,run); };
    if (notice.sending) return done();
    notice.sending=true; this.sync(bot,run);
    try { await sendFormattedText(this.d.tg(notice.to),{chatId:notice.to,topicId:0,markdown:notice.text}); done(); }
    catch (error) {
      // sendFormattedText wraps the reason of a failed part.
      const cause=(error as {cause?:unknown}).cause ?? error;
      delete notice.sending;
      // Its own, longer time: after an hour without a connection the result is given up, and only this says so.
      if (cause instanceof TelegramFailure && temporary(cause) && this.now()-(run.saved ?? run.ended!)<=DAY_MS) {
        notice.tries++; notice.nextAt=this.now()+Math.max(cause.retryAfter*1000,30_000); this.sync(bot,run);
      } else if (sendOutcome(cause)==="rejected" && notice.to!==owner) { notice.to=owner; this.sync(bot,run); }
      else done();
    }
  }
  private async tellHeld() {
    type Held={thread:string;chat:number;topic:number;message?:number;at:number;told?:true};
    const rows=this.s.list<Held>(heldPrefix), said=new Set(rows.filter(r=>r.value.told).map(r=>r.value.chat+":"+r.value.topic));
    for (const {key,value} of rows) {
      if (!addressedRunActive(this.s,value.thread,this.now())) { this.s.del(key); continue; }
      const place=value.chat+":"+value.topic;
      if (value.told || this.now()-value.at<HELD_NOTE_MS || said.has(place)) continue;
      // Kept until the run ends: one line in this chat for the whole run. The messages themselves go on waiting.
      said.add(place); this.s.put(key,{...value,told:true});
      await sendFormattedText(this.d.tg(value.chat),{chatId:value.chat,topicId:topicOf(value.topic),replyTo:value.message || undefined,markdown:HELD_NOTE}).catch(()=>[]);
    }
  }
  /** Once a day: old runs and marks, and places of schedules BB no longer has. */
  private async sweep(bot:number) {
    const key="schedule:sweep:"+bot, now=this.now();
    if (now-(this.s.get<number>(key) ?? 0)<DAY_MS) return;
    this.s.put(key,now);
    const old=<T>(prefix:string,at:(value:T)=>number,keep:number)=>{ for (const r of this.s.list<T>(prefix)) if (now-at(r.value)>keep) this.s.del(r.key); };
    old<{at:number}>("schedule:request:",v=>v.at,7*DAY_MS); old<{at:number}>("schedule:joined:",v=>v.at,DAY_MS); old<{at:number}>("group:schedule-part:",v=>v.at,DAY_MS); old<{at:number}>(watchPrefix(bot),v=>v.at,WATCH_MS);
    const recent=new Set<string>();
    for (const {key:at,value} of this.runs(runPrefix(bot))) {
      if (now-value.at<=KEEP_MS) recent.add(value.automation);
      else if (!this.s.get(openPrefix(bot)+value.thread+":"+value.turn)) this.s.del(at);
    }
    const idle=this.s.list<StoredAddress>(addressPrefix(bot)).map(r=>({id:r.key.slice(addressPrefix(bot).length),...r.value}))
      .filter(a=>!recent.has(a.id) && now-a.at>KEEP_ADDRESS_MS).slice(0,20);
    for (const address of idle) {
      const known=await this.d.schedules(address.thread).catch(()=>undefined);
      if (known && !known.some(s=>s.id===address.id)) this.s.del(addressKey(bot,address.id));
    }
  }

  /** texts: false — places, states and numbers only. */
  show(automation:string,only?:string,texts=true) {
    const bot=this.d.bot(); if (!bot) return;
    const address=scheduleAddress(this.s,bot,automation);
    const view=(p:{chat:number;topic:number;replyTo?:number})=>({place:this.d.placeName(p),chat:p.chat,topic:topicOf(p.topic),...(p.replyTo && {replyTo:p.replyTo})});
    const rank:PlaceState[]=["running","waiting","unknown","failed","no_right","no_place","with_answer","delivered","silent"];
    const runs=this.runs(runPrefix(bot)).map(r=>r.value).filter(r=>r.automation===automation && (!only || r.turn===only) && (!r.about || r.outs.length))
      .sort((a,b)=>b.at-a.at).slice(0,SHOW_RUNS).map(r=>{
        const overall=!r.ended ? "running" as const : r.state==="failed" || !r.outs.length ? r.state : undefined;
        const listed:(Place&Partial<Out>)[]=[...r.outs,...(address?.places ?? []).filter(p=>(!r.ended || r.state || !r.outs.length) && !r.outs.some(o=>samePlace(o,p)))];
        const places=listed.map(o=>({...view(o),state:o.state ?? (r.ended ? r.state : "running") ?? "no_place",
          messageIds:o.messageIds ?? [],...(o.command && {sentByRun:true}),...(texts && o.text && {text:o.text}),...(o.unsent && (texts ? {unsentText:r.unsent} : {unsent:true})),...(o.at && {at:new Date(o.at).toISOString()}),...(o.reason && {reason:o.reason})}));
        return {run:r.turn,at:new Date(r.at).toISOString(),state:overall ?? rank.find(s=>places.some(p=>p.state===s)) ?? "silent",
          ...(r.reason && {reason:r.reason}),...(texts && {text:r.text ?? ""}),places};
      });
    return {automationId:automation,placed:!!address?.places.length,places:(address?.places ?? []).map(view),runs};
  }
  view(places:Place[]) { return places.map(p=>({place:this.d.placeName(p),chat:p.chat,topic:topicOf(p.topic),...(p.replyTo && {replyTo:p.replyTo})})); }
}

/** The person whose name goes into a notice about a place. */
export const personName=(store:Store,bot:number,id:number)=>accessList(store,bot).find(p=>p.id===id)?.name ?? String(id);
