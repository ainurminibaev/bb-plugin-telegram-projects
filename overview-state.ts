/** What is still missing before the bot answers; "works" — nothing that is known here. */
export function overviewState(data: {enabled?: boolean; bot?: string; owner?: number | null; chatEnabled?: boolean}) {
  if (!data.enabled) return "off";
  if (!data.bot) return "no_bot";
  if (!data.owner) return "no_owner";
  return data.chatEnabled ? "works" : "no_chat";
}
/** Nothing is missing and nothing failed: until then the page reads the state again by itself. */
export const settled = (data: Parameters<typeof overviewState>[0] & {error?: string | null; chatError?: string | null; ingressError?: string | null}) =>
  overviewState(data) === "works" && !data.error && !data.chatError && !data.ingressError;
