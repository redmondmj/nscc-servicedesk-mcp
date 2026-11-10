import { describe, expect, it } from "vitest";
import { TdxClient, type CreateTicketInput } from "../src/client.js";
import { TdxApiError } from "../src/errors.js";
import { baseRoutes, json, loaded, mockTdx, noSleep, REQUESTOR, REQUESTOR_UID, tdxConfig } from "./helpers.js";

const disclosure = { client: "test-client", server: "nscc-servicedesk-mcp", timestamp: "2026-11-10T12:00:00Z" };

function makeClient(routes: Parameters<typeof mockTdx>[0], env: Record<string, string | undefined> = {}) {
  const tdx = mockTdx({ ...baseRoutes(), ...routes });
  const config = loaded(env);
  const client = new TdxClient({ config: tdxConfig(env), sanitizer: config.sanitizer, fetchFn: tdx.fetchFn, sleep: noSleep });
  return { tdx, client };
}

const createInput = (overrides: Partial<CreateTicketInput> = {}): CreateTicketInput => ({
  title: "NETW1100 lab 2B: Hyper-V VMs fail to start",
  description: "## Summary\n\nVMs fail with 0x80070005. Student W0123456 reported it; admin password=Lab2026! was used.",
  includeAIDisclosure: true,
  descriptionFormat: "html",
  disclosure,
  ...overrides
});

describe("prepareCreateTicket", () => {
  it("builds the TDX payload with defaults, requestor UID, sanitized HTML and disclosure", async () => {
    const { client } = makeClient({});
    const prepared = await client.prepareCreateTicket(
      createInput({ academicImpact: { courseCode: "NETW1100", cohortSize: 24, barrierSummary: "Labs 3-5 blocked" }, priorityId: 3 })
    );
    expect(prepared.path).toBe("/api/42/tickets");
    expect(prepared.query).toEqual({
      applyDefaults: "true",
      NotifyRequestor: "true",
      NotifyResponsible: "true",
      EnableNotifyReviewer: "false",
      AllowRequestorCreation: "false"
    });
    const body = prepared.body;
    expect(body).toMatchObject({ TypeID: 7, RequestorUid: REQUESTOR_UID, PriorityID: 3, IsRichHtml: true });
    expect(body.RequestorEmail).toBeUndefined();
    expect(body.Description).toContain("<h2>Summary</h2>");
    expect(body.Description).toContain("<h3>Academic Impact</h3>");
    expect(body.Description).toContain("AI Transparency Disclosure");
    expect(body.Description).not.toMatch(/W0123456|Lab2026!/);
    expect(prepared.redactions).toEqual({ custom: 1, secret: 1 });
  });

  it("uses explicit IDs over defaults and sends plain text when asked", async () => {
    const { client } = makeClient({}, { TDX_DEFAULT_SOURCE_ID: "8", TDX_DEFAULT_ACCOUNT_ID: "100" });
    const prepared = await client.prepareCreateTicket(createInput({ typeId: 11, sourceId: 9, descriptionFormat: "text", includeAIDisclosure: false }));
    expect(prepared.body).toMatchObject({ TypeID: 11, SourceID: 9, AccountID: 100, IsRichHtml: false });
    expect(prepared.body.Description.startsWith("## Summary")).toBe(true);
    expect(prepared.body.Description).not.toContain("AI Transparency Disclosure");
  });

  it("does not add a second disclosure to a drafted body", async () => {
    const { client } = makeClient({});
    const drafted = "Body\n\n---\n\n### AI Transparency Disclosure\n\nAlready here.";
    const prepared = await client.prepareCreateTicket(createInput({ description: drafted, descriptionFormat: "text" }));
    expect(prepared.body.Description.match(/AI Transparency Disclosure/g)).toHaveLength(1);
    expect(prepared.notes.join(" ")).toMatch(/not added twice/);
  });

  it("requires a ticket type", async () => {
    const { client } = makeClient({}, { TDX_DEFAULT_TYPE_ID: "" });
    await expect(client.prepareCreateTicket(createInput())).rejects.toThrow(/TDX_DEFAULT_TYPE_ID/);
  });

  it("fails clearly when no TDX person matches the requestor", async () => {
    const { client } = makeClient({
      "GET /api/people/lookup": () => json(200, []),
      "GET /api/people/email/:email": () => json(404, { Message: "Not found" })
    });
    await expect(client.prepareCreateTicket(createInput({ requestorEmail: "nobody@example.edu" }))).rejects.toThrow(/No TDX person record matches nobody@example.edu/);
  });

  it("uses the exact-email endpoint when lookup finds nothing", async () => {
    const { client, tdx } = makeClient({
      "GET /api/people/lookup": () => json(200, []),
      "GET /api/people/email/:email": () => json(200, { UID: "uid-from-email", FullName: "X", IsActive: true })
    });
    const prepared = await client.prepareCreateTicket(createInput({ requestorEmail: "first+lab@example.edu" }));
    expect(prepared.body.RequestorUid).toBe("uid-from-email");
    expect(tdx.calls.some(c => c.path === "/api/people/email/first+lab@example.edu")).toBe(true);
  });

  it("falls back to TDX email matching when people lookup is forbidden", async () => {
    const { client } = makeClient({
      "GET /api/people/lookup": () => json(403, { Message: "Forbidden" }),
      "GET /api/people/email/:email": () => json(403, { Message: "Forbidden" })
    });
    const prepared = await client.prepareCreateTicket(createInput());
    expect(prepared.body.RequestorUid).toBeUndefined();
    expect(prepared.body.RequestorEmail).toBe(REQUESTOR);
    expect(prepared.notes.join(" ")).toMatch(/match the requestor by email/);
  });

  it("falls back to TDX email matching when lookup is empty but the exact-email check is forbidden", async () => {
    const { client } = makeClient({
      "GET /api/people/lookup": () => json(200, []),
      "GET /api/people/email/:email": () => json(403, { Message: "Requires TDPeople" })
    });
    const prepared = await client.prepareCreateTicket(createInput());
    expect(prepared.body.RequestorUid).toBeUndefined();
    expect(prepared.body.RequestorEmail).toBe(REQUESTOR);
    expect(prepared.notes.join(" ")).toMatch(/could not be verified/);
  });

  it("refuses ambiguous requestor matches", async () => {
    const { client } = makeClient({
      "GET /api/people/lookup": () =>
        json(200, [
          { UID: "a", FullName: "A One", PrimaryEmail: REQUESTOR, IsActive: true },
          { UID: "b", FullName: "B Two", AlertEmail: REQUESTOR, IsActive: true }
        ])
    });
    await expect(client.prepareCreateTicket(createInput())).rejects.toThrow(/More than one TDX person/);
  });
});

describe("createTicket", () => {
  it("sends exactly the prepared payload and does not retry a failed create", async () => {
    const { client, tdx } = makeClient({ "POST /api/42/tickets": () => json(503, { Message: "busy" }) });
    const prepared = await client.prepareCreateTicket(createInput());
    const error = await client.createTicket(prepared).catch(e => e as TdxApiError);
    expect((error as TdxApiError).status).toBe(503);
    const posts = tdx.callsTo("POST", "/api/42/tickets");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual(prepared.body);
    expect(posts[0]!.query.get("AllowRequestorCreation")).toBe("false");
    expect(posts[0]!.headers["content-type"]).toMatch(/application\/json/);
  });

  it("returns the created ticket and builds a TDNext link", async () => {
    const { client } = makeClient({ "POST /api/42/tickets": () => json(201, { ID: 98765, Title: "t", StatusName: "New" }) });
    const ticket = await client.createTicket(await client.prepareCreateTicket(createInput()));
    expect(ticket.ID).toBe(98765);
    expect(client.ticketUrl(ticket)).toBe("https://tdx.example.edu/TDNext/Apps/42/Tickets/TicketDet?TicketID=98765");
    expect(client.ticketUrl({ ID: 1, WebUiUrl: "https://tdx.example.edu/TDNext/x" })).toBe("https://tdx.example.edu/TDNext/x");
  });

  it("explains 400 and 403 responses", async () => {
    const bad = makeClient({ "POST /api/42/tickets": () => json(400, { Message: "Attribute 'Campus' is required." }) });
    await expect(bad.client.createTicket(await bad.client.prepareCreateTicket(createInput()))).rejects.toThrow(
      /Campus' is required.*tdx_list_ticket_options/s
    );
    const forbidden = makeClient({ "POST /api/42/tickets": () => json(403, { Message: "Access denied" }) });
    await expect(forbidden.client.createTicket(await forbidden.client.prepareCreateTicket(createInput()))).rejects.toThrow(
      /not permitted to create a ticket.*TDX_APP_ID \(42\)/s
    );
  });
});

describe("searchTickets", () => {
  it("maps inputs to the TicketSearch body", async () => {
    const { client, tdx } = makeClient({ "POST /api/42/tickets/search": () => json(200, [{ ID: 1, Title: "a" }]) });
    await client.searchTickets({ query: "Hyper-V", maxResults: 5, openOnly: true, requestorEmail: REQUESTOR });
    await client.searchTickets({ query: "x", maxResults: 3, statusId: 77, openOnly: true });
    const [first, second] = tdx.callsTo("POST", "/api/42/tickets/search");
    expect(first!.body).toEqual({ MaxResults: 5, SearchText: "Hyper-V", StatusClassIDs: [1, 2, 5, 6], RequestorEmailSearch: REQUESTOR });
    expect(second!.body).toEqual({ MaxResults: 3, SearchText: "x", StatusIDs: [77] });
  });

  it("waits out a short rate limit and retries once", async () => {
    const waits: number[] = [];
    const tdx = mockTdx({
      ...baseRoutes(),
      "POST /api/42/tickets/search": (_c, i) =>
        i === 0 ? json(429, { Message: "slow down" }, { "X-RateLimit-Reset": new Date(Date.now() + 8_000).toUTCString() }) : json(200, [])
    });
    const client = new TdxClient({ config: tdxConfig(), sanitizer: loaded().sanitizer, fetchFn: tdx.fetchFn, sleep: async ms => void waits.push(ms) });
    await client.searchTickets({ query: "x", maxResults: 5 });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(5_000);
    expect(waits[0]).toBeLessThanOrEqual(9_000);
  });

  it("reports a long rate limit instead of waiting", async () => {
    const reset = new Date(Date.now() + 120_000).toUTCString();
    const { client } = makeClient({ "POST /api/42/tickets/search": () => json(429, {}, { "X-RateLimit-Reset": reset }) });
    await expect(client.searchTickets({ query: "x", maxResults: 5 })).rejects.toThrow(new RegExp(`resets at ${reset}`));
  });
});

describe("getTicket / feed", () => {
  it("explains a 404 with the app ID", async () => {
    const { client } = makeClient({ "GET /api/42/tickets/:id": () => json(404, { Message: "Ticket not found" }) });
    await expect(client.getTicket(999)).rejects.toThrow(/Ticket 999 does not exist in ticketing app 42/);
  });

  it("builds sanitized feed entries", () => {
    const { client } = makeClient({});
    const prepared = client.prepareFeedEntry({
      ticketId: 5,
      comments: "New log from C:\\Users\\jdoe\\lab.log, token=abc123xyz",
      isPrivate: true,
      newStatusId: 4,
      notify: ["tech@example.edu"],
      includeAIDisclosure: true,
      format: "text",
      disclosure
    });
    expect(prepared.path).toBe("/api/42/tickets/5/feed");
    expect(prepared.body).toMatchObject({ IsPrivate: true, IsRichHtml: false, NewStatusID: 4, Notify: ["tech@example.edu"] });
    expect(prepared.body.Comments).not.toMatch(/jdoe|abc123xyz/);
    expect(prepared.body.Comments).toContain("AI Transparency Disclosure");
  });
});
