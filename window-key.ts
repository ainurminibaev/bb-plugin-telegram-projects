/** The owner's window, in the browser: its key and its signature (owner-window.ts checks them). */
export type WindowKey = {pair: CryptoKeyPair; key: {kty: "EC"; crv: "P-256"; x: string; y: string}};
const DB = "telegram-projects-window", ROOM = "keys", MINE = "mine";

function inRoom<T>(mode: IDBTransactionMode, work: (room: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((done, fail) => {
    const opening = indexedDB.open(DB, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(ROOM);
    opening.onerror = () => fail(opening.error);
    opening.onsuccess = () => {
      const db = opening.result, tx = db.transaction(ROOM, mode), asked = work(tx.objectStore(ROOM));
      tx.oncomplete = () => { db.close(); done(asked.result); };
      tx.onerror = tx.onabort = () => { db.close(); fail(tx.error); };
    };
  });
}

/** BB opened by an address without protection has no keys: such a window cannot be confirmed. */
export const canSign = () => typeof indexedDB !== "undefined" && !!globalThis.crypto?.subtle;
export const windowKey = () => inRoom<WindowKey | undefined>("readonly", room => room.get(MINE));

/** The private part cannot be read out, not even by this page. */
export async function newWindowKey(): Promise<WindowKey> {
  const pair = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
  const {x, y} = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const made: WindowKey = {pair, key: {kty: "EC", crv: "P-256", x: x!, y: y!}};
  await inRoom("readwrite", room => room.put(made, MINE));
  return made;
}

const bytes = (text: string) => new TextEncoder().encode(text);
export async function signWords({pair, key}: WindowKey, thread: string, words: string, files = 0, at = Date.now()) {
  const hash = await crypto.subtle.digest("SHA-256", bytes(words.replace(/\s+/gu, " ").trim()));
  const text = Array.from(new Uint8Array(hash), one => one.toString(16).padStart(2, "0")).join("");
  const signed = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, pair.privateKey, bytes(`bb-window\n${thread}\n${at}\n${text}\n${files}`));
  const signature = btoa(String.fromCharCode(...new Uint8Array(signed))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return {thread, key, at, text, files, signature};
}

/** Named only by these words: the question to the owner carries nothing the asker wrote. */
export function browserName(agent = navigator.userAgent) {
  const browser = /Electron|bb-desktop/i.test(agent) ? "BB" : /Edg\//.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" : /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : null;
  const system = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android" : /Mac OS X|Macintosh/.test(agent) ? "Mac" : /Windows/.test(agent) ? "Windows" : /Linux/.test(agent) ? "Linux" : null;
  return {browser, system} as const;
}
