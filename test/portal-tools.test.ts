/**
 * Portal-mode tools over an in-memory MCP connection, with the browser replaced by a
 * fake. The real PortalClient prepare* methods run, so sanitization and the AI
 * disclosure are tested exactly as they would be sent.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { parseConfig, type LoadedConfig } from "../src/config.js";
import { PortalClient, type FormOutcome, type PreparedPortalComment, type PreparedPortalTicket } from "../src/portal/client.js";
import type { PortalBrowser } from "../src/portal/session.js";
import { createServerFactory } from "../src/server.js";

const PORTAL_ENV = { TDX_PORTAL_URL: "https://desk.example.edu/TDClient/99/Portal", TDX_PORTAL_SERVICE_ID: "40159", TDX_PORTAL_LOCATION: "Main Campus" };

class FakePortal extends PortalClient {
  comments: { prepared: PreparedPortalComment; dryRun: boolean }[] = [];
  creates: { prepared: PreparedPortalTicket; dryRun: boolean }[] = [];

  constructor(config: LoadedConfig) {
    super(config.portal!, config.sanitizer, {} as PortalBrowser);
  }
  override async searchTickets() {
    return {
      rows: [{ id: 1001, title: "Lab VMs fail to start", account: null, service: "Computers", offering: null, status: "New", requestor: "Pat", modified: "Tue 11/10/26", url: this.ticketUrl(1001) }],
      total: 1
    };
  }
  override async getTicket(id: number) {
    return {
      id,
      kind: "Incident",
      title: "Lab VMs fail to start",
      status: "New",
      properties: { Location: "Main Campus" },
      descriptionHtml: "<p>Broken</p>",
      requestor: { name: "Pat Example", email: null },
      url: this.ticketUrl(id),
      feed: [1, 2, 3, 4].map(i => ({ id: i, createdDate: `2026-11-0${i}T10:00:00.000Z`, author: `Tech ${i}`, bodyHtml: `<p>Update ${i}</p>`, isCommunication: true }))
    };
  }
  override async addComment(prepared: PreparedPortalComment, dryRun: boolean) {
    this.comments.push({ prepared, dryRun });
    return { posted: !dryRun, confirmed: !dryRun, entryId: dryRun ? null : 77, createdDate: dryRun ? null : "2026-11-10T12:00:00.000Z" };
  }
  override async createTicket(prepared: PreparedPortalTicket, dryRun: boolean): Promise<FormOutcome> {
    this.creates.push({ prepared, dryRun });
    return {
      submitted: !dryRun,
      ticketId: dryRun ? null : 2002,
      url: dryRun ? null : this.ticketUrl(2002),
      fields: [{ label: "Location", requested: "Main Campus", set: "Main Campus" }],
      missingRequired: [],
      validationErrors: [],
      notes: []
    };
  }
  override async listServices() {
    return [{ id: 40159, name: "Lab help", url: "https://desk.example.edu/x" }];
  }
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
});

async function connect(env: Record<string, string> = {}) {
  const config = parseConfig({ ...PORTAL_ENV, ...env });
  const portal = new FakePortal(config);
  const factory = createServerFactory({ loaded: config, portal, now: () => new Date("2026-11-10T12:00:00Z") });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await factory().connect(serverTransport);
  const client = new Client({ name: "vitest-client", version: "1.0.0" });
  await client.connect(clientTransport);
  clients.push(client);
  return { client, portal };
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as { text: string }[]).map(c => c.text).join("\n");

describe("portal mode", () => {
  it("is chosen automatically when no API credentials are set", () => {
    expect(parseConfig(PORTAL_ENV).mode).toBe("portal");
    expect(parseConfig({ ...PORTAL_ENV, TDX_BEARER_TOKEN: "x" }).mode).toBe("api");
    expect(parseConfig({ ...PORTAL_ENV, TDX_BEARER_TOKEN: "x", TDX_MODE: "portal" }).mode).toBe("portal");
  });

  it("exposes the same six tool names with portal-only arguments", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual([
      "tdx_add_feed_entry",
      "tdx_create_ticket",
      "tdx_draft_academic_ticket",
      "tdx_get_ticket",
      "tdx_list_ticket_options",
      "tdx_search_tickets"
    ]);
    const create = tools.find(t => t.name === "tdx_create_ticket")!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["serviceId", "location", "room", "fields"]));
    expect(create.inputSchema.properties).not.toHaveProperty("typeId");
    expect(tools.find(t => t.name === "tdx_search_tickets")!.description).toMatch(/NOT a college-wide duplicate check/);
  });

  it("rejects API-only create arguments", async () => {
    const { client, portal } = await connect();
    const result = await client.callTool({ name: "tdx_create_ticket", arguments: { title: "Lab VMs fail", description: "Some description", typeId: 7 } });
    expect(result.isError).toBe(true);
    expect(portal.creates).toHaveLength(0);
  });

  it("never posts a requested private note, and refuses status changes", async () => {
    const { client, portal } = await connect();
    const priv = await client.callTool({ name: "tdx_add_feed_entry", arguments: { ticketId: 1001, comments: "secret note", isPrivate: true } });
    expect(priv.isError).toBe(true);
    expect(text(priv)).toMatch(/cannot post private comments/);
    const status = await client.callTool({ name: "tdx_add_feed_entry", arguments: { ticketId: 1001, comments: "done", newStatusId: 4 } });
    expect(status.isError).toBe(true);
    expect(text(status)).toMatch(/cannot change a ticket's status/);
    expect(portal.comments).toHaveLength(0);
  });

  it("sanitizes comments and adds the disclosure before they reach the browser", async () => {
    const { client, portal } = await connect();
    const result = await client.callTool({ name: "tdx_add_feed_entry", arguments: { ticketId: 1001, comments: "New log, password=Hunter22 from C:\\Users\\jdoe\\x.log" } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Posted a comment to ticket #1001");
    const sent = portal.comments[0]!;
    expect(sent.dryRun).toBe(false);
    expect(sent.prepared.bodyHtml).not.toMatch(/Hunter22|jdoe/);
    expect(sent.prepared.bodyHtml).toContain("AI Transparency Disclosure");
  });

  it("builds the request form fill from defaults, sanitized, and honours TDX_DRY_RUN", async () => {
    const { client, portal } = await connect({ TDX_DRY_RUN: "true" });
    const result = await client.callTool({
      name: "tdx_create_ticket",
      arguments: { title: "Lab VMs fail for W0123456", description: "Details with token=abcdef123456", room: "B101", fields: { "Due Date (mm/dd/yyyy)": "12/01/2026" } }
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/DRY RUN: service 40159's request form was filled but not submitted/);
    const { prepared, dryRun } = portal.creates[0]!;
    expect(dryRun).toBe(true);
    expect(prepared.serviceId).toBe(40159);
    expect(prepared.formUrl).toBe("https://desk.example.edu/TDClient/99/Portal/Requests/Service/40159/x/Request");
    expect(prepared.title).toBe("Lab VMs fail for [REDACTED:custom]");
    expect(prepared.descriptionHtml).not.toContain("abcdef123456");
    expect(prepared.descriptionHtml).toContain("AI Transparency Disclosure");
    expect(prepared.fields).toEqual([
      ["Location", "Main Campus"],
      ["Location Room", "B101"],
      ["Source", "Service Desk Self Service Portal"],
      ["Due Date (mm/dd/yyyy)", "12/01/2026"]
    ]);
  });

  it("asks for a service when none is configured", async () => {
    const { client } = await connect({ TDX_PORTAL_SERVICE_ID: "" });
    const result = await client.callTool({ name: "tdx_create_ticket", arguments: { title: "Lab VMs fail", description: "Some description" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/No service chosen/);
  });

  it("reports a created ticket", async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: "tdx_create_ticket", arguments: { title: "Lab VMs fail", description: "Some description" } });
    expect(text(result)).toContain("# Ticket #2002 created");
  });

  it("gets a ticket with its latest comments and lists services", async () => {
    const { client } = await connect();
    const got = await client.callTool({ name: "tdx_get_ticket", arguments: { ticketId: 1001, response_format: "json" } });
    const data = got.structuredContent as { recentFeed: { body: string }[]; status: string };
    expect(data.status).toBe("New");
    expect(data.recentFeed.map(f => f.body)).toEqual(["Update 4", "Update 3", "Update 2"]);
    const services = await client.callTool({ name: "tdx_list_ticket_options", arguments: { query: "lab" } });
    expect(text(services)).toContain("| 40159 | Lab help (default) |");
    const search = await client.callTool({ name: "tdx_search_tickets", arguments: {} });
    expect(text(search)).toContain("**#1001 — Lab VMs fail to start**");
  });

  it("uses agentName in the AI disclosure when supplied and falls back to TDX_CLIENT_NAME", async () => {
    const { client, portal } = await connect({ TDX_CLIENT_NAME: "Fallback Harness" });
    await client.callTool({
      name: "tdx_create_ticket",
      arguments: {
        title: "Lab VMs fail",
        description: "Some description",
        agentName: "Antigravity (Gemini 4 Neon)"
      }
    });
    expect(portal.creates[0]!.prepared.descriptionHtml).toContain("Antigravity (Gemini 4 Neon)");

    await client.callTool({
      name: "tdx_add_feed_entry",
      arguments: {
        ticketId: 1001,
        comments: "Checking logs",
        agentName: "Claude Code (Claude Sonnet)"
      }
    });
    expect(portal.comments[0]!.prepared.bodyHtml).toContain("Claude Code (Claude Sonnet)");

    const draft = await client.callTool({
      name: "tdx_draft_academic_ticket",
      arguments: {
        summary: "Hyper-V VMs fail to boot in lab 312.",
        agentName: "Antigravity (Gemini 4 Neon)"
      }
    });
    expect(text(draft)).toContain("Antigravity (Gemini 4 Neon)");
  });
});
