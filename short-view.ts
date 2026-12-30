/**
 * One chat read one message after another: number, time, who, what. What is the same for every message is said once, so a
 * week of a talk fits in a few answers instead of dozens. Each message is an item of its own: a line break inside a
 * person's words must not look like the next message.
 */
import type { Archive } from "./archive";

type Found = ReturnType<Archive["find"]>[number];
/** So many are looked at for one portion; how many of them fit is decided by their length. */
export const SHORT_ROWS = 400;

const parts = (zone: string) => new Intl.DateTimeFormat("sv-SE", {timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"});

/** The newest that fit, in order of time, and how many older ones of these did not. */
export function shortView(rows: Found[], zone: string, limit: number) {
  const clock = parts(zone), at = (iso: string) => { const [day, time] = clock.format(new Date(iso)).split(" "); return {day, time}; };
  const people = new Map<string, Set<number>>();
  for (const r of rows) people.set(r.author, (people.get(r.author) ?? new Set()).add(r.authorId));
  const topics = new Set(rows.map(r => r.topic));
  const line = (r: Found) => {
    const who = r.author.replace(/\s+/g, " ").trim() + (people.get(r.author)!.size > 1 ? ` (${r.authorId})` : "");
    // Links hidden under words are only in the form with formatting.
    const said = [r.markdown?.includes("](") ? r.markdown : r.text, r.transcript && `[расшифровка] ${r.transcript}`,
      r.file && ("removed" in r.file ? `[файл ${r.file.name ?? r.file.kind}: ${r.file.removed}]` : `[файл ${r.file.name ?? r.file.kind}]`)].filter(Boolean).join(" ");
    const edit = r.edited && at(r.edited);
    return `${r.message} ${at(r.date).time} ${who}${topics.size > 1 ? ` #${r.topic}` : ""}${r.replyTo ? ` ↩${r.replyTo}` : ""}: ${said}` +
      (edit ? ` [исправлено ${edit.day} ${edit.time}, раньше: ${r.before}]` : "");
  };
  const lines: string[] = [];
  let used = 0, from = rows.length, day = "";
  while (from > 0) {
    const r = rows[from - 1], own = at(r.date).day, text = line(r), more = JSON.stringify(text).length + 1 + (own === day ? 0 : 15);
    if (used + more > limit && from < rows.length) break;
    if (day && own !== day) lines.push("— " + day);
    used += more; day = own; lines.push(text); from--;
  }
  if (day) lines.push("— " + day);
  return {lines: lines.reverse(), hidden: from};
}
