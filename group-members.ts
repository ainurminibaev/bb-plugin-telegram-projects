// Who is in a connected group, as far as Telegram tells a bot: the number, the administrators, and for the people and bots
// the bridge knows (they wrote there or have access) whether they are in it now. Telegram gives a bot no list of the others,
// so their number is said. Reads only; nothing is sent.
import type { Store, Telegram } from "./model";
import { isActiveGroupMember } from "./archive-access";
import type { Person } from "./rights";

type TgUser = { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
type TgMember = { user?: TgUser; status?: string; is_member?: boolean };

export type MemberInside = { id: number; name: string; bot: boolean; administrator: boolean; access: boolean; self?: true };
export type GroupMembers = {
  chatId: number;
  title: string;
  /** Everyone in the group, bots and this bot too. */
  total?: number;
  /** Those the bridge can name. */
  inside: MemberInside[];
  /** Total less the named ones; absent when the total is not known. */
  unknown?: number;
  /** Known people Telegram gave no answer about: they may be among the unknown. */
  unchecked: Person[];
  /** The archive could not be read: who wrote there is not known. */
  noArchive?: true;
  /** Telegram asked to wait: ask about nothing more in this run. */
  busy?: true;
  error?: string;
};

/** A group with a long history: the latest writers are checked, the rest are named as not checked. */
export const MEMBER_CHECKS = 200;
const AT_ONCE = 5;
const nameOf = (u: TgUser | undefined, known: string) =>
  ([u?.first_name, u?.last_name].filter(Boolean).join(" ") || known || (u?.username ? `@${u.username}` : "без имени")).replace(/\s+/g, " ").trim().slice(0, 128);
const reason = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 120);

export async function groupMembers(
  tg: Telegram,
  /** `writers` is undefined when the archive cannot be read. `agents`: bots of the same organization, they have access.
   * `strangers`: people without access who joined or wrote. */
  args: { chatId: number; title: string; bot: number; access: Person[]; writers: Person[] | undefined; owner?: number; agents?: number[]; strangers?: Person[] },
): Promise<GroupMembers> {
  const { chatId, bot } = args;
  const base = { chatId, title: args.title.replace(/\s+/g, " ").trim() || "группа" };
  let total: number, admins: TgMember[];
  try {
    [total, admins] = await Promise.all([
      tg<number>("getChatMemberCount", { chat_id: chatId }),
      // Without this flag Telegram leaves out the other bots.
      tg<TgMember[]>("getChatAdministrators", { chat_id: chatId, return_bots: true }),
    ]);
  } catch (error) { return { ...base, inside: [], unchecked: [], error: reason(error), ...(/429/.test(reason(error)) ? { busy: true as const } : {}) }; }
  const access = new Set([...args.access.map(p => p.id), ...(args.owner ? [args.owner] : []), ...(args.agents ?? [])]);
  const inside = new Map<number, MemberInside>();
  const add = (u: TgUser, known: string, status: string | undefined) => inside.set(u.id, {
    id: u.id, name: nameOf(u, known), bot: u.is_bot === true, administrator: status === "administrator" || status === "creator", access: access.has(u.id), ...(u.id === bot ? { self: true as const } : {}),
  });
  for (const a of admins) if (a.user) add(a.user, "", a.status ?? "administrator");
  const known = new Map<number, string>();
  for (const p of [{ id: bot, name: "" }, ...(args.owner ? [{ id: args.owner, name: "" }] : []), ...args.access,
    ...(args.agents ?? []).map(id => ({ id, name: "" })), ...(args.strangers ?? []), ...(args.writers ?? [])])
    if (Number.isSafeInteger(p.id) && p.id > 0 && !inside.has(p.id) && !known.get(p.id)) known.set(p.id, p.name);
  const people = [...known].map(([id, name]) => ({ id, name }));
  const unchecked = people.slice(MEMBER_CHECKS);
  let busy = false;   // Telegram asked to wait: the rest are not asked about
  for (let i = 0; i < Math.min(people.length, MEMBER_CHECKS); i += AT_ONCE) {
    await Promise.all(people.slice(i, Math.min(i + AT_ONCE, MEMBER_CHECKS)).map(async p => {
      if (busy) { unchecked.push(p); return; }
      try {
        const m = await tg<TgMember>("getChatMember", { chat_id: chatId, user_id: p.id });
        if (isActiveGroupMember(m)) add({ ...m.user, id: p.id }, p.name, m.status);
      } catch (error) { unchecked.push(p); if (/429/.test(reason(error))) busy = true; }
    }));
  }
  return { ...base, total, inside: [...inside.values()], unknown: Math.max(0, total - inside.size), unchecked, ...(args.writers ? {} : { noArchive: true as const }), ...(busy ? { busy: true as const } : {}) };
}

const line = (m: MemberInside) => `${m.name} (${m.id}) — ${[
  m.self ? "этот бот" : m.bot ? (m.access ? "бот организации" : "чужой бот") : m.access ? "доступ есть" : "доступа нет", ...(m.administrator ? ["администратор"] : [])].join(", ")}`;

export function formatGroupMembers(groups: GroupMembers[]): string {
  if (!groups.length) return "Подключённых групп не найдено.";
  return groups.map(g => {
    if (g.error !== undefined) return `«${g.title}» (${g.chatId}): состав не прочитан — ${g.error}`;
    return [
      `«${g.title}» (${g.chatId}): всего ${g.total}, известны ${g.inside.length}, неизвестных ${g.unknown}`,
      ...g.inside.map(m => `- ${line(m)}`),
      ...(g.unknown ? ["Имён неизвестных Telegram боту не даёт: их видит участник группы."] : []),
      ...(g.unknown && g.noArchive ? ["Архив переписки не прочитан: кто писал в группе, не проверено."] : []),
      ...(g.unknown && g.unchecked.length ? [`Не удалось проверить, в группе ли: ${g.unchecked.map(p => `${p.name || "без имени"} (${p.id})`).join(", ")}`] : []),
    ].join("\n");
  }).join("\n\n");
}

/** Neither this thread nor any it comes from was ever a group's: one that moved away from its topic keeps the mark,
 *  though a former parent may be the owner's conversation. */
export async function neverOfGroup(store:Pick<Store,"get">,threads:{get(input:{threadId:string;signal?:AbortSignal}):Promise<unknown>},threadId:string,signal?:AbortSignal) {
  let current:string|undefined=threadId;
  for (const passed=new Set<string>();current;) {
    if (passed.has(current) || passed.size>=200 || store.get("group:thread:"+current)) return false;
    passed.add(current);
    current=((await threads.get({threadId:current,signal})) as {parentThreadId?:string|null}).parentThreadId ?? undefined;
  }
  return true;
}
