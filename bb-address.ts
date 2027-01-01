// The address people open BB by. Without one the bot sends no links to BB at all: a wrong link is worse than none.

// Up to 0.9.132 this address of somebody else's BB was the setting's default and could be saved with it.
const OLD_DEFAULT = "vechkasov.getbb.app";

/** The setting's address, else BB's own; undefined — there is none a person could open. */
export function bbAddress(set: unknown, own?: unknown): string | undefined {
  const usable = (value: unknown, old: boolean) => {
    let url: URL;
    try { url = new URL(String(value ?? "").trim()); } catch { return undefined; }
    const local = /^(localhost|.*\.localhost|127\..*|0\.0\.0\.0|\[::1\])$/.test(url.hostname);
    return url.protocol === "https:" && !local && !(old && url.hostname === OLD_DEFAULT) ? url.origin : undefined;
  };
  return usable(set, true) ?? usable(own, false);
}
