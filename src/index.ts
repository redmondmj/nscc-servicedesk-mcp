#!/usr/bin/env node
/**
 * nscc-servicedesk-mcp: MCP server for NSCC's TeamDynamix (TDX) service desk, over stdio.
 * stdout carries the MCP protocol; everything else is logged to stderr.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { createServerFactory } from "./server.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

const log = (message: string) => console.error(`[${SERVER_NAME}] ${message}`);

const loaded = loadConfig();
if (loaded.envFileLoaded) log(`loaded settings from ${loaded.envFileLoaded}`);
for (const warning of loaded.warnings) log(`warning: ${warning}`);

if (loaded.mode === "api") {
  if (loaded.tdx) {
    const { tdx } = loaded;
    log(`v${SERVER_VERSION} ready (API mode): ${tdx.baseUrl}, app ${tdx.appId}, auth=${tdx.auth.mode}` + (tdx.forceDryRun ? ", DRY RUN" : ""));
  } else {
    log("API mode is not configured; tools will explain what is missing:");
    for (const error of loaded.errors) log(`  - ${error}`);
  }
} else if (loaded.portal) {
  const { portal } = loaded;
  log(`v${SERVER_VERSION} ready (portal mode): ${portal.portalUrl}, browser=${portal.browserChannel}` + (portal.forceDryRun ? ", DRY RUN" : ""));
} else {
  log("Portal mode is not configured; tools will explain what is missing:");
  for (const error of loaded.portalErrors) log(`  - ${error}`);
}

const factory = createServerFactory({ loaded });
const handle = serveStdio(factory, { onerror: error => log(`transport error: ${error.message}`) });

// Close the headless browser with the server, so no orphaned browser processes remain.
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await Promise.allSettled([factory.close(), handle.close()]);
  process.exit(0);
};
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
