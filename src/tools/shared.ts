import * as z from "zod/v4";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { TdxClient } from "../client.js";
import type { DisclosureSettings, Mode, SanitizerSettings } from "../config.js";
import type { PortalClient } from "../portal/client.js";
import type { DisclosureContext } from "../format.js";
import { describeRedactions, redactionTotal, type RedactionCounts } from "../sanitize.js";
import { SERVER_NAME } from "../version.js";

/** Keep any single tool response under this many characters. */
export const CHARACTER_LIMIT = 25_000;

export enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json"
}

export const responseFormatSchema = z
  .enum(ResponseFormat)
  .default(ResponseFormat.MARKDOWN)
  .describe("'markdown' (default) for readable text, 'json' for structured data");

export const agentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .optional()
  .describe(
    "Harness and model name for the AI Transparency Disclosure, e.g. 'Antigravity (Gemini 4 Neon)' or 'Claude Code (Claude Sonnet)'. Defaults to the connected MCP client name or TDX_CLIENT_NAME."
  );

export interface ToolDeps {
  mode: Mode;
  /** Returns the configured API client, or throws TdxConfigError explaining what is missing. */
  getClient(): TdxClient;
  /** Returns the portal client, or throws TdxConfigError explaining what is missing. */
  getPortal(): PortalClient;
  sanitizer: SanitizerSettings;
  disclosure: DisclosureSettings;
  /** Default requestor email from configuration, if any (left visible by the sanitizer). */
  defaultRequestorEmail?: string;
  /** Name of the connected MCP client (e.g. "claude-ai"), for the AI disclosure. */
  clientName(): string;
  now(): Date;
}

export function disclosureContext(deps: ToolDeps, agentName?: string): DisclosureContext {
  return {
    client: agentName?.trim() || deps.clientName(),
    server: SERVER_NAME,
    timestamp: deps.now().toISOString().replace(/\.\d{3}Z$/, "Z"),
    customText: deps.disclosure.text
  };
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

export function jsonResult(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

export function redactionNote(counts: RedactionCounts): string | undefined {
  const total = redactionTotal(counts);
  return total ? `Redacted before sending (${total}): ${describeRedactions(counts)}.` : undefined;
}

export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: `${text.slice(0, max)}\n\n…[truncated ${text.length - max} characters]`, truncated: true } : { text, truncated: false };
}
