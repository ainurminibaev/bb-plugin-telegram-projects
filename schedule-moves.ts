import {agentBots,hasAccess} from "./rights";
import type {Store} from "./model";
import type {Conversation} from "./archive-access";
import {limitTime} from "./limit-notice";
import {personName,placedByOthers} from "./schedule-delivery";
import {scheduleRequesterForEdit} from "./send-command";
import {eventTurn} from "./stalled-schedule";
import type {AskersDeps} from "./turn-askers";

/**
 * С143: «присылай итог, когда будет готово, до 17:20» — a run that is not done yet moves its own one-off schedule. A person
 * says once up to when; within that the run needs nobody, later than that it asks again.
 */
type Limit={until:number;/** Who allowed it. */ by:number;moves:{at:number;to:number;turn:string}[]};
const limitKey=(bot:number,id:string)=>`schedule:moves:${bot}:${id}`;
const DAY_MS=86_400_000, KEEP_MS=7*DAY_MS, MOVES_A_DAY=20;

/** A time written in full with its offset. JavaScript reads 31 February as 3 March, so the day is checked against the calendar. */
export function exactTime(text:string):number|undefined {
  const parts=/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,3})?)?(?:Z|[+-](\d\d):(\d\d))$/.exec(text)?.slice(1).map(part=>Number(part ?? 0));
  if (!parts) return undefined;
  const [year,month,day,hour,minute,second,aheadHours,aheadMinutes]=parts, date=new Date(Date.UTC(year,month-1,day));
  if (date.getUTCFullYear()!==year || date.getUTCMonth()!==month-1 || date.getUTCDate()!==day) return undefined;
  if (hour>23 || minute>59 || second>59 || aheadHours>14 || aheadMinutes>59) return undefined;
  const at=Date.parse(text);
  return Number.isNaN(at) ? undefined : at;
}
export const wrongTime="время пиши полностью и со сдвигом, например 2026-12-28T17:20:00+03:00; такой даты нет или сдвиг не указан";

export type OneOff={enabled?:boolean;trigger?:{triggerType:string;runAt?:number}};
export function saveMoveLimit(store:Store,bot:number,id:string,by:number,until:number|undefined,now=Date.now()) {
  for (const {key,value} of store.list<Limit>(`schedule:moves:${bot}:`)) if (now-value.until>KEEP_MS) store.del(key);
  if (until===undefined) store.del(limitKey(bot,id));
  // How often it was moved today is counted on: a new limit is not a new day.
  else store.put(limitKey(bot,id),{until,by,moves:store.get<Limit>(limitKey(bot,id))?.moves ?? []} satisfies Limit);
}
/** A person has stopped the schedule: its own run must not bring it back. */
export const forgetMoveLimit=(store:Store,bot:number,id:string)=>{ if (store.get(limitKey(bot,id))) store.del(limitKey(bot,id)); };

type MoveDeps=AskersDeps&{place:Conversation|undefined;
  schedule:()=>Promise<OneOff|undefined>;now?:()=>number};
/** `check-schedule-edit <id> --move <time>` and `--moved`: may this very run of the schedule put it off, and switch it on again? */
export async function checkMove(deps:MoveDeps,threadId:string,id:string,to:string|undefined):Promise<{exitCode:number;stderr?:string}> {
  const {store,bot,owner}=deps, now=deps.now?.() ?? Date.now(), no=(words:string)=>({exitCode:1,stderr:`schedule_move: ${words}`.replace(/\s+/g," ").slice(0,600)});
  // Its own run, or the repeat BB sends of a run the model's limit cut off.
  const turn=deps.place && await eventTurn(deps,threadId);
  if (!turn?.runs.has(id)) return {exitCode:1,stderr:"schedule_edit_requester_required"};
  const setter=scheduleRequesterForEdit(store,bot,id);
  const entitled=(person:number)=>person===owner || (hasAccess(store,bot,owner,person) && !agentBots(store).includes(person));
  if (setter===undefined || !entitled(setter)) return no("не записано, кто поставил это расписание, или у него больше нет доступа. Не переноси: дай итог по тому, что есть.");
  if (turn.unsure || turn.foreign || turn.nameless || turn.marks.size || [...turn.runs].some(run=>run!==id) || [...turn.who].some(person=>person!==owner && person!==setter))
    return no("в этом ходе есть просьба другого человека или другая работа. Не переноси: дай итог по тому, что есть.");
  const placed=placedByOthers(store,bot,id,setter), decides=placed ? owner : setter, name=personName(store,bot,decides), who=decides===owner ? `владельца${name===String(owner) ? "" : ` (${name})`}` : `того, кто поставил расписание (${name})`;
  const limit=store.get<Limit>(limitKey(bot,id));
  const ask=`Спроси ${who} (bb telegram-projects send … --ask) и назови новое время. После «да», в том же ходе и отдельными командами: bind-schedule --automation ${id} --moves-until <согласованное время>, update --at, resume. Без согласия срок прежний: дай итог по тому, что есть.`;
  // The owner named where the result goes: up to when it may be put off is his to say as well.
  if (!limit || !entitled(limit.by) || (placed && limit.by!==owner)) return no(`не записано, до какого времени это расписание можно переносить. ${ask}`);
  const found=await deps.schedule();
  if (!found) return no("BB не ответил об этом расписании, или оно уже не этого разговора. Повтори команду один раз.");
  if (found.trigger?.triggerType!=="once") return no("переносится только разовое расписание, а это повторяется само. Не переноси.");
  const at=to===undefined ? found.trigger.runAt : exactTime(to);
  // Meanwhile a person may have stopped the schedule or named another time.
  if (JSON.stringify(store.get(limitKey(bot,id)))!==JSON.stringify(limit)) return no("срок переноса только что изменили. Повтори команду один раз.");
  if (to===undefined && found.enabled!==false) return no("расписание уже включено, включать нечего.");
  if (at===undefined) return no(to===undefined ? "у расписания нет времени запуска: сначала отдельной командой update --at, потом отдельной resume." : `${wrongTime}.`);
  if (at<=now) return no(to===undefined ? "время запуска уже прошло: сначала отдельной командой update --at с новым временем, потом отдельной resume." : "это время уже прошло: назови будущее.");
  if (at>limit.until) return no(`переносить можно до ${limitTime(limit.until)}, а это позже. ${ask}`);
  if (to===undefined) return {exitCode:0};
  const moves=limit.moves.filter(one=>now-one.at<DAY_MS);
  if (!moves.some(one=>one.turn===turn.id && one.to===at)) {
    if (moves.length>=MOVES_A_DAY) return no(`за сутки расписание перенесено уже ${MOVES_A_DAY} раз. Больше не переноси: дай итог по тому, что есть.`);
    store.put(limitKey(bot,id),{...limit,moves:[...moves,{at:now,to:at,turn:turn.id}]});
  }
  return {exitCode:0};
}
