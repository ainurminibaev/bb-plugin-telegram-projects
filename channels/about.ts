import type {Store} from "../model";
import {groupSettings, groupSettingsLog} from "../rights";
import {messengerName} from "./scope";
import type {About} from "./channel";

/** From which message the agent's account is in a group: what was said there before is never kept. by — whose mention opened it; none — the setting did. */
export type Since = {at: number; id: string; self: string; by?: string};
export const sinceKey = (chat: string) => "since:" + chat;
/** What a group was made for, as the channel calls it. */
export type ChatAbout = About & {title?: string};
export const aboutKey = (chat: number) => "about:" + chat;

/** The same mark by the bridge's number of the chat, for those who do not know the channel's. */
export const sinceOf = (chat: number) => "since-of:" + chat;

/** Which data the bridge has set for a group by who is in it, and how its log names that. */
export const byPeopleKey = (chat: number) => "data-by-people:" + chat;
export const BY_PEOPLE = "мост: кто состоит в чате";
/** Whether the group's data access is the bridge's finding: the last to change it was not a person. */
export function dataByPeople(store: Store, bot: number, chat: number) {
  const data = groupSettings(store, bot, chat)?.data;
  return !!data && store.get(byPeopleKey(chat)) === data && groupSettingsLog(store, bot, chat).filter(c => c.changes.data).at(-1)?.by === BY_PEOPLE;
}

const clean = (v: string) => v.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
/** A name people gave to a chat, as it may stand among the rules: one line that cannot end its own quotes. */
export const plainTitle = (v: string) => clean(v.replace(/[«»„“”"`\[\]]/g, " ")).slice(0, 150);
/** For the agent, with every turn of a group: which task, project or meeting this chat belongs to, and that it has an earlier part. */
export function aboutNote(store: Store, chat: number): string {
  if (!store.channel) return "";
  const about = store.get<ChatAbout>(aboutKey(chat));
  const lines = about ? [`Этот чат в «${messengerName()}» — ${about.kind ? `${plainTitle(about.kind)} № ${plainTitle(about.id)}` : `${plainTitle(about.type)} ${plainTitle(about.id)}`}` +
    `${about.title && plainTitle(about.title) ? `, «${plainTitle(about.title)}» — так его назвали люди` : ""} (вид ${plainTitle(about.type)}, номер ${plainTitle(about.id)}).`] : [];
  if (store.get(sinceOf(chat)))
    lines.push("Сообщения этого чата, написанные до того, как тебя сюда позвали, в твоей переписке не хранятся и среди непоказанных не посчитаны: сколько их, неизвестно. Нужны для ответа — прочитай: `bb telegram-projects earlier [--last N]`.");
  return lines.join("\n");
}
