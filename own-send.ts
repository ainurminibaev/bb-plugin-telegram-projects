import type {Store} from "./model";

// What an agent sent by command into its own private chat. Kept apart from the group's record (sentInTurnKey): here only
// a last message that repeats it word for word is not sent again.

/** Words only: spacing, punctuation and formatting do not make a text a different one. */
export const sameWords=(text:string)=>text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();

type Sent={chat:number;topic:number;t:string;at:number;/** The requested result this message already stood in for. */ for?:string;
  /** The text itself, for the line to the agent about what is in the chat already. */ said?:string;
  /** Not by a plain command: a turn's last message, a block, `send --answer`. Only the list below reads these. */ other?:true};
const key=(threadId:string)=>"send:own-chat:"+threadId;
const KEEP_MS=6*3600_000;

export function rememberOwnSend(store:Store,threadId:string,place:{chat:number;topic:number},text:string,now=Date.now(),more:{other?:true;file?:string}={}) {
  const said=[text.trim() && saidInShort(text),more.file && `файл «${more.file.replace(/[\[\]<>«»\s]+/g," ").trim().slice(0,100)}»`].filter(Boolean).join(", ");
  store.put(key(threadId),[...(store.get<Sent[]>(key(threadId)) ?? []).filter(x=>now-x.at<KEEP_MS),
    {chat:place.chat,topic:place.topic,t:sameWords(text),at:now,said,...(more.other && {other:true as const})}].slice(-20));
}
/** What the thread said in this chat since then, in whatever way, the latest last. */
export function saidSince(store:Store,threadId:string,place:{chat:number;topic?:number},since:number) {
  return (store.get<Sent[]>(key(threadId)) ?? []).filter(x=>x.chat===place.chat && x.topic===(place.topic ?? 0) && x.at>=since && x.said).map(x=>x.said!).slice(-5);
}
const SAID_MAX=1000;
/** What is in the chat already, for a line to the agent: one line, no marks of the bridge, cut at the limit and said so. */
export const saidInShort=(text:string,max=SAID_MAX)=>{
  const line=text.replace(/[\[\]<>]/g," ").replace(/[«»]/g,'"').replace(/\s+/g," ").trim(), all=[...line];
  return "«"+all.slice(0,max).join("")+(all.length>max ? "…» (показано начало)" : "»");
};
export function ownSends(store:Store,threadId:string,place:{chat:number;topic?:number},since:number|undefined,until=Infinity) {
  if (since===undefined) return [];
  return (store.get<Sent[]>(key(threadId)) ?? []).filter(x=>x.chat===place.chat && x.topic===(place.topic ?? 0) && x.at>=since && x.at<=until && !x.other).map(x=>x.t);
}
/** The same for a group or a topic, whose sends are kept with the turn (sentInTurnKey), and for a person's chat. `until` — the turn's end: what the next turn sent is not this one's. */
export function sentHere(store:Store,threadId:string,place:{chat:number;topic?:number},since:number|undefined,until=Infinity) {
  const wrote=store.get<{chat:number;topic:number;sent?:{t:string;at:number}[]}>("group:sent-in-turn:"+threadId);
  const there=since!==undefined && wrote?.chat===place.chat && wrote.topic===(place.topic ?? 0) ? wrote.sent ?? [] : [];
  return [...ownSends(store,threadId,place,since,until),...there.filter(x=>x.at>=since! && x.at<=until).map(x=>x.t)];
}
/**
 * The command's message that already said the result the bridge asked for, in these very words. One message stands in for
 * one result: another subthread's equal words still go. The same result asked again after a break finds its own message.
 */
export function sentInstead(store:Store,threadId:string,place:{chat:number;topic?:number},words:string,result:string,since:number) {
  return (store.get<Sent[]>(key(threadId)) ?? []).filter(x=>x.chat===place.chat && x.topic===(place.topic ?? 0) && x.at>=since && !x.other &&
    !!words && x.t===words && (x.for===undefined || x.for===result)).sort((a,b)=>Number(!!a.for)-Number(!!b.for) || a.at-b.at).at(-1)?.at;
}
export function standsIn(store:Store,threadId:string,at:number,result:string) {
  const rows=store.get<Sent[]>(key(threadId)) ?? [], row=rows.find(x=>x.at===at && (x.for===undefined || x.for===result));
  if (row) store.put(key(threadId),rows.map(x=>x===row ? {...x,for:result} : x));
}
