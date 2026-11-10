/**
 * Text formatting: Markdown -> safe HTML for TDX rich-text fields, HTML -> text for
 * reading tickets back, and the AI disclosure / academic-impact sections.
 */
import { Marked, type Tokens } from "marked";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => ESCAPES[ch] ?? ch);

const SAFE_URL = /^(https?:|mailto:)/i;

const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // Raw HTML in the input is shown as text, never passed through.
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const label = this.parser.parseInline(tokens);
      if (!SAFE_URL.test(href)) return label;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(href)}"${titleAttr}>${label}</a>`;
    },
    // Images are not embedded in tickets; keep a link to them instead.
    image({ href, text }: Tokens.Image) {
      const label = escapeHtml(text || "image");
      return SAFE_URL.test(href) ? `<a href="${escapeHtml(href)}">[${label}]</a>` : `[${label}]`;
    }
  }
});

/** Converts Markdown to HTML suitable for a TDX rich-text (IsRichHtml) field. */
export function markdownToHtml(md: string): string {
  return (markdown.parse(md, { async: false }) as string).trim();
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Converts TDX HTML (descriptions, feed bodies) to readable plain text. */
export function htmlToText(html: string): string {
  return html
    .replace(/\r\n?/g, "\n")
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<\s*\/\s*(p|div|h[1-6]|tr|ul|ol|pre|blockquote|table)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (match, code: string) => {
      if (code.startsWith("#x") || code.startsWith("#X")) return String.fromCodePoint(parseInt(code.slice(2), 16));
      if (code.startsWith("#") && code !== "#39") return String.fromCodePoint(parseInt(code.slice(1), 10));
      return ENTITY[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function looksLikeHtml(text: string): boolean {
  return /<\/?(p|div|br|span|strong|em|ul|ol|li|h[1-6]|table|a)\b[^>]*>/i.test(text);
}

/** Text of a TDX field that may be HTML or plain text. */
export function tdxText(value: string | null | undefined, isRichHtml?: boolean): string {
  if (!value) return "";
  return isRichHtml || looksLikeHtml(value) ? htmlToText(value) : value.trim();
}

// ---- AI disclosure ----

export const DISCLOSURE_HEADING = "AI Transparency Disclosure";
const DISCLOSURE_MARKER = new RegExp(DISCLOSURE_HEADING, "i");

export const DEFAULT_DISCLOSURE_TEXT =
  "This request was drafted with the assistance of a generative AI agent ({client}) through the {server} integration, " +
  "and submitted on behalf of the requestor named on this ticket. AI-generated analysis can contain errors: " +
  "please verify technical details before acting on them. Generated {timestamp}.";

export interface DisclosureContext {
  client: string;
  server: string;
  timestamp: string;
  customText?: string;
}

export function hasDisclosure(text: string): boolean {
  return DISCLOSURE_MARKER.test(text);
}

export function disclosureSection(ctx: DisclosureContext): string {
  const body = (ctx.customText ?? DEFAULT_DISCLOSURE_TEXT)
    .replace(/\{client\}/g, ctx.client)
    .replace(/\{server\}/g, ctx.server)
    .replace(/\{timestamp\}/g, ctx.timestamp);
  return `---\n\n### ${DISCLOSURE_HEADING}\n\n${body}`;
}

/** Appends the disclosure unless the text already carries one (e.g. from the draft tool). */
export function withDisclosure(text: string, ctx: DisclosureContext): { text: string; appended: boolean } {
  if (hasDisclosure(text)) return { text, appended: false };
  return { text: `${text.trimEnd()}\n\n${disclosureSection(ctx)}`, appended: true };
}

/** One-line disclosure for feed comments. */
export function feedDisclosureLine(ctx: DisclosureContext): string {
  return `_${DISCLOSURE_HEADING}: posted by an AI agent (${ctx.client}) via ${ctx.server} on behalf of the requestor, ${ctx.timestamp}._`;
}

// ---- Academic impact ----

export interface AcademicImpact {
  courseCode?: string;
  cohortSize?: number;
  barrierSummary?: string;
}

export function academicImpactSection(impact: AcademicImpact): string | undefined {
  const lines: string[] = [];
  if (impact.courseCode) lines.push(`- **Course:** ${impact.courseCode}`);
  if (impact.cohortSize !== undefined) lines.push(`- **Students affected:** ${impact.cohortSize}`);
  if (impact.barrierSummary) lines.push(`- **Learning barrier:** ${impact.barrierSummary}`);
  return lines.length ? `### Academic Impact\n\n${lines.join("\n")}` : undefined;
}

// ---- Dates ----

export function formatDate(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, " UTC");
}
