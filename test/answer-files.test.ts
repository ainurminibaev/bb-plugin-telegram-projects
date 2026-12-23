// An answer with files, one of which Telegram does not take: what went is not said to be missing, the rest still goes.
import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {Bridge, GROUP, MIRA, OWNER, PIXEL} from "./whole-bridge";

const seen = (b: Bridge, chat: number) => ((b.seen["чат " + chat] ?? []) as any[]);
const said = (b: Bridge, chat: number) => seen(b, chat).filter(m => m.method === "sendMessage").map(m => m.text as string);
const bench = async (run: (b: Bridge) => Promise<void>) => { const b = await Bridge.open(); try { b.start(); await b.pass(2000); await run(b); } finally { await b.close(); } };
const file = (b: Bridge, name: string, data: string | Buffer = name) => { const p = join(b.dir, "outputs", name); writeFileSync(p, data); return p; };
const refused = {code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS"};

test("a picture is refused after a document went: only the picture is called not sent", () => bench(async b => {
  const doc = file(b, "smeta.csv"), pic = file(b, "plan.png", PIXEL); let docs = 0;
  b.fail = m => { if (m === "sendDocument") docs++; return m === "sendPhoto" ? refused : undefined; };
  b.agent = () => [{after: 1000, say: `Готовы [Смета](${doc}) и [План](${pic}), смотрите.`}];
  b.say(MIRA, "@bot пришли", {}, GROUP); await b.pass(60_000);
  const shown = JSON.stringify(seen(b, GROUP));
  assert.equal(docs, 1); assert.doesNotMatch(shown, /нет права/); assert.doesNotMatch(shown, /Смета \(/);
  assert.match(shown, /План \(изображение недоступно для отправки\)/, shown);
  const owner = said(b, OWNER).filter(t => /ушёл не целиком/.test(t));
  assert.deepEqual(owner, ["Ответ в «Стройка» для Мира ушёл не целиком: Telegram не принял вложения. Они есть в треде этого разговора."]);
}));

test("a set is refused as one: its files go one by one", () => bench(async b => {
  const [one, two] = ["a.csv", "b.csv"].map(n => file(b, n)); const tried: string[] = [];
  b.fail = (m, body) => { if (m !== "sendMessage" && /^send(Doc|Media)/.test(m)) tried.push(m); return m === "sendMediaGroup" || m === "sendDocument" && /b\.csv/.test(String(body.document)) ? refused : undefined; };
  b.agent = () => [{after: 1000, say: `Оба файла здесь.\n\n[a.csv](${one})\n[b.csv](${two})`}];
  b.say(MIRA, "@bot пришли", {}, GROUP); await b.pass(60_000);
  assert.deepEqual(tried, ["sendMediaGroup", "sendDocument", "sendDocument"]);
  assert.equal(said(b, GROUP).filter(t => /Оба файла здесь/.test(t)).length, 1, JSON.stringify(seen(b, GROUP)));
  assert.equal(said(b, OWNER).filter(t => /ушёл не целиком/.test(t)).length, 1);
}));

test("none of the files is taken: the owner is told once, not once for a file", () => bench(async b => {
  const files = ["a.csv", "b.csv", "c.csv"].map(n => file(b, n));
  b.fail = m => /^send(Doc|Media)/.test(m) ? {code: 413, description: "Request Entity Too Large"} : undefined;
  b.agent = () => [{after: 1000, say: "Вот все.\n\n" + files.map(f => `[${f.split("/").at(-1)}](${f})`).join("\n")}];
  b.say(MIRA, "@bot пришли", {}, GROUP); await b.pass(90_000);
  assert.equal(said(b, GROUP).filter(t => /Вот все/.test(t)).length, 1);
  assert.equal(said(b, OWNER).filter(t => /ушёл не целиком/.test(t)).length, 1);
}));
