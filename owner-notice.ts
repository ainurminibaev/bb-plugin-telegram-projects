// Уведомление владельцу из ленты треда (общий признак для любого плагина).
//
// Плагин, который знает, что произошло, сам формулирует строку для человека и кладёт её
// в payload своего extension-элемента ленты: `ownerNotice: { text }`. Мост ничего не разбирает:
// когда такой элемент завершён в треде, привязанном к чату владельца, мост доставляет `text`
// одной строкой, без хода модели. Один элемент — одна строка (повтор события и перезапуск
// моста дубля не дают). В группы и чужие лички строка не идёт.

export const OWNER_NOTICE_MAX = 500;

type ItemLike = { type?: unknown; id?: unknown; status?: unknown; payload?: unknown };

/** Текст уведомления, если завершённый extension-элемент его несёт; иначе undefined. */
export function ownerNoticeText(item: ItemLike | null | undefined): string | undefined {
  if (!item || item.type !== "extension" || item.status !== "completed") return;
  if (typeof item.id !== "string" || !item.id) return;
  const payload = item.payload as { ownerNotice?: { text?: unknown } } | null | undefined;
  const text = payload && typeof payload === "object" ? payload.ownerNotice?.text : undefined;
  if (typeof text !== "string") return;
  const line = text.trim();
  if (!line) return;
  return line.length > OWNER_NOTICE_MAX ? line.slice(0, OWNER_NOTICE_MAX - 1) + "…" : line;
}
