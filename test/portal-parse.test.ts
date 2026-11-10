/**
 * Portal parsers against synthetic fixtures. The markup mirrors the element IDs and
 * classes the TDX client portal renders; all names and data are invented.
 */
import { describe, expect, it } from "vitest";
import { findPostedEntry, parseFeedNames, parseServices, parseTicketDetail, parseTicketList } from "../src/portal/parse.js";

const PORTAL = "https://desk.example.edu/TDClient/99/Portal";

const LIST_HTML = `<!DOCTYPE html><html><head><title>Ticket Requests</title></head><body>
<h1><span id="ctl00_ctl00_cpContent_cpContent_lblResults">Ticket Requests (2)</span></h1>
<table id="ctl00_ctl00_cpContent_cpContent_grdTickets" class="table">
  <thead><tr>
    <th><a>ID<span class="sr-only">Sort by ID Ascending</span></a></th>
    <th><a>Title<span class="sr-only">Sort by Title Ascending</span></a></th>
    <th><a>Acct/Dept<span class="sr-only">Sort by Acct/Dept Ascending</span></a></th>
    <th><a>Service<span class="sr-only">Sort by Service Ascending</span></a></th>
    <th><a>Service Offering<span class="sr-only">Sort by Service Offering Ascending</span></a></th>
    <th><a>Status<span class="sr-only">Sort by Status Ascending</span></a></th>
    <th><a>Reviewer<span class="sr-only">Sort by Reviewer Ascending</span></a></th>
    <th><a>Requestor<span class="sr-only">Sort by Requestor Ascending</span></a></th>
    <th><a>Modified<span class="sr-only">Sort by Modified Ascending</span></a></th>
  </tr></thead>
  <tbody>
    <tr><td>1001</td><td><a href="/TDClient/99/Portal/Requests/TicketRequests/TicketDet?TicketID=abc__">Lab VMs fail to start</a></td>
      <td>School of Tech</td><td>I'm having issues with my computer</td><td></td><td>New</td><td></td><td><a href="#">Pat Example</a></td><td>Tue 11/10/26 1:58 AM</td></tr>
    <tr><td>1002</td><td><a href="/TDClient/99/Portal/Requests/TicketRequests/TicketDet?TicketID=def__">Printer jam</a></td>
      <td>School of Tech</td><td>Printing</td><td>Lab printers</td><td>In Process</td><td></td><td><a href="#">Pat Example</a></td><td>Fri 10/30/26 9:00 AM</td></tr>
  </tbody>
</table></body></html>`;

const DETAIL_HTML = `<!DOCTYPE html><html><head><title>Incident Detail - 1001: Lab VMs fail to start</title></head><body>
<h1> Lab VMs fail to start <span class="pull-right"><span id="ctl00_ctl00_cpContent_cpContent_lblStatus" class="status green">New</span></span></h1>
<div id="divAccount" class="disp-group"><span class="control-label">Account/Department</span><div>School of Tech</div></div>
<div id="ctl00_ctl00_cpContent_cpContent_divService" class="disp-group"><span class="control-label">Service</span><div>I'm having issues with my computer</div></div>
<div class="disp-group"><span class="control-label">Location</span><div>Main Campus - Room B101</div></div>
<div class="disp-group"><span class="control-label">Created</span><div>Tue 11/10/26 1:53 AM by Pat Example</div></div>
<div id="ctl00_ctl00_cpContent_cpContent_divDescription" class="gutter-bottom-lg"><h2>Description</h2>
  <div class="ticket-desc"><p>VMs fail with <strong>0x80070005</strong>.</p></div></div>
<div class="panel panel-default panel-person-card"><div class="panel-heading"><h2 class="h3 panel-title">Requestor</h2></div>
  <div class="panel-body"><div class="media"><div class="media-body"><span class="media-heading h4"><a href="#">Pat Example</a></span>
  <div class="gutter-top-xs ellipsis"><a href="mailto:pat.example@example.edu">pat.example@example.edu</a></div></div></div></div></div>
<div id="ticketFeed"><span class="feed-participant-name"><a href="https://desk.example.edu/TDClient/99/Portal/People/Details?ID=11111111-2222-3333-4444-555555555555&amp;popup=1">Sam Tech</a></span></div>
</body></html>`;

describe("parseTicketList", () => {
  it("maps grid columns by header name", () => {
    const { rows, total } = parseTicketList(LIST_HTML, PORTAL);
    expect(total).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      id: 1001,
      title: "Lab VMs fail to start",
      account: "School of Tech",
      service: "I'm having issues with my computer",
      offering: null,
      status: "New",
      requestor: "Pat Example",
      modified: "Tue 11/10/26 1:58 AM",
      url: `${PORTAL}/Requests/TicketRequests/TicketDet?TicketID=1001`
    });
    expect(rows[1]!.offering).toBe("Lab printers");
  });

  it("returns nothing when the grid is absent", () => {
    expect(parseTicketList("<html><body>No requests</body></html>", PORTAL)).toEqual({ rows: [], total: null });
  });
});

describe("parseTicketDetail", () => {
  it("reads ID, kind, title, status, properties, description and requestor", () => {
    const detail = parseTicketDetail(DETAIL_HTML);
    expect(detail.id).toBe(1001);
    expect(detail.kind).toBe("Incident");
    expect(detail.title).toBe("Lab VMs fail to start");
    expect(detail.status).toBe("New");
    expect(detail.properties).toEqual({
      "Account/Department": "School of Tech",
      Service: "I'm having issues with my computer",
      Location: "Main Campus - Room B101",
      Created: "Tue 11/10/26 1:53 AM by Pat Example"
    });
    expect(detail.descriptionHtml).toContain("<strong>0x80070005</strong>");
    expect(detail.requestor).toEqual({ name: "Pat Example", email: "pat.example@example.edu" });
  });

  it("returns a null ID for a page that is not a ticket", () => {
    expect(parseTicketDetail("<html><head><title>404</title></head><body></body></html>").id).toBeNull();
  });
});

describe("parseFeedNames and parseServices", () => {
  it("maps feed author UIDs to names", () => {
    expect(parseFeedNames(DETAIL_HTML)).toEqual({ "11111111-2222-3333-4444-555555555555": "Sam Tech" });
  });

  it("finds a just-saved comment even though the editor re-encoded it", () => {
    // What we send (marked escapes the apostrophe) vs. what TDX stores (CKEditor does not).
    const sent = "<p>Yes, it&#39;s on the lab VMs.</p>\n<p>AI Transparency Disclosure: posted by an AI agent.</p>";
    const entries = [
      { id: 1, createdDateUtc: 100, bodyHtml: "<p>Which lab are you using?</p>" },
      { id: 2, createdDateUtc: 200, bodyHtml: "<p>Yes, it’s on the lab VMs.</p><p>AI Transparency Disclosure: posted by an AI agent.</p>" }
    ];
    expect(findPostedEntry(entries, sent)?.id).toBe(2);
    expect(findPostedEntry(entries, "<p>Something else entirely</p>")).toBeUndefined();
  });

  it("ignores comments that were already there before the save, and prefers the newest", () => {
    const sent = "<p>Rebooted the host, still failing.</p>";
    const entries = [
      { id: 5, createdDateUtc: 500, bodyHtml: "<p>Rebooted the host, still failing.</p>" },
      { id: 9, createdDateUtc: 900, bodyHtml: "<p>Rebooted the host,&nbsp;still failing.</p>" },
      { id: 7, createdDateUtc: 700, bodyHtml: "<p>Rebooted the host, still failing.</p>" }
    ];
    expect(findPostedEntry(entries, sent)?.id).toBe(9);
    expect(findPostedEntry(entries, sent, new Set([5, 7, 9]))).toBeUndefined();
    expect(findPostedEntry(entries.slice(0, 1), sent, new Set([5]))).toBeUndefined();
  });

  it("lists unique services with IDs", () => {
    const html = `<a href="/TDClient/99/Portal/Requests/Service/40159/Lab-help">Lab help</a>
      <a href="/TDClient/99/Portal/Requests/Service/40159/Lab-help">Lab help</a>
      <a href="/TDClient/99/Portal/Requests/Service/21389/Computer">I'm having issues with my computer</a>
      <a href="/TDClient/99/Portal/KB/">Knowledge Base</a>`;
    expect(parseServices(html, PORTAL)).toEqual([
      { id: 40159, name: "Lab help", url: "https://desk.example.edu/TDClient/99/Portal/Requests/Service/40159/Lab-help" },
      { id: 21389, name: "I'm having issues with my computer", url: "https://desk.example.edu/TDClient/99/Portal/Requests/Service/21389/Computer" }
    ]);
  });
});
