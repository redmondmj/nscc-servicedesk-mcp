import { describe, expect, it } from "vitest";
import { normalizeBaseUrl, parseConfig } from "../src/config.js";
import { BASE_ENV, BEID, WS_KEY } from "./helpers.js";

describe("parseConfig", () => {
  it("accepts a full admin-key configuration", () => {
    const config = parseConfig(BASE_ENV);
    expect(config.errors).toEqual([]);
    expect(config.tdx).toMatchObject({
      baseUrl: "https://tdx.example.edu/TDWebApi",
      appId: 42,
      auth: { mode: "admin", beid: BEID, webServicesKey: WS_KEY },
      defaults: { typeId: 7, requestorEmail: "firstname.lastname@nscc.ca" },
      notifyRequestor: true,
      forceDryRun: false,
      timeoutMs: 30_000
    });
  });

  it("treats blank values (as in .env.example) as unset", () => {
    const config = parseConfig({ ...BASE_ENV, TDX_BEARER_TOKEN: "", TDX_DEFAULT_SOURCE_ID: "  " });
    expect(config.errors).toEqual([]);
    expect(config.tdx?.defaults.sourceId).toBeUndefined();
  });

  it("uses a static bearer token when no admin key is set", () => {
    const config = parseConfig({ ...BASE_ENV, TDX_BEID: "", TDX_WEB_SERVICES_KEY: "", TDX_BEARER_TOKEN: "Bearer abc.def.ghi" });
    expect(config.tdx?.auth).toEqual({ mode: "static", bearerToken: "abc.def.ghi" });
  });

  it("collects every problem instead of throwing", () => {
    const config = parseConfig({ TDX_BASE_URL: "http://tdx.example.edu/TDWebApi", TDX_APP_ID: "abc", TDX_BEID: "not-a-guid" });
    expect(config.tdx).toBeUndefined();
    expect(config.errors.join("\n")).toMatch(/https/);
    expect(config.errors.join("\n")).toMatch(/TDX_APP_ID/);
    expect(config.errors.join("\n")).toMatch(/both TDX_BEID and TDX_WEB_SERVICES_KEY/);
  });

  it("allows http only with TDX_ALLOW_INSECURE_HTTP", () => {
    expect(parseConfig({ ...BASE_ENV, TDX_BASE_URL: "http://127.0.0.1:9/TDWebApi" }).tdx).toBeUndefined();
    expect(parseConfig({ ...BASE_ENV, TDX_BASE_URL: "http://127.0.0.1:9/TDWebApi", TDX_ALLOW_INSECURE_HTTP: "true" }).tdx?.baseUrl).toBe(
      "http://127.0.0.1:9/TDWebApi"
    );
  });

  it("reads dry-run and disclosure enforcement flags", () => {
    const config = parseConfig({ ...BASE_ENV, TDX_DRY_RUN: "yes", TDX_ENFORCE_AI_DISCLOSURE: "1" });
    expect(config.tdx?.forceDryRun).toBe(true);
    expect(config.disclosure.enforce).toBe(true);
  });
});

describe("normalizeBaseUrl", () => {
  it("strips trailing slashes and /api", () => {
    expect(normalizeBaseUrl("https://x.teamdynamix.com/TDWebApi/")).toBe("https://x.teamdynamix.com/TDWebApi");
    expect(normalizeBaseUrl("https://x.teamdynamix.com/TDWebApi/api/")).toBe("https://x.teamdynamix.com/TDWebApi");
  });
});
