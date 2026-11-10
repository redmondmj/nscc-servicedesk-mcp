import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { TdxApiError } from "../errors.js";
import { formatDate, tdxText } from "../format.js";
import { STATUS_CLASS_NAMES, type TdxItemUpdate } from "../types.js";
import { CHARACTER_LIMIT, jsonResult, ResponseFormat, responseFormatSchema, textResult, truncateText, type ToolDeps } from "./shared.js";

const DESCRIPTION_LIMIT = 8_000;
const FEED_BODY_LIMIT = 2_000;

const inputSchema = z.strictObject({
  ticketId: z.number().int().positive().describe("The TDX ticket ID, e.g. 123456"),
  feedCount: z.number().int().min(0).max(20).default(3).describe("How many of the most recent feed entries to include (default 3)"),
  response_format: responseFormatSchema
});

function latestFeed(feed: TdxItemUpdate[], count: number): TdxItemUpdate[] {
  return [...feed]
    .sort((a, b) => Date.parse(b.CreatedDate ?? "") - Date.parse(a.CreatedDate ?? "") || b.ID - a.ID)
    .slice(0, count);
}

export function registerGetTicket(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_get_ticket",
    {
      title: "Get TDX ticket",
      description: `Get one TeamDynamix ticket: status, type, priority, requester, assigned person and group, dates, description, and the most recent feed comments (default 3).

Use it to check progress on a ticket you filed, or before adding a follow-up with tdx_add_feed_entry.
Example: "What's happening with ticket 123456?" -> ticketId=123456`,
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ ticketId, feedCount, response_format }, ctx) => {
      const client = deps.getClient();
      const signal = ctx.mcpReq.signal;
      const [ticket, feedResult] = await Promise.all([
        client.getTicket(ticketId, signal),
        feedCount > 0
          ? client.getTicketFeed(ticketId, signal).then(
              feed => ({ feed, error: undefined as string | undefined }),
              (error: unknown) => ({ feed: [] as TdxItemUpdate[], error: error instanceof TdxApiError ? error.message : String(error) })
            )
          : Promise.resolve({ feed: [] as TdxItemUpdate[], error: undefined as string | undefined })
      ]);

      const description = truncateText(tdxText(ticket.Description, ticket.IsRichHtml), DESCRIPTION_LIMIT);
      const recent = latestFeed(feedResult.feed, feedCount).map(entry => ({
        id: entry.ID,
        createdDate: entry.CreatedDate ?? null,
        author: entry.CreatedFullName ?? null,
        isPrivate: entry.IsPrivate ?? false,
        body: truncateText(tdxText(entry.Body), FEED_BODY_LIMIT).text
      }));

      const data = {
        id: ticket.ID,
        title: ticket.Title,
        url: client.ticketUrl(ticket),
        status: ticket.StatusName ?? null,
        statusClass: ticket.StatusClass !== undefined ? (STATUS_CLASS_NAMES[ticket.StatusClass] ?? String(ticket.StatusClass)) : null,
        type: ticket.TypeName ?? null,
        typeCategory: ticket.TypeCategoryName ?? null,
        classification: ticket.ClassificationName ?? null,
        priority: ticket.PriorityName ?? null,
        source: ticket.SourceName ?? null,
        account: ticket.AccountName ?? null,
        service: ticket.ServiceName || null,
        location: [ticket.LocationName, ticket.LocationRoomName].filter(Boolean).join(" / ") || null,
        requester: { name: ticket.RequestorName ?? null, email: ticket.RequestorEmail ?? null },
        assignedPerson: ticket.ResponsibleFullName ? { name: ticket.ResponsibleFullName, email: ticket.ResponsibleEmail ?? null } : null,
        assignedGroup: ticket.ResponsibleGroupName || null,
        createdDate: ticket.CreatedDate ?? null,
        createdBy: ticket.CreatedFullName ?? null,
        modifiedDate: ticket.ModifiedDate ?? null,
        respondByDate: ticket.RespondByDate ?? null,
        resolveByDate: ticket.ResolveByDate ?? null,
        daysOld: ticket.DaysOld ?? null,
        description: description.text,
        descriptionTruncated: description.truncated,
        feedTotal: feedResult.feed.length,
        recentFeed: recent,
        ...(feedResult.error ? { feedError: feedResult.error } : {})
      };

      if (response_format === ResponseFormat.JSON) return jsonResult(data);

      const lines = [
        `# Ticket #${data.id}: ${data.title}`,
        "",
        `- **Link:** ${data.url}`,
        `- **Status:** ${data.status ?? "—"}${data.statusClass ? ` (${data.statusClass})` : ""}`,
        `- **Type:** ${data.type ?? "—"}${data.classification ? ` · ${data.classification}` : ""} · **Priority:** ${data.priority ?? "—"}`,
        `- **Requester:** ${data.requester.name ?? "—"}${data.requester.email ? ` <${data.requester.email}>` : ""}`,
        `- **Assigned to:** ${data.assignedPerson?.name ?? "nobody yet"} · **Group:** ${data.assignedGroup ?? "none"}`,
        `- **Created:** ${formatDate(data.createdDate)}${data.createdBy ? ` by ${data.createdBy}` : ""} · **Last modified:** ${formatDate(data.modifiedDate)}`
      ];
      if (data.respondByDate || data.resolveByDate) {
        lines.push(`- **SLA:** respond by ${formatDate(data.respondByDate)}, resolve by ${formatDate(data.resolveByDate)}`);
      }
      if (data.account) lines.push(`- **Department:** ${data.account}`);
      if (data.location) lines.push(`- **Location:** ${data.location}`);
      lines.push("", "## Description", "", data.description || "_(empty)_", "");
      lines.push(`## Recent feed (${recent.length} of ${data.feedTotal})`, "");
      if (feedResult.error) lines.push(`_Could not load the feed: ${feedResult.error}_`, "");
      for (const entry of recent) {
        lines.push(`### ${formatDate(entry.createdDate)} — ${entry.author ?? "unknown"}${entry.isPrivate ? " (private)" : ""}`, "", entry.body || "_(no text)_", "");
      }
      if (!recent.length && !feedResult.error) lines.push("_No feed entries yet._");
      return textResult(truncateText(lines.join("\n"), CHARACTER_LIMIT).text);
    }
  );
}
