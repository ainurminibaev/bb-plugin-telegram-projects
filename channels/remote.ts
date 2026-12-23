import type {BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {channelCalls, type Capabilities, type Channel, type ChannelEvent} from "./channel";

/** The adapter's side of the wire: one method, the operation's name and its input as plain JSON. */
export const channelCallInput = z.object({op: z.enum(channelCalls), input: z.unknown()}).strict();
/** How an adapter introduces itself to the bridge. */
export const channelHello = z.object({
  name: z.string().regex(/^[a-z][a-z0-9]{1,15}$/).refine(n => !["telegram", "thread", "registry", "plugin"].includes(n), "a name of the bridge itself"), title: z.string().min(1).max(40),
  capabilities: z.object({buttons: z.boolean(), edit: z.boolean(), remove: z.boolean(), reactions: z.boolean(),
    cleanRemove: z.boolean(), numericIds: z.boolean(), maxTextLength: z.number().int().min(100), maxFileBytes: z.number().int().min(0)}).strict(),
}).strict();

/** Milliseconds: a time in seconds would put the message into 1970. */
const moment = z.number().int().min(1_000_000_000_000);
const text = z.string().max(100_000), id = z.string().min(1).max(200);
const place = z.object({chat: id, topic: id, direct: z.literal(true).optional()}).strict();
const person = z.object({id, name: z.string().max(200).optional(), bot: z.literal(true).optional(), external: z.literal(true).optional()}).strict();
/** What comes from another plugin is checked before anything is stored. */
export const channelEvent: z.ZodType<ChannelEvent> = z.discriminatedUnion("type", [
  z.object({type: z.literal("message"), place, title: z.string().max(255).optional(), id, at: moment, from: person, text,
    attachments: z.array(z.object({kind: z.enum(["file", "image", "voice", "video"]), ref: id, name: z.string().max(255).optional(),
      size: z.number().int().min(0).optional(), mime: z.string().max(200).optional(), seconds: z.number().min(0).optional()}).strict()).max(20).optional(),
    replyTo: z.object({id, from: id.optional(), text: text.optional()}).strict().optional(), forwardedFrom: z.string().max(200).optional(),
    mentions: z.array(id).max(200).optional()}).strict(),
  z.object({type: z.literal("edit"), place, id, at: moment, from: person, text}).strict(),
  z.object({type: z.literal("delete"), place, id}).strict(),
  z.object({type: z.literal("button"), place, id, messageId: id, from: person, data: z.string().max(200)}).strict(),
  z.object({type: z.literal("member"), place, title: z.string().max(255).optional(), id, at: moment, person, joined: z.boolean(), by: person.optional()}).strict(),
  z.object({type: z.literal("stranger"), place, id, at: moment, from: person}).strict(),
]);

const replies: Record<(typeof channelCalls)[number], z.ZodType> = (() => {
  const receipt = z.union([z.object({ok: z.literal(true), id}), z.object({ok: z.literal(false), unknown: z.literal(true), reason: z.string()}),
    z.object({ok: z.literal(false), unknown: z.literal(false).optional(), reason: z.string(), retryAfter: z.number().optional(),
      code: z.enum(["rights", "forbidden", "format", "rate", "missing", "unsupported", "too_large", "failed", "unavailable"])})]);
  return {self: person, send: receipt, edit: receipt, remove: receipt, react: receipt, working: z.unknown(), member: z.boolean(),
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

/** What an adapter's plugin does with an incoming call. */
export const serveChannel = (channel: Channel) => async (request: z.infer<typeof channelCallInput>): Promise<unknown> =>
  await (channel[request.op] as (input: unknown) => Promise<unknown>)(request.input) ?? null;
