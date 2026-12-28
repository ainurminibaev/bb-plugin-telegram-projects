/**
 * The portal has no way to write a mark as plain text, so a mark that came with the words — a link that answers for the one
 * who pressed it, a file of the Drive, a call to everybody — gets an invisible character inside and stays words. Naming one
 * person of the portal is left: that is how a colleague is called.
 */
export const plain = (text: string) => text.replace(/\[(?=[/*a-z]|$)/gi, "[\u200b")
  .replace(/\[\u200bUSER=(\d+)\]([^\[\]]{1,200})\[\u200b\/USER\]/g, "[USER=$1]$2[/USER]");

/** The bridge's words for a message (<b> <i> <u> <s> <code> <pre> <blockquote> <a>) in the portal's own marks. */
export function toBb(html: string): string {
  let quote = 0;
  const out = html.split(/(<[^>]+>)/).map(piece => {
    const tag = /^<(\/?)([a-z]+)([^>]*)>$/.exec(piece);
    if (!tag) { const text = plain(entities(piece)); return quote ? text.replace(/\n/g, "\n>>") : text; }
    const [, close, name, rest] = tag;
    if (["b", "i", "u", "s"].includes(name)) return `[${close}${name.toUpperCase()}]`;
    if (name === "pre") return `[${close}CODE]`;
    if (name === "code") return "";
    if (name === "blockquote") { quote += close ? -1 : 1; return close ? "\n" : "\n>>"; }
    if (name === "a") return close ? "[/URL]" : `[URL=${entities(/href="([^"]*)"/.exec(rest)?.[1] ?? "").replace(/[\[\]]/g, encodeURIComponent)}]`;
    return "";
  }).join("");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}
const entities = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** The portal cuts a longer message without a word: what was quoted may have lost its end. */
export const MESSAGE_MAX = 20_000;
/**
 * Without what the author only quotes or shows as code: a mention there calls nobody. All from where the first quote begins
 * to where the last one ends is not counted, own words between two quotes neither: what is quoted is another's text and may
 * hold any marks, so their pairs cannot be trusted. A line of dashes begins and ends a quote wherever it stands.
 */
export function ownWords(source: string) {
  const text = source.replace(/\[BR\]|#BR#/gi, "\n"), cut = source.length >= MESSAGE_MAX;
  const without = (from: number | undefined, to: number | undefined) => from === undefined ? [] : cut ? [[from, text.length]] : to !== undefined && to > from ? [[from, to]] : [];
  const closing = [...text.matchAll(/\[\/(?:CODE|QUOTE)\]/gi)].at(-1), rules = [...text.matchAll(/-{50,}/g)], last = rules.at(-1);
  const gone = [...without(text.match(/\[(?:CODE|QUOTE)[\]=\s]/i)?.index, closing && closing.index + closing[0].length),
    ...without(rules[0]?.index, rules.length > 1 && last ? last.index + last[0].length : undefined),
    ...[...text.matchAll(/^[ \t]*>>.*$/gm)].map(line => [line.index, line.index + line[0].length])].sort((a, b) => a[0] - b[0]);
  let out = "", at = 0;
  for (const [from, to] of gone) { if (from > at) out += text.slice(at, from) + " "; at = Math.max(at, to); }
  return out + text.slice(at);
}
/** A message of the portal as words, with the accounts it mentions. «Everybody» is not a mention of the agent. */
export function fromBb(text: string): {text: string; mentions: string[]} {
  const mentions: string[] = [];
  const words = text
    .replace(/\[USER=(\d{1,20})(?!\d)[^\]]*\]([\s\S]*?)\[\/USER\]/gi, (_, id: string, name: string) => { if (!mentions.includes(id)) mentions.push(id); return "@" + name; })
    .replace(/\[(?:CHAT|CONTEXT|SEND|PUT|CALL)=[^\]]*\]([\s\S]*?)\[\/(?:CHAT|CONTEXT|SEND|PUT|CALL)\]/gi, "$1")
    .replace(/\[URL=([^\]]+)\]([\s\S]*?)\[\/URL\]/gi, (_, url: string, name: string) => name === url || !name ? url : `${name} (${url})`)
    .replace(/\[BR\]/gi, "\n")
    .replace(/\[\/?(?:B|I|U|S|CODE|URL|SIZE|COLOR|QUOTE)(?:=[^\]]*)?\]/gi, "");
  return {text: words, mentions};
}
