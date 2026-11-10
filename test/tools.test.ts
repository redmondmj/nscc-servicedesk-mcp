/**
 * End-to-end tool tests: a real MCP client talks to the server over an in-memory
 * transport, and the server talks to a mocked TDX.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { LoadedConfig } from "../src/config.js";
import { createServerFactory } from "../src/server.js";
import { baseRoutes, json, loaded, mockTdx, noSleep } from "./helpers.js";

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
});

async function connect(config: LoadedConfig, routes: Parameters<typeof mockTdx>[0] = {}) {
  const tdx = mockTdx({ ...baseRoutes(), ...routes });
  const factory = createServerFactory({ loaded: config, fetchFn: tdx.fetchFn, sleep: noSleep, now: () => new Date("2026-11-10T12:00:00Z") });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await factory().connect(serverTransport);
  const client = new Client({ name: "vitest-client", version: "1.0.0" });
  await client.connect(clientTransport);
  clients.push(client);
  return { client, tdx };
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as { type: string; text: string }[]).map(c => c.text).join("\n");

describe("MCP tools", () => {
  it("lists all six tools with annotations", async () => {
    const { client } = await connect(loaded());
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
    expect(create.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(create.inputSchema.properties).toHaveProperty("academicImpact");
  });

  it("previews a ticket with dryRun and sends nothing", async () => {
    const { client, tdx } = await connect(loaded());
    const result = await client.callTool({
      name: "tdx_create_ticket",
      arguments: { title: "Lab VMs fail", description: "VMs fail with password: hunter22", dryRun: true, response_format: "json" }
    });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as { dryRun: boolean; request: { body: { Description: string } }; redactions: object };
    expect(data.dryRun).toBe(true);
    expect(data.request.body.Description).not.toContain("hunter22");
    expect(data.request.body.Description).toContain("vitest-client"); // client name in the disclosure
    expect(data.redactions).toEqual({ secret: 1 });
    expect(tdx.callsTo("POST", "/api/42/tickets")).toHaveLength(0);
  });

  it("forces dry runs when TDX_DRY_RUN is on", async () => {
    const { client, tdx } = await connect(loaded({ TDX_DRY_RUN: "true" }));
    const result = await client.callTool({ name: "tdx_create_ticket", arguments: { title: "Lab VMs fail", description: "Some description" } });
    expect(text(result)).toMatch(/DRY RUN: nothing was sent to TDX \(TDX_DRY_RUN is on\)/);
    expect(tdx.callsTo("POST", "/api/42/tickets")).toHaveLength(0);
  });

  it("creates a ticket and returns its ID, link and status", async () => {
    const { client } = await connect(loaded(), {
      "POST /api/42/tickets": () => json(201, { ID: 555, Title: "Lab VMs fail", StatusName: "New", TypeName: "Incident", RequestorName: "Firstname Lastname" })
    });
    const result = await client.callTool({ name: "tdx_create_ticket", arguments: { title: "Lab VMs fail", description: "Some description" } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("# Ticket #555 created");
    expect(text(result)).toContain("https://tdx.example.edu/TDNext/Apps/42/Tickets/TicketDet?TicketID=555");
    expect(text(result)).toContain("**Status:** New");
  });

  it("gets a ticket with its three latest feed entries", async () => {
    const feed = [1, 2, 3, 4].map(i => ({ ID: i, CreatedDate: `2026-11-0${i}T10:00:00Z`, CreatedFullName: `Tech ${i}`, Body: `<p>Update ${i}</p>`, IsPrivate: i === 4 }));
    const { client } = await connect(loaded(), {
      "GET /api/42/tickets/:id/feed": () => json(200, feed),
      "GET /api/42/tickets/:id": () =>
        json(200, {
          ID: 77,
          Title: "Printer",
          StatusName: "In Process",
          StatusClass: 2,
          ResponsibleFullName: "Pat Tech",
          ResponsibleGroupName: "Campus IT",
          Description: "<p>Broken</p>",
          IsRichHtml: true
        })
    });
    const result = await client.callTool({ name: "tdx_get_ticket", arguments: { ticketId: 77, response_format: "json" } });
    const data = result.structuredContent as { status: string; assignedPerson: { name: string }; assignedGroup: string; description: string; recentFeed: { body: string }[] };
    expect(data.status).toBe("In Process");
    expect(data.assignedPerson.name).toBe("Pat Tech");
    expect(data.assignedGroup).toBe("Campus IT");
    expect(data.description).toBe("Broken");
    expect(data.recentFeed.map(f => f.body)).toEqual(["Update 4", "Update 3", "Update 2"]);
  });

  it("searches tickets and formats the results", async () => {
    const { client } = await connect(loaded(), {
      "POST /api/42/tickets/search": () =>
        json(200, [{ ID: 10, Title: "Hyper-V lab down", StatusName: "New", StatusClass: 1, RequestorName: "F L", CreatedDate: "2026-11-09T14:00:00Z" }])
    });
    const result = await client.callTool({ name: "tdx_search_tickets", arguments: { query: "Hyper-V", openOnly: true } });
    expect(text(result)).toContain("**#10 — Hyper-V lab down**");
    expect(text(result)).toContain("Status: New (New)");
  });

  it("rejects a search with no filters", async () => {
    const { client } = await connect(loaded());
    const result = await client.callTool({ name: "tdx_search_tickets", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/at least one of query, statusId or requestorEmail/);
  });

  it("drafts an academic ticket offline, even without TDX configuration", async () => {
    const { client, tdx } = await connect(loaded({ TDX_BASE_URL: "" }));
    const result = await client.callTool({
      name: "tdx_draft_academic_ticket",
      arguments: {
        summary: "Hyper-V VMs in lab 2B fail to start for NETW1100. Students cannot complete Lab 3.",
        courseCode: "NETW1100",
        cohortSize: 24,
        rawTelemetry:
          "2026-11-09 14:22:01 ERROR 'LAB2B-07' failed to start. (Virtual machine ID 3F2504E0)\nError 0x80070005 Access denied\nEvent ID: 3040\nINFO all good\nFullyQualifiedErrorId : InvalidParameter,Microsoft.HyperV.PowerShell.Commands.StartVM\nlogged by C:\\Users\\jdoe\\diag.ps1",
        studentReports: "Several students said the VM never boots and they cannot tell if they did something wrong.",
        response_format: "json"
      }
    });
    expect(result.isError).toBeFalsy();
    const draft = result.structuredContent as { title: string; description: string; missingSections: string[]; signals: { errorCodes: string[]; eventIds: string[] } };
    expect(draft.title).toBe("Hyper-V VMs in lab 2B fail to start for NETW1100");
    for (const heading of ["Executive Summary", "Technical Telemetry & Root Cause Analysis", "Pedagogical Impact on Non-Systems Majors", "Proposed Resolution / Infrastructure Recommendation", "AI Transparency Disclosure"]) {
      expect(draft.description).toContain(heading);
    }
    expect(draft.signals.errorCodes).toEqual(["0x80070005"]);
    expect(draft.signals.eventIds).toEqual(["3040"]);
    expect(draft.missingSections).toEqual(["Root cause analysis", "Pedagogical impact", "Proposed resolution"]);
    expect(draft.description).not.toContain("jdoe");
    expect(tdx.calls).toHaveLength(0);
  });

  it("returns configuration problems as a tool error", async () => {
    const { client } = await connect(loaded({ TDX_BASE_URL: "", TDX_APP_ID: "" }));
    const result = await client.callTool({ name: "tdx_get_ticket", arguments: { ticketId: 1 } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not configured.*TDX_BASE_URL is not set.*TDX_APP_ID is not set/s);
  });

  it("lists ticket types and marks the server default", async () => {
    const { client, tdx } = await connect(loaded(), {
      "GET /api/42/tickets/types": () =>
        json(200, [
          { ID: 7, Name: "Incident", CategoryName: "IT", IsActive: true },
          { ID: 8, Name: "Old type", IsActive: false }
        ])
    });
    const result = await client.callTool({ name: "tdx_list_ticket_options", arguments: { category: "types" } });
    expect(text(result)).toContain("| 7 | Incident | category: IT; server default |");
    expect(text(result)).not.toContain("Old type");
    expect(tdx.callsTo("GET", "/api/42/tickets/types")[0]!.query.get("isActive")).toBe("true");
  });

  it("posts a feed entry", async () => {
    const { client, tdx } = await connect(loaded(), {
      "POST /api/42/tickets/:id/feed": () => json(200, { ID: 901, CreatedDate: "2026-11-10T12:00:00Z" })
    });
    const result = await client.callTool({ name: "tdx_add_feed_entry", arguments: { ticketId: 77, comments: "Still failing after reboot." } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Posted a public comment to ticket #77");
    const body = tdx.callsTo("POST", "/api/42/tickets/77/feed")[0]!.body as { IsPrivate: boolean; Comments: string };
    expect(body.IsPrivate).toBe(false);
    expect(body.Comments).toContain("Still failing after reboot.");
  });
});
