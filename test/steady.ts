import {createHash} from "node:crypto";

/** Random and clock values out of the record; everything else is compared as it is. The same id keeps the same name. */
export function steady(value: {log: unknown[]; state: unknown[]}, dir: string) {
  const names = new Map<string, string>();
  const id = (raw: string) => { if (!names.has(raw)) { names.set(raw, `<id${names.size / 2 + 1}>`); names.set(raw.slice(0, 8), names.get(raw)! + "/8"); } return names.get(raw)!; };
  const text = (t: string) => t.replaceAll(dir, "<dir>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id)
    .replace(/(?<=aa:[cen]:)[0-9a-f]{24}(?![0-9a-z])/g, long => { if (!names.has(long)) names.set(long, `<hex${names.size}>`); return names.get(long)!; })
    .replace(/(?<=bb:)[0-9a-f]{20}(?![0-9a-z])/g, long => { if (!names.has(long)) names.set(long, `<hex${names.size}>`); return names.get(long)!; })
    .replace(/(?<![0-9a-z])(?!(.)\1{7})[0-9a-f]{8}(?![0-9a-z])/g, short => { if (!names.has(short)) names.set(short, `<hex${names.size}>`); return names.get(short)!; })
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<iso>").replace(/(?<!\d)(1[6-9]|2[01])\d{11}(?!\d)/g, "<ms>").replace(/(?<!\d)(1[6-9]|2[01])\d{8}(?!\d)/g, "<s>");
  // A long text is compared whole but kept short in the file.
  const brief = (t: string) => t.length <= 600 ? t : `${t.slice(0, 120)}… <${t.length} знаков, ${createHash("sha256").update(t).digest("hex").slice(0, 12)}>`;
  const walk = (v: any): unknown => typeof v === "string" ? brief(text(v))
    : typeof v === "number" ? (Math.abs(v) > 1.6e9 && Math.abs(v) < 2.2e12 ? text(String(v)) : v)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)])) : v;
  // Keys with random ids are put in order by everything but those ids.
  const mask = (v: unknown) => JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|(?<![0-9a-z])[0-9a-f]{8}(?![0-9a-z])|\d{10,}/g, "*");
  const {log, state} = JSON.parse(JSON.stringify(value));
  const seen = walk(log);   // the calls name the ids first, in the order they happened
  const by = (f: (x: any) => string) => (a: any, b: any) => { const x = f(a), y = f(b); return x < y ? -1 : x > y ? 1 : 0; };
  return {log: seen, state: (state.sort(by(mask)).map(walk)).sort(by(x => JSON.stringify(x)))};
}
