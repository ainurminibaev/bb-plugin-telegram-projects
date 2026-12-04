// Уведомление владельцу из ленты треда (общий признак для любого плагина).
//
// Плагин, который знает, что произошло, сам формулирует строку для человека и кладёт её
// в payload своего extension-элемента ленты: `ownerNotice: { text }`. Мост ничего не разбирает:
// когда такой элемент завершён в треде, привязанном сейчас к чату владельца, мост доставляет
// `text` одной строкой простого текста, без хода модели и отдельным путём — не путём ответа
// ассистента (без вложений, разметки и очереди треда). Писать владельцу могут только источники
// из настройки `ownerNoticeSources` (виды элементов или плагины); пусто — функция выключена.
// Один элемент — одна строка: отметка и исходящая запись — одна запись состояния, повтор
// события, перезапуск и потерянная квитанция Telegram дубля не дают.

export const OWNER_NOTICE_MAX = 500;

type ItemLike = { type?: unknown; id?: unknown; kind?: unknown; status?: unknown; payload?: unknown };

/** Разрешён ли источник: точный вид элемента или плагин (префикс вида до «/»). */
export function ownerNoticeAllowed(kind: string, sources: readonly string[]): boolean {
  return sources.some(source => {
    const s = source.trim();
    if (!s) return false;
    return kind === s || kind.startsWith(s.endsWith("/") ? s : s + "/");
  });
}

/** Одна строка простого текста: переводы строк и пробелы схлопнуты, длина — по символам. */
export function ownerNoticeLine(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(line);
  return chars.length > OWNER_NOTICE_MAX ? chars.slice(0, OWNER_NOTICE_MAX - 1).join("") + "…" : line;
}

/** Уведомление завершённого extension-элемента разрешённого источника; иначе undefined. */
export function ownerNotice(item: ItemLike | null | undefined, sources: readonly string[]): {id: string; text: string} | undefined {
  if (!item || item.type !== "extension" || item.status !== "completed") return;
  if (typeof item.id !== "string" || !item.id || typeof item.kind !== "string") return;
  if (!ownerNoticeAllowed(item.kind, sources)) return;
  const payload = item.payload as { ownerNotice?: { text?: unknown } } | null | undefined;
  const text = payload && typeof payload === "object" ? payload.ownerNotice?.text : undefined;
  if (typeof text !== "string") return;
  const line = ownerNoticeLine(text);
  return line ? {id: item.id, text: line} : undefined;
}

/** Запись состояния: отметка «обработано» и исходящее сообщение одновременно. */
export type OwnerNoticeRow = {
  threadId: string; topicId: number; text: string; at: number;
  /** pending — ждёт отправки; sending — отдано Telegram, исход неизвестен (повтора нет); sent — доставлено. */
  state: "pending" | "sending" | "sent";
  retryAt?: number; messageId?: number;
  /** Точно не ушло (ошибка Telegram без неопределённости): после трёх попыток запись закрывается. */
  attempts?: number;
};
export const OWNER_NOTICE_KEY = "reply:owner-notice:";
