/** The parts of a question that carry other messages of the chat. */
type Question = {messageId: number; text: string; /** Pieces of the text the bridge put there. */ added?: string[]; examples?: {messageId: number}[]; precedingExamples?: {messageId: number}[]};

/**
 * The question without the messages deleted by their authors since it was composed: their lines among the quoted ones, in
 * whatever wording stood there, and their files. The same object when nothing of them is in it.
 */
export function withoutDeleted<T extends Question>(route: T, deleted: (message: number) => boolean): T {
  let changed = false;
  const kept = <F extends {messageId: number}>(files: F[] | undefined) => {
    const left = files?.filter(f => !deleted(f.messageId));
    if (left?.length !== files?.length) changed = true;
    return left;
  };
  const cut = (text: string) => text.split("\n").map(row => {
    if (!row.startsWith('[{"id":')) return row;
    let lines: any;
    try { lines = JSON.parse(row); } catch { return row; }
    // The block of the chat's lines as the intake writes it, not somebody's own list.
    if (!Array.isArray(lines) || !lines.every(l => Number.isSafeInteger(l?.id) && Number.isSafeInteger(l.sender) && typeof l.text === "string")) return row;
    const left = lines.filter(l => !deleted(l.id));
    if (left.length === lines.length) return row;
    changed = true;
    return JSON.stringify(left);
  }).join("\n");
  const text = cut(route.text), added = route.added?.map(cut);
  const examples = kept(route.examples), precedingExamples = kept(route.precedingExamples);
  return changed ? {...route, text, ...(added && {added}), ...(examples && {examples}), ...(precedingExamples && {precedingExamples})} : route;
}
