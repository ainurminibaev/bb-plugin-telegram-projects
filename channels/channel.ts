// What a messenger other than Telegram gives the bridge and what the bridge asks of it. An adapter lives in a plugin of
// its own and knows nothing of the bridge's inside; the layer between them is channels/port.ts. Everything here is plain
// JSON, so the same calls work inside one process and between plugins (channels/remote.ts).

/** «No topics»: the chat itself. A channel without topics always uses it. */
export {NO_TOPIC} from "../place";
/**
 * A place in the channel. chat — the id the channel itself sends by, the same as in DeliveryPlace (place.ts): a private
 * chat and a group never share one ("7" and "chat42"). direct — a private chat with one person: then `chat` is that person's id.
 */
export type Place = {chat: string; topic: string; direct?: true};
/** An account of the channel. external — a guest from another organization; bot — a program, not a person. */
export type Person = {id: string; name?: string; bot?: true; external?: true};
/** What a chat was made for, when the channel says: type and id — its own words for it, kind — for people, «задача». */
export type About = {type: string; id: string; kind?: string};
export type Attachment = {kind: "file" | "image" | "voice" | "video"; ref: string; name?: string; size?: number; mime?: string; seconds?: number};

/**
 * What the channel tells the bridge. The agent's own messages are not sent here. mentions — the ids of the people
 * mentioned in the text (the agent's own id when it was called); a mention of everybody is not a mention of the agent.
 */
export type ChannelEvent =
  | {type: "message"; place: Place; title?: string; about?: About; id: string; at: number; from: Person; text: string; attachments?: Attachment[];
      replyTo?: {id: string; from?: string; text?: string}; forwardedFrom?: string; mentions?: string[];
      /** The agent is mentioned, but not in the author's own words: such a mention opens no chat. */ onlyQuoted?: true}
  | {type: "edit"; place: Place; id: string; at: number; from: Person; text: string}
  | {type: "delete"; place: Place; id: string}
  | {type: "button"; place: Place; id: string; messageId: string; from: Person; data: string}
  /** Someone — the agent itself too — was added to the chat or left it. by — who did it, when the channel tells. */
  | {type: "member"; place: Place; title?: string; id: string; at: number; person: Person; joined: boolean; by?: Person}
  /**
   * Someone who is not served wrote to the agent's private chat (only while `strangers` is on) or mentioned the agent in a
   * chat that is not open (only while `mention` is on). Never with the words.
   */
  | {type: "stranger"; place: Place; id: string; at: number; from: Person;
      /** The agent is not in the chat of this task: nothing is written there, a colleague is answered in private, a guest is not. */ outside?: true}
  /**
   * The messenger's own program has written the results of a meeting into its chat (only while `results` is on). Nobody
   * has asked the agent for anything: id is the number of that message, text its words without links and calls to people.
   */
  | {type: "results"; place: Place; title?: string; about: About; id: string; at: number; from: Person; text: string};

/**
 * How an adapter keeps in touch. Times are milliseconds. It calls the bridge's channelConnect at its start and every
 * minute: the answer is what is open now — events of other places are dropped by the adapter unread — and a bridge that
 * was restarted knows the channel again. With `mention` in the answer a chat that is not open is opened by a mention of the
 * agent from the owner or one of `people`: the adapter gives that message whole and whatever comes there after it; whether
 * the chat is open the bridge decides. `opened` are the chats opened so far; the
 * adapter serves those of them it has seen opened by the same account of the same portal. Everything else is still dropped
 * unread. With `seek` in the answer the adapter also looks itself for mentions of the agent in the tasks the agent is not
 * in, and gives them like any other event. An event is confirmed to the messenger only after channelEvents took it;
 * «channel_not_connected» means: connect and give the same events again. A repeated event does no harm.
 */

/**
 * The outcome of a request. unknown — it may have been done (a timeout after sending): never repeated.
 * refused — certainly not done, and why: the layer turns it into words for people and the agent. After «rate» and
 * «unavailable» (the adapter or the channel could not be reached, nothing left) the same request may be made again.
 */
export type Refusal = "rights" | "forbidden" | "format" | "rate" | "missing" | "unsupported" | "too_large" | "failed" | "unavailable";
export type Receipt = {ok: true; id: string} | {ok: false; unknown: true; reason: string} |
  {ok: false; unknown?: false; code: Refusal; reason: string; retryAfter?: number};

/**
 * What the channel can do. The bridge relies on these, never on the channel's name. Absent is said or replaced:
 * buttons — numbered answers; edit, remove, react — a refusal the agent sees; a longer text goes in several messages.
 */
export type Capabilities = {
  buttons: boolean; edit: boolean; remove: boolean; reactions: boolean;
  /** A removed message leaves no trace in the chat, so the live «⏳» line may be shown and taken away. */
  cleanRemove: boolean;
  /** Text of one message, in characters as people see them. */
  maxTextLength: number; maxFileBytes: number;
  /** All ids are whole numbers that grow with time (messages); otherwise the bridge numbers them itself. */
  numericIds: boolean;
};

export type Button = {text: string; data: string};
/** A file already on this machine: contents never travel through a call. */
export type OutgoingFile = {path: string; name: string; image: boolean};
/** html — words with only <b> <i> <u> <s> <code> <pre> <blockquote> <a href>, entities escaped; text — the same, plain. */
export type OutgoingText = {html?: string; text: string};

export interface Channel {
  /** Short and permanent: the name of the channel's part of the bridge's storage. */
  readonly name: string;
  /** How people and the agent call it: «Битрикс24». */
  readonly title: string;
  readonly capabilities: Capabilities;
  /** The agent's own account. */
  self(): Promise<Person>;
  send(o: {place: Place; body?: OutgoingText; file?: OutgoingFile; replyTo?: string; buttons?: Button[][]}): Promise<Receipt>;
  /** buttons: [] takes them away; absent — left as they are. */
  edit(o: {place: Place; id: string; body?: OutgoingText; buttons?: Button[][]}): Promise<Receipt>;
  remove(o: {place: Place; id: string}): Promise<Receipt>;
  react(o: {place: Place; id: string; emoji: string | null}): Promise<Receipt>;
  /** «Is typing»; best effort. */
  working(o: {place: Place}): Promise<void>;
  /** Saves an attachment into the directory; over the limit it is refused, never cut. Throws when it could not be asked for now. */
  fetch(o: {ref: string; name: string; dir: string; maxBytes: number}): Promise<{path: string; size: number} | {refused: "too_large" | "missing"}>;
  /** Whether this account is in the chat now. */
  member(o: {place: Place; person: string}): Promise<boolean>;
  /** Everybody in the chat, whole or not at all: throws when it could not be learnt. gone — the agent is not in it any more. */
  people(o: {place: Place}): Promise<{people: Person[]} | {gone: true}>;
  /** What was said in the chat before, oldest first: the last `limit` messages, or those before the one named. */
  history(o: {place: Place; before?: string; limit: number}): Promise<{messages: Said[]} | {refused: "missing" | "unsupported"}>;
  /**
   * The organization's own people working there now: those named (who left it is absent), those of a department with the
   * ones under it, or everybody. Guests of other organizations and programs are not among them. Throws when not learnt.
   */
  staff(o: {ids?: string[]; department?: string}): Promise<{people: Colleague[]}>;
  /** One message whole, as its event would bring it; for a request that waited until its author was given access. */
  message(o: {place: Place; id: string}): Promise<{event: Extract<ChannelEvent, {type: "message"}>} | {refused: "missing"}>;
}
/** One of the messenger's people. departments — their own first, then those above it. external — not of the staff. */
export type Colleague = {id: string; name: string; position?: string; departments: {id: string; name: string}[]; external?: true};
export type Said = {id: string; at: number; from: Person; text: string; files?: string[]};
export const channelCalls = ["staff", "message", "self", "send", "edit", "remove", "react", "working", "fetch", "member", "people", "history"] as const;
