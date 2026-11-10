import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { formatDate } from "../format.js";
import { STATUS_CLASS_NAMES, type TdxTicket } from "../types.js";
import { CHARACTER_LIMIT, jsonResult, ResponseFormat, responseFormatSchema, textResult, type ToolDeps } from "./shared.js";

const inputSchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Text to search for. TDX matches it against ticket titles, descriptions, custom attributes and feed text. Example: 'Hyper-V lab 2B'"),
    maxResults: z.number().int().min(1).max(50).default(5).describe("Maximum tickets to return (1-50, default 5)"),
    statusId: z.number().int().positive().optional().describe("Only tickets with this status ID (see tdx_list_ticket_options category='statuses')"),
    requestorEmail: z.email().optional().describe("Only tickets whose requestor email contains this address"),
    openOnly: z
      .boolean()
      .default(false)
      .describe("Only tickets that are still open (New, In Process, On Hold, Requested). Ignored when statusId is given."),
    response_format: responseFormatSchema
  })
  .refine(args => args.query || args.statusId !== undefined || args.requestorEmail, {
    message: "Give at least one of query, statusId or requestorEmail."
  });

export function summarizeTicket(ticket: TdxTicket, url: string) {
  return {
    id: ticket.ID,
    title: ticket.Title,
    status: ticket.StatusName ?? null,
    statusClass: ticket.StatusClass !== undefined ? (STATUS_CLASS_NAMES[ticket.StatusClass] ?? String(ticket.StatusClass)) : null,
    type: ticket.TypeName ?? null,
    requester: ticket.RequestorName ?? null,
    requesterEmail: ticket.RequestorEmail ?? null,
    responsible: ticket.ResponsibleFullName || ticket.ResponsibleGroupName || null,
    createdDate: ticket.CreatedDate ?? null,
    modifiedDate: ticket.ModifiedDate ?? null,
    url
  };
}

export function registerSearchTickets(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_search_tickets",
    {
      title: "Search TDX tickets",
      description: `Search existing TeamDynamix tickets in the configured ticketing app.

Use this BEFORE tdx_create_ticket to avoid filing a duplicate: search for the course code, lab/room or key error text, usually with openOnly=true.
Returns ID, title, status, requester, created date and a link for each match.

Examples:
  - "Is there already a ticket about the Hyper-V lab?" -> query="Hyper-V", openOnly=true
  - "What tickets have I opened?" -> requestorEmail="firstname.lastname@nscc.ca"
Use tdx_get_ticket for full details of one ticket.`,
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (args, ctx) => {
      const client = deps.getClient();
      const tickets = await client.searchTickets(
        {
          query: args.query,
          maxResults: args.maxResults,
          statusId: args.statusId,
          requestorEmail: args.requestorEmail,
          openOnly: args.openOnly
        },
        ctx.mcpReq.signal
      );
      let rows = tickets.map(t => summarizeTicket(t, client.ticketUrl(t)));

      const filters = [
        args.query && `text "${args.query}"`,
        args.statusId !== undefined && `status ${args.statusId}`,
        args.requestorEmail && `requestor ${args.requestorEmail}`,
        args.openOnly && args.statusId === undefined && "open only"
      ].filter(Boolean);

      const render = (list: typeof rows) => {
        if (args.response_format === ResponseFormat.JSON) {
          const data = { count: list.length, filters, tickets: list };
          return { data, text: JSON.stringify(data, null, 2) };
        }
        const lines = [`# TDX tickets matching ${filters.join(", ")}`, "", `${list.length} found.`, ""];
        for (const t of list) {
          lines.push(
            `- **#${t.id} — ${t.title}**`,
            `  Status: ${t.status ?? "—"}${t.statusClass ? ` (${t.statusClass})` : ""} · Requester: ${t.requester ?? "—"} · Created: ${formatDate(t.createdDate)}`,
            `  ${t.url}`
          );
        }
        return { data: undefined, text: lines.join("\n") };
      };

      let result = render(rows);
      while (rows.length > 1 && result.text.length > CHARACTER_LIMIT) {
        rows = rows.slice(0, Math.ceil(rows.length / 2));
        result = render(rows);
      }

      if (rows.length === 0 && args.response_format === ResponseFormat.MARKDOWN) {
        return textResult(`No tickets match ${filters.join(", ")}. Try broader search text, or drop openOnly.`);
      }
      return result.data ? jsonResult(result.data) : textResult(result.text);
    }
  );
}
