#!/usr/bin/env node
/**
 * nscc-servicedesk-mcp: MCP server for the TeamDynamix (TDX) Web API over stdio.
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
if (loaded.tdx) {
  const { tdx } = loaded;
  log(
    `v${SERVER_VERSION} ready: ${tdx.baseUrl}, app ${tdx.appId}, auth=${tdx.auth.mode}` + (tdx.forceDryRun ? ", DRY RUN (nothing will be submitted)" : "")
  );
} else {
  log("TDX is not configured; API tools will explain what is missing. Problems:");
  for (const error of loaded.errors) log(`  - ${error}`);
}

serveStdio(createServerFactory({ loaded }), {
  onerror: error => log(`transport error: ${error.message}`)
});
