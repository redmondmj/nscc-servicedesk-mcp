import { parseConfig, type LoadedConfig, type TdxConfig } from "../src/config.js";

export const BEID = "11111111-2222-3333-4444-555555555555";
export const WS_KEY = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
export const REQUESTOR = "firstname.lastname@nscc.ca";
export const REQUESTOR_UID = "9b1c0d6e-0000-4000-8000-000000000001";

export const BASE_ENV = {
  TDX_BASE_URL: "https://tdx.example.edu/TDWebApi",
  TDX_APP_ID: "42",
  TDX_BEID: BEID,
  TDX_WEB_SERVICES_KEY: WS_KEY,
  TDX_DEFAULT_REQUESTOR_EMAIL: REQUESTOR,
  TDX_DEFAULT_TYPE_ID: "7",
  TDX_REDACT_PATTERNS: undefined as string | undefined
};

export function loaded(env: Record<string, string | undefined> = {}): LoadedConfig {
  return parseConfig({ ...BASE_ENV, ...env });
}

export function tdxConfig(env: Record<string, string | undefined> = {}): TdxConfig {
  const config = loaded(env);
  if (!config.tdx) throw new Error(`test config invalid: ${config.errors.join("; ")}`);
  return config.tdx;
}

/** A JWT with the given exp (seconds). Signature is junk; we never verify it. */
export function fakeJwt(expSeconds: number, tag = "x"): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ exp: expSeconds, tag })}.c2lnbmF0dXJlLXNpZw`;
}

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: RecordedCall, index: number) => Response | Promise<Response>;

export const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(data === undefined ? "" : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });

/**
 * A fake TDX. Routes are "METHOD /path" with :params, e.g. "GET /api/42/tickets/:id".
 * Unmatched requests return 404. Every call is recorded.
 */
export function mockTdx(routes: Record<string, Handler>) {
  const calls: RecordedCall[] = [];
  const counts = new Map<string, number>();
  const compiled = Object.entries(routes).map(([key, handler]) => {
    const [method, pattern] = key.split(" ") as [string, string];
    const regex = new RegExp(`^/TDWebApi${pattern.replace(/:[a-zA-Z]+/g, "[^/]+")}$`);
    return { key, method, regex, handler };
  });

  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      path: decodeURIComponent(url.pathname.replace(/^\/TDWebApi/, "")),
      query: url.searchParams,
      headers,
      body: raw ? JSON.parse(raw) : undefined
    };
    calls.push(call);
    const route = compiled.find(r => r.method === call.method && r.regex.test(url.pathname));
    if (!route) return json(404, { Message: `No route for ${call.method} ${call.path}` });
    const n = counts.get(route.key) ?? 0;
    counts.set(route.key, n + 1);
    return route.handler(call, n);
  };

  return { fetchFn: fetchFn as typeof fetch, calls, callsTo: (method: string, path: string) => calls.filter(c => c.method === method && c.path === path) };
}

/** Standard happy-path routes: admin login + people lookup. */
export function baseRoutes(token = fakeJwt(Math.floor(Date.now() / 1000) + 86_400)): Record<string, Handler> {
  return {
    "POST /api/auth/loginadmin": () => new Response(token, { status: 200, headers: { "Content-Type": "text/plain" } }),
    "GET /api/people/lookup": call =>
      json(200, [
        { UID: REQUESTOR_UID, FullName: "Firstname Lastname", PrimaryEmail: call.query.get("searchText"), IsActive: true },
        { UID: "other", FullName: "Someone Else", PrimaryEmail: "someone.else@example.edu", IsActive: true }
      ])
  };
}

export const noSleep = async () => {};
