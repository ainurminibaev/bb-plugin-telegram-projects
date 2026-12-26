import type {Store} from "./model";
import {conversationOfThread} from "./archive-access";
import {hasAccess} from "./rights";
import {turnMixedKey,turnParticipantsKey} from "./delete-command";

/**
 * BB sends a turn that failed once more by itself. The repeat answers everyone whose words the failed turns carried, so
 * its rights are theirs together. Who they are is read from BB before each repeat goes out (repeatAskers); this record
 * serves the checks that do not read BB's history.
 */
export type RepeatPeople={people:number[];bot:number;owner:number;/** Not all of them could be told. */unknown?:true;forwarded?:true};
const recordKey=(thread:string,original:string)=>`group:repeat-people:${JSON.stringify([thread,original])}`;
const unknownKey=(thread:string,turn:string)=>`group:turn-unknown:${thread}:${turn}`;

export const recordRepeat=(store:Store,thread:string,original:string,people:RepeatPeople)=>store.put(recordKey(thread,original),people);

/** Everyone in the repeats of a request; undefined — the owner's own thread, where nothing is recorded. */
export function peopleOfRepeat(store:Store,thread:string,original:string):RepeatPeople|"unknown"|undefined {
  const kind=conversationOfThread(store,thread)?.kind;
  if (kind==="owner") return undefined;
  const kept=store.get<RepeatPeople>(recordKey(thread,original));
  if (kept) return kept.unknown ? "unknown" : kept;
  return kind==="group" || kind==="person" ? "unknown" : undefined;
}

/** Some of those whose words are in this turn are not known: it is nobody's word. */
export const turnUnknown=(store:Store,thread:string,turn:string|undefined)=>!!turn && store.get<boolean>(unknownKey(thread,turn))===true;

/** A repeat has begun a turn (or joined one): those it speaks for count there like people whose messages joined it. */
export function joinRepeat(store:Store,thread:string,turn:string,original:string,author:number|undefined):{forwarded?:true}|undefined {
  const kept=peopleOfRepeat(store,thread,original);
  if (kept===undefined) return undefined;
  if (kept==="unknown") {store.put(unknownKey(thread,turn),true); return undefined;}
  const {bot,owner}=kept,trust=(id:number)=>id===owner ? 2 : hasAccess(store,bot,owner,id) ? 1 : 0;
  // As with a message joining a turn: the owner lowers nothing, the one who began it is known without this.
  const joined=kept.people.filter(id=>id!==owner && id!==author);
  if (joined.length) {
    const before=store.get<number>(turnMixedKey(thread,turn));
    const all=[...(before===undefined ? [] : [before]),...joined,...(author===undefined ? [] : [author])];
    store.put(turnParticipantsKey(thread,turn),[...new Set([...store.get<number[]>(turnParticipantsKey(thread,turn)) ?? [],...joined])]);
    store.put(turnMixedKey(thread,turn),all.reduce((least,id)=>trust(id)<trust(least) ? id : least));
  }
  return kept;
}
