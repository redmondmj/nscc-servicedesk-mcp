/**
 * TDX authentication.
 *
 * - admin mode: POST {base}/api/auth/loginadmin with { BEID, WebServicesKey } returns a JWT
 *   (24-hour lifetime). The token is cached until shortly before its `exp` claim and
 *   refreshed on demand or after a 401. Concurrent callers share one in-flight login.
 * - static mode: a pre-generated bearer token from TDX_BEARER_TOKEN. It cannot be refreshed.
 */
import type { AuthConfig } from "./config.js";
import { extractErrorDetail, TdxApiError } from "./errors.js";
import { USER_AGENT } from "./version.js";

export type FetchFn = typeof fetch;

/** Refresh this long before the token's real expiry. */
const EXPIRY_SKEW_MS = 5 * 60_000;
/** Used when the token's exp claim cannot be read (TDX documents 24 hours). */
const FALLBACK_LIFETIME_MS = 23 * 60 * 60_000;

/** Reads the `exp` claim (seconds since epoch) from a JWT without verifying it. */
export function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof json.exp === "number" ? json.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** loginadmin returns the JWT as a JSON string or as raw text; accept both. */
export function parseTokenResponse(body: string): string {
  let token = body.trim();
  if (token.startsWith('"')) {
    try {
      token = String(JSON.parse(token));
    } catch {
      token = token.replace(/^"|"$/g, "");
    }
  }
  return token.trim();
}

export class TokenProvider {
  private cached?: { token: string; expiresAt: number };
  private inFlight?: Promise<string>;

  constructor(
    private readonly auth: AuthConfig,
    private readonly baseUrl: string,
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs: number,
    private readonly now: () => number = Date.now
  ) {}

  get canRefresh(): boolean {
    return this.auth.mode === "admin";
  }

  async getToken(): Promise<string> {
    if (this.auth.mode === "static") return this.auth.bearerToken;
    if (this.cached && this.cached.expiresAt > this.now()) return this.cached.token;
    // One login at a time; everyone waiting shares the result. The login is not tied to any
    // one caller's cancellation signal, so a cancelled call cannot fail the others.
    this.inFlight ??= this.login().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /** Drops the cached token if it is the one that was just rejected. */
  invalidate(rejectedToken: string): void {
    if (this.cached?.token === rejectedToken) this.cached = undefined;
  }

  private async login(): Promise<string> {
    if (this.auth.mode !== "admin") throw new Error("login() requires admin credentials");
    const url = `${this.baseUrl}/api/auth/loginadmin`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json, text/plain",
          "User-Agent": USER_AGENT
        },
        body: JSON.stringify({ BEID: this.auth.beid, WebServicesKey: this.auth.webServicesKey }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new TdxApiError(0, `TDX did not answer the login request within ${this.timeoutMs / 1000}s. Check TDX_BASE_URL and your network/VPN.`);
      }
      throw new TdxApiError(0, `Could not reach TDX to log in (${this.baseUrl}): ${(error as Error).message}. Check TDX_BASE_URL and your network/VPN.`);
    }

    const body = await response.text();
    if (!response.ok) {
      const detail = extractErrorDetail(body);
      if (response.status === 429) {
        throw new TdxApiError(429, "TDX rate-limited the login request. Wait a minute and try again.", detail);
      }
      throw new TdxApiError(
        response.status,
        `TDX refused the admin login (HTTP ${response.status})${detail ? `: "${detail}"` : ""}. ` +
          "Check TDX_BEID and TDX_WEB_SERVICES_KEY against TDAdmin > Organization Details, and that the admin service account is Active.",
        detail
      );
    }

    const token = parseTokenResponse(body);
    if (!token || /\s/.test(token)) {
      throw new TdxApiError(response.status, "TDX's login response did not contain a usable token. Check that TDX_BASE_URL points at the TDWebApi root.");
    }
    const expiresAt = (jwtExpiry(token) ?? this.now() + FALLBACK_LIFETIME_MS) - EXPIRY_SKEW_MS;
    this.cached = { token, expiresAt };
    return token;
  }
}
