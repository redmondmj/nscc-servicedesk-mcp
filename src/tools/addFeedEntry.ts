import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { formatDate } from "../format.js";
import { agentNameSchema, disclosureContext, jsonResult, redactionNote, ResponseFormat, responseFormatSchema, textResult, type ToolDeps } from "./shared.js";

const inputSchema = z.strictObject({
  ticketId: z.number().int().positive().describe("The TDX ticket ID to update"),
  comments: z
    .string()
    .trim()
    .min(1)
    .max(50_000)
    .describe("The update in Markdown: new telemetry, a status note, or a resolution summary"),
  isPrivate: z
    .boolean()
    .default(false)
    .describe("true = visible to IT staff only; false (default) = also visible to the requestor"),
  newStatusId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Change the ticket status at the same time (see tdx_list_ticket_options category='statuses'). Omit to leave it."),
  notify: z.array(z.email()).max(20).optional().describe("Email addresses to notify about this entry"),
  includeAIDisclosure: z.boolean().default(true).describe("Append a one-line AI disclosure (default true)"),
  agentName: agentNameSchema,
  format: z.enum(["html", "text"]).default("html").describe("'html' (default) converts Markdown to rich text; 'text' sends plain text"),
  dryRun: z.boolean().default(false).describe("Build and return the exact payload without posting it"),
  response_format: responseFormatSchema
});

export function registerAddFeedEntry(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_add_feed_entry",
    {
      title: "Add TDX ticket comment",
      description: `Post a comment to an existing TeamDynamix ticket's feed: a follow-up, updated lab telemetry, or a resolution note. Optionally change the status.

Comments are redacted for credentials and personal data before posting, like tdx_create_ticket. Public comments (isPrivate=false) are visible to the requestor.
Example: "Add tonight's error log to ticket 123456" -> ticketId=123456, comments="Updated telemetry from 18:30 lab: ..."`,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args, ctx) => {
      const client = deps.getClient();
      const prepared = client.prepareFeedEntry({
        ticketId: args.ticketId,
        comments: args.comments,
        isPrivate: args.isPrivate,
        notify: args.notify,
        newStatusId: args.newStatusId,
        includeAIDisclosure: args.includeAIDisclosure || deps.disclosure.enforce,
        format: args.format,
        disclosure: disclosureContext(deps, args.agentName)
      });
      const redacted = redactionNote(prepared.redactions);
      const dryRun = args.dryRun || client.config.forceDryRun;

      if (dryRun) {
        const data = {
          dryRun: true,
          reason: args.dryRun ? "dryRun=true" : "TDX_DRY_RUN is on",
          request: { method: prepared.method, path: prepared.path, body: prepared.body },
          redactions: prepared.redactions
        };
        if (args.response_format === ResponseFormat.JSON) return jsonResult(data);
        return textResult(
          [
            `# DRY RUN: nothing was posted (${data.reason})`,
            "",
            `${prepared.method} ${prepared.path}`,
            "",
            "```json",
            JSON.stringify(prepared.body, null, 2),
            "```",
            "",
            redacted ?? "Nothing needed redacting."
          ].join("\n")
        );
      }

      const entry = await client.addFeedEntry(prepared, args.ticketId, ctx.mcpReq.signal);
      const data = {
        posted: true,
        ticketId: args.ticketId,
        feedEntryId: entry?.ID ?? null,
        createdDate: entry?.CreatedDate ?? null,
        isPrivate: args.isPrivate,
        statusChangedTo: args.newStatusId ?? null,
        url: client.ticketUrl(args.ticketId),
        redactions: prepared.redactions
      };
      if (args.response_format === ResponseFormat.JSON) return jsonResult(data);
      return textResult(
        [
          `Posted a ${args.isPrivate ? "private" : "public"} comment to ticket #${args.ticketId}${entry?.CreatedDate ? ` at ${formatDate(entry.CreatedDate)}` : ""}.`,
          ...(args.newStatusId ? [`Status changed to ID ${args.newStatusId}.`] : []),
          redacted ?? "Nothing needed redacting.",
          data.url
        ].join("\n")
      );
    }
  );
}
