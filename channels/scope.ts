import {AsyncLocalStorage} from "node:async_hooks";
import type {Store, Telegram} from "../model";

/**
 * The bridge's common part gets everything about a messenger from outside: the store, who the owner and the agent are
 * (records of that store) and the transport. For another channel the same code runs inside that channel's scope and gets
 * the channel's own. Outside any scope — always so in Telegram — nothing changes and nothing is asked of a channel.
 */
export type ChannelScope = {name: string; store: Store; transport: (chat: number) => Telegram;
  /** The SDK that names this channel, not Telegram, in the words the bridge writes for the agent. */
  agentSdk: <S extends {threads: any}>(sdk: S) => S};
const current = new AsyncLocalStorage<ChannelScope>();
export const channelScope = () => current.getStore();
export const inChannel = <T>(scope: ChannelScope, run: () => T): T => current.run(scope, run);

/** The store the plugin works with: Telegram's own, or the part of the channel whose scope this code runs in. */
export function scopedStore(base: Store): Store {
  const at = () => current.getStore()?.store ?? base;
  return {
    get waiting() { return at().waiting; },
    set waiting(value) { base.waiting = value; },   // the waiting marks are Telegram's only
    get findTopicHistory() { return at().findTopicHistory; },
    get channel() { return at().channel; },
    get: key => at().get(key),
    put: (key, value) => at().put(key, value),
    del: key => at().del(key),
    list: prefix => at().list(prefix),
    atomic: fn => at().atomic(fn),
    atomicBusyExact: fn => { const s = at(); (s.atomicBusyExact ?? s.atomic).call(s, fn); },
  };
}
