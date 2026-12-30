// BB goes down in the middle of a turn and a new question comes before the bridge gives the first one again. The «⏳» line of the
// first may still be on its way from Telegram then: it is the bridge's own line and never an answer.
import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";
import {Bridge, GROUP, MIRA} from "./whole-bridge";
import {forgetUsage} from "../limit-wait";

beforeEach(forgetUsage);
/** `slow`: Telegram tells the number of a «⏳» line this much later; "never" — the first line's number is lost. */
async function cut(o: {slow: number | "never"; cutAt: number; late?: number; asks?: boolean; before?: (b: Bridge, first: number) => Promise<void>}) {
  const b = await Bridge.open({installKind: "employee", leadsChatsByDefault: "no"}), fetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    // A change of the bot's own message gives the message back, another's refuses: so the bridge finds a line whose number it lost.
    if (/editMessageReplyMarkup$/.test(String(url))) {
      const id = JSON.parse(String(init.body)).message_id, all = (b.seen["чат " + GROUP] ?? []) as any[], own = all.find(m => m.method === "sendMessage" && m.id === id);
      return own && !all.some(m => m.method === "deleteMessage" && m.message_id === id) ? Response.json({ok: true, result: {message_id: id, chat: {id: GROUP}, text: own.text}})
        : Response.json({ok: false, error_code: 400, description: "Bad Request: message can't be edited"}, {status: 400});
    }
    const a = await (fetch as any)(url, init);
    if (typeof o.slow === "number" && o.slow && /sendMessage$/.test(String(url)) && /⏳/.test(String(init?.body))) await new Promise(r => setTimeout(r, o.slow as number));
    return a;
  }) as any;
  let lost = o.slow === "never";
  b.fail = (m, body) => m === "sendMessage" && /^⏳/.test(String(body.text)) && lost ? (lost = false, "network" as any) : undefined;
  try {
    b.start(); await b.pass(2000);
    b.agent = () => [{after: 300_000, say: "не дойдёт"}];
    const first = b.say(MIRA, "@bot первый вопрос", {}, GROUP), t = b.threads.get("thr_group")!;
    for (let i = 0; i < 100 && !t.turn; i++) await b.pass(100);
    await b.pass(o.cutAt);
    const turn = t.turn!; assert.ok(turn, "the turn has begun");
    await o.before?.(b, first);
    await b.stop();
    const down = () => {   // as BB writes it when the whole of it went down
      (b as any).end(t, turn, "interrupted");
      (b as any).event(t, "system/error", {code: "thread_command_failed", message: "Thread interrupted because the host daemon disconnected"});
      (b as any).event(t, "system/thread/interrupted", {reason: "host-daemon-restarted"});
    };
    if (!o.late) down();
    await b.restart();
    if (o.late) { await b.pass(o.late, 100); down(); }
    b.agent = () => [{after: 5000, say: "Ответ."}];
    await b.pass(58_000 - (o.late ?? 0));
    const second = o.asks === false ? undefined : b.say(MIRA, "@bot второй вопрос", {}, GROUP);
    await b.pass(300_000, 500);
    const all = b.seen["чат " + GROUP] as any[], gone = new Set(all.filter(m => m.method === "deleteMessage").map(m => m.message_id));
    const sent = all.filter(m => m.method === "sendMessage"), line = (m: any) => /^⏳/.test(m.text);
    return {first, second, answers: sent.filter(m => !line(m)).map(m => m.reply_parameters?.message_id).sort(), left: sent.filter(m => line(m) && !gone.has(m.id)).length};
  } finally { await b.close(); }
}
const matrix = process.env.ALL ? {slow: [0, 1000, 5000, 20_000], late: [0, 500, 2000, 4000], cutAt: [500, 6000], asks: [true, false]}
  : {slow: [0, 1000, 3000, 65_000], late: [0, 2000], cutAt: [500, 6000], asks: [true]};
for (const slow of matrix.slow) for (const late of matrix.late) for (const cutAt of matrix.cutAt) for (const asks of matrix.asks)
  test(`the turn is cut ${cutAt} ms after its start, known ${late} ms after the restart, the number of «⏳» comes in ${slow} ms${asks ? "" : ", nobody writes"}`, async () => {
    const r = await cut({slow, late, cutAt, asks});
    assert.deepEqual(r.answers, asks ? [r.first, r.second].sort() : [r.first]);
    assert.equal(r.left, 0, "no «⏳» stays");
  });
for (const cutAt of [500, 6000]) test(`the number of the «⏳» line is never known, the turn is cut at ${cutAt} ms: both questions are answered once`, async () => {
  const r = await cut({slow: "never", cutAt});
  assert.deepEqual(r.answers, [r.first, r.second].sort());
  assert.equal(r.left, 0, "no «⏳» stays");
});
for (const slow of [0, 3000, "never"] as const) test(`the agent answered before the turn was cut off, the number of «⏳» comes in ${slow}: no second answer`, async () => {
  const r = await cut({slow, cutAt: 6000, before: async (b, first) => {
    const sent = await b.cli("thr_group", "send", "--chat", String(GROUP), "--reply-to", String(first), "--text", "Уже ответил.");
    assert.equal(sent.exitCode ?? 0, 0, String(sent.stderr));
  }});
  assert.deepEqual(r.answers, [r.first, r.second].sort());
});
