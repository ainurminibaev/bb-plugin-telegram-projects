// What goes between the bridge and an adapter's plugin, checked on both sides. This file is built into both plugins, so it
// asks for no package of its own: each side gives the zod it has.
import type {z as Zod} from "zod";
import {channelCalls, type Channel, type ChannelEvent} from "./channel";

export function wire(z: typeof Zod) {
  /** The adapter's side of the wire: one method, the operation's name and its input as plain JSON. */
  const channelCallInput = z.object({op: z.enum(channelCalls), input: z.unknown()}).strict();
  /** How an adapter introduces itself to the bridge. */
  const channelHello = z.object({
    name: z.string().regex(/^[a-z][a-z0-9]{1,15}$/).refine(n => !["telegram", "thread", "registry", "plugin", "own", "operation"].includes(n), "a name of the bridge itself"), title: z.string().min(1).max(40),
    capabilities: z.object({buttons: z.boolean(), edit: z.boolean(), remove: z.boolean(), reactions: z.boolean(),
      cleanRemove: z.boolean(), numericIds: z.boolean(), maxTextLength: z.number().int().min(100), maxFileBytes: z.number().int().min(0)}).strict(),
    /** How the search for mentions goes; said only to a bridge that has asked for it. */
    seek: z.object({waiting: z.number().int().min(0), resting: z.boolean()}).strict().optional(),
  }).strict();

  /** Milliseconds: a time in seconds would put the message into 1970. */
  const moment = z.number().int().min(1_000_000_000_000);
  const text = z.string().max(100_000), id = z.string().min(1).max(200);
  const place = z.object({chat: id, topic: id, direct: z.literal(true).optional()}).strict();
  const person = z.object({id, name: z.string().max(200).optional(), bot: z.literal(true).optional(), external: z.literal(true).optional()}).strict();
  /** What comes from another plugin is checked before anything is stored. */
  const channelEvent: Zod.ZodType<ChannelEvent> = z.discriminatedUnion("type", [
    z.object({type: z.literal("message"), place, title: z.string().max(255).optional(), about: z.object({type: id, id, kind: z.string().max(40).optional()}).strict().optional(), id, at: moment, from: person, text,
      attachments: z.array(z.object({kind: z.enum(["file", "image", "voice", "video"]), ref: id, name: z.string().max(255).optional(),
        size: z.number().int().min(0).optional(), mime: z.string().max(200).optional(), seconds: z.number().min(0).optional()}).strict()).max(20).optional(),
      replyTo: z.object({id, from: id.optional(), text: text.optional()}).strict().optional(), forwardedFrom: z.string().max(200).optional(),
      mentions: z.array(id).max(200).optional(), onlyQuoted: z.literal(true).optional()}).strict(),
    z.object({type: z.literal("edit"), place, id, at: moment, from: person, text}).strict(),
    z.object({type: z.literal("delete"), place, id}).strict(),
    z.object({type: z.literal("button"), place, id, messageId: id, from: person, data: z.string().max(200)}).strict(),
    z.object({type: z.literal("member"), place, title: z.string().max(255).optional(), id, at: moment, person, joined: z.boolean(), by: person.optional()}).strict(),
    z.object({type: z.literal("stranger"), place, id, at: moment, from: person, outside: z.literal(true).optional()}).strict(),
    z.object({type: z.literal("results"), place, title: z.string().max(255).optional(), about: z.object({type: id, id, kind: z.string().max(40).optional()}).strict(), id, at: moment, from: person, text: text.min(1)}).strict(),
  ]);
  return {channelCallInput, channelHello, channelEvent};
}

/** What an adapter's plugin does with an incoming call. */
export const serveChannel = (channel: Channel) => async (request: {op: (typeof channelCalls)[number]; input?: unknown}): Promise<unknown> =>
  await (channel[request.op] as (input: unknown) => Promise<unknown>)(request.input) ?? null;
