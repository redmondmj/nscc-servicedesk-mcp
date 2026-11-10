/**
 * Errors with messages written for the agent reading them: what went wrong and
 * what to do next. Tool handlers let these propagate; the MCP SDK turns a thrown
 * error into an `isError: true` tool result whose text is the message.
 */

/** Configuration is missing or invalid; no API call was attempted. */
export class TdxConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(
      [
        "The TDX connection is not configured, so no request was sent.",
        ...problems.map(p => `- ${p}`),
        "Set these in the MCP client's env block or in the server's .env file, then restart the server.",
        "(tdx_draft_academic_ticket still works offline.)"
      ].join("\n")
    );
    this.name = "TdxConfigError";
  }
}

export class TdxApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = "TdxApiError";
  }
}

export interface ErrorContext {
  /** What we were trying to do, e.g. "create a ticket" or "read ticket 123". */
  action: string;
  appId: number;
  /** Advice specific to a 404 for this call. */
  notFoundHint?: string;
  /** True when the token cannot be refreshed (static bearer token). */
  staticToken?: boolean;
  rateLimitReset?: string;
}

export function httpErrorMessage(status: number, ctx: ErrorContext, detail?: string): string {
  const tdxSays = detail ? ` TDX said: "${detail}"` : "";
  switch (status) {
    case 400:
      return (
        `TDX rejected the request to ${ctx.action} as invalid.${tdxSays} ` +
        "Common causes: a required custom attribute on the ticket form, an inactive or wrong type/status/priority/source ID, " +
        "or a requestor TDX could not match. Use tdx_list_ticket_options to check valid IDs."
      );
    case 401:
      return ctx.staticToken
        ? `TDX rejected the bearer token while trying to ${ctx.action}. TDX_BEARER_TOKEN has probably expired (tokens last 24 hours). ` +
            "Generate a new one, or configure TDX_BEID + TDX_WEB_SERVICES_KEY so the server can refresh tokens itself."
        : `TDX rejected authentication while trying to ${ctx.action}, even after fetching a fresh token.${tdxSays} ` +
            "Check that the admin service account is Active in TDAdmin and that TDX_BEID / TDX_WEB_SERVICES_KEY are current.";
    case 403:
      return (
        `The TDX account is not permitted to ${ctx.action}.${tdxSays} ` +
        `Check that TDX_APP_ID (${ctx.appId}) is the right ticketing application, that the account has access to it, ` +
        "and that its security role allows this ticket type/action. A TDX administrator can grant this in TDAdmin."
      );
    case 404:
      return (
        `TDX could not find what was needed to ${ctx.action}.${tdxSays} ` +
        (ctx.notFoundHint ?? `Check the ID, and that TDX_APP_ID (${ctx.appId}) is the ticketing app it belongs to.`)
      );
    case 429:
      return (
        `TDX rate limit reached while trying to ${ctx.action}.` +
        (ctx.rateLimitReset ? ` The limit resets at ${ctx.rateLimitReset}.` : "") +
        " Wait before retrying, and avoid repeated searches in a loop."
      );
    default:
      if (status >= 500) {
        return `TDX had a server error (HTTP ${status}) while trying to ${ctx.action}.${tdxSays} Try again in a minute.`;
      }
      return `TDX returned HTTP ${status} while trying to ${ctx.action}.${tdxSays}`;
  }
}

/** Pulls a readable message out of a TDX error body (JSON or text/HTML). */
export function extractErrorDetail(body: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (typeof json === "string") return truncate(json);
    if (json && typeof json === "object") {
      const record = json as Record<string, unknown>;
      for (const key of ["ErrorMessage", "Message", "message", "ExceptionMessage", "error_description", "title", "error"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return truncate(value);
      }
      return truncate(trimmed);
    }
  } catch {
    // not JSON
  }
  return truncate(trimmed.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
}

function truncate(text: string, max = 400): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
