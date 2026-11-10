import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import type { OptionCategory } from "../client.js";
import { STATUS_CLASS_NAMES } from "../types.js";
import { CHARACTER_LIMIT, jsonResult, ResponseFormat, responseFormatSchema, textResult, truncateText, type ToolDeps } from "./shared.js";

const CATEGORIES = ["types", "forms", "statuses", "priorities", "sources", "impacts", "urgencies"] as const satisfies readonly OptionCategory[];

const inputSchema = z.strictObject({
  category: z.enum(CATEGORIES).describe("Which list to fetch: types, forms, statuses, priorities, sources, impacts or urgencies"),
  includeInactive: z.boolean().default(false).describe("Include inactive entries (default false)"),
  response_format: responseFormatSchema
});

export function registerListTicketOptions(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_list_ticket_options",
    {
      title: "List TDX ticket options",
      description: `List the valid IDs in the configured TDX ticketing app: ticket types, forms, statuses, priorities, sources, impacts or urgencies.

Use it to pick typeId / priorityId / statusId for tdx_create_ticket, tdx_search_tickets and tdx_add_feed_entry, or to find values for TDX_DEFAULT_* settings. Results are cached for 10 minutes.
Example: "Which ticket types can I use?" -> category='types'`,
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ category, includeInactive, response_format }, ctx) => {
      const client = deps.getClient();
      const all = await client.listOptions(category, ctx.mcpReq.signal);
      const items = all.filter(o => includeInactive || o.IsActive !== false);
      const defaults = client.config.defaults;
      const serverDefault: Partial<Record<OptionCategory, number | undefined>> = {
        types: defaults.typeId,
        forms: defaults.formId,
        priorities: defaults.priorityId,
        sources: defaults.sourceId
      };

      const rows = items.map(o => ({
        id: o.ID,
        name: o.Name,
        description: o.Description ?? null,
        category: o.CategoryName ?? null,
        isActive: o.IsActive ?? true,
        isTdxDefault: Boolean(o.IsDefault || o.IsDefaultForApp),
        isServerDefault: serverDefault[category] === o.ID,
        statusClass: o.StatusClass !== undefined ? (STATUS_CLASS_NAMES[o.StatusClass] ?? String(o.StatusClass)) : null
      }));

      if (response_format === ResponseFormat.JSON) return jsonResult({ category, appId: client.config.appId, count: rows.length, items: rows });

      if (!rows.length) return textResult(`No ${includeInactive ? "" : "active "}${category} found in ticketing app ${client.config.appId}.`);
      const lines = [`# Ticket ${category} in app ${client.config.appId} (${rows.length})`, "", "| ID | Name | Notes |", "|---|---|---|"];
      for (const r of rows) {
        const notes = [
          r.category && `category: ${r.category}`,
          r.statusClass && `class: ${r.statusClass}`,
          r.isTdxDefault && "TDX default",
          r.isServerDefault && "server default",
          !r.isActive && "inactive"
        ]
          .filter(Boolean)
          .join("; ");
        lines.push(`| ${r.id} | ${r.name.replace(/\|/g, "\\|")} | ${notes} |`);
      }
      return textResult(truncateText(lines.join("\n"), CHARACTER_LIMIT).text);
    }
  );
}
