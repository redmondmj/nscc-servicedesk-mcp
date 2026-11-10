/**
 * PII and credential redaction for free text that leaves this machine.
 *
 * Applied by the TDX client to every free-text field it sends (ticket title,
 * description, feed comments), so no tool can skip it. Telemetry stays readable:
 * IP addresses, GUIDs, hostnames, HRESULT codes and timestamps are left alone,
 * and number-based rules (cards, SINs) need a valid Luhn checksum.
 */
import type { SanitizerSettings } from "./config.js";

export type RedactionCategory =
  | "private_key"
  | "jwt"
  | "bearer_token"
  | "api_key"
  | "secret"
  | "url_credentials"
  | "email"
  | "card_number"
  | "sin"
  | "ssn"
  | "phone"
  | "user_path"
  | "custom";

export type RedactionCounts = Partial<Record<RedactionCategory, number>>;

export interface SanitizeOptions extends SanitizerSettings {
  /** Exact addresses that stay visible (e.g. the requestor's own email). */
  allowedEmails?: string[];
}

export interface SanitizeResult {
  text: string;
  redactions: RedactionCounts;
}

const mark = (category: RedactionCategory) => `[REDACTED:${category}]`;

/** Luhn checksum, used for card numbers and Canadian SINs. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

const SECRET_KEYS =
  "password|passwd|pwd|passphrase|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|" +
  "access[_-]?token|auth[_-]?token|refresh[_-]?token|token|private[_-]?key|web[_-]?services[_-]?key|webserviceskey|" +
  "sharedaccesskey|accountkey";

const USER_PATH_KEEP = new Set(["public", "default", "default user", "all users", "administrator"]);

interface Rule {
  category: RedactionCategory;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string | null; // null = leave unchanged
}

function buildRules(options: SanitizeOptions): Rule[] {
  const allowedEmails = new Set((options.allowedEmails ?? []).map(e => e.toLowerCase()));
  const allowedDomains = options.allowedEmailDomains.map(d => d.toLowerCase());

  return [
    {
      category: "private_key",
      pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      replace: () => mark("private_key")
    },
    {
      category: "jwt",
      pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
      replace: () => mark("jwt")
    },
    {
      category: "bearer_token",
      pattern: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{12,})/g,
      replace: (_m, scheme, space) => `${scheme}${space}${mark("bearer_token")}`
    },
    {
      category: "api_key",
      // AWS, GitHub, Slack, OpenAI/Anthropic-style, Google API keys
      pattern:
        /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/g,
      replace: () => mark("api_key")
    },
    {
      category: "url_credentials",
      pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi,
      replace: (_m, scheme) => `${scheme}${mark("url_credentials")}@`
    },
    {
      category: "secret",
      // key=value, key: value, "key": "value" (JSON), connection-string segments
      pattern: new RegExp(
        `(\\b(?:${SECRET_KEYS})\\b["']?\\s*[:=]\\s*)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s;,&"'<>]+)`,
        "gi"
      ),
      replace: (_m, prefix, value) => (value.includes("[REDACTED:") ? null : `${prefix}${mark("secret")}`)
    },
    {
      category: "secret",
      // PowerShell: -Password 'x', -Token x, ConvertTo-SecureString 'x' -AsPlainText
      pattern: /(-(?:Password|Passwd|Secret|Token|ApiKey|AccessKey|ClientSecret)\s+)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"'-][^\s]*)/gi,
      replace: (_m, prefix) => `${prefix}${mark("secret")}`
    },
    {
      category: "secret",
      pattern: /(ConvertTo-SecureString\s+(?:-String\s+)?)("[^"\r\n]*"|'[^'\r\n]*')/gi,
      replace: (_m, prefix) => `${prefix}${mark("secret")}`
    },
    {
      category: "email",
      pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
      replace: match => {
        const lower = match.toLowerCase();
        const domain = lower.split("@")[1] ?? "";
        if (allowedEmails.has(lower)) return null;
        if (allowedDomains.some(d => domain === d || domain.endsWith(`.${d}`))) return null;
        return mark("email");
      }
    },
    {
      category: "card_number",
      // 13-19 digits starting 2-6, optionally grouped with spaces or dashes; Luhn-checked
      pattern: /(?<![\d.-])[2-6]\d{3}(?:[ -]?\d){9,15}(?![\d.-])/g,
      replace: match => {
        const digits = match.replace(/[ -]/g, "");
        // Unseparated runs over 16 digits are usually .NET Ticks or other counters, not cards.
        const maxDigits = digits.length === match.length ? 16 : 19;
        return digits.length >= 13 && digits.length <= maxDigits && luhnValid(digits) ? mark("card_number") : null;
      }
    },
    {
      category: "ssn",
      pattern: /(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/g,
      replace: match => (/^(000|666|9)/.test(match) ? null : mark("ssn"))
    },
    {
      category: "sin",
      // Canadian SIN written with separators (123 456 782 / 123-456-782); Luhn-checked
      pattern: /(?<![\d.-])\d{3}[ -]\d{3}[ -]\d{3}(?![\d.-])/g,
      replace: match => {
        const digits = match.replace(/[ -]/g, "");
        return luhnValid(digits) ? mark("sin") : null;
      }
    },
    {
      category: "sin",
      // Unseparated 9 digits only when labelled as a SIN
      pattern: /(\b(?:SIN|S\.I\.N\.|social insurance(?: number)?)\b\D{0,20})(\d{9})(?!\d)/gi,
      replace: (_m, prefix, digits) => (luhnValid(digits) ? `${prefix}${mark("sin")}` : null)
    },
    {
      category: "phone",
      // North American numbers with separators: (902) 555-1234, 902-555-1234, +1 902.555.1234
      pattern: /(?<![\d.])(?:\+?1[ .-]?)?(?:\(\d{3}\)\s?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\d.])/g,
      replace: match => (/^(?:\+?1[ .-]?)?\(?[2-9]/.test(match) ? mark("phone") : null)
    },
    {
      category: "user_path",
      // C:\Users\jdoe\..., C:\\Users\\jdoe (escaped), /home/jdoe, /Users/jdoe
      pattern: /((?:[A-Za-z]:)?\\{1,2}(?:Users|Documents and Settings)\\{1,2}|\/(?:home|Users)\/)([^\\/\s"'<>:|*?]+)/g,
      replace: (_m, prefix, name) =>
        USER_PATH_KEEP.has(name.toLowerCase()) || name.startsWith("[REDACTED") ? null : `${prefix}${mark("user_path")}`
    },
    ...options.extraPatterns.map(
      (pattern): Rule => ({
        category: "custom",
        pattern: new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
        replace: () => mark("custom")
      })
    )
  ];
}

export function sanitizeText(text: string, options: SanitizeOptions): SanitizeResult {
  const redactions: RedactionCounts = {};
  let output = text;
  for (const rule of buildRules(options)) {
    output = output.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      // replace() passes the capture groups, then the numeric offset, then the whole input
      const offsetIndex = rest.findIndex(arg => typeof arg === "number");
      const groups = rest.slice(0, offsetIndex).map(g => (typeof g === "string" ? g : ""));
      const replacement = rule.replace(match, ...groups);
      if (replacement === null) return match;
      redactions[rule.category] = (redactions[rule.category] ?? 0) + 1;
      return replacement;
    });
  }
  return { text: output, redactions };
}

export function mergeRedactions(...counts: RedactionCounts[]): RedactionCounts {
  const merged: RedactionCounts = {};
  for (const count of counts) {
    for (const [key, value] of Object.entries(count) as [RedactionCategory, number][]) {
      merged[key] = (merged[key] ?? 0) + value;
    }
  }
  return merged;
}

export function describeRedactions(counts: RedactionCounts): string {
  const parts = Object.entries(counts).map(([category, n]) => `${n} ${category.replace(/_/g, " ")}`);
  return parts.length ? parts.join(", ") : "none";
}

export function redactionTotal(counts: RedactionCounts): number {
  return Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
}
