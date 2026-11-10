#!/usr/bin/env node
/**
 * `npm run auth`: sign in to the TDX client portal in a visible browser and save the
 * session for portal mode. Run it again whenever the tools report an expired session.
 */
import { loadConfig } from "./config.js";
import { interactiveLogin } from "./portal/session.js";

const log = (message: string) => console.log(`[auth] ${message}`);

const loaded = loadConfig();
if (!loaded.portal) {
  console.error("[auth] Portal mode is not configured:");
  for (const error of loaded.portalErrors) console.error(`  - ${error}`);
  process.exit(1);
}

try {
  const path = await interactiveLogin(loaded.portal, log);
  log(`Signed in. Session saved to ${path}`);
  log("The MCP server picks it up on its next tool call; no restart needed.");
} catch (error) {
  console.error(`[auth] Sign-in did not complete: ${(error as Error).message}`);
  process.exitCode = 1;
}
