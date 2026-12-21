import type {Store} from "./model";
import type {Conversation} from "./archive-access";

/**
 * С26: whose word the current Telegram turn carries, for the platform's «и впредь» permissions. Only one person's
 * own message or answer gives an author; a turn begun from BB, or one where several people's messages joined, has none.
 */
export type TurnAuthor={by:number;role:"owner"|"access"|"member";place:string};

/** The chat and topic of the conversation, as `chat:<chat id>:<topic id>`; the owner's private chat is his ID. */
export function placeOf(store:Store,threadId:string,caller:Conversation,owner:number) {
  if (caller.kind==="group") return `chat:${caller.chat}:${caller.topic ?? 0}`;
  if (caller.kind==="person") return `chat:${caller.subject}:0`;
  const binding=store.list<{threadId?:string}>("chat:binding:").find(({value})=>value.threadId===threadId);
  const topic=Number(binding?.key.slice("chat:binding:".length));
  return `chat:${owner}:${Number.isSafeInteger(topic) ? topic : 0}`;
}

export function turnAuthorOf(people:number[],owner:number,access:(id:number)=>boolean,place:string):TurnAuthor|null {
  if (people.length!==1) return null;
  const by=people[0];
  return {by,role:by===owner ? "owner" : access(by) ? "access" : "member",place};
}
