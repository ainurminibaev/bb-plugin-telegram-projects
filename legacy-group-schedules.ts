import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {conversationOfThread,type Conversation} from "./archive-access";
import type {GroupTopicPolicy} from "./ingress";
import type {Store} from "./model";
import {groupOnModeration} from "./rights";
import {automationIdPattern,agentScheduleRecord} from "./schedule-requester";
import {moveScheduleAddress} from "./schedule-delivery";
import {scheduleRequesterKey} from "./send-command";

// v0.9.88 tag (4406887): first public bridge that requires binding a Telegram requester.
// A fixed, conservative boundary also works when upgrading directly from an older release.
export const scheduleBindingCutoff = Date.parse("2026-12-08T02:48:02Z");
export const legacyScheduleMigrationKey = (bot:number,owner:number) => `migration:legacy-group-schedules:${bot}:${owner}`;
const legacyKey = (bot:number,thread:string,id:string) => `schedule:legacy-group:${bot}:${thread}:${id}`;

export const scheduleRequesterRefusal = "schedule_requester_not_allowed: расписание не привязано к доступному запросу этого разговора. " +
  "По новому запросу владельца или того, кто поручил доставку и имеет право на неё, в этом же Telegram-разговоре создай новое расписание " +
  "и в том же ходе сразу выполни `bb telegram-projects bind-schedule --automation <новый id>`. " +
  "Только после успешной привязки удали старое расписание; если нет права удалить его отсюда, попроси владельца удалить его в BB. " +
  "Старое расписание задним числом не привязывается. " +
  "Сообщить об этом владельцу из планового хода группы можно: `bb telegram-projects send --person owner --text \"…\"` (только текст); в сам чат об этом не пиши.";

function approvedGroup(store:Store,bot:number,owner:number,thread:string) {
  const caller=conversationOfThread(store,thread);
  if (caller?.kind!=="group" || caller.chat>=0 || groupOnModeration(store,bot,caller.chat) ||
      !store.get(`visibility:${bot}:group:${caller.chat}`)) return;
  const policy=store.get<GroupTopicPolicy>(`group:policy:${caller.chat}:${caller.topic ?? 0}`);
  if (policy?.threadId!==thread || policy.botId!==bot || policy.ownerId!==owner) return;
  return policy;
}

type AgentSchedule = z.infer<typeof agentScheduleRecord>;
/** createdBy and project are kept once the conversation moved: the schedule still names its first thread and project. */
type Grant = {owner:number;chat:number;topic:number;createdAt:number;createdBy?:string;project?:string};
function isLegacy(schedule:AgentSchedule,thread:string,creator=thread) {
  return automationIdPattern.test(schedule.id) && schedule.createdByThreadId===creator &&
    schedule.execution.targetThreadId===thread && schedule.createdAt>0 && schedule.createdAt<scheduleBindingCutoff;
}

// Listing for a target returns script schedules too. Filter by execution.mode before validating agent records.
const listed = z.array(z.object({problem:z.string().optional(),execution:z.object({mode:z.string(),targetThreadId:z.string().optional()}).optional()}).passthrough());
export async function migrateLegacyGroupSchedules(store:Store,sdk:Pick<BbPluginApi["sdk"],"plugins"|"threads">,
  bot:number,owner:number,current:()=>boolean,signal?:AbortSignal) {
  const marker=legacyScheduleMigrationKey(bot,owner);
  if (!current() || store.get(marker)) return;
  const policies=store.list<GroupTopicPolicy>("group:policy:").map(({value:p})=>p)
    .filter(p=>{
      const current=p.threadId && approvedGroup(store,bot,owner,p.threadId);
      return current && current.chatId===p.chatId && current.topicId===p.topicId;
    });
  const grants:{thread:string;id:string;grant:Grant}[]=[];
  for (const p of policies) {
    if (!current() || signal?.aborted) return;
    const rows=await sdk.plugins.callRpc({pluginId:"automations",method:"automations_list",input:{targetThreadId:p.threadId},
      outputSchema:listed,signal});
    const eligible=rows.filter(row=>!row.problem && row.execution?.mode==="agent" && row.execution.targetThreadId===p.threadId).map(row=>agentScheduleRecord.parse(row))
      .filter(schedule=>isLegacy(schedule,p.threadId));
    if (!eligible.length) continue;
    const thread=await sdk.threads.get({threadId:p.threadId,signal});
    for (const schedule of eligible) {
      if (schedule.projectId!==thread.projectId || (p.projectId && p.projectId!==thread.projectId)) continue;
      grants.push({thread:p.threadId,id:schedule.id,grant:{owner,chat:p.chatId,topic:p.topicId,createdAt:schedule.createdAt}});
    }
  }
  if (!current() || signal?.aborted) return;
  // Don't seal a partial migration on RPC failure or after an owner/bot switch.
  store.atomic(()=>{
    if (store.get(marker)) return;
    for (const {thread,id,grant} of grants) {
      const p=approvedGroup(store,bot,owner,thread);
      if (p?.chatId!==grant.chat || p.topicId!==grant.topic || store.get(scheduleRequesterKey(bot,thread,id))!==undefined) continue;
      store.put(legacyKey(bot,thread,id),grant);
    }
    store.put(marker,true);
  });
}

/** An old schedule has a same-group capability, not a requester identity. Never pretend the owner wrote a message. */
export function legacyScheduleChat(store:Store,bot:number,owner:number,caller:Conversation|undefined,thread:string,schedule:AgentSchedule) {
  if (caller?.kind!=="group" || store.get(scheduleRequesterKey(bot,thread,schedule.id))!==undefined) return;
  const grant=store.get<Grant>(legacyKey(bot,thread,schedule.id));
  if (!grant || !isLegacy(schedule,thread,grant.createdBy) || grant.owner!==owner || grant.chat!==caller.chat || grant.topic!==(caller.topic ?? 0) || grant.createdAt!==schedule.createdAt) return;
  const p=approvedGroup(store,bot,owner,thread);
  if (p?.chatId===grant.chat && p.topicId===grant.topic && (!p.projectId || p.projectId===schedule.projectId || grant.project===schedule.projectId)) return grant.chat;
}

const movedKey = (bot:number,thread:string,id:string) => `schedule:moved:${bot}:${thread}:${id}`;
/** The other project a schedule of this thread is stored in, when the bridge itself moved it here with its conversation. */
export const movedScheduleProject = (store:Store,bot:number,thread:string,id:string) => store.get<string>(movedKey(bot,thread,id));

/**
 * Written before BB is asked to aim the schedule at the new thread: an interrupted move loses nothing. Only a schedule
 * that was at home in the former thread (its project, or moved there by the bridge) is recognized in the new one.
 */
export function expectScheduleMove(store:Store,bot:number,from:string,to:string,
  schedule:{id:string;projectId?:string;createdByThreadId?:unknown},fromProject:string|null|undefined) {
  // null: the former thread is gone from BB; then only what it created itself was surely its own.
  if (from!==to && schedule.projectId && (schedule.projectId===fromProject || (fromProject===null && schedule.createdByThreadId===from) ||
      movedScheduleProject(store,bot,from,schedule.id)===schedule.projectId))
    store.put(movedKey(bot,to,schedule.id),schedule.projectId);
}

const permissionPrefixes = (bot:number,thread="") => [`schedule:req:${bot}:`,`schedule:legacy-group:${bot}:`].map(p=>thread ? p+thread+":" : p);
/** Schedules whose permissions are still recorded under this thread. */
export function strandedSchedules(store:Store,bot:number,thread:string) {
  return [...new Set(permissionPrefixes(bot,thread).flatMap(prefix=>store.list(prefix).map(({key})=>key.slice(prefix.length))))];
}
/** Threads that have any schedule permission recorded. */
export function permissionThreads(store:Store,bot:number) {
  return [...new Set(permissionPrefixes(bot).flatMap(prefix=>store.list(prefix).map(({key})=>key.slice(prefix.length).split(":")[0])))];
}
/**
 * Permissions left behind under the former thread (BB moved the schedule but the bridge did not hear of it, or an older
 * version did not move them) join their schedules, if those run in the current thread. BB is asked only if any are left.
 */
export async function recoverSchedulePermissions(store:Store,bot:number,from:string,to:string,
  schedulesOf:(thread:string)=>Promise<{id:string;projectId?:string}[]>) {
  const stranded=strandedSchedules(store,bot,from);
  if (from===to || !stranded.length) return;
  for (const schedule of await schedulesOf(to)) if (stranded.includes(schedule.id)) moveSchedulePermissions(store,bot,from,to,schedule);
}

/**
 * 0.9.107 moved a schedule with its requester but did not note the project it stays in. A permission recorded under the
 * thread that runs the schedule now is the proof that it belongs here.
 */
export function noteScheduleHomes(store:Store,bot:number,thread:string,project:string,schedules:{id:string;projectId?:string}[]) {
  const permitted=strandedSchedules(store,bot,thread);
  for (const s of schedules) if (s.projectId && s.projectId!==project && permitted.includes(s.id)) store.put(movedKey(bot,thread,s.id),s.projectId);
}

/**
 * С141: the conversation is led by another thread now, and its schedule was aimed there. What the schedule may do goes
 * with it — who asked for it (bind-schedule) or its same-group permission from before 0.9.88. BB does not move a
 * schedule to another project, so its own project and first thread are remembered in the permission.
 */
export function moveSchedulePermissions(store:Store,bot:number,from:string,to:string,schedule:{id:string;projectId?:string}) {
  if (from===to) return;
  store.atomic(()=>{
    // A schedule that had a permission in the former thread belonged to its conversation: it may stay in its project.
    if (schedule.projectId && strandedSchedules(store,bot,from).includes(schedule.id))
      store.put(movedKey(bot,to,schedule.id),schedule.projectId);
    store.del(movedKey(bot,from,schedule.id));
    // С147: where its result goes stays the same, the thread that runs it is new.
    moveScheduleAddress(store,bot,from,to,schedule.id);
    const fromKey=scheduleRequesterKey(bot,from,schedule.id);
    const requester=store.get<number>(fromKey);
    if (requester!==undefined) { store.put(scheduleRequesterKey(bot,to,schedule.id),requester); store.del(fromKey); }
    const grant=store.get<Grant>(legacyKey(bot,from,schedule.id));
    if (!grant) return;
    const project=grant.project ?? schedule.projectId;
    store.put(legacyKey(bot,to,schedule.id),{...grant,createdBy:grant.createdBy ?? from,...(project && {project})});
    store.del(legacyKey(bot,from,schedule.id));
  });
}
export function legacyScheduleTargetAllowed(chat:number,target:{chat:number},answer?:string) {
  return target.chat===chat && !answer;
}
