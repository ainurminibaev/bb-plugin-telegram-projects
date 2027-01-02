import type Database from "better-sqlite3";
import type {Store} from "./model";

/**
 * The bridge's records in its own base. They are read and written many times a second, so each query is prepared once. The
 * bounds of a list are a range, not GLOB: with a bound pattern SQLite plans the query anew at every call.
 */
export function stateStore(db: Database.Database): Required<Pick<Store, "get" | "put" | "del" | "list" | "unsent" | "atomic">> {
  const get = db.prepare("SELECT value FROM state WHERE key=?"), del = db.prepare("DELETE FROM state WHERE key=?"),
    put = db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"),
    list = db.prepare("SELECT key,value FROM state WHERE key>=? AND key<? ORDER BY key"),
    unsent = db.prepare("SELECT key,value FROM state WHERE key>='chat:out:' AND key<'chat:out;' AND COALESCE(json_extract(value,'$.sentId'),0)=0 ORDER BY key");
  const read = <T>(rows: unknown[]) => (rows as {key: string; value: string}[]).map(r => ({key: r.key, value: JSON.parse(r.value) as T}));
  return {
    get<T>(key: string) { const r = get.get(key) as {value: string} | undefined; return r ? JSON.parse(r.value) as T : undefined; },
    put(key, value) { put.run(key, JSON.stringify(value)); },
    del(key) { del.run(key); },
    list<T>(prefix: string) { return read<T>(list.all(prefix, prefix + "\u{10FFFF}")); },   // greater than any character a key has
    unsent<T>() { return read<T>(unsent.all()); },
    atomic(fn) { db.transaction(fn)(); },
  };
}
