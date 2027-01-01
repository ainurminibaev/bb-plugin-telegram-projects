import { z } from "zod";
import { telegramApiRoot } from "./telegram-files";
export const preferencesSchema = z
  .object({
    language: z.enum(["ru", "en"]),
    enabled: z.boolean(),
    chatEnabled: z.boolean(),
    richReplies: z.boolean(),
    deleteTopics: z.boolean(),
    hideWithFolders: z.boolean(),
    reportMode: z.enum(["full", "summary"]),
    summaryProvider: z.string().max(120),
    summaryModel: z.string().max(250),
    summaryReasoning: z.string().max(40),
    summaryServiceTier: z.string().max(40),
    timeZone: z.string().max(64),
    smsTopic: z.boolean(),
    companionDir: z.string().max(500),
    // Empty: no links to BB in the messages.
    appUrl: z
      .string()
      .refine((v) => !v || (URL.canParse(v) && new URL(v).protocol === "https:"), "https_required"),
  })
  .strict();
export const diagnosisSchema = z.object({
  valid: z.boolean(),
  sameBot: z.boolean(),
  username: z.string(),
  topics: z.boolean(),
  userTopics: z.boolean(),
  privacyMode: z.boolean().optional(),
  webhook: z.boolean(),
  error: z.string().nullable(),
});
export type Diagnosis = z.infer<typeof diagnosisSchema>;
export async function diagnose(
  token: string,
  request: typeof fetch = fetch,
  expectedBot?: number,
  apiRoot = "https://api.telegram.org",
): Promise<Diagnosis> {
  const d: Diagnosis = {
    valid: false,
    sameBot: false,
    username: "",
    topics: false,
    userTopics: false,
    webhook: false,
    error: null,
  };
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token))
    return { ...d, error: "invalid_token" };
  let endpoint: string;
  try { endpoint = telegramApiRoot(apiRoot); }
  catch { return { ...d, error: "telegram_api_root_invalid" }; }
  async function call(method: string) {
    try {
      const r = await request(
        `${endpoint}/bot${token}/${method}`,
        { method: "POST", signal: AbortSignal.timeout(15000) },
      );
      const data = (await r.json()) as any;
      if (!data.ok) throw 0;
      return data.result;
    } catch {
      throw new Error("telegram_check_failed");
    }
  }
  try {
    const me = await call("getMe");
    d.valid = true;
    d.privacyMode = me.can_read_all_group_messages !== true;
    d.sameBot = !expectedBot || me.id === expectedBot;
    d.username = String(me.username ?? "");
    d.topics = me.has_topics_enabled === true;
    d.userTopics = me.allows_users_to_create_topics === true;
    const wh = await call("getWebhookInfo");
    d.webhook = Boolean(wh.url);
  } catch {
    d.error = "telegram_check_failed";
  }
  return d;
}
