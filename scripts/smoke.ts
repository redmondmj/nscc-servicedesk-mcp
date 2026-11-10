/**
 * Smoke test: starts the BUILT server (dist/index.js) over stdio, pointed at a local
 * mock TDX HTTP server, and calls every tool the way an MCP client would.
 * Exits non-zero on any failure. Run with: npm run smoke
 *
 * Never touches a real TDX instance.
 */
import { strict as assert } from "node:assert";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const UID = "9b1c0d6e-0000-4000-8000-000000000001";
const posted: { path: string; body: unknown }[] = [];

const readBody = (req: IncomingMessage) =>
  new Promise<string>(resolve => {
    let data = "";
    req.on("data", chunk => (data += chunk));
    req.on("end", () => resolve(data));
  });

const tdx = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.replace(/^\/TDWebApi/, "");
  const raw = await readBody(req);
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.method === "POST" && path === "/api/auth/loginadmin") {
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    return send(200, `${enc({ alg: "HS256" })}.${enc({ exp })}.c2ln`);
  }
  if (req.headers.authorization?.startsWith("Bearer ") !== true) return send(401, { Message: "No token" });
  if (req.method === "GET" && path === "/api/people/lookup") {
    return send(200, [{ UID, FullName: "Firstname Lastname", PrimaryEmail: url.searchParams.get("searchText"), IsActive: true }]);
  }
  if (req.method === "POST" && path === "/api/42/tickets/search") {
    return send(200, [{ ID: 1001, Title: "Existing Hyper-V issue", StatusName: "New", StatusClass: 1, RequestorName: "F L", CreatedDate: "2026-11-01T10:00:00Z" }]);
  }
  if (req.method === "POST" && path === "/api/42/tickets") {
    posted.push({ path, body: JSON.parse(raw) });
    return send(201, { ID: 2002, Title: JSON.parse(raw).Title, StatusName: "New", TypeName: "Incident" });
  }
  if (req.method === "GET" && path === "/api/42/tickets/2002") {
    return send(200, { ID: 2002, Title: "Smoke ticket", StatusName: "New", Description: "<p>Hello</p>", IsRichHtml: true });
  }
  if (req.method === "GET" && path === "/api/42/tickets/2002/feed") {
    return send(200, [{ ID: 1, CreatedDate: "2026-11-10T10:00:00Z", CreatedFullName: "Tech", Body: "Looking into it" }]);
  }
  if (req.method === "POST" && path === "/api/42/tickets/2002/feed") {
    posted.push({ path, body: JSON.parse(raw) });
    return send(200, { ID: 3003, CreatedDate: "2026-11-10T12:00:00Z" });
  }
  if (req.method === "GET" && path === "/api/42/tickets/priorities") {
    return send(200, [{ ID: 1, Name: "Low", IsActive: true }, { ID: 2, Name: "High", IsActive: true, IsDefault: true }]);
  }
  send(404, { Message: `mock: no route ${req.method} ${path}` });
});

await new Promise<void>(resolve => tdx.listen(0, "127.0.0.1", resolve));
const port = (tdx.address() as AddressInfo).port;

const client = new Client({ name: "smoke-test", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: {
    ...getDefaultEnvironment(),
    TDX_ENV_FILE: "does-not-exist.env", // ignore any developer .env
    TDX_BASE_URL: `http://127.0.0.1:${port}/TDWebApi`,
    TDX_ALLOW_INSECURE_HTTP: "true",
    TDX_APP_ID: "42",
    TDX_BEID: "11111111-2222-3333-4444-555555555555",
    TDX_WEB_SERVICES_KEY: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    TDX_DEFAULT_REQUESTOR_EMAIL: "firstname.lastname@nscc.ca",
    TDX_DEFAULT_TYPE_ID: "7"
  },
  stderr: "pipe"
});
let stderr = "";
transport.stderr?.on("data", chunk => (stderr += String(chunk)));

try {
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text?: string }[]).map(c => c.text ?? "").join("\n");
    assert.ok(!result.isError, `${name} failed: ${text}`);
    return { result, text };
  };

  const { tools } = await client.listTools();
  assert.equal(tools.length, 6, "expected six tools");

  const search = await call("tdx_search_tickets", { query: "Hyper-V", openOnly: true });
  assert.match(search.text, /#1001/);

  const draft = await call("tdx_draft_academic_ticket", {
    summary: "Hyper-V VMs in lab 2B fail to start. Lab 3 is blocked.",
    courseCode: "NETW1100",
    cohortSize: 24,
    rawTelemetry: "ERROR Start-VM failed 0x80070005\npassword=Lab2026!",
    response_format: "json"
  });
  const { title, description } = draft.result.structuredContent as { title: string; description: string };
  assert.ok(!description.includes("Lab2026!"), "draft must redact the password");

  const preview = await call("tdx_create_ticket", { title, description, dryRun: true });
  assert.match(preview.text, /DRY RUN/);
  assert.equal(posted.length, 0, "dry run must not POST");

  const created = await call("tdx_create_ticket", { title, description });
  assert.match(created.text, /Ticket #2002 created/);
  const sent = posted[0]!.body as { RequestorUid: string; Description: string; TypeID: number };
  assert.equal(sent.RequestorUid, UID);
  assert.equal(sent.TypeID, 7);
  assert.equal(sent.Description.match(/AI Transparency Disclosure/g)?.length, 1, "exactly one disclosure");

  const got = await call("tdx_get_ticket", { ticketId: 2002 });
  assert.match(got.text, /Looking into it/);

  const feed = await call("tdx_add_feed_entry", { ticketId: 2002, comments: "Rebooted host; still failing." });
  assert.match(feed.text, /Posted a public comment/);

  const options = await call("tdx_list_ticket_options", { category: "priorities" });
  assert.match(options.text, /\| 2 \| High \| TDX default \|/);

  const invalid = await client.callTool({ name: "tdx_get_ticket", arguments: { ticketId: -1 } });
  assert.equal(invalid.isError, true, "a negative ticket ID must be rejected");

  console.error("Smoke test passed: 6 tools, stdio transport, mock TDX.");
} catch (error) {
  console.error("Smoke test FAILED:", error);
  console.error("--- server stderr ---\n" + stderr);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  tdx.close();
}
