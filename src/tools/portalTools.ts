/**
 * Portal-mode versions of the TDX tools. Same names as API mode so agent workflows
 * stay the same, but the schemas only accept what the client portal can honour:
 * your own requests, public comments, and service-catalog request forms.
 */
import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { formatDate, tdxText } from "../format.js";
import { describeRedactions, redactionTotal } from "../sanitize.js";
import {
  agentNameSchema,
  CHARACTER_LIMIT,
  disclosureContext,
  jsonResult,
  redactionNote,
  ResponseFormat,
  responseFormatSchema,
  textResult,
  truncateText,
  type ToolDeps
} from "./shared.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const academicImpactSchema = z
  .strictObject({
    courseCode: z.string().trim().max(40).optional().describe("Course code, e.g. 'NETW1100'"),
    cohortSize: z.number().int().min(1).max(10_000).optional().describe("Number of students affected"),
    barrierSummary: z.string().trim().max(2_000).optional().describe("One or two sentences on how this blocks learning")
  })
  .optional()
  .describe("Adds an 'Academic Impact' section. Leave out when the description came from tdx_draft_academic_ticket.");

export function registerPortalTools(server: McpServer, deps: ToolDeps): void {
  // ------------------------------------------------------------------ search
  server.registerTool(
    "tdx_search_tickets",
    {
      title: "Search my service desk requests",
      description: `List YOUR service desk requests (and ones you are a contact on) from the NSCC service desk portal, optionally filtered by title text.

Portal mode cannot see other people's tickets, so this is NOT a college-wide duplicate check: it only tells you whether you already reported something. Open requests only unless includeClosed=true.
Examples:
  - "Have I already reported the Hyper-V lab problem?" -> query="Hyper-V"
  - "Show my open tickets" -> no arguments`,
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(200).optional().describe("Text to look for in ticket titles"),
        includeClosed: z.boolean().default(false).describe("Also include Completed and Cancelled requests"),
        maxResults: z.number().int().min(1).max(50).default(10).describe("Maximum requests to return (default 10)"),
        response_format: responseFormatSchema
      }),
      annotations: READ
    },
    async ({ query, includeClosed, maxResults, response_format }) => {
      const portal = deps.getPortal();
      const { rows, total } = await portal.searchTickets({ query, includeClosed, maxResults });
      if (response_format === ResponseFormat.JSON) {
        return jsonResult({ count: rows.length, totalInPortal: total, scope: "your requests only", tickets: rows });
      }
      if (!rows.length) {
        return textResult(
          `None of your ${includeClosed ? "" : "open "}requests${query ? ` have "${query}" in the title` : ""}. ` +
            "(Portal mode only sees requests you submitted or are a contact on.)"
        );
      }
      const lines = [`# Your service desk requests${query ? ` matching "${query}"` : ""}`, "", `${rows.length} shown (your requests only).`, ""];
      for (const t of rows) {
        lines.push(`- **#${t.id} — ${t.title}**`, `  Status: ${t.status ?? "—"} · Service: ${t.service ?? "—"} · Modified: ${t.modified ?? "—"}`, `  ${t.url}`);
      }
      return textResult(truncateText(lines.join("\n"), CHARACTER_LIMIT).text);
    }
  );

  // ------------------------------------------------------------------ get
  server.registerTool(
    "tdx_get_ticket",
    {
      title: "Get a service desk request",
      description: `Get one of your service desk requests from the portal: title, status, service, location, dates, requestor, description and the most recent comments (default 3).
Example: "What's happening with ticket 123456?" -> ticketId=123456`,
      inputSchema: z.strictObject({
        ticketId: z.number().int().positive().describe("The ticket number, e.g. 123456"),
        feedCount: z.number().int().min(0).max(20).default(3).describe("How many recent comments to include (default 3)"),
        response_format: responseFormatSchema
      }),
      annotations: READ
    },
    async ({ ticketId, feedCount, response_format }) => {
      const portal = deps.getPortal();
      const ticket = await portal.getTicket(ticketId);
      const recent = [...ticket.feed]
        .sort((a, b) => Date.parse(b.createdDate ?? "") - Date.parse(a.createdDate ?? "") || b.id - a.id)
        .slice(0, feedCount)
        .map(e => ({ ...e, body: truncateText(tdxText(e.bodyHtml, true), 2_000).text }));
      const description = truncateText(tdxText(ticket.descriptionHtml, true), 8_000);
      const data = {
        id: ticket.id,
        title: ticket.title,
        kind: ticket.kind,
        status: ticket.status,
        url: ticket.url,
        requestor: ticket.requestor,
        properties: ticket.properties,
        description: description.text,
        descriptionTruncated: description.truncated,
        feedTotal: ticket.feed.length,
        recentFeed: recent.map(({ bodyHtml: _html, ...rest }) => rest)
      };
      if (response_format === ResponseFormat.JSON) return jsonResult(data);

      const lines = [
        `# ${data.kind ?? "Ticket"} #${data.id}: ${data.title}`,
        "",
        `- **Link:** ${data.url}`,
        `- **Status:** ${data.status ?? "—"}`,
        `- **Requestor:** ${data.requestor?.name ?? "—"}`,
        ...Object.entries(data.properties).map(([k, v]) => `- **${k}:** ${v}`),
        "",
        "## Description",
        "",
        data.description || "_(empty)_",
        "",
        `## Recent comments (${recent.length} of ${data.feedTotal})`,
        ""
      ];
      for (const e of recent) lines.push(`### ${formatDate(e.createdDate)} — ${e.author ?? "unknown"}`, "", e.body || "_(no text)_", "");
      if (!recent.length) lines.push("_No comments yet._");
      lines.push("", "_Portal mode does not show the assigned technician or group._");
      return textResult(truncateText(lines.join("\n"), CHARACTER_LIMIT).text);
    }
  );

  // ------------------------------------------------------------------ comment
  server.registerTool(
    "tdx_add_feed_entry",
    {
      title: "Comment on a service desk request",
      description: `Post a comment on one of your service desk requests through the portal (for example updated lab telemetry or a follow-up). Comments are public on the ticket: IT staff and the requestor see them.

Portal mode cannot post private notes or change a ticket's status. The text is redacted for credentials and personal data first. Use dryRun=true to fill the comment box without saving.
Example: "Add tonight's error log to ticket 123456" -> ticketId=123456, comments="Updated telemetry from the 18:30 lab: ..."`,
      inputSchema: z
        .strictObject({
          ticketId: z.number().int().positive().describe("The ticket number to comment on"),
          comments: z.string().trim().min(1).max(50_000).describe("The comment, in Markdown"),
          isPrivate: z.boolean().optional().describe("Must be false or omitted: portal mode can only post public comments"),
          newStatusId: z.number().int().optional().describe("Not supported in portal mode"),
          includeAIDisclosure: z.boolean().default(true).describe("Append a one-line AI disclosure (default true)"),
          agentName: agentNameSchema,
          dryRun: z.boolean().default(false).describe("Fill the comment box but do not save"),
          response_format: responseFormatSchema
        })
        .refine(a => a.isPrivate !== true, {
          message: "Portal mode cannot post private comments, and will not post a private note publicly. Nothing was sent.",
          path: ["isPrivate"]
        })
        .refine(a => a.newStatusId === undefined, {
          message: "Portal mode cannot change a ticket's status. Ask the service desk in a comment instead.",
          path: ["newStatusId"]
        }),
      annotations: WRITE
    },
    async (args) => {
      const portal = deps.getPortal();
      const prepared = portal.prepareComment({
        ticketId: args.ticketId,
        comments: args.comments,
        includeAIDisclosure: args.includeAIDisclosure || deps.disclosure.enforce,
        disclosure: disclosureContext(deps, args.agentName)
      });
      const dryRun = args.dryRun || portal.config.forceDryRun;
      const result = await portal.addComment(prepared, dryRun);
      const redacted = redactionNote(prepared.redactions);
      const data = { ...result, dryRun, ticketId: args.ticketId, url: portal.ticketUrl(args.ticketId), commentHtml: dryRun ? prepared.bodyHtml : undefined, redactions: prepared.redactions };
      if (args.response_format === ResponseFormat.JSON) return jsonResult(data);
      if (dryRun) {
        return textResult(
          [
            `# DRY RUN: the comment was typed into ticket #${args.ticketId}'s comment box but not saved`,
            "",
            "```html",
            prepared.bodyHtml,
            "```",
            "",
            redacted ?? "Nothing needed redacting.",
            "To post it, call tdx_add_feed_entry again with dryRun=false."
          ].join("\n")
        );
      }
      return textResult(
        [
          result.confirmed
            ? `Posted a comment to ticket #${args.ticketId}${result.createdDate ? ` at ${formatDate(result.createdDate)}` : ""}.`
            : `Clicked Save on ticket #${args.ticketId}, but could not confirm the comment in the feed. Check the ticket before posting again.`,
          redacted ?? "Nothing needed redacting.",
          data.url
        ].join("\n")
      );
    }
  );

  // ------------------------------------------------------------------ create
  server.registerTool(
    "tdx_create_ticket",
    {
      title: "Submit a service desk request",
      description: `Submit a new request through a service's request form in the NSCC service desk portal, as you. This files a real ticket with NSCC IT.

Before calling: check tdx_search_tickets for your own earlier report, confirm the title and description with the user, and run once with dryRun=true. A dry run fills the form, runs the portal's validation, and reports any required field still empty, without submitting.
The form is chosen by serviceId (default TDX_PORTAL_SERVICE_ID; list services with tdx_list_ticket_options category='services'). Location and room are looked up by name (defaults TDX_PORTAL_LOCATION / TDX_PORTAL_ROOM). Other fields can be set by their label in 'fields'.
Text is redacted for credentials and personal data, and the AI Transparency Disclosure is added unless already present.`,
      inputSchema: z.strictObject({
        title: z.string().trim().min(5).max(255).describe("Short, specific title (max 255 characters)"),
        description: z.string().trim().min(10).max(100_000).describe("Ticket body in Markdown (e.g. from tdx_draft_academic_ticket)"),
        serviceId: z.number().int().positive().optional().describe("Service catalog ID (the number in /Requests/Service/<id>/...)"),
        location: z.string().trim().min(2).max(100).optional().describe("Location name exactly as the request form lists it (usually a campus name)"),
        room: z.string().trim().min(1).max(50).optional().describe("Room, e.g. 'F312' (only used when the location needs one)"),
        fields: z
          .record(z.string().min(1).max(100), z.string().max(2_000))
          .optional()
          .describe("Other form fields by label, e.g. { \"Due Date (mm/dd/yyyy)\": \"12/01/2026\" }"),
        academicImpact: academicImpactSchema,
        includeAIDisclosure: z.boolean().default(true).describe("Append the AI Transparency Disclosure (default true; never duplicated)"),
        agentName: agentNameSchema,
        dryRun: z.boolean().default(false).describe("Fill and validate the form without submitting"),
        response_format: responseFormatSchema
      }),
      annotations: WRITE
    },
    async (args) => {
      const portal = deps.getPortal();
      const prepared = portal.prepareCreate({
        title: args.title,
        description: args.description,
        academicImpact: args.academicImpact,
        includeAIDisclosure: args.includeAIDisclosure || deps.disclosure.enforce,
        disclosure: disclosureContext(deps, args.agentName),
        serviceId: args.serviceId,
        location: args.location,
        room: args.room,
        fields: args.fields
      });
      const dryRun = args.dryRun || portal.config.forceDryRun;
      const outcome = await portal.createTicket(prepared, dryRun);
      const data = {
        dryRun,
        submitted: outcome.submitted,
        ticketId: outcome.ticketId,
        url: outcome.url,
        serviceId: prepared.serviceId,
        title: prepared.title,
        fields: outcome.fields,
        missingRequired: outcome.missingRequired,
        validationErrors: outcome.validationErrors,
        redactions: prepared.redactions,
        notes: outcome.notes,
        ...(dryRun ? { descriptionHtml: prepared.descriptionHtml } : {})
      };
      if (args.response_format === ResponseFormat.JSON) return jsonResult(data);

      const fieldLines = outcome.fields.map(f => `- **${f.label}:** ${f.set ?? `not set (${f.problem})`}`);
      const problems = [
        ...outcome.missingRequired.map(l => `- Required field still empty: **${l}**`),
        ...outcome.validationErrors.map(e => `- ${e}`)
      ];
      const redacted = redactionTotal(prepared.redactions) ? `Redacted before sending: ${describeRedactions(prepared.redactions)}.` : "Nothing needed redacting.";
      if (outcome.ticketId) {
        return textResult([`# Ticket #${outcome.ticketId} created`, "", `- **Link:** ${outcome.url}`, ...fieldLines, "", redacted, ...outcome.notes.map(n => `- ${n}`), "", `Track it with tdx_get_ticket ticketId=${outcome.ticketId}.`].join("\n"));
      }
      const heading = dryRun
        ? `# DRY RUN: service ${prepared.serviceId}'s request form was filled but not submitted`
        : outcome.submitted
          ? "# Submitted, but no ticket number was confirmed"
          : "# Not submitted";
      return textResult(
        [
          heading,
          "",
          ...fieldLines,
          "",
          problems.length ? "Problems:" : "The form passed the portal's validation.",
          ...problems,
          "",
          redacted,
          ...outcome.notes.map(n => `- ${n}`),
          "",
          dryRun && !problems.length ? "To submit for real, call tdx_create_ticket again with dryRun=false." : ""
        ].join("\n").trim()
      );
    }
  );

  // ------------------------------------------------------------------ options
  server.registerTool(
    "tdx_list_ticket_options",
    {
      title: "List service desk services",
      description: `List the services in the NSCC service desk catalog, with the serviceId that tdx_create_ticket needs. Filter by name with query.
Example: "Which service should I use for a broken lab?" -> category='services', query='lab' or 'computer'`,
      inputSchema: z.strictObject({
        category: z.enum(["services"]).default("services").describe("Portal mode lists services only"),
        query: z.string().trim().min(1).max(100).optional().describe("Text to look for in service names"),
        response_format: responseFormatSchema
      }),
      annotations: READ
    },
    async ({ query, response_format }) => {
      const portal = deps.getPortal();
      const services = await portal.listServices(query);
      const defaultId = portal.config.defaults.serviceId;
      if (response_format === ResponseFormat.JSON) {
        return jsonResult({ count: services.length, defaultServiceId: defaultId ?? null, services });
      }
      if (!services.length) return textResult(`No services${query ? ` match "${query}"` : ""}.`);
      const lines = [`# Service desk services${query ? ` matching "${query}"` : ""} (${services.length})`, "", "| serviceId | Service |", "|---|---|"];
      for (const s of services) lines.push(`| ${s.id} | ${s.name.replace(/\|/g, "\\|")}${s.id === defaultId ? " (default)" : ""} |`);
      return textResult(truncateText(lines.join("\n"), CHARACTER_LIMIT).text);
    }
  );
}
