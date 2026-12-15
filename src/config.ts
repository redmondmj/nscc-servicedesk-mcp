/**
 * Configuration: read from environment variables (optionally loaded from a .env file).
 *
 * The server never crashes on bad configuration. Problems are collected into
 * `errors` and surfaced as tool results, so the MCP client still shows the server
 * and the offline draft tool keeps working.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SESSION_DIR, type BrowserChannel, type PortalSettings } from "./portal/session.js";

/** "api": TDX Web API with service credentials. "portal": the client portal as the signed-in user. */
export type Mode = "api" | "portal";

export interface PortalConfig extends PortalSettings {
  defaults: {
    /** Service catalog ID whose request form new tickets use (from /Requests/Service/{id}/...). */
    serviceId?: number;
    location?: string;
    room?: string;
    /** Option text to pick in a "Source" dropdown, matched by prefix. */
    source: string;
  };
  forceDryRun: boolean;
}

export const DEFAULT_PORTAL_URL = "https://servicedesk.nscc.ca/TDClient/1770/Portal";

export type AuthConfig =
  | { mode: "admin"; beid: string; webServicesKey: string }
  | { mode: "static"; bearerToken: string };

export interface TdxConfig {
  /** e.g. https://servicedesk.nscc.ca/TDWebApi (no trailing slash, no /api) */
  baseUrl: string;
  appId: number;
  auth: AuthConfig;
  defaults: {
    requestorEmail?: string;
    typeId?: number;
    sourceId?: number;
    accountId?: number;
    formId?: number;
    priorityId?: number;
  };
  notifyRequestor: boolean;
  notifyResponsible: boolean;
  /** When true, write tools build and return the payload but never send it. */
  forceDryRun: boolean;
  timeoutMs: number;
  /** Optional URL template for humans, with {appId} and {ticketId} placeholders. */
  ticketUrlTemplate?: string;
}

export interface SanitizerSettings {
  /** Email domains that are left visible in ticket text (e.g. nscc.ca). */
  allowedEmailDomains: string[];
  /** Extra institution-specific patterns to redact (e.g. student ID formats). */
  extraPatterns: RegExp[];
}

export interface DisclosureSettings {
  /** Custom disclosure body. Supports {client}, {server}, {timestamp} placeholders. */
  text?: string;
  /** When true, the disclosure is always added, even if a caller passes includeAIDisclosure=false. */
  enforce: boolean;
  /** Fallback harness/model name for the {client} placeholder when the MCP client does not report one. */
  clientName?: string;
}

export interface LoadedConfig {
  /** Which backend the tools use. TDX_MODE, else "api" when API credentials are set, else "portal". */
  mode: Mode;
  tdx?: TdxConfig;
  /** Human-readable problems that stop TDX API calls. Empty when `tdx` is set. */
  errors: string[];
  portal?: PortalConfig;
  /** Problems that stop portal mode. Empty when `portal` is set. */
  portalErrors: string[];
  /** Non-fatal problems (logged to stderr). */
  warnings: string[];
  sanitizer: SanitizerSettings;
  disclosure: DisclosureSettings;
  envFileLoaded?: string;
}

/** Default extra redaction: NSCC-style "W0" student numbers. Override with TDX_REDACT_PATTERNS. */
export const DEFAULT_EXTRA_PATTERNS = ["\\bW0\\d{6,7}\\b"];

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Env = Record<string, string | undefined>;

function read(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function readInt(env: Env, key: string, errors: string[]): number | undefined {
  const raw = read(env, key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    errors.push(`${key} must be a positive whole number (got "${raw}").`);
    return undefined;
  }
  return value;
}

function readBool(env: Env, key: string, fallback: boolean, warnings: string[]): boolean {
  const raw = read(env, key);
  if (raw === undefined) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  warnings.push(`${key} should be true or false (got "${raw}"); using ${fallback}.`);
  return fallback;
}

/** Strips trailing slashes and a trailing /api so both forms of TDX_BASE_URL work. */
export function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, "").replace(/\/api$/i, "");
}

export function parseSanitizerSettings(env: Env, warnings: string[] = []): SanitizerSettings {
  const allowedEmailDomains = (read(env, "TDX_SANITIZE_ALLOWED_EMAIL_DOMAINS") ?? "")
    .split(/[\s,]+/)
    .map(d => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

  // Unset -> defaults; set to empty string -> no extra patterns.
  const rawPatterns = env.TDX_REDACT_PATTERNS;
  const sources = rawPatterns === undefined ? DEFAULT_EXTRA_PATTERNS : rawPatterns.split(/\s+/).filter(Boolean);
  const extraPatterns: RegExp[] = [];
  for (const source of sources) {
    try {
      extraPatterns.push(new RegExp(source, "gi"));
    } catch {
      warnings.push(`TDX_REDACT_PATTERNS entry "${source}" is not a valid regular expression; ignored.`);
    }
  }
  return { allowedEmailDomains, extraPatterns };
}

export function parseConfig(env: Env): LoadedConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const sanitizer = parseSanitizerSettings(env, warnings);
  const disclosure: DisclosureSettings = {
    text: read(env, "TDX_AI_DISCLOSURE_TEXT"),
    enforce: readBool(env, "TDX_ENFORCE_AI_DISCLOSURE", false, warnings),
    clientName: read(env, "TDX_CLIENT_NAME")
  };

  const rawBase = read(env, "TDX_BASE_URL");
  let baseUrl: string | undefined;
  if (!rawBase) {
    errors.push("TDX_BASE_URL is not set (e.g. https://servicedesk.nscc.ca/TDWebApi).");
  } else {
    try {
      const url = new URL(rawBase);
      const allowHttp = readBool(env, "TDX_ALLOW_INSECURE_HTTP", false, warnings);
      if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
        errors.push(
          `TDX_BASE_URL must use https:// (got ${url.protocol}//). Credentials and ticket data must not travel unencrypted.`
        );
      } else {
        baseUrl = normalizeBaseUrl(url.toString());
      }
    } catch {
      errors.push(`TDX_BASE_URL is not a valid URL (got "${rawBase}").`);
    }
  }

  const appId = readInt(env, "TDX_APP_ID", errors);
  if (appId === undefined && !read(env, "TDX_APP_ID")) {
    errors.push("TDX_APP_ID is not set. It is the numeric ID of your TDX ticketing application.");
  }

  const beid = read(env, "TDX_BEID");
  const webServicesKey = read(env, "TDX_WEB_SERVICES_KEY");
  const bearerToken = read(env, "TDX_BEARER_TOKEN");
  let auth: AuthConfig | undefined;
  if (beid || webServicesKey) {
    if (!beid || !webServicesKey) {
      errors.push("Set both TDX_BEID and TDX_WEB_SERVICES_KEY, or neither.");
    } else if (!GUID.test(beid) || !GUID.test(webServicesKey)) {
      errors.push("TDX_BEID and TDX_WEB_SERVICES_KEY must both be GUIDs (as shown in TDAdmin > Organization Details).");
    } else {
      auth = { mode: "admin", beid, webServicesKey };
      if (bearerToken) warnings.push("Both admin key and TDX_BEARER_TOKEN are set; using the admin key (it can refresh).");
    }
  } else if (bearerToken) {
    auth = { mode: "static", bearerToken: bearerToken.replace(/^Bearer\s+/i, "") };
  } else {
    errors.push("No TDX credentials: set TDX_BEID + TDX_WEB_SERVICES_KEY, or TDX_BEARER_TOKEN.");
  }

  const requestorEmail = read(env, "TDX_DEFAULT_REQUESTOR_EMAIL");
  if (requestorEmail && !EMAIL.test(requestorEmail)) {
    errors.push(`TDX_DEFAULT_REQUESTOR_EMAIL is not a valid email address (got "${requestorEmail}").`);
  }

  const defaults = {
    requestorEmail: requestorEmail && EMAIL.test(requestorEmail) ? requestorEmail : undefined,
    typeId: readInt(env, "TDX_DEFAULT_TYPE_ID", errors),
    sourceId: readInt(env, "TDX_DEFAULT_SOURCE_ID", errors),
    accountId: readInt(env, "TDX_DEFAULT_ACCOUNT_ID", errors),
    formId: readInt(env, "TDX_DEFAULT_FORM_ID", errors),
    priorityId: readInt(env, "TDX_DEFAULT_PRIORITY_ID", errors)
  };

  const timeoutMs = readInt(env, "TDX_TIMEOUT_MS", errors) ?? 30_000;
  const ticketUrlTemplate = read(env, "TDX_TICKET_URL_TEMPLATE");

  const forceDryRun = readBool(env, "TDX_DRY_RUN", false, warnings);
  const { portal, portalErrors } = parsePortalConfig(env, forceDryRun, warnings);

  const rawMode = read(env, "TDX_MODE")?.toLowerCase();
  let mode: Mode;
  if (rawMode === "api" || rawMode === "portal") {
    mode = rawMode;
  } else {
    if (rawMode && rawMode !== "auto") warnings.push(`TDX_MODE should be api, portal or auto (got "${rawMode}"); using auto.`);
    mode = beid || webServicesKey || bearerToken ? "api" : "portal";
  }

  const loaded: LoadedConfig = { mode, errors, portalErrors, warnings, sanitizer, disclosure, portal };
  if (errors.length === 0 && baseUrl && appId !== undefined && auth) {
    loaded.tdx = {
      baseUrl,
      appId,
      auth,
      defaults,
      notifyRequestor: readBool(env, "TDX_NOTIFY_REQUESTOR", true, warnings),
      notifyResponsible: readBool(env, "TDX_NOTIFY_RESPONSIBLE", true, warnings),
      forceDryRun,
      timeoutMs,
      ticketUrlTemplate
    };
  }
  return loaded;
}

const BROWSER_CHANNELS: BrowserChannel[] = ["msedge", "chrome", "chromium"];

function parsePortalConfig(env: Env, forceDryRun: boolean, warnings: string[]): { portal?: PortalConfig; portalErrors: string[] } {
  const portalErrors: string[] = [];
  const rawUrl = read(env, "TDX_PORTAL_URL") ?? DEFAULT_PORTAL_URL;
  let portalUrl: string | undefined;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") portalErrors.push(`TDX_PORTAL_URL must use https:// (got ${url.protocol}//).`);
    else if (!/\/TDClient\/\d+\/Portal\/?$/i.test(url.pathname)) {
      portalErrors.push(`TDX_PORTAL_URL should end in /TDClient/<portal id>/Portal (got "${rawUrl}").`);
    } else portalUrl = url.toString().replace(/\/+$/, "");
  } catch {
    portalErrors.push(`TDX_PORTAL_URL is not a valid URL (got "${rawUrl}").`);
  }

  const rawChannel = (read(env, "TDX_PORTAL_BROWSER") ?? "msedge").toLowerCase() as BrowserChannel;
  const browserChannel = BROWSER_CHANNELS.includes(rawChannel) ? rawChannel : "msedge";
  if (browserChannel !== rawChannel) warnings.push(`TDX_PORTAL_BROWSER should be msedge, chrome or chromium (got "${rawChannel}"); using msedge.`);

  const serviceId = readInt(env, "TDX_PORTAL_SERVICE_ID", portalErrors);
  const timeoutMs = readInt(env, "TDX_PORTAL_TIMEOUT_MS", portalErrors) ?? 45_000;
  const idleCloseMs = readInt(env, "TDX_PORTAL_IDLE_MS", portalErrors) ?? 5 * 60_000;

  if (portalErrors.length || !portalUrl) return { portalErrors };
  return {
    portalErrors,
    portal: {
      portalUrl,
      sessionDir: read(env, "TDX_SESSION_DIR") ? resolve(read(env, "TDX_SESSION_DIR")!) : DEFAULT_SESSION_DIR,
      browserChannel,
      executablePath: read(env, "TDX_PORTAL_BROWSER_PATH"),
      timeoutMs,
      idleCloseMs,
      forceDryRun,
      defaults: {
        serviceId,
        location: read(env, "TDX_PORTAL_LOCATION"),
        room: read(env, "TDX_PORTAL_ROOM"),
        source: read(env, "TDX_PORTAL_SOURCE") ?? "Service Desk Self Service Portal"
      }
    }
  };
}

/** Directory holding package.json (one level above src/ or dist/). */
function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Loads a .env file into process.env (existing variables win, so values set in the
 * MCP client's "env" block take precedence), then parses the configuration.
 * Uses Node's built-in loader: dotenv v17 logs to stdout, which corrupts stdio MCP.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const candidate = env.TDX_ENV_FILE ? resolve(env.TDX_ENV_FILE) : resolve(packageRoot(), ".env");
  let envFileLoaded: string | undefined;
  const warnings: string[] = [];
  if (existsSync(candidate)) {
    try {
      process.loadEnvFile(candidate);
      envFileLoaded = candidate;
    } catch (error) {
      warnings.push(`Could not read env file ${candidate}: ${(error as Error).message}`);
    }
  } else if (env.TDX_ENV_FILE) {
    warnings.push(`TDX_ENV_FILE points to ${candidate}, which does not exist.`);
  }
  const loaded = parseConfig(env);
  loaded.warnings.unshift(...warnings);
  loaded.envFileLoaded = envFileLoaded;
  return loaded;
}
