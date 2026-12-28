import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {channelCalls, type Capabilities, type Channel} from "./channel";
import {wire} from "./wire";

/** The bridge's side of the wire. */
export const {channelCallInput, channelHello, channelEvent} = wire(z);
export {serveChannel} from "./wire";

const replies: Record<(typeof channelCalls)[number], z.ZodType> = (() => {
  const id = z.string().min(1).max(200), person = z.object({id, name: z.string().max(200).optional(), bot: z.literal(true).optional(), external: z.literal(true).optional()}).strict();
  const receipt = z.union([z.object({ok: z.literal(true), id}), z.object({ok: z.literal(false), unknown: z.literal(true), reason: z.string()}),
    z.object({ok: z.literal(false), unknown: z.literal(false).optional(), reason: z.string(), retryAfter: z.number().optional(),
      code: z.enum(["rights", "forbidden", "format", "rate", "missing", "unsupported", "too_large", "failed", "unavailable"])})]);
  return {self: person, send: receipt, edit: receipt, remove: receipt, react: receipt, working: z.unknown(), member: z.boolean(),
    people: z.union([z.object({people: z.array(person).max(20_000)}), z.object({gone: z.literal(true)})]),
    history: z.union([z.object({messages: z.array(z.object({id, at: z.number(), from: person, text: z.string().max(100_000), files: z.array(z.string().max(255)).max(50).optional()})).max(200)}),
      z.object({refused: z.enum(["missing", "unsupported"])})]),
    staff: z.object({people: z.array(z.object({id, name: z.string().max(400), position: z.string().max(400).optional(), external: z.literal(true).optional(),
      departments: z.array(z.object({id, name: z.string().max(400)}).strict()).max(50)}).strict()).max(20_000)}),
    message: z.union([z.object({event: channelEvent.refine(e => e.type === "message")}), z.object({refused: z.literal("missing")})]),
    fetch: z.union([z.object({path: z.string(), size: z.number()}), z.object({refused: z.enum(["too_large", "missing"])})])};
})();
const sending = new Set(["send", "edit", "remove", "react"]);
/** BB refused the call before the adapter's code ran, so nothing was sent. Any other break may have come after sending. */
const notReached = new Set(["not_found", "forbidden", "invalid_input", "invalid_json", "unknown_method"]);

/** A channel whose adapter is another plugin. A call that broke after leaving is «unknown» for a send, never a plain failure. */
export function remoteChannel(plugins: BbPluginApi["sdk"]["plugins"], pluginId: string, hello: {name: string; title: string; capabilities: Capabilities}, timeoutMs = 60_000): Channel {
  const call = async (op: (typeof channelCalls)[number], input: unknown): Promise<any> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A big file goes for minutes; given up earlier, it would be «unknown» though it arrives.
    const wait = op === "fetch" || op === "send" && (input as {file?: unknown}).file ? timeoutMs * 6 : timeoutMs;
    try {
      return await Promise.race([
        plugins.callRpc({pluginId, method: "channelCall", input: {op, input: input ?? {}} as never, outputSchema: replies[op]}),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error("channel_timeout")), wait); }),
      ]);
    } catch (error) {
      const reason = String((error as Error)?.message ?? error).slice(0, 300);
      if (sending.has(op)) return notReached.has(String((error as {code?: unknown})?.code)) ? {ok: false, code: "unavailable", reason} : {ok: false, unknown: true, reason};
      if (op === "working") return undefined;
      throw error;
    } finally { clearTimeout(timer); }
  };
  return {...hello, ...Object.fromEntries(channelCalls.map(op => [op, (input: unknown) => call(op, input)]))} as unknown as Channel;
}
