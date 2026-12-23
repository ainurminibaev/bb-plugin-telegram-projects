import {createHash} from "node:crypto";
import {defineRpcContract, type BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {channelCallInput, serveChannel} from "../channels/remote";
import {BitrixChannel, type Open} from "./bitrix";
import {Portal, PortalError} from "./portal";

/** The Bitrix24 channel: an adapter only. Who may ask and what may be shown is decided by the bridge. */
export default async function plugin(bb: BbPluginApi, test: {fetch?: typeof fetch; idleMs?: number; gapMs?: number; connectMs?: number} = {}) {
  const settings = bb.settings.define({
    receive: {type: "boolean", label: "Получать сообщения портала (включает накопление событий у учётной записи агента)", default: false},
    webhook: {type: "string", secret: true, label: "Входящий вебхук учётной записи агента (права: im, user, disk)"},
    bridge: {type: "string", label: "Плагин моста", default: "telegram-projects"},
  });
  const webhook = async () => String((await settings.get()).webhook ?? "").trim();
  const warn = (line: string) => bb.log.warn("Bitrix24: " + line);
  const portal = new Portal({webhook, fetch: test.fetch, gapMs: test.gapMs});
  const channel = new BitrixChannel(portal, {get: key => bb.storage.kv.get(key), set: (key, value) => bb.storage.kv.set(key, value), delete: key => bb.storage.kv.delete(key), list: prefix => bb.storage.kv.list(prefix)}, warn);
  const serve = serveChannel(channel);
  bb.rpc.register(defineRpcContract({channelCall: {input: channelCallInput, output: z.unknown()}}), {
    channelCall: async (request, ctx) => {
      const caller = ctx.experimental_caller;
      if (caller.kind !== "plugin" || caller.pluginId !== (await settings.get()).bridge) throw Error("channel_caller_not_allowed");
      return await serve(request) as never;
    },
  }, {experimental_discoverable: false});

  const ask = async (method: string, input: object, outputSchema: z.ZodType) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([bb.sdk.plugins.callRpc({pluginId: (await settings.get()).bridge, method, input: input as never, outputSchema: outputSchema as never}) as Promise<any>,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error("bridge_timeout")), 30_000); })]);
    } finally { clearTimeout(timer); }
  };
  /** The account behind the webhook, as a print of it: the address itself is a secret and is kept only in the settings. */
  const account = async () => createHash("sha256").update((await webhook()).replace(/\/$/, "")).digest("hex").slice(0, 16);
  const kv = bb.storage.kv;
  bb.background.service("bitrix", {
    async start(signal) {
      portal.signal = signal;
      let open: Open | undefined, connected = 0, tidied = Date.now(), failures = 0, told = "";
      const pause = (ms: number) => new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, ms); signal.addEventListener("abort", done, {once: true});
      });
      while (!signal.aborted) {
        let more = false;
        try {
          if (!(await settings.get()).receive) {
            open = undefined;
            // Switched off here, collecting stops on the portal too: nobody would take the events.
            if (await kv.get("subscribed")) { await channel.unsubscribe(); await kv.delete("subscribed"); }
            failures = 0; await pause(test.idleMs ?? 5000); continue;
          }
          const now = await account();
          if (await kv.get("account") !== now) {
            if (await kv.get("subscribed")) warn("the webhook was changed while receiving was on: the former account keeps collecting events until it is unsubscribed");
            open = undefined; await channel.forget(); await kv.delete("subscribed"); await kv.set("account", now);
          }
          // Often enough for a chat opened now not to lose its messages: events of places that are not open are gone.
          if (!open || Date.now() - connected > (test.connectMs ?? 10_000)) {
            const self = await channel.self();
            const allowed = await ask("channelConnect", {hello: {name: channel.name, title: channel.title, capabilities: channel.capabilities}, self: {id: self.id, name: self.name}},
              z.object({owner: z.string(), chats: z.array(z.string())})) as Open;
            // Only when the bridge has let this channel in: events are not collected for nobody. Marked before it is asked, so
            // that switching off undoes it even if the answer was lost; repeated, for the portal may have dropped it.
            if (!open) { await kv.set("subscribed", true); await channel.subscribe(); }
            open = allowed; connected = Date.now();
          }
          more = await channel.take(open, events => ask("channelEvents", {name: channel.name, events}, z.object({taken: z.literal(true)})));
          if (Date.now() - tidied > 3600_000) { tidied = Date.now(); open = undefined; await channel.tidy(); }
          failures = 0; told = "";
        } catch (error) {
          if (signal.aborted) return;
          open = undefined; failures++;
          // Codes only: the words of another's error may hold the words of a message.
          const code = error instanceof PortalError ? error.code : /^[a-z][a-z_]{2,60}/.exec(String((error as Error)?.message ?? ""))?.[0];
          const said = code ?? "bridge_error";
          if (said !== told) { told = said; warn(said); }
        }
        if (!more) await pause(Math.min((test.idleMs ?? 2000) * 2 ** Math.min(failures, 5), 60_000));
      }
    },
  });
}
