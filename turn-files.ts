import {basename} from "node:path";
import {refusedByTelegram,refusedWords,sendOutcome} from "./send-outcome";
import {TelegramFailure,type Store} from "./model";
import type {GroupTopicPolicy} from "./ingress";
import {localArtifacts} from "./telegram-ux";
import {messengerName} from "./channels/scope";

// A turn of a topic or a person's chat that no message began (a subthread ended or wrote, a schedule without a recorded
// place): the files its last message links to go after the text. A file that did not go is named to the agent, once.

type Step={names:string[];step:unknown};
type Row={thread:string;turn:string;chat:number;topic:number;private:boolean;text:string;steps:Step[];next:number;failed:string[];at:number;
  /** The text is not in the chat yet. */ held?:true;/** Telegram was being asked when the bridge stopped. */ sending?:true;nextAt?:number;
  /** Files Telegram did not take: people are told once, after the others. */ refused?:string[];said?:true};
const PREFIX="group:turn-files:", key=(thread:string,turn:string)=>PREFIX+thread+":"+turn;

/** The text to send for this turn; its files wait until the text is there. The same answer for every attempt. */
export async function withTurnFiles(store:Store,policy:GroupTopicPolicy,thread:string,turn:string,text:string,now:number,
  resolve:(text:string)=>Promise<{text:string;steps:Step[]}>) {
  const kept=store.get<Row>(key(thread,turn));
  if (kept) return kept.text;
  const links=localArtifacts(text,{relative:true});
  if (!links.length) return text;
  const {text:rest,steps}=await resolve(text), names=new Set(steps.flatMap(s=>s.names));
  const failed=[...new Set(links.map(l=>basename(l.path)))].filter(name=>!names.has(name)).map(name=>name+": не найден, слишком большой или не из этого разговора");
  const row:Row={thread,turn,chat:policy.chatId,topic:policy.privateChat ? 0 : policy.topicId,private:!!policy.privateChat,
    text:rest.trim() || [...names].join(", ") || text,steps,next:0,failed,at:now,held:true};
  store.put(key(thread,turn),row);
  return row.text;
}
export function turnFilesMayGo(store:Store,thread:string,turn:string) {
  const row=store.get<Row>(key(thread,turn));
  if (row?.held) { delete row.held; store.put(key(thread,turn),row); }
}

/** The options of `send` that name this place. */
export const sendThere=(place:{chat:number;topic:number})=>place.chat>0 ? "--person "+place.chat : "--chat "+place.chat+(place.topic ? " --topic "+place.topic : "");
export async function sendTurnFiles(d:{store:Store;now:()=>number;allowed:()=>boolean;limit:number;temporary:(error:unknown)=>boolean;words:(error:unknown)=>string;
  /** The files of a set, each by itself. */ split:(step:unknown)=>Step[];/** A message of plain words. */ say:(text:string)=>unknown;
  send:(row:{thread:string;turn:string;chat:number;topic:number},step:unknown)=>Promise<unknown>;tell:(thread:string,text:string)=>Promise<unknown>;log?:(line:string)=>void}) {
  for (const {key:at,value:row} of d.store.list<Row>(PREFIX)) {
    if (row.held) { if (d.now()-row.at>7*24*60*60_000) d.store.del(at); continue; }
    if (row.nextAt && row.nextAt>d.now()) continue;
    const save=()=>d.store.put(at,row), lost=(why:string)=>row.failed.push(...row.steps[row.next].names.map(name=>name+": "+why));
    // The topic was given to another conversation: nothing more goes there.
    if (!d.store.list<GroupTopicPolicy>("group:policy:").some(({value:p})=>p.threadId===row.thread && p.chatId===row.chat && (p.privateChat ? 0 : p.topicId)===row.topic)) { d.store.del(at); continue; }
    if (row.sending) { lost("доставка не подтверждена, повтор не делался"); row.next++; delete row.sending; save(); }
    let later=false;
    for (;;) {
      if (row.next>=row.steps.length) {
        if (!row.refused?.length || row.said) break;
        row.said=true; row.steps.push({names:[],step:d.say(refusedWords([...new Set(row.refused)]))}); save();
      }
      if (!d.allowed()) return;
      row.sending=true; save();
      try { await d.send(row,row.steps[row.next].step); }
      catch (error) {
        const outcome=sendOutcome(error);
        if (outcome==="rejected" && d.temporary(error) && d.now()-row.at<=d.limit) {
          delete row.sending; row.nextAt=d.now()+Math.max(30,error instanceof TelegramFailure ? error.retryAfter ?? 0 : 0)*1000; save(); later=true; break;
        }
        if (refusedByTelegram(error) && row.steps[row.next].names.length>1 && !d.temporary(error)) {
          // A set is refused as a whole for one of its files: the others still go.
          row.steps.splice(row.next,1,...d.split(row.steps[row.next].step)); delete row.sending; save(); continue;
        }
        if (refusedByTelegram(error)) (row.refused??=[]).push(...row.steps[row.next].names);
        if (outcome!=="delivered") lost(outcome==="unknown" ? "доставка не подтверждена, повтор не делался" : d.words(error));
      }
      row.next++; delete row.sending; delete row.nextAt; save();
    }
    if (later) continue;
    if (row.failed.length) {
      const to=sendThere(row);
      try { await d.tell(row.thread,`[Мост ${messengerName()}] Файл не приложен: ${row.failed.join("; ")}. ${row.refused?.length ? "Людям сказано, что Telegram не принял: "+[...new Set(row.refused)].join(", ") : "Людям ушло только имя файла"}; если файл нужен — `+
        `положи его копию в outputs/ и пришли командой bb telegram-projects send ${to} --file <путь>. Ответ не повторяй.`); }
      catch {
        // The thread may be deleted or archived: a day is enough.
        if (d.now()-row.at<24*60*60_000) { row.nextAt=d.now()+60_000; save(); continue; }
        d.log?.(`the agent was not told of files that did not go: thread=${row.thread} turn=${row.turn} files=${row.failed.length}`);
      }
    }
    d.store.del(at);
  }
}
