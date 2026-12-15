import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import { disclosureSection } from "../format.js";
import { mergeRedactions, sanitizeText, type RedactionCounts } from "../sanitize.js";
import { agentNameSchema, disclosureContext, jsonResult, redactionNote, ResponseFormat, responseFormatSchema, textResult, type ToolDeps } from "./shared.js";

const inputSchema = z.strictObject({
  summary: z
    .string()
    .trim()
    .min(10)
    .max(3_000)
    .describe("Plain-language executive summary: what is broken, for whom, and since when"),
  courseCode: z.string().trim().max(40).optional().describe("Course code, e.g. 'NETW1100'"),
  courseName: z.string().trim().max(150).optional().describe("Course name, e.g. 'Introduction to Networking'"),
  cohortSize: z.number().int().min(1).max(10_000).optional().describe("Number of students affected"),
  location: z.string().trim().max(200).optional().describe("Campus, lab or room, or 'online'"),
  affectedSystems: z.array(z.string().trim().min(1).max(200)).max(20).optional().describe("Systems involved, e.g. ['Hyper-V host LAB2B-HV01', 'Brightspace']"),
  neededBy: z.string().trim().max(200).optional().describe("When a fix is needed, e.g. 'before Tuesday 09:00 lab'"),
  rawTelemetry: z
    .string()
    .max(500_000)
    .optional()
    .describe("Raw diagnostic output: hypervisor/event logs, PowerShell errors, stack traces. Error lines and codes are extracted automatically."),
  studentReports: z
    .string()
    .max(50_000)
    .optional()
    .describe("Student confusion or failure reports, paraphrased and without names"),
  rootCauseAnalysis: z.string().trim().max(10_000).optional().describe("Your analysis of the likely root cause"),
  pedagogicalImpact: z
    .string()
    .trim()
    .max(10_000)
    .optional()
    .describe("How this blocks learning outcomes, especially for students who are not systems majors"),
  proposedResolution: z.string().trim().max(10_000).optional().describe("Proposed fix or infrastructure recommendation"),
  maxTelemetryLines: z.number().int().min(10).max(500).default(80).describe("Maximum raw telemetry lines to include (head and tail kept)"),
  includeAIDisclosure: z.boolean().default(true).describe("Add the AI Transparency Disclosure section (default true)"),
  agentName: agentNameSchema,
  response_format: responseFormatSchema
});

type DraftInput = z.infer<typeof inputSchema>;

const SIGNAL_LINE =
  /\b(error|errors|fail(?:ed|ure|s)?|exception|fatal|denied|unable|cannot|can't|timed? ?out|refused|not found|unreachable|critical|corrupt(?:ed)?|0x[0-9a-f]{8})\b/i;
const MAX_LINE = 400;

export interface TelemetrySignals {
  errorCodes: string[];
  eventIds: string[];
  errorIds: string[];
  notableLines: string[];
}

/** Pulls error codes, event IDs, PowerShell error IDs and notable lines out of raw logs. */
export function extractSignals(raw: string): TelemetrySignals {
  const unique = (values: Iterable<string>, max: number) => [...new Set(values)].slice(0, max);
  const errorCodes = unique(Array.from(raw.matchAll(/\b0x[0-9A-Fa-f]{8}\b/g), m => m[0].toUpperCase().replace(/^0X/, "0x")), 15);
  const eventIds = unique(Array.from(raw.matchAll(/\bEvent\s?ID[:\s]+(\d{1,5})\b/gi), m => m[1]!), 15);
  const errorIds = unique(Array.from(raw.matchAll(/FullyQualifiedErrorId\s*:\s*([^\s,]+)/gi), m => m[1]!), 10);

  const seen = new Set<string>();
  const notableLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !SIGNAL_LINE.test(trimmed)) continue;
    // Treat lines that differ only by numbers/timestamps as the same message.
    const key = trimmed.replace(/0x[0-9a-f]+|\d+/gi, "#").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    notableLines.push(trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed);
    if (notableLines.length >= 8) break;
  }
  return { errorCodes, eventIds, errorIds, notableLines };
}

/** Keeps the head and tail of long logs and caps line length. */
export function excerptTelemetry(raw: string, maxLines: number): { text: string; omitted: number } {
  const lines = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").map(l => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l));
  if (lines.length <= maxLines) return { text: lines.join("\n"), omitted: 0 };
  const head = Math.ceil(maxLines * 0.6);
  const tail = maxLines - head;
  const omitted = lines.length - head - tail;
  return { text: [...lines.slice(0, head), `… [${omitted} lines omitted] …`, ...lines.slice(lines.length - tail)].join("\n"), omitted };
}

/** A code fence longer than any backtick run in the content. */
function fence(content: string): string {
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), m => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

const quote = (text: string) =>
  text
    .trim()
    .split(/\r?\n/)
    .map(line => `> ${line}`)
    .join("\n");

export interface Draft {
  title: string;
  description: string;
  missingSections: string[];
  signals?: TelemetrySignals;
  telemetryLinesOmitted: number;
  redactions: RedactionCounts;
}

export function buildDraft(input: DraftInput, deps: ToolDeps): Draft {
  const missing: string[] = [];
  const placeholder = (section: string, hint: string) => {
    missing.push(section);
    return `_Not provided yet: ${hint}_`;
  };

  const facts: string[] = [];
  if (input.courseCode || input.courseName) {
    facts.push(`- **Course:** ${[input.courseCode, input.courseName].filter(Boolean).join(" — ")}`);
  }
  if (input.cohortSize !== undefined) facts.push(`- **Students affected:** ${input.cohortSize}`);
  if (input.location) facts.push(`- **Location:** ${input.location}`);
  if (input.affectedSystems?.length) facts.push(`- **Affected systems:** ${input.affectedSystems.join(", ")}`);
  if (input.neededBy) facts.push(`- **Needed by:** ${input.neededBy}`);

  const sections: string[] = ["## Executive Summary", "", input.summary.trim()];
  if (facts.length) sections.push("", ...facts);

  sections.push("", "## Technical Telemetry & Root Cause Analysis", "");
  let signals: TelemetrySignals | undefined;
  let omitted = 0;
  if (input.rawTelemetry?.trim()) {
    signals = extractSignals(input.rawTelemetry);
    const signalLines: string[] = [];
    if (signals.errorCodes.length) signalLines.push(`- **Error codes:** ${signals.errorCodes.map(c => `\`${c}\``).join(", ")}`);
    if (signals.eventIds.length) signalLines.push(`- **Event IDs:** ${signals.eventIds.join(", ")}`);
    if (signals.errorIds.length) signalLines.push(`- **PowerShell error IDs:** ${signals.errorIds.map(c => `\`${c}\``).join(", ")}`);
    for (const line of signals.notableLines) signalLines.push(`- \`${line.replace(/`/g, "'")}\``);
    if (signalLines.length) sections.push("### Key signals", "", ...signalLines, "");

    const excerpt = excerptTelemetry(input.rawTelemetry, input.maxTelemetryLines);
    omitted = excerpt.omitted;
    const f = fence(excerpt.text);
    sections.push("### Raw telemetry (excerpt)", "", `${f}text`, excerpt.text, f, "");
  } else {
    sections.push(placeholder("Technical telemetry", "paste the relevant log output, error text or screenshots' text."), "");
  }
  sections.push(
    "### Root cause analysis",
    "",
    input.rootCauseAnalysis?.trim() || placeholder("Root cause analysis", "what you believe is causing this and why.")
  );

  sections.push("", "## Pedagogical Impact on Non-Systems Majors", "");
  if (input.pedagogicalImpact?.trim()) {
    sections.push(input.pedagogicalImpact.trim());
  } else {
    sections.push(
      placeholder(
        "Pedagogical impact",
        "which learning outcomes or assessments are blocked, and why students outside systems programs cannot work around it."
      )
    );
  }
  if (input.studentReports?.trim()) {
    sections.push("", "### Student reports (paraphrased, anonymized)", "", quote(input.studentReports));
  }

  sections.push(
    "",
    "## Proposed Resolution / Infrastructure Recommendation",
    "",
    input.proposedResolution?.trim() || placeholder("Proposed resolution", "the fix or change you are asking IT to make, and any workaround in use.")
  );

  if (input.includeAIDisclosure || deps.disclosure.enforce) {
    sections.push("", disclosureSection(disclosureContext(deps, input.agentName)));
  }

  const sanitizeOptions = { ...deps.sanitizer, allowedEmails: deps.defaultRequestorEmail ? [deps.defaultRequestorEmail] : [] };
  const body = sanitizeText(sections.join("\n"), sanitizeOptions);

  const firstSentence = input.summary.trim().split(/(?<=[.!?])\s/)[0] ?? input.summary;
  const sentence = firstSentence.replace(/[.!?]+$/, "");
  const prefix = input.courseCode && !sentence.toLowerCase().includes(input.courseCode.toLowerCase()) ? `${input.courseCode}: ` : "";
  const rawTitle = `${prefix}${sentence}`;
  const title = sanitizeText(rawTitle.length > 120 ? `${rawTitle.slice(0, 119)}…` : rawTitle, sanitizeOptions);

  return {
    title: title.text,
    description: body.text,
    missingSections: missing,
    signals,
    telemetryLinesOmitted: omitted,
    redactions: mergeRedactions(title.redactions, body.redactions)
  };
}

export function registerDraftAcademicTicket(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "tdx_draft_academic_ticket",
    {
      title: "Draft academic IT ticket",
      description: `Turn raw classroom diagnostics (hypervisor errors, PowerShell output, student confusion reports) into a structured, professional ticket body. Works offline: nothing is sent to TDX.

The draft has: Executive Summary & affected course/cohort; Technical Telemetry & Root Cause Analysis (error codes, event IDs and notable lines are extracted automatically; long logs are trimmed); Pedagogical Impact on Non-Systems Majors; Proposed Resolution / Infrastructure Recommendation; and the AI Transparency Disclosure. Credentials and personal data are redacted.
Sections you did not supply are marked "Not provided yet" and listed in missingSections: fill them in or ask the user.

Next step: show the draft to the user, then pass its title and description to tdx_create_ticket (without academicImpact, which the draft already covers).`,
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async args => {
      const draft = buildDraft(args, deps);
      const redacted = redactionNote(draft.redactions);
      if (args.response_format === ResponseFormat.JSON) {
        return jsonResult({
          title: draft.title,
          description: draft.description,
          missingSections: draft.missingSections,
          telemetryLinesOmitted: draft.telemetryLinesOmitted,
          signals: draft.signals ?? null,
          redactions: draft.redactions
        });
      }
      const notes = [
        draft.missingSections.length ? `Missing sections: ${draft.missingSections.join(", ")}.` : "All sections filled.",
        redacted ?? "Nothing needed redacting.",
        draft.telemetryLinesOmitted ? `${draft.telemetryLinesOmitted} telemetry lines were trimmed from the middle.` : undefined,
        "Review with the user, then call tdx_create_ticket with this title and description."
      ].filter(Boolean);
      return textResult([`**Suggested title:** ${draft.title}`, "", notes.join("\n"), "", "---", "", draft.description].join("\n"));
    }
  );
}
