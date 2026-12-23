import {defineRpcContract, type BbPluginApi} from "@get-bb/plugin-sdk";
import {z} from "zod";
import {channelCallInput, serveChannel} from "../channels/remote";
import {BitrixChannel, type Open} from "./bitrix";
import {Portal, PortalError} from "./portal";

/** The Bitrix24 channel: an adapter only. Who may ask and what may be shown is decided by the bridge. */
export default async function plugin(bb: BbPluginApi, test: {fetch?: typeof fetch; idleMs?: number; gapMs?: number} = {}) {
  const settings = bb.settings.define({
    receive: {type: "boolean", label: "Получать сообщения портала (включает накопление событий у учётной записи агента)", default: false},
    webhook: {type: "string", secret: true, label: "Входящий вебхук учётной записи агента (права: im, user, disk)"},
    bridge: {type: "string", label: "Плагин моста", default: "telegram-projects"},
  });
  const portal = new Portal({webhook: async () => String((await settings.get()).webhook ?? ""), fetch: test.fetch, gapMs: test.gapMs});
  const channel = new BitrixChannel(portal, {get: key => bb.storage.kv.get(key), set: (key, value) => bb.storage.kv.set(key, value), delete: key => bb.storage.kv.delete(key), list: prefix => bb.storage.kv.list(prefix)});
  const serve = serveChannel(channel);
  bb.rpc.register(defineRpcContract({channelCall: {input: channelCallInput, output: z.unknown()}}), {
    channelCall: async (request, ctx) => {
      const caller = ctx.experimental_caller;
      if (caller.kind !== "plugin" || caller.pluginId !== (await settings.get()).bridge) throw Error("channel_caller_not_allowed");
      return await serve(request) as never;
    },
  }, {experimental_discoverable: false});

  const ask = async (method: string, input: object, outputSchema: z.ZodType) =>
    bb.sdk.plugins.callRpc({pluginId: (await settings.get()).bridge, method, input: input as never, outputSchema: outputSchema as never}) as Promise<any>;
  bb.background.service("bitrix", {
    async start(signal) {
      let open: Open | undefined, connected = 0, tidied = 0, failures = 0, told = "";
      const pause = (ms: number) => new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, ms); signal.addEventListener("abort", done, {once: true});
      });
      while (!signal.aborted) {
        let more = false;
        try {
          if (!(await settings.get()).receive) {
            // Switched off here, collecting stops on the portal too: nobody would take the events.
            if (await bb.storage.kv.get("subscribed")) { await channel.unsubscribe(); await bb.storage.kv.delete("subscribed"); }
            open = undefined; await pause(test.idleMs ?? 5000); continue;
          }
          if (!open || Date.now() - connected > 60_000) {
            const self = await channel.self();
            open = await ask("channelConnect", {hello: {name: channel.name, title: channel.title, capabilities: channel.capabilities}, self: {id: self.id, name: self.name}},
              z.object({owner: z.string(), chats: z.array(z.string())})) as Open;
            connected = Date.now();
          }
          // Only when the bridge has let this channel in: events are not collected for nobody.
          if (!await bb.storage.kv.get("subscribed")) { await channel.subscribe(); await bb.storage.kv.set("subscribed", true); }
          more = await channel.take(open, events => ask("channelEvents", {name: channel.name, events}, z.object({taken: z.literal(true)})));
          if (Date.now() - tidied > 3600_000) { tidied = Date.now(); await channel.tidy(); }
          failures = 0; told = "";
        } catch (error) {
          if (signal.aborted) return;
          open = undefined; failures++;
          const said = error instanceof PortalError ? error.code : String((error as Error)?.message ?? error).slice(0, 120);
          if (said !== told) { told = said; bb.log.warn("Bitrix24: " + said); }
        }
        if (!more) await pause(Math.min((test.idleMs ?? 2000) * 2 ** Math.min(failures, 5), 60_000));
      }
    },
  });
}
