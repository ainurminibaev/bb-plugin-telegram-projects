import {AsyncLocalStorage} from "node:async_hooks";
import type {Store, Telegram} from "../model";

/**
 * The bridge's common part gets everything about a messenger from outside: the store, who the owner and the agent are
 * (records of that store) and the transport. For another channel the same code runs inside that channel's scope and gets
 * the channel's own. Outside any scope — always so in Telegram — nothing changes and nothing is asked of a channel.
 */
export type ChannelScope = {name: string; title: string; store: Store; transport: (chat: number) => Telegram};
const current = new AsyncLocalStorage<ChannelScope>();
export const channelScope = () => current.getStore();
/** The messenger's name in the bridge's own words. Put where the words are written, so nobody else's are ever rewritten. */
export const messengerName = () => current.getStore()?.title ?? "Telegram";
export const inChannel = <T>(scope: ChannelScope, run: () => T): T => current.run(scope, run);

/** The store the plugin works with: Telegram's own, or the part of the channel whose scope this code runs in. */
export function scopedStore(base: Store): Store {
  const at = () => current.getStore()?.store ?? base;
  return {
    get waiting() { return at().waiting; },
    set waiting(value) { base.waiting = value; },   // the waiting marks are Telegram's only
    get findTopicHistory() { return at().findTopicHistory; },
    get topicArchive() { return base.topicArchive; },   // one archive for all channels; it asks this store whose thread it is
    get channel() { return at().channel; },
    get: key => at().get(key),
    put: (key, value) => at().put(key, value),
    del: key => at().del(key),
    list: prefix => at().list(prefix),
    unsent: () => { const s = at(); return (s.unsent ? s.unsent() : s.list("chat:out:")) as any; },
    atomic: fn => at().atomic(fn),
  };
}

/** In the installation's own store: which channel the conversation of this thread belongs to. */
export const channelThreadKey = (thread: string) => "channel:thread:" + thread;
