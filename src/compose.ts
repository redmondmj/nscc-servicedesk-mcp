/**
 * The one place outgoing ticket text is assembled and sanitized, shared by API mode
 * and portal mode. Whatever these functions return is exactly what gets sent, so no
 * code path can skip redaction or the AI disclosure.
 */
import type { SanitizerSettings } from "./config.js";
import {
  academicImpactSection,
  feedDisclosureLine,
  markdownToHtml,
  withDisclosure,
  type AcademicImpact,
  type DisclosureContext
} from "./format.js";
import { mergeRedactions, sanitizeText, type RedactionCounts } from "./sanitize.js";

export type TextFormat = "html" | "text";

export const TITLE_MAX = 255;

export interface ComposeTicketInput {
  title: string;
  /** Markdown (or plain text). */
  description: string;
  academicImpact?: AcademicImpact;
  includeAIDisclosure: boolean;
  format: TextFormat;
  disclosure: DisclosureContext;
  /** Addresses left visible by the sanitizer (the requestor's own). */
  allowedEmails: string[];
}

export interface ComposedTicket {
  title: string;
  /** Sanitized Markdown/plain text, before any HTML conversion. */
  descriptionText: string;
  /** What is sent: HTML when format is "html", otherwise the plain text. */
  descriptionBody: string;
  isHtml: boolean;
  redactions: RedactionCounts;
  notes: string[];
}

export function composeTicket(input: ComposeTicketInput, sanitizer: SanitizerSettings): ComposedTicket {
  const notes: string[] = [];
  let description = input.description.trim();
  const impact = input.academicImpact && academicImpactSection(input.academicImpact);
  if (impact) description = `${description}\n\n${impact}`;
  if (input.includeAIDisclosure) {
    const result = withDisclosure(description, input.disclosure);
    description = result.text;
    if (!result.appended) notes.push("Description already contained an AI Transparency Disclosure; not added twice.");
  }

  const options = { ...sanitizer, allowedEmails: input.allowedEmails };
  const cleanDescription = sanitizeText(description, options);
  const cleanTitle = sanitizeText(input.title.replace(/\s+/g, " ").trim(), options);
  let title = cleanTitle.text;
  if (title.length > TITLE_MAX) {
    title = `${title.slice(0, TITLE_MAX - 1)}…`;
    notes.push(`Title shortened to ${TITLE_MAX} characters after redaction.`);
  }

  const isHtml = input.format === "html";
  return {
    title,
    descriptionText: cleanDescription.text,
    descriptionBody: isHtml ? markdownToHtml(cleanDescription.text) : cleanDescription.text,
    isHtml,
    redactions: mergeRedactions(cleanTitle.redactions, cleanDescription.redactions),
    notes
  };
}

export interface ComposeCommentInput {
  comments: string;
  includeAIDisclosure: boolean;
  format: TextFormat;
  disclosure: DisclosureContext;
  allowedEmails: string[];
}

export interface ComposedComment {
  body: string;
  isHtml: boolean;
  redactions: RedactionCounts;
}

export function composeComment(input: ComposeCommentInput, sanitizer: SanitizerSettings): ComposedComment {
  let comments = input.comments.trim();
  if (input.includeAIDisclosure) comments = `${comments}\n\n${feedDisclosureLine(input.disclosure)}`;
  const clean = sanitizeText(comments, { ...sanitizer, allowedEmails: input.allowedEmails });
  const isHtml = input.format === "html";
  return { body: isHtml ? markdownToHtml(clean.text) : clean.text, isHtml, redactions: clean.redactions };
}
