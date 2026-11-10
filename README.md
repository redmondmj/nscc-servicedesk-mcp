# nscc-servicedesk-mcp

An MCP (Model Context Protocol) server that lets faculty AI agents search, draft, submit and track NSCC IT service requests in **TeamDynamix (TDX)**. It turns classroom diagnostics (hypervisor errors, PowerShell output, student confusion reports) into structured tickets. Credentials and personal data are redacted before anything is sent, and every submission carries an AI Transparency Disclosure.

- **Transport:** stdio, for local clients such as Claude Desktop, Claude Code, Antigravity and Cursor.
- **Runtime:** Node.js 20.12 or later, TypeScript, [MCP TypeScript SDK v2](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server`). v2 is the current stable successor to `@modelcontextprotocol/sdk`.
- **API:** TeamDynamix Web API (`/TDWebApi/api/...`).

## Source

<https://github.com/redmondmj/nscc-servicedesk-mcp>

## Tools

| Tool | What it does | Writes to TDX? |
|---|---|---|
| `tdx_search_tickets` | Searches tickets by text, status ID or requestor email. `openOnly` finds open duplicates. Returns ID, title, status, requester, created date and link. | No |
| `tdx_create_ticket` | Submits an incident or service request. It validates the input, resolves the requestor, adds the Academic Impact section and the AI disclosure, redacts PII, then submits. Returns the ticket ID, link and status. `dryRun` previews the exact payload. | **Yes** |
| `tdx_get_ticket` | Returns full details: status, type, priority, requester, assigned person and group, SLA dates, description, and the last N feed entries (default 3). | No |
| `tdx_add_feed_entry` | Posts a public or private comment and can change the status at the same time. `dryRun` is supported. | **Yes** |
| `tdx_draft_academic_ticket` | Offline. Formats raw logs and reports into a ticket body with five sections: Executive Summary & Affected Course/Cohort, Technical Telemetry & Root Cause Analysis, Pedagogical Impact on Non-Systems Majors, Proposed Resolution / Infrastructure Recommendation, and AI Transparency Disclosure. It extracts error codes, event IDs and notable log lines. | No |
| `tdx_list_ticket_options` | Lists valid IDs for types, forms, statuses, priorities, sources, impacts and urgencies. | No |

Every tool accepts `response_format: "markdown" | "json"`. JSON results also include `structuredContent`.

### Safety built in

- **PII and credential redaction.** The client applies it to every outgoing title, description and comment, so no tool can skip it. It catches:
  - passwords and secrets written as `key=value`, JSON, connection strings or PowerShell `-Password` / `ConvertTo-SecureString` arguments
  - JWTs, bearer tokens, private key blocks, credentials embedded in URLs, and AWS, GitHub, Slack, OpenAI and Google API keys
  - email addresses, except the requestor's and any domains you allow
  - Luhn-checked card numbers and Canadian SINs, US SSNs, and North American phone numbers
  - user names in `C:\Users\<name>` and `/home/<name>` paths
  - `W0`-style student numbers, plus any patterns you add

  Telemetry stays readable: IPs, GUIDs, MACs, hostnames, HRESULTs, event IDs and timestamps are not touched. Each result reports what was redacted.
- **AI Transparency Disclosure** is appended by default and never duplicated. `TDX_ENFORCE_AI_DISCLOSURE=true` makes it mandatory. `TDX_AI_DISCLOSURE_TEXT` replaces the wording with your institution's official text. The default wording is neutral and does not claim to be NSCC policy.
- **No phantom people.** The requestor must match an existing TDX person exactly (`AllowRequestorCreation=false`). The server fails if there are no matches or more than one.
- **No duplicate tickets from retries.** Reads and searches retry once after a network blip or a 502/503/504. Creates and comments never retry.
- **Dry run.** Pass `dryRun: true` per call, or set `TDX_DRY_RUN=true` to make the whole server preview-only.
- **HTTPS only.** Plain `http://` is refused unless `TDX_ALLOW_INSECURE_HTTP=true`, which exists only for local mock testing.
- **Secrets stay in the environment.** Nothing is hard-coded, tokens are never logged, and stdout carries only MCP protocol traffic.

## Prerequisites

- Node.js 20.12 or later, and npm
- TDX API credentials: a Web Services admin key or a bearer token (see [Getting TDX credentials](#getting-tdx-credentials))
- The numeric ID of your TDX ticketing application
- An MCP client: Claude Desktop, Claude Code, Antigravity, Cursor or similar

## Installation

```bash
npm install
```

```bash
npm run build
```

```bash
copy .env.example .env
```

Edit `.env` (see [Configuration](#configuration)), or put the same variables in your MCP client's `env` block. If a variable is set in both places, the client's `env` block wins.

### Getting TDX credentials

**Option 1: Web Services admin key (recommended).** The server exchanges it for a 24-hour JWT through `POST /TDWebApi/api/auth/loginadmin` and refreshes the token on its own.

1. Sign in to **TDAdmin** (`https://servicedesk.nscc.ca/TDAdmin`) as an administrator who has the **Add BE Administrators** permission.
2. Open your organization's **Organization Details** page. The admin service account section shows the **BEID** and the **Web Services Key**, both GUIDs. Exact labels can vary between TDX releases.
3. Make sure the admin service account is set to **Active**. The `loginadmin` endpoint refuses inactive accounts.
4. Put the values in `TDX_BEID` and `TDX_WEB_SERVICES_KEY`.

> The admin service account has organization-wide rights. Treat the key like a root password: keep it only in `.env` or the client's `env` block, restrict who can read that file, and rotate it in TDAdmin if it is exposed. If you are faculty rather than a TDX administrator, ask NSCC IT to provision a service account or scoped access.

**Option 2: Pre-generated bearer token.** Set `TDX_BEARER_TOKEN`, for example to a token from `POST /TDWebApi/api/auth` for a dedicated TDX user. Tokens expire after 24 hours and cannot be refreshed. On a 401 the server tells you to replace the token.

> At NSCC, getting a personal token through SSO (`https://servicedesk.nscc.ca/TDWebApi/api/auth/loginsso`) returned **403 Forbidden** after the Microsoft sign-in completed (tested November 2026). TDX accepted the sign-in but refused to issue an API token to that account. Plan on Option 1, or a dedicated service account, provisioned by NSCC's TDX administrators.

**Finding the other IDs**

- `TDX_APP_ID` is the number after `/Apps/` in any TDNext ticket URL, for example `.../TDNext/Apps/`**`123`**`/Tickets/TicketDet?TicketID=...`. It is not the client-portal ID in TDClient links (NSCC's portal is `/TDClient/1770/...`). With working credentials, `GET /TDWebApi/api/applications` lists every app and its ID.
- For `TDX_DEFAULT_TYPE_ID`, `TDX_DEFAULT_SOURCE_ID` and the others, configure the server first, then ask your agent: *"List the TDX ticket types"*. The agent calls `tdx_list_ticket_options`.

## MCP client configuration

Use absolute paths. On Windows, escape backslashes in JSON or use forward slashes.

### Claude Desktop

Edit `claude_desktop_config.json`:

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "nscc-servicedesk": {
      "command": "node",
      "args": ["C:/Users/<you>/GitRepos/nscc-servicedesk-mcp/dist/index.js"],
      "env": {
        "TDX_BASE_URL": "https://servicedesk.nscc.ca/TDWebApi",
        "TDX_APP_ID": "<app id>",
        "TDX_BEID": "<beid guid>",
        "TDX_WEB_SERVICES_KEY": "<web services key guid>",
        "TDX_DEFAULT_REQUESTOR_EMAIL": "firstname.lastname@nscc.ca",
        "TDX_DEFAULT_TYPE_ID": "<type id>",
        "TDX_DRY_RUN": "true"
      }
    }
  }
}
```

Start with `"TDX_DRY_RUN": "true"`. Once the previews look right, remove it.

### Antigravity

Add the same `mcpServers` entry to Antigravity's `mcp_config.json`. Antigravity's MCP server settings can open this file for you.

### Cursor

Add the same entry to `.cursor/mcp.json` in your project, or to `~/.cursor/mcp.json`.

### Claude Code

```bash
claude mcp add nscc-servicedesk --scope user -- node C:/Users/<you>/GitRepos/nscc-servicedesk-mcp/dist/index.js
```

With `claude mcp add`, keep the credentials in the server's `.env` file next to `package.json`, not on the command line.

## Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `TDX_BASE_URL` | yes | | TDWebApi root: `https://servicedesk.nscc.ca/TDWebApi` (sandbox: `https://servicedesk.nscc.ca/SBTDWebApi`) |
| `TDX_APP_ID` | yes | | Ticketing application ID |
| `TDX_BEID` + `TDX_WEB_SERVICES_KEY` | one auth option | | Admin key (refreshable) |
| `TDX_BEARER_TOKEN` | one auth option | | Static token (24 h) |
| `TDX_DEFAULT_REQUESTOR_EMAIL` | recommended | | Used when a call does not name a requestor |
| `TDX_DEFAULT_TYPE_ID` | recommended | | Ticket type when the call does not give `typeId` |
| `TDX_DEFAULT_SOURCE_ID`, `_PRIORITY_ID`, `_ACCOUNT_ID`, `_FORM_ID` | no | TDX defaults | Defaults for new tickets (`applyDefaults=true` fills in the rest) |
| `TDX_NOTIFY_REQUESTOR` / `TDX_NOTIFY_RESPONSIBLE` | no | `true` | TDX email notifications on create |
| `TDX_DRY_RUN` | no | `false` | Preview-only mode for all write tools |
| `TDX_ENFORCE_AI_DISCLOSURE` | no | `false` | Always add the disclosure |
| `TDX_AI_DISCLOSURE_TEXT` | no | built-in | Official disclosure wording (`{client}`, `{server}`, `{timestamp}`) |
| `TDX_SANITIZE_ALLOWED_EMAIL_DOMAINS` | no | none | Comma-separated domains left visible |
| `TDX_REDACT_PATTERNS` | no | `\bW0\d{6,7}\b` | Space-separated extra regexes; empty disables |
| `TDX_TICKET_URL_TEMPLATE` | no | TDX `WebUiUrl`, else TDNext URL | Link template with `{appId}` / `{ticketId}` |
| `TDX_TIMEOUT_MS` | no | `30000` | Per-request timeout |
| `TDX_ENV_FILE` | no | `<package>/.env` | Alternate env file |

If the configuration is missing or invalid, the server still starts. The API tools return a message that names each problem, and `tdx_draft_academic_ticket` keeps working offline.

## Example prompts

- *"My NETW1100 Hyper-V lab in room 2B is broken. Here's the PowerShell output: … Check whether IT already has a ticket for it, and if not, draft one for me to review."*
- *"Draft a ticket from these student reports and this event log. 24 students in ITSM2200 can't finish Lab 4 before Friday's assessment."*
- *"That draft looks good. Preview the TDX payload with a dry run, then submit it as an Incident with High priority."*
- *"What's the status of ticket 123456? Who is it assigned to, and what was the last update?"*
- *"Add tonight's updated hypervisor log to ticket 123456 as a private note for the technician."*
- *"Show me all my open TDX tickets."*
- *"Which ticket types and priorities can I use?"*

A typical agent workflow is: `tdx_search_tickets` (open only), then `tdx_draft_academic_ticket`, then the user reviews the draft, then `tdx_create_ticket` with `dryRun` first, then `tdx_get_ticket` to follow up. The server's MCP `instructions` give agents this workflow too.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Tools answer "The TDX connection is not configured" | A required variable is missing or invalid; the message lists each one. Fix `.env` or the client's `env` block, then restart the MCP client. |
| The server does not appear in the client | The path in `args` is wrong or `npm run build` has not been run. Use an absolute path to `dist/index.js`. Check the client's MCP log for the server's stderr. |
| "TDX refused the admin login" | Wrong BEID or Web Services Key, or the admin service account is inactive in TDAdmin. |
| "TDX_BEARER_TOKEN has probably expired" | Static tokens last 24 hours. Generate a new one, or switch to the admin key. |
| "not permitted to …" (HTTP 403) | The account cannot use this ticketing app or ticket type. Check `TDX_APP_ID` and ask a TDX administrator about the account's security role. |
| "No TDX person record matches …" | The requestor email is not a TDX primary or alert email. This server never creates people. |
| HTTP 400 naming a field such as "Campus is required" | The ticket form has a required custom attribute. Choose a type or form without one (custom attributes are not supported yet). |
| "TDX returned a non-JSON response" | `TDX_BASE_URL` points at the wrong place. It should end in `/TDWebApi` (or `/SBTDWebApi` for the sandbox). |
| "TDX rate limit reached" | Too many calls in a minute (search allows 30). Wait for the reset time in the message. |

## Development

| Command | Purpose |
|---|---|
| `npm run build` | Compile `src/` to `dist/` |
| `npm test` | Vitest unit and integration tests (mocked TDX, no network) |
| `npm run typecheck` | Type-check `src`, `test` and `scripts` |
| `npm run smoke` | Build, then drive the real `dist/index.js` over stdio against a local mock TDX HTTP server |
| `npm run inspect` | Open the MCP Inspector against the built server |

The tests cover:

- payload construction: defaults, requestor resolution, disclosure idempotency, the academic impact section, HTML conversion and query parameters
- sanitization, including false-positive checks on real telemetry
- token caching, a single in-flight login, and refresh-once-on-401
- static-token 401 messages
- 400, 403, 404 and 429 handling
- no retry on create
- all six tools over an in-memory MCP connection

```
src/
  index.ts        stdio entry point (stderr logging only)
  server.ts       McpServer factory and agent instructions
  config.ts       env/.env loading and validation (never crashes)
  auth.ts         loginadmin JWT exchange, caching, refresh
  client.ts       TDX REST client: request helper, payload builders, requestor lookup
  sanitize.ts     PII/credential redaction
  format.ts       Markdown->HTML, HTML->text, disclosure, academic impact
  errors.ts       actionable error messages
  types.ts        TDX API types used
  tools/          one file per MCP tool
test/             vitest suites and the mock TDX helper
scripts/smoke.ts  end-to-end stdio check
```

## Verify against your tenant

Endpoint paths and field names were checked against NSCC's own TDX API specification (`https://servicedesk.nscc.ca/TDWebApi/swagger/v1/openapi.json`, 10 November 2026). Every endpoint and field the server uses is present there. If NSCC's TDX is upgraded, re-check that file. These behaviours can only be confirmed with live credentials:

1. **Requestor lookup.** The server uses `GET /api/people/lookup`, then falls back to `GET /api/people/email/{email}`, which is newer and needs the TDPeople permission. If both are forbidden, it sends `RequestorEmail` and lets TDX match the requestor by email.
2. **Required form fields.** If your ticket form has required custom attributes, a create returns HTTP 400 and names the attribute. Custom attributes are not supported yet (see Limitations). Pick a type and form without required attributes, or ask for that support to be added.
3. **What `applyDefaults=true` fills in** (account, status, priority) depends on the ticketing app's configuration. Run a dry run, then one real test ticket, preferably in the sandbox (`SBTDWebApi`).
4. **Ticket links** use TDX's `WebUiUrl` when present, otherwise `/TDNext/Apps/{appId}/Tickets/TicketDet?TicketID={id}`. Set `TDX_TICKET_URL_TEMPLATE` for client-portal links.
5. **Disclosure wording.** Replace the default with NSCC's official AI transparency text through `TDX_AI_DISCLOSURE_TEXT`.
6. **Student ID format.** The default pattern assumes `W0` plus 6–7 digits. Adjust `TDX_REDACT_PATTERNS` if NSCC's format differs.

Documented rate limits: create 120/min, search 30/min, most other calls 60/min, all per IP. A short 429 is waited out once (TDX recommends waiting at least 5 seconds). A longer one is reported with its reset time.

## Limitations and next steps

- No file attachments yet. The TDX endpoint is `POST /api/{appId}/tickets/{id}/attachments`.
- No custom attributes on create.
- Search returns one page of up to 50 results. TDX also offers `/tickets/search/paged`.
- stdio only. A Streamable HTTP transport would need bearer auth in front of it before it is exposed beyond localhost.

## License

MIT. See [LICENSE](LICENSE).
