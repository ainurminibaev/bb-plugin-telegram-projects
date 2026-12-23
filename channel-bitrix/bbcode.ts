/** The bridge's words for a message (<b> <i> <u> <s> <code> <pre> <blockquote> <a>) in the portal's own marks. */
export function toBb(html: string): string {
  let quote = 0;
  const out = html.split(/(<[^>]+>)/).map(piece => {
    const tag = /^<(\/?)([a-z]+)([^>]*)>$/.exec(piece);
    if (!tag) { const text = entities(piece); return quote ? text.replace(/\n/g, "\n>>") : text; }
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

/** A message of the portal as words, with the accounts it mentions. «Everybody» is not a mention of the agent. */
export function fromBb(text: string): {text: string; mentions: string[]} {
  const mentions: string[] = [];
  const words = text
    .replace(/\[USER=(\d+)[^\]]*\]([\s\S]*?)\[\/USER\]/gi, (_, id: string, name: string) => { if (!mentions.includes(id)) mentions.push(id); return "@" + name; })
    .replace(/\[(?:CHAT|CONTEXT|SEND|PUT|CALL)=[^\]]*\]([\s\S]*?)\[\/(?:CHAT|CONTEXT|SEND|PUT|CALL)\]/gi, "$1")
    .replace(/\[URL=([^\]]+)\]([\s\S]*?)\[\/URL\]/gi, (_, url: string, name: string) => name === url || !name ? url : `${name} (${url})`)
    .replace(/\[BR\]/gi, "\n")
    .replace(/\[\/?(?:B|I|U|S|CODE|URL|SIZE|COLOR|QUOTE)(?:=[^\]]*)?\]/gi, "");
  return {text: words, mentions};
}
