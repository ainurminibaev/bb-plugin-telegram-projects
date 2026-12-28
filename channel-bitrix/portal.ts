/**
 * Calls to a Bitrix24 portal by a webhook. The webhook's address is a secret, and so is a link to a file: the portal puts
 * the same key into it. Neither ever gets into an error or a log.
 */
export class PortalError extends Error {
  /** left — the request may have reached the portal, so its outcome is unknown. */
  constructor(readonly code: string, readonly left: boolean, readonly retryAfter?: number) { super(code); }
}
export type PortalOptions = {
  webhook: () => Promise<string>; fetch?: typeof fetch;
  /** The portal takes 2 requests a second for long; the first ones may go faster. */
  gapMs?: number; readMs?: number; writeMs?: number;
};
/** Whose webhook it is: the portal and the number of its user. The key is not a part of it, a new key is the same account. */
export function accountOf(webhook: string): string {
  const found = /^https:\/\/[^/]+\/rest\/(\d+)\/[^/]+\/?$/.exec(webhook.trim());
  if (!found) throw new PortalError("webhook_not_set", false);
  return `${link(webhook.trim()).host}/${found[1]}`;
}
/** The parser's own error holds the whole link, and the key is in it. */
function link(url: unknown, from?: URL): URL {
  try { return new URL(String(url), from); } catch { throw new PortalError("bad_link", false); }
}
/** Failures before the connection was made: nothing was sent. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export class Portal {
  private turn: Promise<void> = Promise.resolve();
  /** Set while the plugin's service runs: its end breaks a request that is under way. */
  signal?: AbortSignal;
  /** Set while the service works with an account: after a change of the webhook nothing meant for one goes to another. */
  account?: string;
  constructor(private o: PortalOptions) {}
  private address = async () => { try { return (await this.o.webhook()).trim(); } catch { throw new PortalError("settings_failed", false); } };
  private async pace() {
    const mine = this.turn;
    let done = () => {};
    this.turn = new Promise(resolve => { done = resolve; });
    await mine;
    setTimeout(done, this.o.gapMs ?? 500);
  }
  /** A read is repeated once after a break; a write never: it may have been done. */
  async call<T>(method: string, params: Record<string, unknown> = {}, kind: "read" | "write" | "upload" = "read", version?: 3): Promise<T> {
    try { return await this.once<T>(method, params, kind, version); }
    catch (error) {
      if (kind !== "read" || !(error instanceof PortalError) || !["network", "timeout"].includes(error.code) || this.signal?.aborted) throw error;
      return this.once<T>(method, params, kind, version);
    }
  }
  private async once<T>(method: string, params: Record<string, unknown>, kind: "read" | "write" | "upload", version?: 3): Promise<T> {
    const base = await this.address();
    if (accountOf(base) !== (this.account ?? accountOf(base))) throw new PortalError("webhook_changed", false);
    await this.pace();
    if (this.signal?.aborted) throw new PortalError("stopped", false);
    const timeout = AbortSignal.timeout(kind === "read" ? this.o.readMs ?? 10_000 : kind === "upload" ? 300_000 : this.o.writeMs ?? 30_000);
    let response: Response, body: any;
    try {
      response = await (this.o.fetch ?? fetch)((version ? base.replace("/rest/", "/rest/api/") : base).replace(/\/?$/, "/") + method, {method: "POST", redirect: "error", headers: {"content-type": "application/json"},
        body: JSON.stringify(params), signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout});
      body = await response.json().catch(() => undefined);
    } catch (error) {
      const cause = String((error as any)?.cause?.code ?? (error as any)?.code ?? "");
      throw new PortalError(timeout.aborted ? "timeout" : "network", !NOT_CONNECTED.has(cause));
    }
    if (body?.error) {
      const code = String(body.error.code ?? body.error);   // the third version of the portal's calls gives an object
      // The portal says so before it does anything.
      if (code === "QUERY_LIMIT_EXCEEDED" || code === "OPERATION_TIME_LIMIT") throw new PortalError(code, false, code === "QUERY_LIMIT_EXCEEDED" ? 2 : 300);
      throw new PortalError(/^[A-Za-z0-9_ .-]{1,80}$/.test(code) ? code : "portal_error", response.status >= 500);   // a failure of the portal itself may come after the work was done
    }
    if (!response.ok || !body || typeof body !== "object" || !("result" in body)) throw new PortalError("http_" + response.status, response.status >= 500 || response.ok);
    return body.result as T;
  }
  /** A file by the link the portal gave; the size is counted while reading, not believed. Another host is never asked. */
  async download(url: string, maxBytes: number): Promise<Uint8Array | "too_large"> {
    const host = accountOf(await this.address()).split("/")[0], timeout = AbortSignal.timeout(120_000);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    let response: Response | undefined;
    for (let step = 0, at = link(url); ; step++) {
      if (at.protocol !== "https:" || at.host !== host || step > 3) throw new PortalError("foreign_link", false);
      try { response = await (this.o.fetch ?? fetch)(at.href, {signal, redirect: "manual"}); } catch { throw new PortalError("network", false); }
      const next = response.status >= 300 && response.status < 400 && response.headers.get("location");
      if (!next) break;
      at = link(next, at);
    }
    if (!response.ok || !response.body) throw new PortalError("http_" + response.status, false);
    const parts: Uint8Array[] = []; let size = 0;
    try {
      for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > maxBytes) return "too_large";
        parts.push(part);
      }
    } catch { throw new PortalError("network", false); }
    return Buffer.concat(parts);
  }
}
