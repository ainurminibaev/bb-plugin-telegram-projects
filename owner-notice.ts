// Уведомление владельцу из ленты треда (общий признак для любого плагина).
//
// Плагин, который знает, что произошло, сам формулирует строку для человека и кладёт её
// в payload своего extension-элемента ленты: `ownerNotice: { text }`. Мост ничего не разбирает:
// когда такой элемент завершён в треде, привязанном сейчас к чату владельца, мост доставляет
// `text` одной строкой простого текста, без хода модели и отдельным путём — не путём ответа
// ассистента (без вложений, разметки и очереди треда). Писать владельцу могут только источники
// из настройки `ownerNoticeSources` (виды элементов или плагины); пусто — функция выключена.
// Доставка — «хотя бы один раз»: запись живёт, пока Telegram не подтвердил приём. Падение
// между отправкой и подтверждением даёт редкий дубль — дубль строки безвреден, потеря — нет.

export const OWNER_NOTICE_MAX = 500;

type ItemLike = { type?: unknown; id?: unknown; kind?: unknown; status?: unknown; payload?: unknown };

/**
 * Разрешён ли источник: точное совпадение с плагином (часть вида до первой «/») или с полным
 * видом «плагин/вид». Вложенные и похожие имена не принимаются.
 */
export function ownerNoticeAllowed(kind: string, sources: readonly string[]): boolean {
  const plugin = kind.split("/")[0];
  return sources.some(source => {
    const s = source.trim();
    return s !== "" && (s === kind || s === plugin);
  });
}

/** Одна строка простого текста: переводы строк и пробелы схлопнуты, длина — по символам. */
export function ownerNoticeLine(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(line);
  return chars.length > OWNER_NOTICE_MAX ? chars.slice(0, OWNER_NOTICE_MAX - 1).join("") + "…" : line;
}

/** Уведомление завершённого extension-элемента разрешённого источника; иначе undefined. */
export function ownerNotice(item: ItemLike | null | undefined, sources: readonly string[]): {id: string; kind: string; text: string} | undefined {
  if (!item || item.type !== "extension" || item.status !== "completed") return;
  if (typeof item.id !== "string" || !item.id || typeof item.kind !== "string") return;
  if (!ownerNoticeAllowed(item.kind, sources)) return;
  const payload = item.payload as { ownerNotice?: { text?: unknown } } | null | undefined;
  const text = payload && typeof payload === "object" ? payload.ownerNotice?.text : undefined;
  if (typeof text !== "string") return;
  const line = ownerNoticeLine(text);
  return line ? {id: item.id, kind: item.kind, text: line} : undefined;
}

/**
 * Запись к отправке. Состояний два: запись есть (pending) или её нет. Гарантия — «хотя бы один
 * раз»: запись остаётся, пока Telegram не подтвердил приём, после подтверждения удаляется.
 */
export type OwnerNoticeRow = {
  itemId: string; threadId: string; topicId: number;
  /** Владелец чата на момент приёма: перед отправкой должен совпасть с текущим. */
  owner: number;
  /** Вид элемента (плагин/вид): перед отправкой источник должен быть по-прежнему разрешён. */
  source: string;
  text: string; state: "pending"; attempts: number; createdAt: number;
  retryAt?: number;
  /** Был неоднозначный исход («возможно отправлено»): ещё одна попытка, не больше. */
  ambiguous?: boolean;
};
export const OWNER_NOTICE_KEY = "reply:owner-notice:";
/** Короткая отметка id доставленного или снятого элемента: повторный приём того же события не даёт строки. */
export const OWNER_NOTICE_SEEN_KEY = "reply:owner-notice-seen:";
/** Срок жизни записи и отметки: поздняя строка о переходе бесполезна. */
export const OWNER_NOTICE_TTL_MS = 24 * 3_600_000;
/** Всего попыток отправки при ошибке «точно не отправлено» или сетевом отказе. */
export const OWNER_NOTICE_ATTEMPTS = 3;
/** Пауза перед повтором: нарастает с номером попытки. */
export const ownerNoticeBackoffMs = (attempt: number) => 10_000 * 3 ** Math.max(0, attempt - 1);
