import type { Store } from "./model";

export const nextKey = (threadId: string) => "thread:successor:" + threadId;
/** The thread that goes on with this one's conversation after its session was lost (lost-session.ts); itself when there is none. */
export function successor(store: Store, threadId: string) {
  let id = threadId;
  for (let i = 0, next; i < 50 && (next = store.get<string>(nextKey(id))); i++) id = next;
  return id;
}
