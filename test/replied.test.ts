import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {Bridge, BOT, GROUP, MIRA, OTHER, OWNER} from "./whole-bridge";
import {repliedLine, repliedTo} from "../replied";

/** С182: an answer to a message that is more than words: the agent hears which one, what it was and where its files are. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const photo = (id: string, size = PIXEL.length) => ({photo: [{file_id: id, file_unique_id: "u" + id, width: 1, height: 1, file_size: size}]});
const threads: Record<number, string> = {[OWNER]: "thr_owner", [GROUP]: "thr_group"};
const given = (b: Bridge, chat: number) => b.threads.get(threads[chat])!.events.filter(e => e.type === "client/turn/requested")
  .map(e => ((e.data as any).input ?? []).map((i: any) => i.text ?? "").join("\n")).at(-1) ?? "";
const chatOf = (chat: number) => chat < 0 ? {id: chat, type: "supergroup"} : {id: chat, type: "private"};
/** One person sends something, another (or the same) answers it with words. */
const answer = (b: Bridge, chat: number, id: number, what: any, from: number, text = "что это?", author = OWNER) =>
  b.say(from, (chat < 0 ? "@bot " : "") + text, {reply_to_message: {message_id: id, date: 1_700_000_000, chat: chatOf(chat), from: {id: author, first_name: "Кто-то", is_bot: author === BOT}, ...what}}, chat);

async function open(run: (b: Bridge) => Promise<void>) {
  const inbox = mkdtempSync(join(tmpdir(), "replied-"));
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no", telegramInboxRoot: inbox});
  try {
    b.access(GROUP, {data: "internal"}); b.access(OTHER, {data: "internal"});
    b.agent = () => [{after: 300, say: "Вижу."}];
    b.files.set("pic", PIXEL); b.files.set("doc", Buffer.from("смета"));
    b.start(); await b.pass(3000);
    await run(b);
  } finally { await b.close(); rmSync(inbox, {recursive: true, force: true}); }
}
const path = (line: string) => /(?:Файл|№ \d+[^:\n]*): (\/[^\]\n]+)/.exec(line)?.[1];

for (const chat of [OWNER, GROUP]) test(`${chat < 0 ? "a group" : "the private chat"}: a photo without a caption is named and its file is on disk`, () => open(async b => {
  const id = b.say(OWNER, undefined, photo("pic"), chat); await b.pass(6000);
  answer(b, chat, id, photo("pic"), OWNER); await b.pass(12_000);
  const line = given(b, chat);
  assert.match(line, new RegExp(`Ответ на сообщение Telegram № ${id}: фото без подписи`));
  // In a group a person's own photo is in the turn as it is.
  if (chat < 0) assert.match(line, /приложен к этому ходу/);
  else assert.deepEqual(readFileSync(path(line)!), PIXEL);
}));

test("a group: another person's photo and file, the bot's own photo", () => open(async b => {
  let id = b.say(OWNER, undefined, photo("pic"), GROUP); await b.pass(6000);
  answer(b, GROUP, id, photo("pic"), MIRA); await b.pass(12_000);
  assert.deepEqual(readFileSync(path(given(b, GROUP))!), PIXEL);
  const doc = {document: {file_id: "doc", file_name: "смета.txt", file_size: 10}};
  id = b.say(OWNER, undefined, doc, GROUP); await b.pass(6000);
  answer(b, GROUP, id, doc, MIRA); await b.pass(12_000);
  assert.match(given(b, GROUP), /: файл без подписи/);
  assert.equal(readFileSync(path(given(b, GROUP))!, "utf8"), "смета");
  answer(b, GROUP, 5, photo("pic"), OWNER, "что это?", BOT); await b.pass(12_000);
  assert.match(given(b, GROUP), /№ 5: фото без подписи/);
  assert.deepEqual(readFileSync(path(given(b, GROUP))!), PIXEL, "a message the archive does not have");
}));

test("an album: all its files; one removed by its term and one too large say so", () => open(async b => {
  const ids = ["pic", "pic", "pic"].map((f, i) => b.say(OWNER, undefined, {...photo(f, i === 2 ? 30 * 1024 * 1024 : PIXEL.length), media_group_id: "al"}, OWNER));
  await b.pass(12_000);
  const db = (b as any).host.bb.storage.database();
  db.prepare("UPDATE archive SET file_id=NULL,file_removed=1 WHERE message=?").run(ids[1]);
  answer(b, OWNER, ids[0], {...photo("pic"), media_group_id: "al"}, OWNER); await b.pass(12_000);
  const line = given(b, OWNER);
  assert.match(line, /альбом, частей: 3/);
  assert.match(line, new RegExp(`№ ${ids[0]}: /`));
  assert.match(line, new RegExp(`№ ${ids[1]}: файл удалён по сроку`));
  assert.match(line, new RegExp(`№ ${ids[2]}: не скачан, большой \\(30 МБ\\); скачать: bb telegram-projects search-history --file ${OWNER}:${ids[2]}`));
}));

test("Telegram does not give the file: said, and the message still goes to the agent", () => open(async b => {
  answer(b, OWNER, 5, photo("нет"), OWNER, "посмотри"); await b.pass(12_000);
  assert.match(given(b, OWNER), /посмотри[\s\S]*№ 5: фото без подписи\. Файл: не скачался/);
}));

test("two answers in a row name both messages", () => open(async b => {
  answer(b, OWNER, 5, {sticker: {file_id: "pic", emoji: "👍", file_size: 5}}, OWNER, "раз");
  await b.pass(12_000);
  assert.match(given(b, OWNER), /№ 5: стикер 👍\. Файл: \//);
  answer(b, OWNER, 6, {location: {latitude: 55.7, longitude: 37.6}}, OWNER, "два"); await b.pass(12_000);
  assert.match(given(b, OWNER), /№ 6: место на карте\. Данные: \{"latitude":55\.7,"longitude":37\.6\}/);
}));

test("words alone stay as they were; what each kind is called", () => {
  assert.equal(repliedTo({message_id: 3, text: "привет"}), undefined);
  assert.equal(repliedTo({message_id: 3, forum_topic_created: {name: "Тема"}}), undefined);
  const what = (m: any) => repliedTo({message_id: 3, ...m})?.what;
  assert.equal(what({...photo("a"), caption: "вид"}), "фото");
  assert.equal(what({voice: {file_id: "v", duration: 7}}), "голосовое (7 с)");
  assert.equal(what({video_note: {file_id: "v", duration: 9}}), "видеосообщение (9 с)");
  assert.equal(what({animation: {file_id: "g"}, document: {file_id: "g"}}), "GIF без подписи");
  assert.equal(what({story: {id: 1}}), "сообщение без текста");
  assert.equal(repliedTo({message_id: 3, contact: {first_name: "Анна", phone_number: "+70000000000"}})!.about, '{"name":"Анна","phone":"+70000000000"}');
  assert.equal(repliedTo({message_id: 3, venue: {title: "Кафе", address: "ул. 1", location: {latitude: 1, longitude: 2}}, location: {latitude: 1, longitude: 2}})!.about,
    '{"latitude":1,"longitude":2,"title":"Кафе","address":"ул. 1"}');
  assert.match(repliedLine({message: 3, what: "голосовое (7 с)"}, [{message: 3, path: "/a.ogg"}], "позвони Анне"), /Расшифровка: "позвони Анне"\. Файл: \/a\.ogg\]/);
});
