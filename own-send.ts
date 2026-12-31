import type {Store} from "./model";

// What an agent sent by command into its own private chat. Kept apart from the group's record (sentInTurnKey): here only
// a last message that repeats it word for word is not sent again.

/** Words only: spacing, punctuation and formatting do not make a text a different one. */
export const sameWords=(text:string)=>text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();

type Sent={chat:number;topic:number;t:string;at:number};
const key=(threadId:string)=>"send:own-chat:"+threadId;
const KEEP_MS=6*3600_000;

export function rememberOwnSend(store:Store,threadId:string,place:{chat:number;topic:number},text:string,now=Date.now()) {
  store.put(key(threadId),[...(store.get<Sent[]>(key(threadId)) ?? []).filter(x=>now-x.at<KEEP_MS),
    {chat:place.chat,topic:place.topic,t:sameWords(text),at:now}].slice(-10));
}
export function ownSends(store:Store,threadId:string,place:{chat:number;topic?:number},since:number|undefined) {
  if (since===undefined) return [];
  return (store.get<Sent[]>(key(threadId)) ?? []).filter(x=>x.chat===place.chat && x.topic===(place.topic ?? 0) && x.at>=since).map(x=>x.t);
}
/** The same for a group or a topic, whose sends are kept with the turn (sentInTurnKey), and for a person's chat. */
export function sentHere(store:Store,threadId:string,place:{chat:number;topic?:number},since:number|undefined) {
  const wrote=store.get<{chat:number;topic:number;sent?:{t:string;at:number}[]}>("group:sent-in-turn:"+threadId);
  const there=since!==undefined && wrote?.chat===place.chat && wrote.topic===(place.topic ?? 0) ? wrote.sent ?? [] : [];
  return [...ownSends(store,threadId,place,since),...there.filter(x=>x.at>=since!).map(x=>x.t)];
}
