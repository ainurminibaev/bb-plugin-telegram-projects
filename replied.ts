import {z} from "zod";

/**
 * С182: a person answers a message that has more than words — a photo without a caption, a file, a voice message, a
 * sticker, a place, a contact. The agent hears which message it was, what it was, and where its files are.
 */
export const repliedSchema = z.object({
  message: z.number().int(),
  /** In the agent's language: «фото без подписи». */ what: z.string().max(200),
  /** What a place, a contact or a poll says, as data. */ about: z.string().max(1000).optional(),
  file: z.object({id: z.string().max(512), name: z.string().max(255).optional(), size: z.number().int().nonnegative()}).optional(),
});
export type Replied = z.infer<typeof repliedSchema>;
export type RepliedFile = {message: number; what?: string} & ({path: string} | {missing: string});
/** Larger files are not fetched by themselves: the agent gets the command. */
export const REPLIED_FILE_MAX = 20 * 1024 * 1024;

const FILES: [string, string, boolean][] = [["animation", "GIF", true], ["document", "файл", true], ["video", "видео", true], ["audio", "аудиозапись", true],
  ["voice", "голосовое", false], ["video_note", "видеосообщение", false], ["sticker", "стикер", false]];
const cut = (value: unknown, size: number) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, size);
const data = (value: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined && one !== ""))).slice(0, 1000);

/** What stands in an answered message besides words; undefined for words alone. */
export function repliedTo(m: any): Replied | undefined {
  if (!Number.isSafeInteger(m?.message_id) || m.message_id <= 0 || m.forum_topic_created) return;
  const message = m.message_id as number, bare = m.caption ? "" : " без подписи";
  const file = (f: any) => typeof f?.file_id === "string" && f.file_id.length <= 512 ? {file: {id: f.file_id as string,
    ...(typeof f.file_name === "string" && {name: f.file_name.slice(0, 255)}), size: Number.isSafeInteger(f.file_size) && f.file_size > 0 ? f.file_size as number : 0}} : {};
  if (Array.isArray(m.photo) && m.photo.length) return {message, what: "фото" + bare, ...file(m.photo.at(-1))};
  for (const [field, word, captioned] of FILES) {
    const f = m[field];
    if (!f) continue;
    const seconds = ["voice", "video_note"].includes(field) && f.duration ? ` (${Number(f.duration)} с)` : "";
    return {message, what: word + (field === "sticker" && f.emoji ? " " + cut(f.emoji, 16) : "") + seconds + (captioned ? bare : ""), ...file(f)};
  }
  const place = m.venue?.location ?? m.location;
  if (place) return {message, what: "место на карте", about: data({latitude: place.latitude, longitude: place.longitude, title: cut(m.venue?.title, 200), address: cut(m.venue?.address, 300)})};
  if (m.contact) return {message, what: "контакт", about: data({name: cut([m.contact.first_name, m.contact.last_name].filter(Boolean).join(" "), 200), phone: cut(m.contact.phone_number, 40)})};
  if (m.poll) return {message, what: "опрос", about: data({question: cut(m.poll.question, 300), options: (m.poll.options ?? []).slice(0, 12).map((o: any) => cut(o?.text, 100))})};
  return m.text || m.caption ? undefined : {message, what: "сообщение без текста"};
}

/** The line for the agent. Files: the message's own, or of its whole album. */
export function repliedLine(r: Replied, files: RepliedFile[], words = "") {
  const where = (f: RepliedFile) => "path" in f ? f.path : f.missing;
  const said = files.length > 1 ? `альбом, частей: ${files.length}` : r.what;
  return `[Ответ на сообщение Telegram № ${r.message}: ${said}.` +
    (r.about ? ` Данные: ${r.about}.` : "") + (words ? ` Расшифровка: ${JSON.stringify(words.slice(0, 2000))}.` : "") +
    (files.length > 1 ? "\n" + files.map(f => `№ ${f.message}${f.what ? `, ${f.what}` : ""}: ${where(f)}`).join("\n") : files.length ? ` Файл: ${where(files[0])}` : "") + "]";
}
