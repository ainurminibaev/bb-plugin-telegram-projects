// С186: a clip plays right in the chat — a private one, a group and a topic; in an answer and by `send --file`.
import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {Bridge, BOT, GROUP, MIRA, OWNER, PIXEL} from "./whole-bridge";
import {sendFormattedFile} from "../outbound-message";
import {TelegramFailure} from "../model";
import {recordAddress} from "../schedule-delivery";

const bench = async (run: (b: Bridge) => Promise<void>) => { const b = await Bridge.open(); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };
const file = (b: Bridge, name: string, data: string | Buffer = name) => { const p = join(b.dir, "outputs", name); writeFileSync(p, data); return p; };
const FILES = /^send(Video|Document|Photo|MediaGroup)$/;
type Try = {method: string; body: any};
const refused = {code: 400, description: "Bad Request: wrong file identifier/HTTP URL specified"};
/** Every attempt to send a file, with what Telegram answers to it. */
const watch = (b: Bridge, answer: (method: string) => any = () => undefined) => {
  const tried: Try[] = []; b.fail = (method, body) => { if (!FILES.test(method)) return undefined; tried.push({method, body}); return answer(method); };
  return tried;
};
const methods = (tried: Try[]) => tried.map(one => one.method);
const text = (b: Bridge, chat: number) => JSON.stringify(b.seen["чат " + chat] ?? []);
/** The agent's answer with this file, in the owner's chat or in the group. */
const answer = async (b: Bridge, chat: number, say: string) => {
  b.agent = () => [{after: 1000, say}]; b.say(chat === OWNER ? OWNER : MIRA, chat === OWNER ? "пришли" : "@bot пришли", {}, chat); await b.pass(60_000);
};
const command = async (b: Bridge, ...argv: string[]) => {
  let r: any; b.agent = () => r ? [{after: 500, say: "NO_REPLY"}] : [{after: 1000, run: async () => { r = await b.cli("thr_owner", "send", "--chat", "Стройка", ...argv); }, tool: {type: "commandExecution"}}, {after: 500, say: "NO_REPLY"}];
  b.say(OWNER, "отправь"); await b.pass(30_000); return r as {exitCode: number; stdout?: string; stderr?: string};
};

for (const [where, chat] of [["the owner's chat", OWNER], ["a group", GROUP]] as const) {
  test(`${where}: a clip in an answer goes as a video, whatever Telegram makes of it`, () => bench(async b => {
    for (const [i, as] of (["video", "animation", "document"] as const).entries()) {
      b.clipAs = as; const tried = watch(b);
      await answer(b, chat, `Готово. [Ролик](${file(b, `c${i}.${i ? "MOV" : "mp4"}`)})`);
      assert.deepEqual(methods(tried), ["sendVideo"], as); assert.equal(tried[0].body.supports_streaming === true || tried[0].body.supports_streaming === "true", true);
    }
    assert.doesNotMatch(text(b, chat), /недоступно/);
  }));
  test(`${where}: asked for as a file it is a file; refused as a video it goes once as a file; no answer — nothing more`, () => bench(async b => {
    let tried = watch(b); await answer(b, chat, `Вот. [Ролик](<${file(b, "a.mp4")}> "telegram:document")`); assert.deepEqual(methods(tried), ["sendDocument"]);
    tried = watch(b, m => m === "sendVideo" ? refused : undefined); await answer(b, chat, `Вот. [Ролик](${file(b, "b.mp4")})`);
    assert.equal(methods(tried).at(-1), "sendDocument"); assert.equal(methods(tried).filter(m => m === "sendDocument").length, 1);
    assert.doesNotMatch(text(b, chat), /недоступно/);
    tried = watch(b, () => "network"); await answer(b, chat, `Вот. [Ролик](${file(b, "c.mp4")})`); assert.deepEqual(methods(tried), ["sendVideo"]);
  }));
}
test("five clips in a group's answer: each plays by itself, none is left out; files without a clip are a set as before", () => bench(async b => {
  let tried = watch(b); await answer(b, GROUP, "Все:\n\n" + [1, 2, 3, 4, 5].map(n => `[${n}](${file(b, n + ".mp4")})`).join("\n")); assert.deepEqual(methods(tried), Array(5).fill("sendVideo"));
  tried = watch(b); await answer(b, GROUP, `Оба:\n\n[a](${file(b, "a.csv")})\n[b](${file(b, "b.csv")})`); assert.deepEqual(methods(tried), ["sendMediaGroup"]);
}));
test("send --file: a clip as a video, --as-file as a file, refused — once as a file, no answer — not again", () => bench(async b => {
  let tried = watch(b), r = await command(b, "--text", "**Ролик**", "--file", file(b, "a.mp4")); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendVideo"]);
  tried = watch(b); r = await command(b, "--file", file(b, "b.mp4"), "--as-file"); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendDocument"]);
  tried = watch(b); r = await command(b, "--file", file(b, "b.png", PIXEL), "--as-file"); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendDocument"]);
  tried = watch(b, m => m === "sendVideo" ? refused : undefined); r = await command(b, "--file", file(b, "c.mp4")); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendVideo", "sendDocument"]);
  tried = watch(b, () => "network"); r = await command(b, "--file", file(b, "d.mp4")); assert.notEqual(r.exitCode, 0); assert.deepEqual(methods(tried), ["sendVideo"]);
}));
test("send: a clip among several files — each goes in its own way; without a clip a set as before", () => bench(async b => {
  const three = ["a.mp4", "b.png", "c.csv"].flatMap(n => ["--file", file(b, n, n === "b.png" ? PIXEL : n)]);
  let tried = watch(b), r = await command(b, "--text", "Всё", ...three); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendVideo", "sendPhoto", "sendDocument"]);
  tried = watch(b); r = await command(b, "--again", ...three, "--as-file"); assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(methods(tried), ["sendMediaGroup"]);
}));
test("in a topic, with a formatted caption: refused formatting is not a refused clip, and one message comes out", async () => {
  for (const bad of ["words", "clip", "limit"]) {
    const calls: [string, any][] = [];
    const tg = async (method: string, body: any) => {
      calls.push([method, body]);
      if (bad === "limit") throw new TelegramFailure("telegram_429");
      if (bad === "words" ? body.parse_mode : method === "sendVideo") throw new TelegramFailure("telegram_400");
      return {message_id: 9, chat: {id: -5}, message_thread_id: 7, caption: body.caption, ...(method === "sendVideo" ? {video: {file_id: "v"}} : {document: {file_id: "d", file_size: 1}})};
    };
    const go = sendFormattedFile(tg as any, {chatId: -5, topicId: 7, markdown: "**Ролик**", file: {name: "a.mp4", kind: "video", data: new Blob(["x"]), sha256: "", bytes: 1}}, []);
    if (bad === "limit") await assert.rejects(go); else await go;
    assert.ok(calls.every(([, body]) => body.message_thread_id === 7));
    assert.deepEqual(calls.map(([m, body]) => m + (body.parse_mode ? "+" : "")), bad === "words" ? ["sendVideo+", "sendVideo"] : bad === "clip" ? ["sendVideo+", "sendVideo", "sendDocument+"] : ["sendVideo+"]);
  }
});

test("a schedule's result: the clip plays there too, once", () => bench(async b => {
  const store = {get: (k: string) => b.rows(k).find(r => r.key === k)?.value, list: (k: string) => b.rows(k), put: (k: string, v: unknown) => b.put(k, v), del: (k: string) => b.del(k), atomic: (f: () => void) => f()} as any;
  const tried = watch(b); b.schedules.push({id: "auto_file", name: "Неделя", thread: "thr_group", enabled: true});
  recordAddress(store, BOT, "auto_file", {by: MIRA, home: {kind: "group", chat: GROUP, topic: 0}, thread: "thr_group", place: {channel: "telegram", chat: GROUP, topic: 0}} as any);
  b.agent = () => [{after: 1000, say: `Итог за неделю.\n[запись](${file(b, "week.mp4")})`}];
  assert.equal(await b.due("thr_group", "auto_file"), "proceed"); await b.pass(60_000);
  assert.deepEqual(methods(tried), ["sendVideo"]); assert.equal(String(tried[0].body.chat_id), String(GROUP)); assert.equal(tried[0].body.caption, "Итог за неделю.\nзапись");
  assert.doesNotMatch(text(b, GROUP), /outputs/);
}));
