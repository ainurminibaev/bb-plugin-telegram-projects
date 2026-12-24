import {createHash} from "node:crypto";
import type {GroupTopicPolicy} from "./ingress";
import type {Store,Telegram} from "./model";
import {accessList,groupOnModeration,groupSettings,type DataAccess} from "./rights";
import {currentGroup} from "./group-migration";
import {groupTopics} from "./send-command";
import type {openArchive} from "./archive";

/**
 * С154: the bridge's archive for the installation's knowledge layer, read in pieces. The layer keeps the print of each
 * day and reads again only the days that changed: edits, transcripts and deletions are seen without a change log.
 * An error is never an empty list: by an empty list the layer drops the chat from its index. The caller lets only the
 * installation itself in — never a conversation's thread.
 */
export const knowledgeUsage="bb telegram-projects knowledge (chats | days --chat N | messages --chat N --day YYYY-MM-DD [--after M] [--limit 1..500])";
const PAGE_CHARS=800_000;

export type KnowledgeChat={chat:number;kind:"group"|"person"|"owner";title:string;data:DataAccess|null;
  whose?:"owner"|"access"|"stranger";topics:{topic:number;title:string;thread:string|null}[];checked?:false};
type Context={store:Store;bot:number;owner:number;archive:Pick<ReturnType<typeof openArchive>,"chatsOf"|"daysOf"|"rowsOfDay">;tg:(chat:number)=>Telegram};

/** Is the bot in the group: undefined when Telegram did not say. */
async function botInside(c:Context,chat:number):Promise<boolean|undefined> {
  try {
    const m=await c.tg(chat)<{status:string;is_member?:boolean}>("getChatMember",{chat_id:chat,user_id:c.bot});
    return m.status==="restricted" ? m.is_member===true : ["creator","administrator","member"].includes(m.status) ? true : ["left","kicked"].includes(m.status) ? false : undefined;
  } catch (error) { return String((error as Error)?.message)==="telegram_403" ? false : undefined; }
}

export async function knowledgeChats(c:Context):Promise<KnowledgeChat[]> {
  const {store,bot,owner}=c, seen=new Map(c.archive.chatsOf(bot).map(r=>[r.chat,r.title]));
  const bound=store.list<GroupTopicPolicy>("group:policy:").map(r=>r.value).filter(p=>p.botId===bot);
  const groups=[...new Set(bound.filter(p=>p.chatId<0 && !p.ownerTopic).map(p=>currentGroup(store,p.chatId)))].filter(chat=>!groupOnModeration(store,bot,chat));
  const access=accessList(store,bot), out:KnowledgeChat[]=[];
  for (const chat of groups) {
    const inside=await botInside(c,chat);
    if (inside===false) continue;
    const thread=(topic:number)=>bound.find(p=>p.chatId===chat && p.topicId===topic)?.threadId ?? null;
    const topics=groupTopics(store,bot,chat).map(t=>({topic:t.topic,title:t.name,thread:thread(t.topic)}));
    if (!topics.length) topics.push({topic:0,title:"",thread:thread(0)});
    out.push({chat,kind:"group",title:store.get<{title?:string}>(`visibility:${bot}:group:${chat}`)?.title || seen.get(chat) || String(chat),
      data:groupSettings(store,bot,chat)?.data ?? null,topics,...(inside===undefined && {checked:false as const})});
  }
  for (const [chat,title] of seen) if (chat>0) {
    const mine=chat===owner, known=access.find(p=>p.id===chat);
    const thread=mine ? store.get<{threadId?:string}>("chat:binding:0")?.threadId : bound.find(p=>p.chatId===chat && p.topicId===0)?.threadId;
    out.push({chat,kind:mine ? "owner" : "person",title:known?.name || title,data:null,whose:mine ? "owner" : known ? "access" : "stranger",
      topics:[{topic:0,title:"",thread:thread ?? null}]});
  }
  return out;
}

/** The bot's messages removed through the bridge stay in the archive; Telegram does not tell a bot what people delete. */
function removed(store:Store,bot:number,chat:number) {
  return new Set(store.list<{chat:number;message:number}>(`delete:log:${bot}:`).map(r=>r.value)
    .filter(v=>currentGroup(store,v.chat)===chat).map(v=>v.message));
}
const print=(rows:unknown[][])=>createHash("sha256").update(rows.map(r=>JSON.stringify(r)).join("\n")).digest("hex").slice(0,24);

export function knowledgeDays(c:Context,chat:number) {
  const gone=removed(c.store,c.bot,chat);
  return c.archive.daysOf(c.bot,chat).flatMap(day=>{
    const rows=c.archive.rowsOfDay(c.bot,chat,day).filter(r=>!gone.has(r.message));
    return rows.length ? [{day,count:rows.length,
      sum:print(rows.map(r=>[r.message,r.topic,r.sender,r.sender_name,r.text,r.transcript,r.file_name,r.reply_to]))}] : [];
  });
}

export function knowledgeMessages(c:Context,chat:number,day:string,after:number|undefined,limit:number) {
  const gone=removed(c.store,c.bot,chat), access=new Set(accessList(c.store,c.bot).map(p=>p.id));
  const rows=c.archive.rowsOfDay(c.bot,chat,day).filter(r=>(after===undefined || r.message>after) && !gone.has(r.message));
  const page:typeof rows=[];
  let size=0;
  for (const r of rows) {
    size+=r.text.length+(r.transcript?.length ?? 0)+200;
    if (page.length===limit || (page.length && size>PAGE_CHARS)) break;
    page.push(r);
  }
  return {messages:page.map(r=>({message:r.message,topic:r.topic,date:new Date(r.date*1000).toISOString(),author:r.sender_name,
    role:r.sender===c.bot ? "bot" : r.sender===c.owner ? "owner" : access.has(r.sender) ? "access" : "member",
    replyTo:r.reply_to,text:r.text,transcript:r.transcript,file:r.file_name ?? r.file_kind,edited:!!r.edited})),
    next:page.length<rows.length ? page.at(-1)!.message : null};
}

const isDay=(v:string)=>/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v+"T00:00:00Z")) && new Date(v+"T00:00:00Z").toISOString().startsWith(v);
export async function knowledgeCommand(argv:string[],c:Context):Promise<{exitCode:number;stdout?:string;stderr?:string}> {
  const usage={exitCode:2,stderr:"usage: "+knowledgeUsage}, [what,...rest]=argv, args=new Map<string,string>();
  if (rest.length%2) return usage;
  const allowed:Record<string,string[]>={chats:[],days:["--chat"],messages:["--chat","--day","--after","--limit"]};
  if (!what || !Object.hasOwn(allowed,what)) return usage;
  for (let i=0;i<rest.length;i+=2) { if (!allowed[what].includes(rest[i]) || args.has(rest[i])) return usage; args.set(rest[i],rest[i+1]); }
  const json=(value:unknown)=>({exitCode:0,stdout:JSON.stringify(value)});
  if (what==="chats") return json(await knowledgeChats(c));
  const chat=Number(args.get("--chat")), day=args.get("--day") ?? "", after=args.has("--after") ? Number(args.get("--after")) : undefined, limit=Number(args.get("--limit") ?? 500);
  if (!Number.isSafeInteger(chat) || !chat) return usage;
  // A former number of the group, a mistyped one: an error, not «nothing there».
  if (!c.archive.chatsOf(c.bot).some(r=>r.chat===chat) && !c.store.list<GroupTopicPolicy>(`group:policy:${chat}:`).length) return {exitCode:1,stderr:"unknown_chat"};
  if (what==="days") return json(knowledgeDays(c,chat));
  if (!isDay(day) || (after!==undefined && !Number.isSafeInteger(after)) || !Number.isSafeInteger(limit) || limit<1 || limit>500) return usage;
  return json(knowledgeMessages(c,chat,day,after,limit));
}
