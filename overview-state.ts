/** What is still missing before the bot answers; "works" — nothing that is known here. */
export function overviewState(data: {enabled?: boolean; bot?: string; owner?: number | null; chatEnabled?: boolean}) {
  if (!data.enabled) return "off";
  if (!data.bot) return "no_bot";
  if (!data.owner) return "no_owner";
  return data.chatEnabled ? "works" : "no_chat";
}
