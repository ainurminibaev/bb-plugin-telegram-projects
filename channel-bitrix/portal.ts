/** Calls to a Bitrix24 portal by a webhook. The webhook's address is a secret: it never gets into an error or a log. */
export class PortalError extends Error {
  /** left — the request may have reached the portal, so its outcome is unknown. */
  constructor(readonly code: string, readonly left: boolean, readonly retryAfter?: number) { super(code); }
}
export type PortalOptions = {
  webhook: () => Promise<string>; signal?: AbortSignal; fetch?: typeof fetch;
  /** The portal takes 2 requests a second for long; the first ones may go faster. */
  gapMs?: number; readMs?: number; writeMs?: number;
};
/** Failures before the connection was made: nothing was sent. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export class Portal {
  private turn: Promise<void> = Promise.resolve();
  constructor(private o: PortalOptions) {}
  private async pace() {
    const mine = this.turn;
    let done = () => {};
    this.turn = new Promise(resolve => { done = resolve; });
    await mine;
    setTimeout(done, this.o.gapMs ?? 500);
  }
  /** A read is repeated once after a break; a write never: it may have been done. */
  async call<T>(method: string, params: Record<string, unknown> = {}, kind: "read" | "write" = "read"): Promise<T> {
    try { return await this.once<T>(method, params, kind); }
    catch (error) {
      if (kind === "write" || !(error instanceof PortalError) || !["network", "timeout"].includes(error.code) || this.o.signal?.aborted) throw error;
      return this.once<T>(method, params, kind);
    }
  }
  private async once<T>(method: string, params: Record<string, unknown>, kind: "read" | "write"): Promise<T> {
    const base = (await this.o.webhook()).trim();
    if (!/^https:\/\/[^/]+\/rest\/\d+\/[^/]+\/?$/.test(base)) throw new PortalError("webhook_not_set", false);
    await this.pace();
    const timeout = AbortSignal.timeout(kind === "read" ? this.o.readMs ?? 10_000 : this.o.writeMs ?? 30_000);
    let response: Response, body: any;
    try {
      response = await (this.o.fetch ?? fetch)(base.replace(/\/?$/, "/") + method, {method: "POST", headers: {"content-type": "application/json"},
        body: JSON.stringify(params), signal: this.o.signal ? AbortSignal.any([this.o.signal, timeout]) : timeout});
      body = await response.json().catch(() => undefined);
    } catch (error) {
      const cause = String((error as any)?.cause?.code ?? (error as any)?.code ?? "");
      throw new PortalError(timeout.aborted ? "timeout" : "network", !NOT_CONNECTED.has(cause));
    }
    if (body?.error) {
      const code = String(body.error);
      // The portal says so before it does anything.
      if (code === "QUERY_LIMIT_EXCEEDED" || code === "OPERATION_TIME_LIMIT") throw new PortalError(code, false, code === "QUERY_LIMIT_EXCEEDED" ? 2 : 60);
      throw new PortalError(/^[A-Za-z0-9_ .-]{1,80}$/.test(code) ? code : "portal_error", false);
    }
    if (!response.ok || body === undefined || !("result" in body)) throw new PortalError("http_" + response.status, response.status >= 500 || response.ok);
    return body.result as T;
  }
  /** A file by the link the portal gave; the size is counted while reading, not believed. */
  async download(url: string, maxBytes: number): Promise<Uint8Array | "too_large"> {
    const host = new URL(await this.o.webhook()).host;
    if (new URL(url).protocol !== "https:" || new URL(url).host !== host) throw new PortalError("foreign_link", false);
    const timeout = AbortSignal.timeout(120_000);
    let response: Response;
    try { response = await (this.o.fetch ?? fetch)(url, {signal: this.o.signal ? AbortSignal.any([this.o.signal, timeout]) : timeout}); }
    catch { throw new PortalError("network", false); }
    if (!response.ok || !response.body) throw new PortalError("http_" + response.status, false);
    const parts: Uint8Array[] = []; let size = 0;
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > maxBytes) return "too_large";
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
}
