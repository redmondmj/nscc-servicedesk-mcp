# nscc-servicedesk-mcp

An MCP (Model Context Protocol) server that lets faculty AI agents search, draft, submit and track NSCC IT service requests in **TeamDynamix (TDX)**. It turns classroom diagnostics (hypervisor errors, PowerShell output, student confusion reports) into structured tickets. Credentials and personal data are redacted before anything is sent, and every submission carries an AI Transparency Disclosure.

- **Transport:** stdio, for local clients such as Claude Desktop, Claude Code, Antigravity and Cursor.
- **Runtime:** Node.js 20.12 or later, TypeScript, [MCP TypeScript SDK v2](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server`). v2 is the current stable successor to `@modelcontextprotocol/sdk`.
- **Two ways to reach TDX:** through the service desk portal as you (portal mode), or through the TDX Web API with institutional credentials (API mode).

## Source

<https://github.com/redmondmj/nscc-servicedesk-mcp>

## Overview: portal mode and API mode

NSCC's TDX does not issue Web API tokens to ordinary staff accounts. Portal mode works without them: you sign in once in a browser window, and the server reuses that session in a hidden browser to act as you on the NSCC service desk portal (`https://servicedesk.nscc.ca/TDClient/1770/Portal`).

| | Portal mode (default) | API mode |
|---|---|---|
| Needs | Your NSCC sign-in, plus Microsoft Edge or Chrome | A TDX Web Services admin key or bearer token from NSCC's TDX administrators |
| Acts as | You | The service account |
| Sees | Only requests you submitted or are a contact on | Any ticket the account can read |
| Can | Search, read, comment publicly, submit through a service's request form | Search, read, comment publicly or privately, change status, create tickets of any type |
| How it works | Fills in and reads the portal's web pages | Calls `/TDWebApi/api/...` |

`TDX_MODE=auto` (the default) uses API mode when API credentials are set, otherwise portal mode. Both modes expose the same six tool names, and the same redaction and disclosure rules apply to both.

## Tools

| Tool | Portal mode | API mode | Writes? |
|---|---|---|---|
| `tdx_search_tickets` | Lists your requests, optionally filtered by title text. `includeClosed` adds completed and cancelled ones. Up to 50 results, across pages. Not a college-wide duplicate check. | Searches all tickets by text, status ID or requestor email. `openOnly` finds open duplicates. | No |
| `tdx_get_ticket` | One of your requests: title, status, service, location, dates, requestor, description, and the last N comments (default 3). | Full details, including assigned person and group, SLA dates and the last N feed entries. | No |
| `tdx_add_feed_entry` | Posts a public comment. Refuses private notes and status changes rather than posting them publicly. | Posts a public or private comment, optionally changing the status. | **Yes** |
| `tdx_create_ticket` | Fills in a service's request form (title, description, location, room, other fields by label), runs the form's own validation, then submits once. | Submits through the API with type, priority and other IDs. | **Yes** |
| `tdx_list_ticket_options` | Lists the service catalog (about 180 services at NSCC) with the `serviceId` each request form needs. | Lists IDs for types, forms, statuses, priorities, sources, impacts and urgencies. | No |
| `tdx_draft_academic_ticket` | Offline, same in both modes. Formats raw logs and reports into a ticket body with five sections: Executive Summary & Affected Course/Cohort, Technical Telemetry & Root Cause Analysis, Pedagogical Impact on Non-Systems Majors, Proposed Resolution / Infrastructure Recommendation, and AI Transparency Disclosure. It extracts error codes, event IDs and notable log lines. | | No |

Every tool accepts `response_format: "markdown" | "json"`. JSON results also include `structuredContent`. Both write tools accept `dryRun`.

### Safety built in

- **PII and credential redaction.** Every outgoing title, description, comment and form field passes through one redaction step, so no tool can skip it. It catches:
  - passwords and secrets written as `key=value`, JSON, connection strings or PowerShell `-Password` / `ConvertTo-SecureString` arguments
  - JWTs, bearer tokens, private key blocks, credentials embedded in URLs, and AWS, GitHub, Slack, OpenAI and Google API keys
  - email addresses, except the requestor's and any domains you allow
  - Luhn-checked card numbers and Canadian SINs, US SSNs, and North American phone numbers
  - user names in `C:\Users\<name>` and `/home/<name>` paths
  - `W0`-style student numbers, plus any patterns you add

  Telemetry stays readable: IPs, GUIDs, MACs, hostnames, HRESULTs, event IDs and timestamps are not touched. Each result reports what was redacted.
- **AI Transparency Disclosure** is appended by default and never duplicated. `TDX_ENFORCE_AI_DISCLOSURE=true` makes it mandatory. `TDX_AI_DISCLOSURE_TEXT` replaces the wording with your institution's official text. The default wording is neutral and does not claim to be NSCC policy.
- **Dry run.** Pass `dryRun: true` per call, or set `TDX_DRY_RUN=true` to make the whole server preview-only. In portal mode a dry run really fills in the request form (or types the comment) and reports what the form still needs, but never clicks Submit or Save.
- **No duplicates from retries.** Submits and comments are never retried. In API mode, reads retry once after a network blip or a 502/503/504.
- **No guessing.** Portal lookups (campus, room, drop-downs) only accept an exact or unambiguous match. Otherwise the field is left empty and the result lists the choices. In API mode the requestor must match exactly one existing TDX person, and the server never creates people.
- **Secrets stay out of the repo.** Nothing is hard-coded, tokens and session cookies are never logged, and stdout carries only MCP protocol traffic. HTTPS is required.

## Prerequisites

- Node.js 20.12 or later, and npm
- An MCP client: Claude Desktop, Claude Code, Antigravity, Cursor or similar
- **Portal mode:** an NSCC account that can sign in to `servicedesk.nscc.ca`, and Microsoft Edge (installed with Windows) or Google Chrome. No browser download is needed.
- **API mode:** TDX API credentials (see [API mode credentials](#api-mode-credentials)) and the numeric ID of the TDX ticketing application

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

Edit `.env` (see [Configuration](#configuration)), or put the same variables in your MCP client's `env` block. If a variable is set in both places, the client's `env` block wins. Portal mode needs no settings to start. Setting a default service and campus saves the agent from asking each time.

### Signing in (portal mode)

```bash
npm run auth
```

An Edge window opens at the NSCC sign-in page. Sign in with your NSCC account, MFA included. You have 10 minutes; if you can't see the window, check the taskbar. As soon as the portal shows you signed in, the window closes and the session is saved.

- The session is saved to `%USERPROFILE%\.nscc-servicedesk-mcp\storage-state.json` (`~/.nscc-servicedesk-mcp/` on macOS and Linux). The browser profile used for signing in sits next to it.
- The MCP server loads that session into a hidden browser and saves refreshed cookies after each call, so the session lasts as long as NSCC's sign-in allows.
- The server never opens a sign-in window itself. When the session expires, tools answer "The service desk session has expired"; run `npm run auth` again. The server picks up the new session on its next call, with no restart.
- Run `npm run auth` as the same Windows user that runs your MCP client, because the session is stored in that user's profile.

> **`storage-state.json` is a credential.** Anyone with a copy can act as you on the service desk until the session expires. Don't copy, share, sync or commit it, and don't point `TDX_SESSION_DIR` into OneDrive or another synced folder. To sign the server out, delete the `.nscc-servicedesk-mcp` folder.

### API mode credentials

**Option 1: Web Services admin key.** The server exchanges it for a 24-hour JWT through `POST /TDWebApi/api/auth/loginadmin` and refreshes the token on its own.

1. Sign in to **TDAdmin** (`https://servicedesk.nscc.ca/TDAdmin`) as an administrator who has the **Add BE Administrators** permission.
2. Open your organization's **Organization Details** page. The admin service account section shows the **BEID** and the **Web Services Key**, both GUIDs. Exact labels can vary between TDX releases.
3. Make sure the admin service account is set to **Active**. The `loginadmin` endpoint refuses inactive accounts.
4. Put the values in `TDX_BEID` and `TDX_WEB_SERVICES_KEY`.

> The admin service account has organization-wide rights. Treat the key like a root password: keep it only in `.env` or the client's `env` block, restrict who can read that file, and rotate it in TDAdmin if it is exposed.

**Option 2: Pre-generated bearer token.** Set `TDX_BEARER_TOKEN`, for example to a token from `POST /TDWebApi/api/auth` for a dedicated TDX user. Tokens expire after 24 hours and cannot be refreshed. On a 401 the server tells you to replace the token.

> At NSCC, getting a personal token through SSO (`https://servicedesk.nscc.ca/TDWebApi/api/auth/loginsso`) returned **403 Forbidden** after the Microsoft sign-in completed (tested November 2026). That is why portal mode exists. API mode needs credentials provisioned by NSCC's TDX administrators.

**Finding the other IDs**

- `TDX_APP_ID` is the ticketing application's ID. NSCC's is **436**: it appears in the portal's request forms and comment feed. Elsewhere, it is the number after `/Apps/` in a TDNext ticket URL. It is not the client-portal ID in TDClient links (the `1770` in `/TDClient/1770/...`).
- For `TDX_DEFAULT_TYPE_ID`, `TDX_DEFAULT_SOURCE_ID` and the others, configure the server first, then ask your agent: *"List the TDX ticket types"*. The agent calls `tdx_list_ticket_options`.

## MCP client configuration

Use absolute paths. On Windows, escape backslashes in JSON or use forward slashes.

### Claude Desktop

Edit `claude_desktop_config.json`:

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

Portal mode:

```json
{
  "mcpServers": {
    "nscc-servicedesk": {
      "command": "node",
      "args": ["C:/Users/<you>/GitRepos/nscc-servicedesk-mcp/dist/index.js"],
      "env": {
        "TDX_PORTAL_SERVICE_ID": "<service id>",
        "TDX_PORTAL_LOCATION": "<your campus, as the request form names it>",
        "TDX_DRY_RUN": "true"
      }
    }
  }
}
```

API mode:

```json
{
  "mcpServers": {
    "nscc-servicedesk": {
      "command": "node",
      "args": ["C:/Users/<you>/GitRepos/nscc-servicedesk-mcp/dist/index.js"],
      "env": {
        "TDX_BASE_URL": "https://servicedesk.nscc.ca/TDWebApi",
        "TDX_APP_ID": "436",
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

With `claude mcp add`, keep settings and credentials in the server's `.env` file next to `package.json`, not on the command line.

## Configuration

**Both modes**

| Variable | Default | Purpose |
|---|---|---|
| `TDX_MODE` | `auto` | `portal`, `api`, or `auto` (API mode when API credentials are set, otherwise portal mode) |
| `TDX_DRY_RUN` | `false` | Preview-only mode for both write tools |
| `TDX_ENFORCE_AI_DISCLOSURE` | `false` | Always add the disclosure |
| `TDX_AI_DISCLOSURE_TEXT` | built-in | Official disclosure wording (`{client}`, `{server}`, `{timestamp}`) |
| `TDX_CLIENT_NAME` | none | Fallback harness/model label for `{client}` when the MCP client omits `clientInfo.name` (per-call `agentName` overrides both) |
| `TDX_SANITIZE_ALLOWED_EMAIL_DOMAINS` | none | Comma-separated domains left visible |
| `TDX_REDACT_PATTERNS` | `\bW0\d{6,7}\b` | Space-separated extra regexes; empty disables |
| `TDX_ENV_FILE` | `<package>/.env` | Alternate env file |

**Portal mode**

| Variable | Default | Purpose |
|---|---|---|
| `TDX_PORTAL_URL` | `https://servicedesk.nscc.ca/TDClient/1770/Portal` | Client portal root; must end in `/TDClient/<id>/Portal` |
| `TDX_PORTAL_SERVICE_ID` | none | Default service for new requests (`tdx_list_ticket_options` lists them) |
| `TDX_PORTAL_LOCATION` | none | Default location (campus), by the name the request form shows |
| `TDX_PORTAL_ROOM` | none | Default room at that location |
| `TDX_PORTAL_SOURCE` | `Service Desk Self Service Portal` | Value for the form's Source field, when it has one (matched exactly) |
| `TDX_PORTAL_BROWSER` | `msedge` | `msedge`, `chrome`, or `chromium` (needs `npx playwright-core install chromium`) |
| `TDX_PORTAL_BROWSER_PATH` | none | Explicit browser executable; overrides `TDX_PORTAL_BROWSER` |
| `TDX_SESSION_DIR` | `~/.nscc-servicedesk-mcp` | Where the saved session and sign-in profile live |
| `TDX_PORTAL_TIMEOUT_MS` | `45000` | Per-step timeout in the browser |
| `TDX_PORTAL_IDLE_MS` | `300000` | Close the hidden browser after this long without a call |

**API mode**

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `TDX_BASE_URL` | yes | | TDWebApi root: `https://servicedesk.nscc.ca/TDWebApi` (sandbox: `https://servicedesk.nscc.ca/SBTDWebApi`) |
| `TDX_APP_ID` | yes | | Ticketing application ID (`436` at NSCC) |
| `TDX_BEID` + `TDX_WEB_SERVICES_KEY` | one auth option | | Admin key (refreshable) |
| `TDX_BEARER_TOKEN` | one auth option | | Static token (24 h) |
| `TDX_DEFAULT_REQUESTOR_EMAIL` | recommended | | Used when a call does not name a requestor |
| `TDX_DEFAULT_TYPE_ID` | recommended | | Ticket type when the call does not give `typeId` |
| `TDX_DEFAULT_SOURCE_ID`, `_PRIORITY_ID`, `_ACCOUNT_ID`, `_FORM_ID` | no | TDX defaults | Defaults for new tickets (`applyDefaults=true` fills in the rest) |
| `TDX_NOTIFY_REQUESTOR` / `TDX_NOTIFY_RESPONSIBLE` | no | `true` | TDX email notifications on create |
| `TDX_TICKET_URL_TEMPLATE` | no | TDX `WebUiUrl`, else TDNext URL | Link template with `{appId}` / `{ticketId}` |
| `TDX_TIMEOUT_MS` | no | `30000` | Per-request timeout |
| `TDX_ALLOW_INSECURE_HTTP` | no | `false` | Allows `http://` for local mock testing only |

If the configuration is missing or invalid, the server still starts. The tools return a message that names each problem, and `tdx_draft_academic_ticket` keeps working offline.

## Example prompts

- *"My NETW1100 Hyper-V lab in room 2B is broken. Here's the PowerShell output: … Check whether I've already reported it, and if not, draft a ticket for me to review."*
- *"Draft a ticket from these student reports and this event log. 24 students in ITSM2200 can't finish Lab 4 before Friday's assessment."*
- *"Which service should I use for a broken lab computer?"*
- *"That draft looks good. Do a dry run on the request form, then submit it."*
- *"What's the status of ticket 123456, and what was the last update?"*
- *"Add tonight's updated hypervisor log to ticket 123456."*
- *"Show me all my open tickets."*

A typical agent workflow is: `tdx_search_tickets`, then `tdx_draft_academic_ticket`, then the user reviews the draft, then `tdx_create_ticket` with `dryRun` first, then `tdx_get_ticket` to follow up. The server's MCP `instructions` give agents this workflow, adjusted to the mode.

## Troubleshooting

**Portal mode**

| Symptom | Likely cause and fix |
|---|---|
| "The service desk session has expired or does not exist" | Run `npm run auth` and sign in. Then retry; no restart is needed. |
| `npm run auth` says "Sign-in did not complete" after 10 minutes | The window was behind other windows, or sign-in wasn't finished. Run it again and look in the taskbar. |
| The browser fails to launch (for example "Chromium distribution 'msedge' is not found") | Edge isn't where Playwright expects it. Set `TDX_PORTAL_BROWSER=chrome`, or `TDX_PORTAL_BROWSER_PATH` to the browser's `.exe`. |
| "Ticket N was not found in the service desk portal" | The portal only shows requests you submitted or are a contact on. |
| A dry run lists "Required field still empty" | Pass that field: `location`, `room`, or `fields: { "<label>": "<value>" }`. Some fields, such as Location Room, only appear once a campus is chosen. |
| A field says "no single match; choices include …" | Use one of the listed names exactly. The server won't guess between several matches. |
| "Service N has no request form you can submit in the portal" | That catalog entry is information only. Pick another service. |
| "Submitted, but the confirmation page did not show a ticket number" | Check Ticket Requests in the portal before trying again, so you don't file a duplicate. |
| Calls time out | The portal is slow or its pages have changed. Raise `TDX_PORTAL_TIMEOUT_MS`. If it keeps happening after a TDX upgrade, the page selectors in `src/portal/client.ts` may need updating. |

**API mode**

| Symptom | Likely cause and fix |
|---|---|
| Tools answer "The TDX connection is not configured" | A required variable is missing or invalid; the message lists each one. Fix `.env` or the client's `env` block, then restart the MCP client. |
| "TDX refused the admin login" | Wrong BEID or Web Services Key, or the admin service account is inactive in TDAdmin. |
| "TDX_BEARER_TOKEN has probably expired" | Static tokens last 24 hours. Generate a new one, or switch to the admin key. |
| "not permitted to …" (HTTP 403) | The account cannot use this ticketing app or ticket type. Check `TDX_APP_ID` and ask a TDX administrator about the account's security role. |
| "No TDX person record matches …" | The requestor email is not a TDX primary or alert email. This server never creates people. |
| HTTP 400 naming a field such as "Campus is required" | The ticket form has a required custom attribute. Choose a type or form without one (custom attributes are not supported yet). |
| "TDX returned a non-JSON response" | `TDX_BASE_URL` points at the wrong place. It should end in `/TDWebApi` (or `/SBTDWebApi` for the sandbox). |
| "TDX rate limit reached" | Too many calls in a minute (search allows 30). Wait for the reset time in the message. |

**Either mode:** if the server does not appear in the client, the path in `args` is wrong or `npm run build` has not been run. Use an absolute path to `dist/index.js`, and check the client's MCP log for the server's stderr.

## Development

| Command | Purpose |
|---|---|
| `npm run build` | Compile `src/` to `dist/` |
| `npm test` | Vitest unit and integration tests (no network, no browser) |
| `npm run typecheck` | Type-check `src`, `test` and `scripts` |
| `npm run smoke` | Build, then drive the real `dist/index.js` over stdio against a local mock TDX HTTP server (API mode) |
| `npm run inspect` | Open the MCP Inspector against the built server |
| `npm run auth` | Sign in for portal mode |

The tests cover:

- payload construction: defaults, requestor resolution, disclosure idempotency, the academic impact section, HTML conversion and query parameters
- sanitization, including false-positive checks on real telemetry
- token caching, a single in-flight login, refresh-once-on-401, and static-token 401 messages
- 400, 403, 404 and 429 handling, and no retry on create
- all six tools in both modes over an in-memory MCP connection, with the portal browser replaced by a fake
- the portal page parsers, against synthetic pages

```
src/
  index.ts         stdio entry point (stderr logging only)
  auth-cli.ts      `npm run auth`: interactive portal sign-in
  server.ts        McpServer factory and per-mode agent instructions
  config.ts        env/.env loading, validation and mode selection (never crashes)
  compose.ts       the one place outgoing text is redacted and the disclosure added
  auth.ts          API mode: loginadmin JWT exchange, caching, refresh
  client.ts        API mode: TDX REST client, payload builders, requestor lookup
  portal/
    session.ts     sign-in, saved session, the shared hidden browser
    client.ts      portal pages: search, ticket detail, comments, request forms
    parse.ts       HTML parsing of portal pages
  sanitize.ts      PII/credential redaction
  format.ts        Markdown->HTML, HTML->text, disclosure, academic impact
  errors.ts        actionable error messages
  types.ts         TDX API types used
  tools/           tool registration for each mode
test/              vitest suites, the mock TDX helper and synthetic portal pages
scripts/smoke.ts   end-to-end stdio check (API mode)
```

## Verify against your tenant

**Portal mode** was checked against the live NSCC portal on 10 November 2026, with `TDX_DRY_RUN=true`:

- the hidden browser reused the saved session
- open requests and all requests, including paging past the first 30
- one request with its comments, and the "not found" answer for someone else's request
- the service catalog
- a dry-run request form: title, description, campus, room and source filled in, room choices listed when ambiguous, and the form's own validation passing
- a dry-run comment, typed into the comment box and not saved

Not yet exercised live: a real submit and a real comment, which file a ticket and notify IT staff. Before relying on them, run one deliberate test of each. Portal mode reads TDX's web pages, so a TDX upgrade can change them; the selectors are collected at the top of `src/portal/client.ts`.

**API mode** endpoint paths and field names were checked against NSCC's own TDX API specification (`https://servicedesk.nscc.ca/TDWebApi/swagger/v1/openapi.json`, 10 November 2026). Every endpoint and field the server uses is present there. These behaviours can only be confirmed with live credentials:

1. **Requestor lookup.** The server uses `GET /api/people/lookup`, then falls back to `GET /api/people/email/{email}`, which is newer and needs the TDPeople permission. If both are forbidden, it sends `RequestorEmail` and lets TDX match the requestor by email.
2. **Required form fields.** If your ticket form has required custom attributes, a create returns HTTP 400 and names the attribute. Pick a type and form without required attributes, or ask for that support to be added.
3. **What `applyDefaults=true` fills in** (account, status, priority) depends on the ticketing app's configuration. Run a dry run, then one real test ticket, preferably in the sandbox (`SBTDWebApi`).
4. **Ticket links** use TDX's `WebUiUrl` when present, otherwise `/TDNext/Apps/{appId}/Tickets/TicketDet?TicketID={id}`. Set `TDX_TICKET_URL_TEMPLATE` for client-portal links.

Documented API rate limits: create 120/min, search 30/min, most other calls 60/min, all per IP. A short 429 is waited out once (TDX recommends waiting at least 5 seconds). A longer one is reported with its reset time.

For both modes, replace the default disclosure wording with NSCC's official AI transparency text through `TDX_AI_DISCLOSURE_TEXT`. The default student-number pattern assumes `W0` plus 6–7 digits; adjust `TDX_REDACT_PATTERNS` if NSCC's format differs.

## Limitations and next steps

- **Portal mode:** only your own requests; no private notes, status changes, assignment or SLA details; the request form fills text, rich-text, drop-down, lookup and radio fields, but not file uploads; calls run one at a time through a single hidden browser, which closes after 5 idle minutes.
- **API mode:** no custom attributes on create; search returns one page of up to 50 results (TDX also offers `/tickets/search/paged`).
- No file attachments in either mode. The API endpoint is `POST /api/{appId}/tickets/{id}/attachments`.
- stdio only. A Streamable HTTP transport would need authentication in front of it before it is exposed beyond localhost.

## License

MIT. See [LICENSE](LICENSE).
