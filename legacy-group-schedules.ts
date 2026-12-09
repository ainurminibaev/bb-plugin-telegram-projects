import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {conversationOfThread,type Conversation} from "./archive-access";
import type {GroupTopicPolicy} from "./ingress";
import type {Store} from "./model";
import {groupOnModeration} from "./rights";
import {automationIdPattern,agentScheduleRecord} from "./schedule-requester";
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
  "Старое расписание задним числом не привязывается.";

function approvedGroup(store:Store,bot:number,owner:number,thread:string) {
  const caller=conversationOfThread(store,thread);
  if (caller?.kind!=="group" || caller.chat>=0 || groupOnModeration(store,bot,caller.chat) ||
      !store.get(`visibility:${bot}:group:${caller.chat}`)) return;
  const policy=store.get<GroupTopicPolicy>(`group:policy:${caller.chat}:${caller.topic ?? 0}`);
  if (policy?.threadId!==thread || policy.botId!==bot || policy.ownerId!==owner) return;
  return policy;
}

type AgentSchedule = z.infer<typeof agentScheduleRecord>;
type Grant = {owner:number;chat:number;topic:number;createdAt:number};
function isLegacy(schedule:AgentSchedule,thread:string) {
  return automationIdPattern.test(schedule.id) && schedule.createdByThreadId===thread &&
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
  if (caller?.kind!=="group" || !isLegacy(schedule,thread) || store.get(scheduleRequesterKey(bot,thread,schedule.id))!==undefined) return;
  const grant=store.get<Grant>(legacyKey(bot,thread,schedule.id));
  if (!grant || grant.owner!==owner || grant.chat!==caller.chat || grant.topic!==(caller.topic ?? 0) || grant.createdAt!==schedule.createdAt) return;
  const p=approvedGroup(store,bot,owner,thread);
  if (p?.chatId===grant.chat && p.topicId===grant.topic && (!p.projectId || p.projectId===schedule.projectId)) return grant.chat;
}

export function legacyScheduleTargetAllowed(chat:number,target:{chat:number},answer?:string) {
  return target.chat===chat && !answer;
}
