import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { describeRedactions, redactionTotal } from "../sanitize.js";
import { agentNameSchema, disclosureContext, jsonResult, redactionNote, ResponseFormat, responseFormatSchema, textResult, type ToolDeps } from "./shared.js";

const inputSchema = z.strictObject({
  title: z.string().trim().min(5).max(255).describe("Short, specific ticket title (max 255 characters), e.g. 'NETW1100 lab 2B: Hyper-V VMs fail to start'"),
  description: z
    .string()
    .trim()
    .min(10)
    .max(100_000)
    .describe("Ticket body in Markdown. Use the output of tdx_draft_academic_ticket for curriculum/lab issues."),
  requestorEmail: z
    .email()
    .optional()
    .describe("Requestor's TDX email (must match an existing TDX person). Defaults to TDX_DEFAULT_REQUESTOR_EMAIL."),
  typeId: z.number().int().positive().optional().describe("Ticket type ID. Defaults to TDX_DEFAULT_TYPE_ID. See tdx_list_ticket_options category='types'."),
  priorityId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Priority ID (e.g. Low/Medium/High). Omit to let TDX apply its default. See tdx_list_ticket_options category='priorities'."),
  sourceId: z.number().int().positive().optional().describe("Source ID. Defaults to TDX_DEFAULT_SOURCE_ID, else TDX's default."),
  academicImpact: z
    .strictObject({
      courseCode: z.string().trim().max(40).optional().describe("Course code, e.g. 'NETW1100'"),
      cohortSize: z.number().int().min(1).max(10_000).optional().describe("Number of students affected"),
      barrierSummary: z.string().trim().max(2_000).optional().describe("One or two sentences on how this blocks learning")
    })
    .optional()
    .describe("Adds an 'Academic Impact' section. Leave out when the description came from tdx_draft_academic_ticket (it already has one)."),
  includeAIDisclosure: z.boolean().default(true).describe("Append the institutional AI Transparency Disclosure (default true; never duplicated)"),
  agentName: agentNameSchema,
  descriptionFormat: z
    .enum(["html", "text"])
    .default("html")
    .describe("'html' (default) converts the Markdown to TDX rich text; 'text' sends it as plain text"),
  notifyRequestor: z.boolean().optional().describe("Email the requestor a confirmation. Defaults to TDX_NOTIFY_REQUESTOR (true)."),
  dryRun: z.boolean().default(false).describe("Build and return the exact payload without submitting it. Use to preview."),
  response_format: responseFormatSchema
});

export function registerCreateTicket(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_create_ticket",
    {
      title: "Create TDX ticket",
      description: `Submit a new incident or service request to TeamDynamix. This files a real ticket with NSCC IT.

Before calling: search for duplicates with tdx_search_tickets, and confirm the title and description with the user. Use dryRun=true to preview the exact payload.
Behaviour: validates input, resolves the requestor by email, adds the Academic Impact section and AI Transparency Disclosure, redacts credentials and personal data (passwords, tokens, keys, student IDs, other people's emails, phone numbers, card/SIN numbers, user-profile paths), then submits.
Returns the new ticket ID, link and status, plus what was redacted.

Example: "File a ticket for the broken Hyper-V lab" -> draft with tdx_draft_academic_ticket, show the user, then call this with its title and description.`,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args, ctx) => {
      const client = deps.getClient();
      const includeAIDisclosure = args.includeAIDisclosure || deps.disclosure.enforce;
      const prepared = await client.prepareCreateTicket(
        {
          title: args.title,
          description: args.description,
          requestorEmail: args.requestorEmail,
          typeId: args.typeId,
          priorityId: args.priorityId,
          sourceId: args.sourceId,
          academicImpact: args.academicImpact,
          includeAIDisclosure,
          descriptionFormat: args.descriptionFormat,
          notifyRequestor: args.notifyRequestor,
          disclosure: disclosureContext(deps, args.agentName)
        },
        ctx.mcpReq.signal
      );
      if (!args.includeAIDisclosure && deps.disclosure.enforce) {
        prepared.notes.push("AI disclosure was added anyway: TDX_ENFORCE_AI_DISCLOSURE is on.");
      }

      const dryRun = args.dryRun || client.config.forceDryRun;
      const redacted = redactionNote(prepared.redactions);

      if (dryRun) {
        const data = {
          dryRun: true,
          reason: args.dryRun ? "dryRun=true" : "TDX_DRY_RUN is on",
          request: { method: prepared.method, path: prepared.path, query: prepared.query, body: prepared.body },
          redactions: prepared.redactions,
          notes: prepared.notes
        };
        if (args.response_format === ResponseFormat.JSON) return jsonResult(data);
        return textResult(
          [
            `# DRY RUN: nothing was sent to TDX (${data.reason})`,
            "",
            `${prepared.method} ${prepared.path}?${new URLSearchParams(prepared.query).toString()}`,
            "",
            "```json",
            JSON.stringify(prepared.body, null, 2),
            "```",
            "",
            redacted ?? "Nothing needed redacting.",
            ...prepared.notes.map(n => `- ${n}`),
            "",
            "To submit for real, call tdx_create_ticket again with dryRun=false."
          ].join("\n")
        );
      }

      const ticket = await client.createTicket(prepared, ctx.mcpReq.signal);
      const data = {
        created: true,
        ticketId: ticket.ID,
        url: client.ticketUrl(ticket),
        title: ticket.Title,
        status: ticket.StatusName ?? null,
        type: ticket.TypeName ?? null,
        priority: ticket.PriorityName ?? null,
        requester: ticket.RequestorName ?? ticket.RequestorEmail ?? null,
        assignedGroup: ticket.ResponsibleGroupName || null,
        redactions: prepared.redactions,
        notes: prepared.notes
      };
      if (args.response_format === ResponseFormat.JSON) return jsonResult(data);
      return textResult(
        [
          `# Ticket #${data.ticketId} created`,
          "",
          `- **Link:** ${data.url}`,
          `- **Title:** ${data.title}`,
          `- **Status:** ${data.status ?? "—"} · **Type:** ${data.type ?? "—"} · **Priority:** ${data.priority ?? "—"}`,
          `- **Requester:** ${data.requester ?? "—"}`,
          ...(data.assignedGroup ? [`- **Routed to:** ${data.assignedGroup}`] : []),
          "",
          redactionTotal(prepared.redactions) ? `Redacted before sending: ${describeRedactions(prepared.redactions)}.` : "Nothing needed redacting.",
          ...prepared.notes.map(n => `- ${n}`),
          "",
          `Track it with tdx_get_ticket ticketId=${data.ticketId}.`
        ].join("\n")
      );
    }
  );
}
