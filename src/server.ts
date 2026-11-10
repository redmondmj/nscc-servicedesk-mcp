/**
 * Server factory. `serveStdio` calls the returned factory once per connection; tests
 * call it directly with an in-memory transport. The TDX client (token cache, lookup
 * caches) is created once and shared by every server instance.
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { FetchFn } from "./auth.js";
import { TdxClient } from "./client.js";
import type { LoadedConfig } from "./config.js";
import { TdxConfigError } from "./errors.js";
import { registerTools, type ToolDeps } from "./tools/index.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

const INSTRUCTIONS = `Tools for NSCC IT service requests in TeamDynamix (TDX).

Typical workflow for a classroom or lab problem:
1. tdx_search_tickets (openOnly=true) to check whether it is already reported. If it is, add to that ticket with tdx_add_feed_entry instead of filing a new one.
2. tdx_draft_academic_ticket to turn raw logs and student reports into a structured ticket body (offline).
3. Show the draft to the user and get their go-ahead. Optionally preview with tdx_create_ticket dryRun=true.
4. tdx_create_ticket to submit, then tdx_get_ticket to track it.

Creating tickets and posting comments reaches a real institutional service desk: confirm with the user first.
All outgoing text is redacted for credentials and personal data, and carries an AI Transparency Disclosure by default.
Use tdx_list_ticket_options to find valid type, status and priority IDs.`;

export interface ServerFactoryOptions {
  loaded: LoadedConfig;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export function createServerFactory(options: ServerFactoryOptions): () => McpServer {
  const { loaded } = options;
  const client = loaded.tdx
    ? new TdxClient({ config: loaded.tdx, sanitizer: loaded.sanitizer, fetchFn: options.fetchFn, sleep: options.sleep })
    : undefined;
  const now = options.now ?? (() => new Date());

  return () => {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
    const deps: ToolDeps = {
      getClient: () => {
        if (!client) throw new TdxConfigError(loaded.errors);
        return client;
      },
      sanitizer: loaded.sanitizer,
      disclosure: loaded.disclosure,
      defaultRequestorEmail: loaded.tdx?.defaults.requestorEmail,
      clientName: () => server.server.getClientVersion()?.name ?? "unknown MCP client",
      now
    };
    registerTools(server, deps);
    return server;
  };
}
