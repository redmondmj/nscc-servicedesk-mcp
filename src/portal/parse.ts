/**
 * Parsers for TDX client-portal HTML. They run in Node (linkedom), not in the browser,
 * so they can be unit-tested against synthetic fixtures. Selectors are the element IDs
 * and classes the TDX client portal renders (checked against NSCC's portal, Nov 2026).
 */
import { parseHTML } from "linkedom";
import { htmlToText } from "../format.js";

type El = { textContent: string | null; querySelector(s: string): El | null; querySelectorAll(s: string): Iterable<El>; getAttribute(n: string): string | null; innerHTML: string; cloneNode(deep: boolean): unknown; remove?: () => void };

const text = (el: El | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const all = (root: El, selector: string) => Array.from(root.querySelectorAll(selector));
const doc = (html: string) => parseHTML(html).document as unknown as El;

export interface PortalTicketRow {
  id: number;
  title: string;
  account: string | null;
  service: string | null;
  offering: string | null;
  status: string | null;
  requestor: string | null;
  modified: string | null;
  url: string;
}

const COLUMN_KEYS: Record<string, keyof PortalTicketRow> = {
  id: "id",
  title: "title",
  "acct/dept": "account",
  service: "service",
  "service offering": "offering",
  status: "status",
  requestor: "requestor",
  modified: "modified"
};

/** Rows of the "Ticket Requests" grid (TicketRequests/). */
export function parseTicketList(html: string, portalUrl: string): { rows: PortalTicketRow[]; total: number | null } {
  const d = doc(html);
  const table = d.querySelector('table[id$="grdTickets"]');
  const totalMatch = text(d.querySelector('[id$="lblResults"]') ?? d.querySelector("h1")).match(/\((\d+)\)/);
  const total = totalMatch ? Number(totalMatch[1]) : null;
  if (!table) return { rows: [], total };

  // Header cells read like "IDSort by ID Ascending": keep the part before "Sort by".
  const headers = all(table, "th").map(th => text(th).split(/sort by/i)[0]!.trim().toLowerCase());
  const rows: PortalTicketRow[] = [];
  for (const tr of all(table, "tr")) {
    const cells = all(tr, "td");
    if (!cells.length) continue;
    const row: Partial<PortalTicketRow> = {};
    cells.forEach((cell, i) => {
      const key = COLUMN_KEYS[headers[i] ?? ""];
      if (!key) return;
      const value = text(cell) || null;
      if (key === "id") row.id = Number(value);
      else if (key === "title") {
        row.title = value ?? "";
        const href = cell.querySelector("a")?.getAttribute("href");
        if (href) row.url = new URL(href, portalUrl).toString();
      } else (row as Record<string, unknown>)[key] = value;
    });
    if (!row.id || Number.isNaN(row.id)) continue;
    rows.push({
      id: row.id,
      title: row.title ?? "",
      account: row.account ?? null,
      service: row.service ?? null,
      offering: row.offering ?? null,
      status: row.status ?? null,
      requestor: row.requestor ?? null,
      modified: row.modified ?? null,
      url: `${portalUrl}/Requests/TicketRequests/TicketDet?TicketID=${row.id}`
    });
  }
  return { rows, total };
}

export interface PortalTicketDetail {
  id: number | null;
  /** Classification shown in the page title, e.g. "Incident" or "Service Request". */
  kind: string | null;
  title: string;
  status: string | null;
  /** Label -> value pairs from the details panel (Account/Department, Service, Location, Created...). */
  properties: Record<string, string>;
  descriptionHtml: string;
  requestor: { name: string | null; email: string | null } | null;
}

/** A ticket's detail page (TicketDet?TicketID=...). */
export function parseTicketDetail(html: string): PortalTicketDetail {
  const d = doc(html);
  const pageTitle = text(d.querySelector("title"));
  const titleMatch = pageTitle.match(/^(.*?) Detail - (\d+):/);

  const statusEl = d.querySelector('[id$="lblStatus"]');
  const status = text(statusEl) || null;
  const h1 = d.querySelector("h1");
  let title = text(h1);
  if (status && title.endsWith(status)) title = title.slice(0, -status.length).trim();

  const properties: Record<string, string> = {};
  for (const group of all(d, ".disp-group")) {
    const label = text(group.querySelector(".control-label"));
    if (!label) continue;
    const value = text(group).slice(label.length).trim();
    if (value) properties[label] = value;
  }

  const descRoot = d.querySelector('[id$="divDescription"]');
  const descriptionHtml = (descRoot?.querySelector(".ticket-desc") ?? descRoot)?.innerHTML.trim() ?? "";

  let requestor: PortalTicketDetail["requestor"] = null;
  for (const card of all(d, ".panel-person-card")) {
    if (!/requestor/i.test(text(card.querySelector(".panel-title, .panel-heading")))) continue;
    const mail = card.querySelector('a[href^="mailto:"]');
    requestor = { name: text(card.querySelector(".media-heading")) || null, email: text(mail) || null };
  }

  return {
    id: titleMatch ? Number(titleMatch[2]) : null,
    kind: titleMatch ? titleMatch[1]!.trim() : null,
    title,
    status,
    properties,
    descriptionHtml,
    requestor
  };
}

/** uid -> display name, from the rendered ticket feed. */
export function parseFeedNames(html: string): Record<string, string> {
  const names: Record<string, string> = {};
  for (const a of all(doc(html), '.feed-participant-name a[href*="ID="]')) {
    const id = (a.getAttribute("href") ?? "").match(/[?&]ID=([0-9a-f-]{36})/i)?.[1];
    const name = text(a);
    if (id && name) names[id.toLowerCase()] = name;
  }
  return names;
}

export interface PortalFeedJson {
  entries?: {
    id: number;
    createdDateUtc?: number;
    uid?: string;
    bodyHtml?: string;
    isCommunication?: boolean;
    notifiedList?: string;
  }[];
}

type FeedEntry = NonNullable<PortalFeedJson["entries"]>[number];

/** Text for comparing a comment we sent with what TDX stored: entities decoded, quotes and whitespace normalized. */
export function comparableText(html: string): string {
  return htmlToText(html)
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Finds the feed entry for a comment that was just saved: one that was not in the feed
 * before the save and whose text starts like the comment sent. TDX's editor re-encodes
 * HTML (for example `&#39;` becomes `'`), so the comparison is on plain text.
 */
export function findPostedEntry(entries: FeedEntry[], sentHtml: string, knownIds: ReadonlySet<number> = new Set()): FeedEntry | undefined {
  const sent = comparableText(sentHtml).slice(0, 60);
  if (!sent) return undefined;
  return entries
    .filter(e => !knownIds.has(e.id) && comparableText(e.bodyHtml ?? "").includes(sent))
    .sort((a, b) => (b.createdDateUtc ?? 0) - (a.createdDateUtc ?? 0))[0];
}

export interface PortalService {
  id: number;
  name: string;
  url: string;
}

/** Services from "Services A-Z". */
export function parseServices(html: string, portalUrl: string): PortalService[] {
  const seen = new Map<number, PortalService>();
  for (const a of all(doc(html), 'a[href*="/Requests/Service/"]')) {
    const href = a.getAttribute("href") ?? "";
    const id = Number(href.match(/\/Requests\/Service\/(\d+)/)?.[1]);
    const name = text(a);
    if (!id || !name || seen.has(id)) continue;
    seen.set(id, { id, name, url: new URL(href, portalUrl).toString() });
  }
  return [...seen.values()];
}
