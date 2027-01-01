import {byTranscript,withoutWords,type BranchLine,type TopicArchive} from "./turn-window";
import {entitiesToMarkdown} from "./entities-markdown";
import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
type Database=ReturnType<BbPluginApi["storage"]["database"]>;

// The conversation archive: every message the bot sees in every chat, topic and private chat,
// with the real Telegram IDs. Texts are kept without a time limit; files are kept as Telegram
// file IDs (the bytes live in the inbox under its own retention). The agent reads the archive
// with one tool; what a conversation may read is decided here, by the conversation that calls.

/** Voice transcripts made by the bridge, for the archive. Set once by the bridge. */
export type TailLine={id:number;date:number;own:boolean;name:string;text:string;sender?:number};
export const voiceTranscripts:{observe?:(chat:number,message:number,transcript:string)=>void}={};

export type ArchiveRow={chat:number;topic:number;message:number;date:number;sender:number;senderName:string;/** 0 a person, 1 a bot, 2 a channel or a group in its own name. */ senderKind:0|1|2;
  chatType:string;chatTitle:string;replyTo:number|null;album:string|null;fileId:string|null;fileName:string|null;
  fileKind:string|null;fileSize:number|null;text:string;markdown?:string|null};

const LAT="a b v g d e zh z i y k l m n o p r s t u f h c ch sh shch y e yu ya".split(" ");
const CYR="а б в г д е ж з и й к л м н о п р с т у ф х ц ч ш щ ы э ю я".split(" ");
const toLatin=new Map(CYR.map((c,i)=>[c,LAT[i]]));
toLatin.set("ь","").set("ъ","");

/** Lower case, «ё» as «е», letters and digits only. */
export function normalize(text:string) {
  return text.toLowerCase().replaceAll("ё","е").replace(/[^\p{L}\p{N}]+/gu," ").trim();
}
export function cyrToLat(text:string) {
  return [...text].map(ch=>toLatin.get(ch)??ch).join("");
}
/** Latin to Cyrillic, longest letter groups first. */
export function latToCyr(text:string) {
  const pairs=LAT.map((l,i)=>[l,CYR[i]] as const).filter(([l])=>l).sort((a,b)=>b[0].length-a[0].length);
  let out="";
  for (let i=0;i<text.length;) {
    const hit=pairs.find(([l])=>text.startsWith(l,i));
    if (hit) {out+=hit[1];i+=hit[0].length;} else {out+=text[i];i++;}
  }
  return out;
}
/** What the index stores: the text, its name, and the same in the other alphabet. */
export function searchText(text:string,name:string) {
  const base=normalize(name+" "+text);
  return [base,cyrToLat(base),latToCyr(base)].join(" ");
}
/** A message in words: its text, the transcript of a voice message, or what it is without either. */
const wordsOf=(r:{text:string;transcript:string|null;file_kind:string|null;file_name:string|null})=>
  r.text || (r.transcript ? byTranscript(r.transcript) : withoutWords(r.file_kind,r.file_name));
const trigrams=(word:string)=>{const t:string[]=[];for (let i=0;i+3<=word.length;i++) t.push(word.slice(i,i+3));return t;};

function fileOf(m:any) {
  const photo=Array.isArray(m.photo) ? m.photo.at(-1) : undefined;
  const doc=m.document ?? m.video ?? m.audio ?? m.voice ?? m.video_note ?? m.animation ?? m.sticker;
  const f=photo ?? doc;
  if (!f?.file_id) return undefined;
  const kind=photo ? "photo" : m.document ? "document" : m.video ? "video" : m.audio ? "audio" : m.voice ? "voice" :
    m.video_note ? "video_note" : m.animation ? "animation" : "sticker";
  return {fileId:String(f.file_id),fileName:typeof f.file_name==="string" ? f.file_name.slice(0,255) : null,
    fileKind:kind,fileSize:Number.isSafeInteger(f.file_size) ? f.file_size : null};
}

/** The archive row of a Telegram update, or undefined for anything that is not a message. */
export function archiveRow(update:any):ArchiveRow|undefined {
  const m=update?.message ?? update?.edited_message;
  if (!m || !Number.isSafeInteger(m.chat?.id) || !Number.isSafeInteger(m.message_id) || !Number.isSafeInteger(m.date)) return;
  if (m.migrate_to_chat_id || m.migrate_from_chat_id) return;
  const sender=m.from ?? m.sender_chat;
  const senderName=[sender?.first_name,sender?.last_name].filter(Boolean).join(" ") || sender?.title || sender?.username || "";
  const file=fileOf(m);
  const text=String(m.text ?? m.caption ?? "");
  if (!text && !file) return;
  const markdown=entitiesToMarkdown(text,m.entities ?? m.caption_entities) ?? null;
  // A voice message is archived at once; its transcript is added when the bridge has it.
  const topic=m.is_topic_message === true ? (m.message_thread_id ?? 0) : 0;
  return {chat:m.chat.id,topic,message:m.message_id,date:m.date,
    sender:Number.isSafeInteger(sender?.id) ? sender.id : 0,senderName:String(senderName).slice(0,128),
    senderKind:m.sender_chat || !(m.from?.id>0) ? 2 : m.from.is_bot ? 1 : 0,
    chatType:String(m.chat.type ?? ""),chatTitle:String(m.chat.title ?? senderName ?? "").slice(0,128),
    replyTo:Number.isSafeInteger(m.reply_to_message?.message_id) && m.reply_to_message.message_id!==topic ? m.reply_to_message.message_id : null,
    album:typeof m.media_group_id==="string" ? m.media_group_id : null,
    fileId:file?.fileId??null,fileName:file?.fileName??null,fileKind:file?.fileKind??null,fileSize:file?.fileSize??null,text,markdown};
}

export const archiveQuery=z.object({
  words:z.string().max(500).optional().describe("Words to look for. Case, «ё», typos in long words and Latin/Cyrillic spelling do not matter."),
  author:z.string().max(128).optional().describe("Messages of one person: part of the name or the Telegram ID."),
  from:z.string().max(40).optional().describe("Start, ISO date or date-time, for example 2026-11-22 or 2026-11-22T09:00."),
  to:z.string().max(40).optional().describe("End, ISO date or date-time; a date alone means the whole day."),
  timeZone:z.string().max(64).optional().describe("Time zone of from/to, for example Europe/Moscow. Default: the bridge setting."),
  last:z.number().int().min(1).max(200).optional().describe("Only the last N matching messages."),
  files:z.boolean().optional().describe("Only messages with a file or photo."),
  chat:z.string().max(128).optional().describe("Limit to one chat: part of its title or its chat ID."),
  topic:z.number().int().min(0).optional().describe("Limit to one topic of that chat (0: General or no topics)."),
}).strict();
export type ArchiveQuery=z.infer<typeof archiveQuery>;

function zoneOffset(date:Date,timeZone:string) {
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone,hourCycle:"h23",year:"numeric",month:"2-digit",
    day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"}).formatToParts(date).map(p=>[p.type,p.value]));
  const local=Date.UTC(+parts.year,+parts.month-1,+parts.day,+parts.hour,+parts.minute,+parts.second);
  return local-date.getTime();
}
/** Seconds since epoch for a local date or date-time in a time zone; a date alone ends at the end of the day. */
export function localSeconds(value:string,timeZone:string,end:boolean) {
  const trimmed=value.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const ms=Date.parse(trimmed);
    if (!Number.isFinite(ms)) throw Error("invalid_date");
    return Math.floor(ms/1000);
  }
  const m=/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!m) throw Error("invalid_date");
  const dateOnly=m[4]===undefined;
  const utc=Date.UTC(+m[1],+m[2]-1,+m[3],dateOnly ? (end?23:0) : +m[4],dateOnly ? (end?59:0) : +m[5],dateOnly ? (end?59:0) : +(m[6]??0));
  const guess=new Date(utc);
  return Math.floor((utc-zoneOffset(guess,timeZone))/1000);
}

export const FILE_REMOVED="файл удалён по сроку";

/** A bounded excerpt always points back to the exact message, including its chat. */
export function messageExcerpt(text:string,limit:number,chat:number,message:number) {
  if (text.length<=limit) return text;
  const chars=Array.from(text);
  if (chars.length<=limit) return text;
  return chars.slice(0,limit).join("")+
    `…[обрезано: показано ${limit} из ${chars.length} знаков; полный текст — bb telegram-projects search-history --message ${chat}:${message}]`;
}

/** A single-message lookup returns complete fields. Search lists use labelled excerpts. */
function toResult(r:any,full:boolean,edit?:{at:number;text:string}) {
  const field=(value:string)=>full ? value : messageExcerpt(value,2000,r.chat,r.message);
  return {chat:r.chat,chatTitle:r.chat_title,topic:r.topic,message:r.message,
        date:new Date(r.date*1000).toISOString(),author:r.sender_name,authorId:r.sender,replyTo:r.reply_to??undefined,
        album:r.album??undefined,file:r.file_id ? {kind:r.file_kind,name:r.file_name??undefined,size:r.file_size??undefined} :
          r.file_removed ? {kind:r.file_kind,name:r.file_name??undefined,removed:FILE_REMOVED} : undefined,
        text:field(String(r.text)),
        // С154: edited since the bridge began to keep earlier texts: when last, and what it said just before that.
        ...(edit && {edited:new Date(edit.at*1000).toISOString(),before:field(edit.text)}),
        // The form with links and formatting, only where it differs from the text; the same length limit.
        markdown:r.markdown && r.markdown!==r.text ? field(String(r.markdown)) : undefined,transcript:r.transcript ? field(String(r.transcript)) : undefined,
        link:String(r.chat).startsWith("-100") && r.message>0 ? `https://t.me/c/${String(r.chat).slice(4)}/${r.topic ? r.topic+"/" : ""}${r.message}` : undefined};
}

/** What a search says besides what it found: before this moment (seconds) only exact spelling was looked for. */
export type FindTold={exactBefore?:number};
/** So many messages, the newest first, are checked for words with a typo. */
const SCAN=20_000;

/** A list for the agent within so many characters. The oldest give way: what was changed later is said later. */
export const LIST_CHARS=16_000;
export function withinChars<T>(rows:T[],limit=LIST_CHARS) {
  let used=0, from=rows.length;
  while (from>0) { const n=JSON.stringify(rows[from-1]).length+1; if (used+n>limit && from<rows.length) break; used+=n; from--; }
  return {rows:rows.slice(from),hidden:from};
}

export function openArchive(db:Database, mayRecord:(bot:number,chat:number)=>boolean=()=>true) {
  db.exec(`CREATE TABLE IF NOT EXISTS archive(
      bot INTEGER NOT NULL, chat INTEGER NOT NULL, topic INTEGER NOT NULL, message INTEGER NOT NULL, date INTEGER NOT NULL,
      sender INTEGER NOT NULL, sender_name TEXT NOT NULL, chat_type TEXT NOT NULL, chat_title TEXT NOT NULL,
      reply_to INTEGER, album TEXT, file_id TEXT, file_name TEXT, file_kind TEXT, file_size INTEGER,
      text TEXT NOT NULL, search TEXT NOT NULL, PRIMARY KEY(bot,chat,message));
    CREATE INDEX IF NOT EXISTS archive_by_date ON archive(bot,chat,topic,date);
    CREATE INDEX IF NOT EXISTS archive_by_sender ON archive(bot,sender,date);
    CREATE INDEX IF NOT EXISTS archive_by_day ON archive(bot,chat,date);
    CREATE INDEX IF NOT EXISTS archive_by_reply ON archive(bot,chat,reply_to) WHERE reply_to IS NOT NULL;`);
  const columns=(db.prepare("PRAGMA table_info(archive)").all() as {name:string}[]).map(c=>c.name);
  if (!columns.includes("transcript")) db.exec("ALTER TABLE archive ADD COLUMN transcript TEXT");
  if (!columns.includes("file_removed")) db.exec("ALTER TABLE archive ADD COLUMN file_removed INTEGER");
  if (!columns.includes("markdown")) db.exec("ALTER TABLE archive ADD COLUMN markdown TEXT");
  // Who wrote it: 0 a person, 1 a bot, 2 a channel or a group in its own name. Empty: written by an older version, not known.
  if (!columns.includes("sender_kind")) db.exec("ALTER TABLE archive ADD COLUMN sender_kind INTEGER");
  let fts=true;
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(search, content='archive', content_rowid='rowid', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS archive_ai AFTER INSERT ON archive BEGIN INSERT INTO archive_fts(rowid,search) VALUES(NEW.rowid,NEW.search); END;
      CREATE TRIGGER IF NOT EXISTS archive_ad AFTER DELETE ON archive BEGIN INSERT INTO archive_fts(archive_fts,rowid,search) VALUES('delete',OLD.rowid,OLD.search); END;
      CREATE TRIGGER IF NOT EXISTS archive_au AFTER UPDATE ON archive BEGIN INSERT INTO archive_fts(archive_fts,rowid,search) VALUES('delete',OLD.rowid,OLD.search); INSERT INTO archive_fts(rowid,search) VALUES(NEW.rowid,NEW.search); END;`);
  } catch { fts=false; }
  const upsert=db.prepare(`INSERT INTO archive(bot,chat,topic,message,date,sender,sender_name,chat_type,chat_title,reply_to,album,file_id,file_name,file_kind,file_size,text,search,markdown,sender_kind)
    VALUES(@bot,@chat,@topic,@message,@date,@sender,@senderName,@chatType,@chatTitle,@replyTo,@album,@fileId,@fileName,@fileKind,@fileSize,@text,@search,@markdown,@senderKind)
    ON CONFLICT(bot,chat,message) DO UPDATE SET text=excluded.text,search=excluded.search,markdown=excluded.markdown,sender_kind=excluded.sender_kind,file_id=COALESCE(excluded.file_id,archive.file_id),
      file_name=COALESCE(excluded.file_name,archive.file_name),file_kind=COALESCE(excluded.file_kind,archive.file_kind)`);
  const moveChat=db.prepare("UPDATE OR IGNORE archive SET chat=? WHERE bot=? AND chat=?");
  // С119: people's reactions to the bot's own messages, kept next to the message (one row per person: their current
  // reactions; an empty list — taken off). They go with the message: removed when the message leaves the archive.
  db.exec(`CREATE TABLE IF NOT EXISTS reactions(
      bot INTEGER NOT NULL, chat INTEGER NOT NULL, message INTEGER NOT NULL, user INTEGER NOT NULL, user_name TEXT NOT NULL,
      reactions TEXT NOT NULL, date INTEGER NOT NULL, PRIMARY KEY(bot,chat,message,user));
    CREATE INDEX IF NOT EXISTS reactions_by_date ON reactions(bot,chat,date);
    CREATE TRIGGER IF NOT EXISTS archive_reactions_ad AFTER DELETE ON archive BEGIN
      DELETE FROM reactions WHERE bot=OLD.bot AND chat=OLD.chat AND message=OLD.message; END;`);
  // С154: what a message said before each edit, from 0.9.114 on; goes with the message.
  db.exec(`CREATE TABLE IF NOT EXISTS archive_edits(
      bot INTEGER NOT NULL, chat INTEGER NOT NULL, message INTEGER NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS archive_edits_by_message ON archive_edits(bot,chat,message);
    CREATE TRIGGER IF NOT EXISTS archive_edits_au AFTER UPDATE OF text ON archive WHEN OLD.text<>NEW.text BEGIN
      INSERT INTO archive_edits VALUES(OLD.bot,OLD.chat,OLD.message,CAST(strftime('%s','now') AS INTEGER),OLD.text); END;
    CREATE TRIGGER IF NOT EXISTS archive_edits_ad AFTER DELETE ON archive BEGIN
      DELETE FROM archive_edits WHERE bot=OLD.bot AND chat=OLD.chat AND message=OLD.message; END;`);
  const editOf=db.prepare("SELECT at,text FROM archive_edits WHERE bot=? AND chat=? AND message=? ORDER BY rowid DESC LIMIT 1");
  const lastEdit=(r:any)=>editOf.get(r.bot,r.chat,r.message) as {at:number;text:string}|undefined;
  const moveEdits=db.prepare(`UPDATE archive_edits SET chat=? WHERE bot=? AND chat=? AND NOT EXISTS(
    SELECT 1 FROM archive a WHERE a.bot=archive_edits.bot AND a.chat=archive_edits.chat AND a.message=archive_edits.message)`);
  const setReaction=db.prepare(`INSERT INTO reactions(bot,chat,message,user,user_name,reactions,date) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(bot,chat,message,user) DO UPDATE SET reactions=excluded.reactions,date=excluded.date,user_name=excluded.user_name
    WHERE excluded.date>=reactions.date`);
  const moveReactions=db.prepare("UPDATE OR IGNORE reactions SET chat=? WHERE bot=? AND chat=?");
  return {
    record(bot:number,update:any) {
      const row=archiveRow(update);
      if (!row || !mayRecord(bot,row.chat)) return;
      upsert.run({bot,markdown:null,...row,search:searchText(row.text+" "+(row.fileName??""),row.senderName)});
      return row;
    },
    /** A message its author deleted: gone from the search too. */
    erase(bot:number,chat:number,message:number) { db.prepare("DELETE FROM archive WHERE bot=? AND chat=? AND message=?").run(bot,chat,message); },
    /** The bridge's transcript of a voice message: kept with the message and searchable. */
    transcript(bot:number,chat:number,message:number,transcript:string) {
      if (!mayRecord(bot,chat)) return false;
      const row=db.prepare("SELECT text,file_name,sender_name FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as
        {text:string;file_name:string|null;sender_name:string}|undefined;
      if (!row) return false;
      db.prepare("UPDATE archive SET transcript=?, search=? WHERE bot=? AND chat=? AND message=?")
        .run(transcript,searchText(row.text+" "+transcript+" "+(row.file_name??""),row.sender_name),bot,chat,message);
      return true;
    },
    /**
     * One topic of a chat for the lines of a turn (turn-window.ts). The caller has checked that the conversation may read
     * this chat. Imported history (negative numbers) is searched, not counted: it lies before the bot.
     */
    topic(bot:number,chat:number,topic:number):TopicArchive {
      const marks=(ids:number[])=>ids.map(()=>"?").join(",");
      return {
        covers:id=>!!db.prepare("SELECT 1 FROM archive WHERE bot=? AND chat=? AND message>0 AND message<=? LIMIT 1").get(bot,chat,id),
        place:{chat,topic},
        missed:(after,before,except)=>{
          const r=db.prepare(`SELECT count(*) n,min(message) id FROM archive WHERE bot=? AND chat=? AND topic=? AND message>? AND message<? AND sender<>?
            AND message>0 AND message NOT IN (${marks(except)})`).get(bot,chat,topic,after,before,bot,...except) as {n:number;id:number|null};
          return {count:r.n,...(r.id!==null && {first:{id:r.id,date:(db.prepare("SELECT date FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,r.id) as {date:number}).date}})};
        },
        lines:(after,before,except,limit,bots)=>(db.prepare(`SELECT message,sender,sender_name,date,reply_to,text,transcript,file_name,file_kind FROM archive
            WHERE bot=? AND chat=? AND topic=? AND message>? AND message<? AND sender<>? AND message>0 AND message NOT IN (${marks(except)})
            AND (sender_kind=0 OR sender_kind=1 AND sender IN (${marks(bots)})) ORDER BY message DESC LIMIT ?`)
          .all(bot,chat,topic,after,before,bot,...except,...bots,limit) as any[]).reverse()
          .map(r=>({id:r.message,sender:r.sender,name:String(r.sender_name).slice(0,80),date:r.date,...(r.reply_to && {replyTo:r.reply_to}),text:wordsOf(r).slice(0,600)})),
        missing:ids=>{
          if (!ids.length) return [];
          const have=new Set((db.prepare(`SELECT message FROM archive WHERE bot=? AND chat=? AND message IN (${marks(ids)})`).all(bot,chat,...ids) as {message:number}[]).map(r=>r.message));
          return ids.filter(id=>!have.has(id));
        },
        transcripts:ids=>new Map((db.prepare(`SELECT message,transcript FROM archive WHERE bot=? AND chat=? AND topic=? AND transcript IS NOT NULL AND message IN (${marks(ids)})`)
          .all(bot,chat,topic,...ids) as {message:number;transcript:string}[]).map(r=>[r.message,r.transcript])),
        branch:(message,limit)=>{
          const lines:BranchLine[]=[], next=db.prepare("SELECT * FROM archive WHERE bot=? AND chat=? AND topic=? AND message=?");
          for (let id:number|null=message;id!==null && lines.length<limit && !lines.some(l=>l.id===id);) {
            const r=next.get(bot,chat,topic,id) as any;
            if (!r) break;
            lines.push({id:r.message,sender:r.sender,name:String(r.sender_name).slice(0,80),date:r.date,...(r.reply_to && {replyTo:r.reply_to}),
              text:wordsOf(r),own:r.sender===bot});
            id=r.reply_to ?? null;
          }
          return lines;
        },
      };
    },
    /** A basic group that became a supergroup keeps its archive under the new chat ID. */
    moveChat(bot:number,from:number,to:number) { moveChat.run(to,bot,from); moveReactions.run(to,bot,from); moveEdits.run(to,bot,from); },
    /**
     * С119: a person changed their reaction to a message (Telegram message_reaction). Kept only for the bot's own
     * messages the archive holds; anonymous reactions (no person) are not kept. Returns whether it was kept.
     */
    reaction(bot:number,update:any) {
      const r=update?.message_reaction;
      const user=r?.user;
      if (!r || !user || user.is_bot || !Number.isSafeInteger(r.chat?.id) || !Number.isSafeInteger(r.message_id) || !mayRecord(bot,r.chat.id)) return false;
      const own=db.prepare("SELECT 1 FROM archive WHERE bot=? AND chat=? AND message=? AND sender=?").get(bot,r.chat.id,r.message_id,bot);
      if (!own) return false;
      const kinds=(Array.isArray(r.new_reaction) ? r.new_reaction : []).map((x:any)=>
        x?.type==="emoji" ? String(x.emoji) : x?.type==="custom_emoji" ? "custom:"+String(x.custom_emoji_id) : x?.type==="paid" ? "paid" : "").filter(Boolean);
      const name=[user.first_name,user.last_name].filter(Boolean).join(" ").slice(0,128) || String(user.id);
      setReaction.run(bot,r.chat.id,r.message_id,user.id,name,JSON.stringify(kinds),Number(r.date) || Math.floor(Date.now()/1000));
      return true;
    },
    /** С183: the reaction a person has on one message now; taken off — none. */
    reactionOf(bot:number,chat:number,message:number,user:number):{emoji:string[];at:number}|undefined {
      const r=db.prepare("SELECT reactions,date FROM reactions WHERE bot=? AND chat=? AND message=? AND user=?").get(bot,chat,message,user) as {reactions:string;date:number}|undefined;
      const emoji=r ? JSON.parse(r.reactions) as string[] : [];
      return emoji.length ? {emoji,at:r!.date*1000} : undefined;
    },
    /** С119: reactions to the bot's messages in a chat (and topic) changed since a moment (Telegram seconds). */
    reactions(bot:number,chat:number,since:number,topic?:number) {
      const rows=db.prepare(`SELECT r.message,r.user,r.user_name,r.reactions,r.date,a.topic,a.text FROM reactions r
        JOIN archive a ON a.bot=r.bot AND a.chat=r.chat AND a.message=r.message
        WHERE r.bot=? AND r.chat=? AND r.date>=? ${topic===undefined ? "" : "AND a.topic=?"} ORDER BY r.date`)
        .all(...[bot,chat,since,...(topic===undefined ? [] : [topic])]) as any[];
      return rows.map(r=>({message:r.message,topic:r.topic,text:String(r.text).replace(/\s+/g," ").slice(0,200),
        personId:r.user,person:r.user_name,reactions:JSON.parse(r.reactions) as string[],removed:JSON.parse(r.reactions).length===0,
        at:new Date(r.date*1000).toISOString()}));
    },
    find(bot:number,chats:(chat:number)=>boolean,q:ArchiveQuery,defaultZone:string,told?:FindTold,before?:number) {
      const where=["a.bot=?"]; const args:unknown[]=[bot];
      const zone=q.timeZone||defaultZone||"UTC";
      if (q.from) {where.push("a.date>=?");args.push(localSeconds(q.from,zone,false));}
      if (q.to) {where.push("a.date<=?");args.push(localSeconds(q.to,zone,true));}
      // Older than this message of the same chat: two of one second are not told apart by the date.
      if (before!==undefined) {where.push("(a.date,a.message)<(SELECT b.date,b.message FROM archive b WHERE b.bot=a.bot AND b.chat=a.chat AND b.message=?)");args.push(before);}
      if (q.files) where.push("(a.file_id IS NOT NULL OR a.file_removed=1)");
      if (q.topic!==undefined) {where.push("a.topic=?");args.push(q.topic);}
      if (q.author) {
        if (/^\d+$/.test(q.author.trim())) {where.push("a.sender=?");args.push(Number(q.author.trim()));}
        // SQLite lower() is ASCII only: names are compared after normalization below.
      }
      const requested=q.chat?.trim() ?? "";
      if (/^-?\d+$/.test(requested)) {
        const chat=Number(requested);
        if (!chats(chat)) return [];
        where.push("a.chat=?");args.push(chat);
      } else {
        // Apply access and explicit title selection in SQL before ORDER BY/LIMIT. Otherwise a
        // busy closed chat can hide every real match in a slower place. Pass IDs as JSON rather
        // than generating a bind parameter for each chat (SQLite has a variable limit).
        const title=normalize(requested);
        if (title) {
          const places=db.prepare("SELECT DISTINCT chat,chat_title FROM archive WHERE bot=?").all(bot) as {chat:number;chat_title:string}[];
          const allowed=places.filter(p=>chats(p.chat) && normalize(p.chat_title).includes(title));
          if (!allowed.length) return [];
          where.push("(a.chat,a.chat_title) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))");
          args.push(JSON.stringify(allowed.map(p=>[p.chat,p.chat_title])));
        } else {
          const places=db.prepare("SELECT DISTINCT chat FROM archive WHERE bot=?").all(bot) as {chat:number}[];
          const allowed=places.map(p=>p.chat).filter(chats);
          if (!allowed.length) return [];
          where.push("a.chat IN (SELECT value FROM json_each(?))");args.push(JSON.stringify(allowed));
        }
      }
      if (q.author && !/^\d+$/.test(q.author.trim())) {
        const name=normalize(q.author);
        const names=(db.prepare("SELECT DISTINCT sender_name n FROM archive WHERE bot=?").all(bot) as {n:string}[]).map(r=>r.n).filter(n=>normalize(n).includes(name));
        if (!names.length) return [];
        where.push("a.sender_name IN (SELECT value FROM json_each(?))");args.push(JSON.stringify(names));
      }
      const words=normalize(q.words??"").split(" ").filter(Boolean), limit=q.last ?? 30;
      const spellings=(w:string)=>[...new Set([w,cyrToLat(w),latToCyr(w)])];
      const long=words.filter(w=>w.length>=3), newest=" ORDER BY a.date DESC, a.message DESC LIMIT ?";
      const shown=(rows:any[])=>rows.slice(0,limit).reverse().map(r=>toResult(r,false,lastEdit(r)));
      // Every word as it is written: complete however big the archive is.
      if (!long.length || !fts)
        return shown(db.prepare(`SELECT a.* FROM archive a WHERE ${[...where,...words.map(()=>"a.search LIKE ?")].join(" AND ")}${newest}`)
          .all(...args,...words.map(w=>"%"+w+"%"),limit) as any[]);
      const quoted=(g:string)=>'"'+g.replaceAll('"','""')+'"';
      const select=(match:string,more:string[],values:unknown[],columns:string,n:number)=>db.prepare(
        `SELECT ${columns} FROM archive_fts f JOIN archive a ON a.rowid=f.rowid WHERE archive_fts MATCH ? AND ${[...where,...more].join(" AND ")}${newest}`)
        .all(match,...args,...values,n) as any[];
      // Each word must match with most of its trigrams in one of the spellings: tolerant to a typo or two. The index only
      // tells where some trigram of every word stands, so the newest of those are checked one by one, up to a bound.
      const checks=words.map(w=>w.length<3 ? undefined : spellings(w).map(trigrams).filter(t=>t.length));
      const matches=(search:string)=>words.every((w,i)=>checks[i] ? checks[i]!.some(t=>t.filter(g=>search.includes(g)).length>=Math.ceil(t.length*0.6)) : search.includes(w));
      const candidates=select(long.map(w=>"("+[...new Set(spellings(w).flatMap(trigrams))].map(quoted).join(" OR ")+")").join(" AND "),[],[],"a.rowid AS row,a.search,a.date",SCAN+1);
      const found:number[]=[];
      for (const r of candidates.slice(0,SCAN)) { if (matches(r.search)) found.push(r.row); if (found.length===limit) break; }
      if (candidates.length>SCAN && found.length<limit) {
        // The rest is older: there the words are looked for exactly as written, and the asker is told.
        const oldest=candidates[SCAN-1].date as number;
        const exact=select(long.map(w=>"("+spellings(w).filter(v=>v.length>=3).map(quoted).join(" OR ")+")").join(" AND "),
          ["a.date<=?",...words.filter(w=>w.length<3).map(()=>"a.search LIKE ?")],[oldest,...words.filter(w=>w.length<3).map(w=>"%"+w+"%")],"a.rowid AS row",limit);
        for (const r of exact) if (found.length<limit && !found.includes(r.row)) found.push(r.row);
        if (told) told.exactBefore=oldest;
      }
      return shown(db.prepare("SELECT a.* FROM archive a WHERE a.rowid IN (SELECT value FROM json_each(?)) ORDER BY a.date DESC, a.message DESC").all(JSON.stringify(found)) as any[]);
    },
    /**
     * The answers to a message and the answers to those, in its chat and topic, by time. Undefined: the message is not kept here.
     * `total` counts all of them; more than `limit` — the newest are given: what was changed later is said later.
     */
    replies(bot:number,chat:number,message:number,limit:number) {
      const at=db.prepare("SELECT * FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as any;
      if (!at) return undefined;
      // CROSS JOIN keeps the found ones first, so each step looks answers up by the index instead of walking the chat.
      const tree=`WITH RECURSIVE t(message) AS (SELECT message FROM archive WHERE bot=? AND chat=? AND reply_to=? UNION
        SELECT a.message FROM t CROSS JOIN archive a ON a.reply_to=t.message WHERE a.bot=? AND a.chat=?)`, given=[bot,chat,message,bot,chat];
      const total=Number((db.prepare(tree+" SELECT count(*) n FROM t WHERE message<>?").get(...given,message) as {n:number}).n);
      const rows=db.prepare(tree+" SELECT a.* FROM t CROSS JOIN archive a ON a.message=t.message WHERE a.bot=? AND a.chat=? AND a.message<>? ORDER BY a.date DESC, a.message DESC LIMIT ?")
        .all(...given,bot,chat,message,limit) as any[];
      return {message:toResult(at,false,lastEdit(at)),replies:rows.reverse().map(r=>toResult(r,false,lastEdit(r))),total};
    },
    /** Mycelium step 1: the chats of this bot with messages in the period of a query — for the coverage of a search
     * (where it looked and where it could not). Numbers and titles only, never text. */
    chatsIn(bot:number,q:Pick<ArchiveQuery,"from"|"to"|"timeZone">,defaultZone:string) {
      const where=["bot=?"]; const args:unknown[]=[bot];
      const zone=q.timeZone||defaultZone||"UTC";
      if (q.from) {where.push("date>=?");args.push(localSeconds(q.from,zone,false));}
      if (q.to) {where.push("date<=?");args.push(localSeconds(q.to,zone,true));}
      return db.prepare(`SELECT chat, MAX(chat_type) AS type, MAX(chat_title) AS title FROM archive WHERE ${where.join(" AND ")} GROUP BY chat`)
        .all(...args) as {chat:number;type:string;title:string}[];
    },
    /** С81: one message by its number, as a search result; the agent reads the text of a message it was answered to. */
    message(bot:number,chat:number,message:number) {
      const r=db.prepare("SELECT * FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as any;
      return r ? toResult(r,true,lastEdit(r)) : undefined;
    },
    /** The messages around one, in its chat and topic, in order and in full. Undefined: the message is not kept here. */
    around(bot:number,chat:number,message:number,near:number) {
      const at=db.prepare("SELECT * FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as any;
      if (!at) return undefined;
      const side=(sign:"<"|">",order:"DESC"|"ASC")=>db.prepare(`SELECT * FROM archive WHERE bot=? AND chat=? AND topic=? AND message${sign}? ORDER BY message ${order} LIMIT ?`)
        .all(bot,chat,at.topic,message,near) as any[];
      return [...side("<","DESC").reverse(),at,...side(">","ASC")].map(r=>toResult(r,true,lastEdit(r)));
    },
    recentTopicText(bot:number,chat:number,topic:number,before:number,limit=3) {
      const n=Math.max(1,Math.min(20,Math.floor(limit)));
      const rows=db.prepare("SELECT text FROM archive WHERE bot=? AND chat=? AND topic=? AND message<? ORDER BY message DESC LIMIT ?")
        .all(bot,chat,topic,before,n) as {text:string}[];
      return rows.reverse().map(row=>row.text);
    },
    /** The latest messages here before this one, the bot's own among them, oldest first. */
    tail(bot:number,chat:number,topic:number,before:number,limit:number):TailLine[] {
      return (db.prepare("SELECT message,date,sender,sender_name,COALESCE(NULLIF(transcript,''),text) AS text FROM archive WHERE bot=? AND chat=? AND topic=? AND message<? ORDER BY message DESC LIMIT ?")
        .all(bot,chat,topic,before,limit) as {message:number;date:number;sender:number;sender_name:string;text:string}[])
        .reverse().map(r=>({id:r.message,date:r.date,own:r.sender===bot,name:r.sender_name,text:r.text,sender:r.sender}));
    },
    /** 0.9.83: true if any of the given sender IDs (this bot or colleague agent bots) wrote in this topic after message N. */
    anySenderWroteAfter(bot:number,chat:number,topic:number,message:number,senders:number[]) {
      const ids=[...new Set(senders.filter(id=>Number.isSafeInteger(id) && id>0))];
      if (!ids.length) return false;
      const placeholders=ids.map(()=>"?").join(",");
      return !!db.prepare(`SELECT 1 FROM archive WHERE bot=? AND chat=? AND topic=? AND message>? AND sender IN (${placeholders}) LIMIT 1`)
        .get(bot,chat,topic,message,...ids);
    },
    /** С103: when the bot itself last wrote in this chat (and topic, when given), in Telegram seconds. */
    lastSent(bot:number,chat:number,topic?:number) {
      const row=(topic===undefined
        ? db.prepare("SELECT max(date) AS d FROM archive WHERE bot=? AND chat=? AND sender=?").get(bot,chat,bot)
        : db.prepare("SELECT max(date) AS d FROM archive WHERE bot=? AND chat=? AND topic=? AND sender=?").get(bot,chat,topic,bot)) as {d:number|null}|undefined;
      return row?.d ?? undefined;
    },
    /** When anyone last wrote in this chat, in Telegram seconds. */
    lastIn(bot:number,chat:number) {
      return (db.prepare("SELECT max(date) AS d FROM archive WHERE bot=? AND chat=?").get(bot,chat) as {d:number|null}|undefined)?.d ?? undefined;
    },
    latest(bot:number,chat:number) {
      return (db.prepare("SELECT max(message) AS m FROM archive WHERE bot=? AND chat=?").get(bot,chat) as {m:number|null}|undefined)?.m ?? undefined;
    },
    /** The messages of a chat that are known here, from this number on. */
    numbersFrom(bot:number,chat:number,from:number) {
      return (db.prepare("SELECT message FROM archive WHERE bot=? AND chat=? AND message>=? ORDER BY message LIMIT 500").all(bot,chat,from) as {message:number}[]).map(r=>r.message);
    },
    /** С105: the bot itself wrote in this chat and topic after message N (a final, send, reply or a subthread's message). */
    wroteAfter(bot:number,chat:number,topic:number,message:number) {
      return (db.prepare("SELECT message,reply_to FROM archive WHERE bot=? AND chat=? AND topic=? AND sender=? AND message>? ORDER BY message LIMIT 50")
        .all(bot,chat,topic,bot,message) as {message:number;reply_to:number|null}[]).map(r=>({message:r.message,replyTo:r.reply_to ?? undefined}));
    },
    /** Who sent a message, for С80 (own or someone else's). */
    sender(bot:number,chat:number,message:number) {
      return (db.prepare("SELECT sender FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as {sender:number}|undefined)?.sender;
    },
    /** С181: where a message stands, whose it is and when it came, in Telegram seconds. */
    placed(bot:number,chat:number,message:number) {
      return db.prepare("SELECT topic,sender,date FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as {topic:number|null;sender:number;date:number}|undefined;
    },
    /** С183: what was written in a topic after message N by one person, or by anybody in reply to these messages; the earliest first. */
    writtenAfter(bot:number,chat:number,topic:number,after:number,by:{sender:number}|{repliesTo:number[]},limit:number) {
      const [cond,args]="sender" in by ? ["sender=?",[by.sender]] : [`sender<>? AND reply_to IN (${by.repliesTo.map(()=>"?").join(",")})`,[bot,...by.repliesTo]];
      const where=`FROM archive WHERE bot=? AND chat=? AND topic=? AND message>? AND ${cond}`, given=[bot,chat,topic,after,...args as number[]];
      return {count:Number((db.prepare("SELECT count(*) n "+where).get(...given) as {n:number}).n),
        messages:(db.prepare("SELECT message "+where+" ORDER BY message LIMIT ?").all(...given,limit) as {message:number}[]).map(r=>r.message)};
    },
    /** С181: the first thing somebody wrote to this bot in a topic after its message N: a reply to it or its @name. */
    answerFrom(bot:number,chat:number,topic:number,message:number,sender:number,me?:string) {
      const rows=db.prepare(`SELECT a.message,a.date,a.text,o.sender AS replied FROM archive a LEFT JOIN archive o ON o.bot=a.bot AND o.chat=a.chat AND o.message=a.reply_to
        WHERE a.bot=? AND a.chat=? AND a.topic=? AND a.sender=? AND a.message>? ORDER BY a.message LIMIT 200`).all(bot,chat,topic,sender,message) as {message:number;date:number;text:string;replied:number|null}[];
      const name=me && new RegExp(`@${me.replace(/^@/,"")}(?![a-z0-9_])`,"i");
      const one=rows.find(r=>!r.text.startsWith("⏸") && (r.replied===bot || !!name && name.test(r.text)));
      return one && {message:one.message,at:one.date*1000};
    },
    file(bot:number,chat:number,message:number) {
      return db.prepare("SELECT file_id,file_name,file_kind,file_size,file_removed FROM archive WHERE bot=? AND chat=? AND message=?").get(bot,chat,message) as
        {file_id:string|null;file_name:string|null;file_kind:string|null;file_size:number|null;file_removed:number|null}|undefined;
    },
    /** The files of a message, or of its whole album, in order. */
    album(bot:number,chat:number,message:number) {
      return db.prepare("SELECT message,file_id,file_name,file_kind,file_size,file_removed FROM archive a WHERE bot=? AND chat=? AND "+
        "(message=? OR album=(SELECT album FROM archive WHERE bot=a.bot AND chat=a.chat AND message=?)) ORDER BY message LIMIT 10").all(bot,chat,message,message) as
        {message:number;file_id:string|null;file_name:string|null;file_kind:string|null;file_size:number|null;file_removed:number|null}[];
    },
    /**
     * Retention (В2): texts stay forever; files older than the term are no longer kept. The message keeps
     * its text and file name with a "removed by term" mark. Returns the messages whose files went.
     */
    expireFiles(before:number) {
      const gone=db.prepare("SELECT bot,chat,message FROM archive WHERE file_id IS NOT NULL AND date<?").all(before) as
        {bot:number;chat:number;message:number}[];
      if (gone.length) db.prepare("UPDATE archive SET file_id=NULL,file_removed=1 WHERE file_id IS NOT NULL AND date<?").run(before);
      return gone;
    },
    /**
     * The history the bridge kept before the archive existed (group:history). Imported once on update and safe
     * to repeat: a message already in the archive (same chat, time, author and text) is not added again. Imported
     * messages get negative numbers: before a group became a supergroup Telegram numbered them separately, so
     * they must not collide with the group's current messages.
     */
    importHistory(bot:number,items:{chat:number;topic:number;id:number;sender:number;name:string;date:number;replyTo?:number;text:string;title?:string}[]) {
      const exists=db.prepare("SELECT 1 FROM archive WHERE bot=? AND chat=? AND date=? AND sender=? AND (text=? OR message=?)");
      const insert=db.prepare(`INSERT OR IGNORE INTO archive(bot,chat,topic,message,date,sender,sender_name,chat_type,chat_title,reply_to,album,file_id,file_name,file_kind,file_size,text,search)
        VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,?,?)`);
      let added=0;
      db.transaction(()=>{
        for (const h of items) {
          if (!h.text || !Number.isSafeInteger(h.id) || !Number.isSafeInteger(h.date) || !mayRecord(bot,h.chat)) continue;
          if (exists.get(bot,h.chat,h.date,h.sender,h.text,-h.id)) continue;
          const type=String(h.chat).startsWith("-100") ? "supergroup" : h.chat<0 ? "group" : "private";
          added+=insert.run(bot,h.chat,h.topic,-h.id,h.date,h.sender,h.name.slice(0,128),type,(h.title ?? h.name).slice(0,128),
            h.replyTo ? -h.replyTo : null,h.text,searchText(h.text,h.name)).changes;
        }
      })();
      return added;
    },
    /** С154: every chat the archive holds (Telegram only), with its latest title. */
    chatsOf(bot:number):{chat:number;title:string}[] {
      return db.prepare("SELECT chat,chat_title AS title,MAX(date) AS last FROM archive WHERE bot=? AND chat_type IN ('private','group','supergroup') GROUP BY chat ORDER BY chat")
        .all(bot).map(r=>({chat:(r as {chat:number}).chat,title:(r as {title:string}).title}));
    },
    /** Days (UTC) with messages, the first one first. */
    daysOf(bot:number,chat:number) {
      return (db.prepare("SELECT DISTINCT date(date,'unixepoch') AS day FROM archive WHERE bot=? AND chat=? ORDER BY day").all(bot,chat) as {day:string}[]).map(r=>r.day);
    },
    /** All messages of one day (UTC) by number. */
    rowsOfDay(bot:number,chat:number,day:string) {
      const from=Date.parse(day+"T00:00:00Z")/1000;
      return db.prepare(`SELECT message,topic,date,sender,sender_name,reply_to,text,transcript,file_name,file_kind,
          EXISTS(SELECT 1 FROM archive_edits e WHERE e.bot=archive.bot AND e.chat=archive.chat AND e.message=archive.message) AS edited
        FROM archive WHERE bot=? AND chat=? AND date>=? AND date<? ORDER BY message`).all(bot,chat,from,from+86400) as {message:number;topic:number;date:number;
          sender:number;sender_name:string;reply_to:number|null;text:string;transcript:string|null;file_name:string|null;file_kind:string|null;edited:number}[];
    },
    /** Groups where a person has written: their memberships as the archive knows them. */
    groupsOf(bot:number,person:number) {
      return (db.prepare("SELECT DISTINCT chat FROM archive WHERE bot=? AND sender=? AND chat<0").all(bot,person) as {chat:number}[]).map(r=>r.chat);
    },
    /** Who wrote in this chat, the latest first, by the name of their last message. */
    writersOf(bot:number,chat:number):{id:number;name:string}[] {
      return db.prepare("SELECT sender AS id,sender_name AS name,MAX(date) AS last FROM archive WHERE bot=? AND chat=? AND sender>0 GROUP BY sender ORDER BY last DESC")
        .all(bot,chat).map(r=>({id:(r as {id:number}).id,name:(r as {name:string}).name}));
    },
  };
}
export type Archive=ReturnType<typeof openArchive>;
