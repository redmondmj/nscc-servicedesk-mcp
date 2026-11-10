import { describe, expect, it } from "vitest";
import { jwtExpiry, parseTokenResponse, TokenProvider } from "../src/auth.js";
import { TdxClient } from "../src/client.js";
import { TdxApiError } from "../src/errors.js";
import { BEID, fakeJwt, json, loaded, mockTdx, noSleep, tdxConfig, WS_KEY } from "./helpers.js";

const BASE = "https://tdx.example.edu/TDWebApi";
const future = () => Math.floor(Date.now() / 1000) + 86_400;

describe("token parsing", () => {
  it("accepts raw and JSON-quoted tokens", () => {
    expect(parseTokenResponse("abc.def.ghi\n")).toBe("abc.def.ghi");
    expect(parseTokenResponse('"abc.def.ghi"')).toBe("abc.def.ghi");
  });

  it("reads the exp claim", () => {
    expect(jwtExpiry(fakeJwt(1_900_000_000))).toBe(1_900_000_000_000);
    expect(jwtExpiry("not-a-jwt")).toBeUndefined();
  });
});

describe("TokenProvider (loginadmin)", () => {
  it("posts BEID and WebServicesKey, then caches the token", async () => {
    const token = fakeJwt(future());
    const tdx = mockTdx({ "POST /api/auth/loginadmin": () => new Response(`"${token}"`, { status: 200 }) });
    const provider = new TokenProvider({ mode: "admin", beid: BEID, webServicesKey: WS_KEY }, BASE, tdx.fetchFn, 5_000);
    expect(await provider.getToken()).toBe(token);
    expect(await provider.getToken()).toBe(token);
    expect(tdx.calls).toHaveLength(1);
    expect(tdx.calls[0]!.body).toEqual({ BEID, WebServicesKey: WS_KEY });
  });

  it("shares one in-flight login between concurrent callers", async () => {
    const tdx = mockTdx({
      "POST /api/auth/loginadmin": async () => {
        await new Promise(r => setTimeout(r, 20));
        return new Response(fakeJwt(future()), { status: 200 });
      }
    });
    const provider = new TokenProvider({ mode: "admin", beid: BEID, webServicesKey: WS_KEY }, BASE, tdx.fetchFn, 5_000);
    const tokens = await Promise.all([provider.getToken(), provider.getToken(), provider.getToken()]);
    expect(new Set(tokens).size).toBe(1);
    expect(tdx.calls).toHaveLength(1);
  });

  it("logs in again when the cached token is about to expire", async () => {
    let now = Date.now();
    const tdx = mockTdx({
      "POST /api/auth/loginadmin": (_c, i) => new Response(fakeJwt(Math.floor(now / 1000) + 3600, `t${i}`), { status: 200 })
    });
    const provider = new TokenProvider({ mode: "admin", beid: BEID, webServicesKey: WS_KEY }, BASE, tdx.fetchFn, 5_000, () => now);
    const first = await provider.getToken();
    now += 56 * 60_000; // within the 5-minute refresh window
    const second = await provider.getToken();
    expect(second).not.toBe(first);
    expect(tdx.calls).toHaveLength(2);
  });

  it("explains a rejected admin login", async () => {
    const tdx = mockTdx({ "POST /api/auth/loginadmin": () => json(401, { Message: "Invalid credentials" }) });
    const provider = new TokenProvider({ mode: "admin", beid: BEID, webServicesKey: WS_KEY }, BASE, tdx.fetchFn, 5_000);
    await expect(provider.getToken()).rejects.toThrow(/TDX_BEID and TDX_WEB_SERVICES_KEY.*Active/);
  });
});

describe("401 handling in the client", () => {
  it("refreshes the token once and retries", async () => {
    const tokens = [fakeJwt(future(), "old"), fakeJwt(future(), "new")];
    const tdx = mockTdx({
      "POST /api/auth/loginadmin": (_c, i) => new Response(tokens[i]!, { status: 200 }),
      "GET /api/42/tickets/:id": call =>
        call.headers.authorization === `Bearer ${tokens[1]}` ? json(200, { ID: 5, Title: "ok" }) : json(401, { Message: "expired" })
    });
    const client = new TdxClient({ config: tdxConfig(), sanitizer: loaded().sanitizer, fetchFn: tdx.fetchFn, sleep: noSleep });
    const ticket = await client.getTicket(5);
    expect(ticket.Title).toBe("ok");
    expect(tdx.callsTo("POST", "/api/auth/loginadmin")).toHaveLength(2);
    expect(tdx.callsTo("GET", "/api/42/tickets/5")).toHaveLength(2);
  });

  it("gives up after one refresh", async () => {
    const tdx = mockTdx({
      "POST /api/auth/loginadmin": () => new Response(fakeJwt(future()), { status: 200 }),
      "GET /api/42/tickets/:id": () => json(401, { Message: "no" })
    });
    const client = new TdxClient({ config: tdxConfig(), sanitizer: loaded().sanitizer, fetchFn: tdx.fetchFn, sleep: noSleep });
    const error = await client.getTicket(5).catch(e => e as TdxApiError);
    expect(error).toBeInstanceOf(TdxApiError);
    expect((error as TdxApiError).status).toBe(401);
    expect((error as TdxApiError).message).toMatch(/even after fetching a fresh token/);
    expect(tdx.callsTo("GET", "/api/42/tickets/5")).toHaveLength(2);
  });

  it("tells static-token users their token expired, without retrying", async () => {
    const tdx = mockTdx({ "GET /api/42/tickets/:id": () => json(401, { Message: "no" }) });
    const config = tdxConfig({ TDX_BEID: "", TDX_WEB_SERVICES_KEY: "", TDX_BEARER_TOKEN: "static.token.value" });
    const client = new TdxClient({ config, sanitizer: loaded().sanitizer, fetchFn: tdx.fetchFn, sleep: noSleep });
    await expect(client.getTicket(5)).rejects.toThrow(/TDX_BEARER_TOKEN has probably expired/);
    expect(tdx.calls).toHaveLength(1);
    expect(tdx.calls[0]!.headers.authorization).toBe("Bearer static.token.value");
  });
});
