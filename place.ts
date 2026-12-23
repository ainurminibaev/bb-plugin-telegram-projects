/**
 * Where something is delivered, in any channel. This is what is kept on disk: an address saved today must still be read
 * when the bridge serves several channels, so the numbers are the channel's own ids as strings.
 */
export type DeliveryPlace = {
  /** The channel's permanent name: "telegram", "bitrix", "max". */
  channel: string;
  /** The id the channel itself sends by; a private chat and a group never share one ("7" and "-1001" in Telegram, "7" and "chat42" in Bitrix24). */
  chat: string;
  /** A topic of the chat; "0" — the chat itself. */
  topic: string;
  /** The message to answer, by its id in this chat. */
  replyTo?: string;
};
/** A person of a channel, for example the one who asked: they may be in another channel than the place. */
export type ChannelPerson = {channel: string; id: string};
export const NO_TOPIC = "0";
export const placeKey = (p: DeliveryPlace) => JSON.stringify([p.channel, p.chat, p.topic]);

/** Telegram counts with whole numbers; they become strings only at the edge of what is stored. */
export const telegramPlace = (chat: number, topic = 0, replyTo?: number): DeliveryPlace =>
  ({channel: "telegram", chat: String(chat), topic: String(topic), ...(replyTo !== undefined && {replyTo: String(replyTo)})});
export function telegramNumbers(p: DeliveryPlace): {chat: number; topic: number; replyTo?: number} {
  const n = (s: string) => { const v = Number(s); if (!/^-?\d+$/.test(s) || !Number.isSafeInteger(v)) throw Error("place_not_telegram"); return v; };
  if (p.channel !== "telegram") throw Error("place_not_telegram");
  return {chat: n(p.chat), topic: n(p.topic), ...(p.replyTo !== undefined && {replyTo: n(p.replyTo)})};
}
