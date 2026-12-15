/**
 * Server factory. `serveStdio` calls the returned factory once per connection; tests
 * call it directly with an in-memory transport. Backends (TDX API client, portal
 * browser) are created once and shared by every server instance.
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { FetchFn } from "./auth.js";
import { TdxClient } from "./client.js";
import type { LoadedConfig, Mode } from "./config.js";
import { TdxConfigError } from "./errors.js";
import { PortalClient } from "./portal/client.js";
import { registerTools, type ToolDeps } from "./tools/index.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

const DRAFT_STEP = "tdx_draft_academic_ticket to turn raw logs and student reports into a structured ticket body (offline).";

const INSTRUCTIONS: Record<Mode, string> = {
  api: `Tools for NSCC IT service requests in TeamDynamix (TDX), using the TDX Web API.

Typical workflow for a classroom or lab problem:
1. tdx_search_tickets (openOnly=true) to check whether it is already reported. If it is, add to that ticket with tdx_add_feed_entry instead of filing a new one.
2. ${DRAFT_STEP}
3. Show the draft to the user and get their go-ahead. Optionally preview with tdx_create_ticket dryRun=true.
4. tdx_create_ticket to submit, then tdx_get_ticket to track it.

Creating tickets and posting comments reaches a real institutional service desk: confirm with the user first.
All outgoing text is redacted for credentials and personal data, and carries an AI Transparency Disclosure by default.
Use tdx_list_ticket_options to find valid type, status and priority IDs.`,
  portal: `Tools for NSCC IT service requests, acting as the signed-in user through the NSCC service desk portal (servicedesk.nscc.ca).

Portal mode only sees the user's own requests (and ones they are a contact on). It cannot search other people's tickets, post private notes, change statuses, or see who a ticket is assigned to.

Typical workflow for a classroom or lab problem:
1. tdx_search_tickets to check whether the user already reported it. If so, comment on that ticket with tdx_add_feed_entry.
2. ${DRAFT_STEP}
3. Show the draft to the user and get their go-ahead. Run tdx_create_ticket with dryRun=true: it fills the service's request form and reports any required field still empty.
4. tdx_create_ticket with dryRun=false to submit, then tdx_get_ticket to track it.

Submitting requests and posting comments reaches a real institutional service desk and notifies IT staff: confirm with the user first.
All outgoing text is redacted for credentials and personal data, and carries an AI Transparency Disclosure by default.
If a tool says the session has expired, the user must run \`npm run auth\` in the server folder and sign in; do not retry until they have.`
};

export interface ServerFactoryOptions {
  loaded: LoadedConfig;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Injected portal backend (tests). */
  portal?: PortalClient;
}

export type ServerFactory = (() => McpServer) & { close(): Promise<void> };

export function createServerFactory(options: ServerFactoryOptions): ServerFactory {
  const { loaded } = options;
  const client = loaded.tdx
    ? new TdxClient({ config: loaded.tdx, sanitizer: loaded.sanitizer, fetchFn: options.fetchFn, sleep: options.sleep })
    : undefined;
  const portal = options.portal ?? (loaded.mode === "portal" && loaded.portal ? new PortalClient(loaded.portal, loaded.sanitizer) : undefined);
  const now = options.now ?? (() => new Date());

  const factory = () => {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS[loaded.mode] });
    const deps: ToolDeps = {
      mode: loaded.mode,
      getClient: () => {
        if (!client) throw new TdxConfigError(loaded.errors);
        return client;
      },
      getPortal: () => {
        if (!portal) throw new TdxConfigError(loaded.portalErrors.length ? loaded.portalErrors : ["Portal mode is not configured."]);
        return portal;
      },
      sanitizer: loaded.sanitizer,
      disclosure: loaded.disclosure,
      defaultRequestorEmail: loaded.tdx?.defaults.requestorEmail,
      clientName: () => server.server.getClientVersion()?.name?.trim() || loaded.disclosure.clientName || "unknown MCP client",
      now
    };
    registerTools(server, deps);
    return server;
  };
  return Object.assign(factory, { close: async () => portal?.close() });
}
