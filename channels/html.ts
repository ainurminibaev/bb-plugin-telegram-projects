/** Splits formatted text at a visible length: open tags are closed at the cut and opened again after it; at a line or a word when possible. */
export function splitHtml(html: string, limit: number): string[] {
  const out: string[] = [];
  let part = "", visible = 0;
  const open: {name: string; tag: string}[] = [];
  let soft: {part: string; at: number; open: {name: string; tag: string}[]} | undefined;
  const close = (tags: typeof open) => [...tags].reverse().map(t => `</${t.name}>`).join("");
  for (const token of html.match(/<[^>]+>|&(?:#x?[0-9a-f]+|[a-z]+);|[^<&]|[<&]/giu) ?? []) {
    if (token.length > 1 && token[0] === "<") {
      part += token;
      const name = /^<\/?([a-z-]+)/i.exec(token)?.[1] ?? "";
      if (token[1] === "/") open.splice(open.map(t => t.name).lastIndexOf(name), 1);
      else open.push({name, tag: token});
      continue;
    }
    if (visible >= limit) {
      // The last break of the second half of this part, otherwise right here.
      const cut = soft && soft.at > limit / 2 ? soft : {part, at: visible, open: [...open]};
      out.push(cut.part.trimEnd() + close(cut.open));
      part = cut.open.map(t => t.tag).join("") + part.slice(cut.part.length).trimStart();
      visible -= cut.at;
      soft = undefined;
    }
    part += token; visible++;
    if (/\s/.test(token)) soft = {part, at: visible, open: [...open]};
  }
  if (part.replace(/<[^>]+>/g, "").trim()) out.push(part);
  return out;
}
