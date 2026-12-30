import type {Store,Telegram} from "./model";
import type {decideChoice} from "./turn-feedback";

type Choose=ReturnType<typeof decideChoice>;
/**
 * Whose icon a topic wears, as far as this bridge knows. Telegram has no method that tells a topic's icon, and of a changed
 * one it tells only when the name was changed with it (seen on the real Telegram, 30.12.2026). So what the bridge put
 * itself (`at`) is sure for a while only; that a person put theirs is sure for good.
 */
export type TopicIcon={by:"person"|"bot"|"none";emoji?:string;at?:number};
const SURE_MS=10*60_000;

export const topicIconKey=(bot:number,chat:number,topic:number)=>`group:topic-icon:${bot}:${chat}:${topic}`;
const read=(store:Store,bot:number,chat:number,topic:number)=>store.get<TopicIcon>(topicIconKey(bot,chat,topic));

/** A new topic made by the bot (no update tells of it): it has no icon, or the one it was created with. */
export function rememberTopicIcon(store:Store,bot:number,chat:number,topic:number,emoji?:string) {
  store.put(topicIconKey(bot,chat,topic),{...(emoji ? {by:"bot" as const,emoji} : {by:"none" as const}),at:Date.now()} satisfies TopicIcon);
}

/** People's icons, from the service messages of a topic: created with one, set, changed or taken off. */
export function learnTopicIcon(store:Store,bot:number,update:any) {
  const m=update?.message,chat=m?.chat?.id,topic=m?.message_thread_id;
  if (!Number.isSafeInteger(chat) || !Number.isSafeInteger(topic) || topic<2) return;
  const put=(icon:unknown)=>store.put(topicIconKey(bot,chat,topic),{by:icon ? "person" : "none",at:Date.now()} satisfies TopicIcon);
  if (m.from?.id!==bot) {
    if (m.forum_topic_created) return put(m.forum_topic_created.icon_custom_emoji_id);
    if (m.forum_topic_edited) {
      // Only a new name: the icon stays whose it was.
      if (typeof m.forum_topic_edited.icon_custom_emoji_id==="string") put(m.forum_topic_edited.icon_custom_emoji_id);
      return;
    }
  }
  // The creation message under a topic's messages shows only the icon it was created with; later changes are not in it.
  const head=m.reply_to_message;
  if (head?.message_id===topic && head.from?.id!==bot && head.forum_topic_created?.icon_custom_emoji_id && !read(store,bot,chat,topic)) put(true);
}

const plain=(emoji:string)=>emoji.replace(/\uFE0F/g,"").trim();

/** Telegram's standard topic icons: emoji → its id. */
async function iconSet(tg:Telegram) {
  const stickers=await tg("getForumTopicIconStickers",{}) as {emoji?:string;custom_emoji_id?:string}[];
  const ids=new Map<string,string>();
  for (const s of Array.isArray(stickers) ? stickers : [])
    if (s.custom_emoji_id && s.emoji && !ids.has(s.emoji) && ids.size<255) ids.set(s.emoji,s.custom_emoji_id);
  return ids;
}

/** An icon named by its emoji; one outside Telegram's set is refused with the list, before anything is changed. */
export async function namedTopicIcon(tg:Telegram,emoji:string) {
  const ids=await iconSet(tg);
  const hit=[...ids].find(([e])=>plain(e)===plain(emoji));
  if (!hit) throw Error(`topic_icon_not_in_the_set: такого значка для тем в Telegram нет. Можно: ${[...ids.keys()].join(" ")}`);
  return {emoji:hit[0],id:hit[1]};
}

/** The icon that fits the name; undefined — the service gave no answer. The emoji is the choice, its long id is looked up. */
async function fittingTopicIcon(tg:Telegram,name:string,choose:Choose,signal?:AbortSignal) {
  const ids=await iconSet(tg);
  if (ids.size<2) return;
  const emoji=await choose("Название темы: «"+name.slice(0,128)+"»",
    "Выбери значок темы, который лучше всего подходит к её названию.",[...ids.keys()].map(value=>({value})),signal);
  const id=emoji && ids.get(emoji);
  return id ? {emoji,id} : undefined;
}

type Place={store:Store;tg:Telegram;bot:number;chat:number;topic:number};

async function put({store,tg,bot,chat,topic}:Place,icon:{emoji:string;id:string},name?:string) {
  if (await tg("editForumTopic",{chat_id:chat,message_thread_id:topic,...(name && {name}),icon_custom_emoji_id:icon.id})!==true)
    throw Error("topic_icon_unconfirmed");
  // A person's own change that came while Telegram was answering stays theirs.
  if (read(store,bot,chat,topic)?.by!=="person") rememberTopicIcon(store,bot,chat,topic,icon.emoji);
}

/**
 * С58: a topic made or picked up by the bridge gets an icon that fits its name. Nobody waits for it: no service, no
 * right to manage topics, a gone topic — the topic stays as it is, silently. A person's icon is kept.
 */
export async function chooseTopicIcon(place:Place & {name:string;choose:Choose|undefined;signal?:AbortSignal}) {
  const {store,tg,bot,chat,topic,name,choose,signal}=place;
  const free=()=>read(store,bot,chat,topic)?.by==="none";
  try {
    if (!choose || !name.trim() || !free()) return;
    const icon=await fittingTopicIcon(tg,name,choose,signal);
    if (!icon || signal?.aborted || !free()) return;
    await put(place,icon);
    return icon.emoji;
  } catch { return; }
}

/** One at a time: a first start makes a topic per project, and each choice is a process of its own. */
export function topicIconQueue() {
  let last:Promise<unknown>=Promise.resolve();
  return (work:()=>Promise<unknown>)=>{ last=last.then(work).catch(()=>{}); return last; };
}

/** The reason a topic's icon may not be changed by a command, or undefined. */
export function topicIconRefusal(store:Store,bot:number,chat:number,topic:number,agreed:boolean,now=Date.now()) {
  const known=read(store,bot,chat,topic);
  if (known?.by==="person") return "topic_icon_set_by_a_person: значок этой теме поставил человек, бот его не меняет. Другой значок человек ставит сам: тема → Изменить";
  if (!agreed && !(now-(known?.at ?? 0)<SURE_MS)) return "topic_icon_unknown: Telegram не сообщает боту, какой значок у темы сейчас, а поставленный человеком без его слова не меняют. "+
    "Человек сам просит сменить значок этой темы или видит, что своего там нет, — повтори команду с --agreed; иначе сначала спроси";
}

/** `topic icon` and `topic rename --icon`: the named emoji, or without one the icon that fits the name. */
export async function setTopicIcon(place:Place & {emoji?:string;name?:string;rename?:string;choose:Choose|undefined;signal?:AbortSignal}) {
  const {store,tg,bot,chat,topic,emoji,name,rename,choose,signal}=place;
  let icon:{emoji:string;id:string}|undefined;
  if (emoji) icon=await namedTopicIcon(tg,emoji);
  else {
    if (!choose) throw Error("topic_icon_choice_is_off: подбор значков выключен в настройках — назови значок: --icon <эмодзи>");
    if (!name?.trim()) throw Error("topic_name_unknown: названия темы бот не знает — назови значок: --icon <эмодзи>");
    icon=await fittingTopicIcon(tg,name,choose,signal);
    if (!icon) throw Error("topic_icon_not_chosen: подобрать значок сейчас не вышло — назови его сам: --icon <эмодзи>");
  }
  // The choice takes seconds: a person may have set theirs meanwhile.
  if (read(store,bot,chat,topic)?.by==="person") throw Error(topicIconRefusal(store,bot,chat,topic,true));
  await put(place,icon,rename);
  return icon.emoji;
}
