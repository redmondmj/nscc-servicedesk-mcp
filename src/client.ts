/**
 * TeamDynamix Web API client.
 *
 * One `request()` helper handles auth, timeouts, cancellation, the 401-refresh retry,
 * 429 back-off and error messages. Write payloads are built by `prepare*()` methods,
 * which apply PII/credential sanitization; `create*()`/`add*()` always send exactly
 * what `prepare*()` returns, so dry runs show the real payload and nothing can skip
 * sanitization.
 */
import { TokenProvider, type FetchFn } from "./auth.js";
import type { SanitizerSettings, TdxConfig } from "./config.js";
import { extractErrorDetail, httpErrorMessage, TdxApiError, type ErrorContext } from "./errors.js";
import {
  academicImpactSection,
  feedDisclosureLine,
  markdownToHtml,
  withDisclosure,
  type AcademicImpact,
  type DisclosureContext
} from "./format.js";
import { mergeRedactions, sanitizeText, type RedactionCounts } from "./sanitize.js";
import {
  OPEN_STATUS_CLASSES,
  type TdxItemUpdate,
  type TdxOption,
  type TdxTicket,
  type TdxTicketCreate,
  type TdxTicketFeedEntry,
  type TdxTicketSearch,
  type TdxUser
} from "./types.js";
import { USER_AGENT } from "./version.js";

export type DescriptionFormat = "html" | "text";

export interface CreateTicketInput {
  title: string;
  /** Markdown (or plain text). */
  description: string;
  requestorEmail?: string;
  typeId?: number;
  priorityId?: number;
  sourceId?: number;
  accountId?: number;
  formId?: number;
  academicImpact?: AcademicImpact;
  includeAIDisclosure: boolean;
  descriptionFormat: DescriptionFormat;
  notifyRequestor?: boolean;
  disclosure: DisclosureContext;
}

export interface FeedEntryInput {
  ticketId: number;
  comments: string;
  isPrivate: boolean;
  notify?: string[];
  newStatusId?: number;
  includeAIDisclosure: boolean;
  format: DescriptionFormat;
  disclosure: DisclosureContext;
}

export interface SearchInput {
  query?: string;
  maxResults: number;
  statusId?: number;
  requestorEmail?: string;
  openOnly?: boolean;
}

export interface PreparedRequest<TBody> {
  method: "POST";
  path: string;
  query: Record<string, string>;
  body: TBody;
  redactions: RedactionCounts;
  notes: string[];
}

export interface RequestorResolution {
  email: string;
  uid?: string;
  name?: string;
  /** "lookup": UID found in the TDX people directory. "email-match": left for TDX to match by email. */
  method: "lookup" | "email-match";
}

export type OptionCategory = "types" | "forms" | "statuses" | "priorities" | "sources" | "impacts" | "urgencies";

export interface TdxClientOptions {
  config: TdxConfig;
  sanitizer: SanitizerSettings;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /** Safe to retry after a network blip or 502/503/504 (reads and searches, never creates). */
  retrySafe: boolean;
  context: Omit<ErrorContext, "appId" | "staticToken" | "rateLimitReset">;
}

const MAX_RATE_LIMIT_WAIT_MS = 30_000;
const MIN_RATE_LIMIT_WAIT_MS = 5_000; // TDX guidance: wait at least 5 seconds
const OPTION_CACHE_MS = 10 * 60_000;
const PEOPLE_CACHE_MS = 60 * 60_000;
const TITLE_MAX = 255;

export class TdxClient {
  readonly config: TdxConfig;
  private readonly sanitizer: SanitizerSettings;
  private readonly fetchFn: FetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly tokens: TokenProvider;
  private readonly optionCache = new Map<string, { at: number; value: TdxOption[] }>();
  private readonly peopleCache = new Map<string, { at: number; value: RequestorResolution }>();

  constructor(options: TdxClientOptions) {
    this.config = options.config;
    this.sanitizer = options.sanitizer;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.tokens = new TokenProvider(this.config.auth, this.config.baseUrl, this.fetchFn, this.config.timeoutMs, this.now);
  }

  // ---------------------------------------------------------------- tickets

  async searchTickets(input: SearchInput, signal?: AbortSignal): Promise<TdxTicket[]> {
    const body: TdxTicketSearch = { MaxResults: input.maxResults };
    if (input.query) body.SearchText = input.query;
    if (input.statusId !== undefined) body.StatusIDs = [input.statusId];
    else if (input.openOnly) body.StatusClassIDs = [...OPEN_STATUS_CLASSES];
    if (input.requestorEmail) body.RequestorEmailSearch = input.requestorEmail;
    const result = await this.request<TdxTicket[]>("POST", `/api/${this.config.appId}/tickets/search`, {
      body,
      signal,
      retrySafe: true,
      context: { action: "search tickets" }
    });
    return Array.isArray(result) ? result.slice(0, input.maxResults) : [];
  }

  async getTicket(ticketId: number, signal?: AbortSignal): Promise<TdxTicket> {
    return this.request<TdxTicket>("GET", `/api/${this.config.appId}/tickets/${ticketId}`, {
      signal,
      retrySafe: true,
      context: {
        action: `read ticket ${ticketId}`,
        notFoundHint: `Ticket ${ticketId} does not exist in ticketing app ${this.config.appId} (TDX_APP_ID), or this account cannot see it. Use tdx_search_tickets to find the right ID.`
      }
    });
  }

  async getTicketFeed(ticketId: number, signal?: AbortSignal): Promise<TdxItemUpdate[]> {
    const result = await this.request<TdxItemUpdate[]>("GET", `/api/${this.config.appId}/tickets/${ticketId}/feed`, {
      signal,
      retrySafe: true,
      context: { action: `read the feed of ticket ${ticketId}` }
    });
    return Array.isArray(result) ? result : [];
  }

  /** Builds (and sanitizes) the create-ticket request without sending it. */
  async prepareCreateTicket(input: CreateTicketInput, signal?: AbortSignal): Promise<PreparedRequest<TdxTicketCreate>> {
    const notes: string[] = [];
    const defaults = this.config.defaults;

    const typeId = input.typeId ?? defaults.typeId;
    if (typeId === undefined) {
      throw new TdxApiError(
        0,
        "No ticket type given. Pass typeId, or set TDX_DEFAULT_TYPE_ID. Call tdx_list_ticket_options with category='types' to see valid IDs."
      );
    }

    const requestorEmail = input.requestorEmail ?? defaults.requestorEmail;
    if (!requestorEmail) {
      throw new TdxApiError(0, "No requestor given. Pass requestorEmail, or set TDX_DEFAULT_REQUESTOR_EMAIL.");
    }
    const requestor = await this.resolveRequestor(requestorEmail, signal);
    if (requestor.method === "email-match") {
      notes.push(
        `Requestor UID could not be verified (the account lacks permission to look people up by email); TDX will match the requestor by email (${requestorEmail}).`
      );
    }

    // Assemble the description, then sanitize the whole thing in one pass.
    let description = input.description.trim();
    const impact = input.academicImpact && academicImpactSection(input.academicImpact);
    if (impact) description = `${description}\n\n${impact}`;
    if (input.includeAIDisclosure) {
      const result = withDisclosure(description, input.disclosure);
      description = result.text;
      if (!result.appended) notes.push("Description already contained an AI Transparency Disclosure; not added twice.");
    }
    const sanitizeOptions = { ...this.sanitizer, allowedEmails: [requestorEmail] };
    const cleanDescription = sanitizeText(description, sanitizeOptions);
    const cleanTitle = sanitizeText(input.title.replace(/\s+/g, " ").trim(), sanitizeOptions);
    let title = cleanTitle.text;
    if (title.length > TITLE_MAX) {
      title = `${title.slice(0, TITLE_MAX - 1)}…`;
      notes.push(`Title shortened to ${TITLE_MAX} characters after redaction.`);
    }

    const body: TdxTicketCreate = {
      TypeID: typeId,
      Title: title,
      Description: input.descriptionFormat === "html" ? markdownToHtml(cleanDescription.text) : cleanDescription.text,
      IsRichHtml: input.descriptionFormat === "html"
    };
    if (requestor.uid) body.RequestorUid = requestor.uid;
    else body.RequestorEmail = requestor.email;
    const priorityId = input.priorityId ?? defaults.priorityId;
    const sourceId = input.sourceId ?? defaults.sourceId;
    const accountId = input.accountId ?? defaults.accountId;
    const formId = input.formId ?? defaults.formId;
    if (priorityId !== undefined) body.PriorityID = priorityId;
    if (sourceId !== undefined) body.SourceID = sourceId;
    if (accountId !== undefined) body.AccountID = accountId;
    if (formId !== undefined) body.FormID = formId;

    return {
      method: "POST",
      path: `/api/${this.config.appId}/tickets`,
      query: {
        applyDefaults: "true",
        NotifyRequestor: String(input.notifyRequestor ?? this.config.notifyRequestor),
        NotifyResponsible: String(this.config.notifyResponsible),
        EnableNotifyReviewer: "false",
        // Never create person records in the institutional directory.
        AllowRequestorCreation: "false"
      },
      body,
      redactions: mergeRedactions(cleanTitle.redactions, cleanDescription.redactions),
      notes
    };
  }

  async createTicket(prepared: PreparedRequest<TdxTicketCreate>, signal?: AbortSignal): Promise<TdxTicket> {
    return this.request<TdxTicket>(prepared.method, prepared.path, {
      query: prepared.query,
      body: prepared.body,
      signal,
      retrySafe: false, // a retried create could file a duplicate ticket
      context: {
        action: "create a ticket",
        notFoundHint: `Ticketing app ${this.config.appId} (TDX_APP_ID) was not found. Check the app ID in TDAdmin > Applications.`
      }
    });
  }

  /** Builds (and sanitizes) a feed entry without sending it. */
  prepareFeedEntry(input: FeedEntryInput): PreparedRequest<TdxTicketFeedEntry> {
    let comments = input.comments.trim();
    if (input.includeAIDisclosure) comments = `${comments}\n\n${feedDisclosureLine(input.disclosure)}`;
    const allowedEmails = this.config.defaults.requestorEmail ? [this.config.defaults.requestorEmail] : [];
    const clean = sanitizeText(comments, { ...this.sanitizer, allowedEmails });
    const body: TdxTicketFeedEntry = {
      Comments: input.format === "html" ? markdownToHtml(clean.text) : clean.text,
      IsPrivate: input.isPrivate,
      IsRichHtml: input.format === "html"
    };
    if (input.newStatusId !== undefined) body.NewStatusID = input.newStatusId;
    if (input.notify?.length) body.Notify = input.notify;
    return {
      method: "POST",
      path: `/api/${this.config.appId}/tickets/${input.ticketId}/feed`,
      query: {},
      body,
      redactions: clean.redactions,
      notes: []
    };
  }

  async addFeedEntry(prepared: PreparedRequest<TdxTicketFeedEntry>, ticketId: number, signal?: AbortSignal): Promise<TdxItemUpdate> {
    return this.request<TdxItemUpdate>(prepared.method, prepared.path, {
      query: prepared.query,
      body: prepared.body,
      signal,
      retrySafe: false,
      context: {
        action: `add a feed entry to ticket ${ticketId}`,
        notFoundHint: `Ticket ${ticketId} was not found in ticketing app ${this.config.appId}. Use tdx_search_tickets to find the right ID.`
      }
    });
  }

  // ---------------------------------------------------------------- lookups

  async listOptions(category: OptionCategory, signal?: AbortSignal): Promise<TdxOption[]> {
    const key = category;
    const cached = this.optionCache.get(key);
    if (cached && this.now() - cached.at < OPTION_CACHE_MS) return cached.value;
    const result = await this.request<TdxOption[]>("GET", `/api/${this.config.appId}/tickets/${category}`, {
      query: category === "types" ? { isActive: true } : undefined,
      signal,
      retrySafe: true,
      context: { action: `list ticket ${category}` }
    });
    const value = Array.isArray(result) ? result : [];
    this.optionCache.set(key, { at: this.now(), value });
    return value;
  }

  /**
   * Finds the requestor's TDX UID by exact email match. Fails clearly on zero or
   * ambiguous matches instead of letting TDX file a ticket without a requestor.
   */
  async resolveRequestor(email: string, signal?: AbortSignal): Promise<RequestorResolution> {
    const key = email.toLowerCase();
    const cached = this.peopleCache.get(key);
    if (cached && this.now() - cached.at < PEOPLE_CACHE_MS) return cached.value;

    let forbidden = false;
    let matches: TdxUser[] = [];
    try {
      const people = await this.request<TdxUser[]>("GET", "/api/people/lookup", {
        query: { searchText: email, maxResults: 10 },
        signal,
        retrySafe: true,
        context: { action: `look up the requestor ${email}` }
      });
      matches = exactEmailMatches(Array.isArray(people) ? people : [], key);
    } catch (error) {
      if (!(error instanceof TdxApiError && error.status === 403)) throw error;
      forbidden = true;
    }

    if (matches.length === 0) {
      // Exact-match endpoint (newer TDX releases; needs the TDPeople permission).
      try {
        const person = await this.request<TdxUser | null>("GET", `/api/people/email/${encodeURIComponent(email)}`, {
          signal,
          retrySafe: true,
          context: { action: `look up the requestor ${email}` }
        });
        if (person && person.UID) {
          matches = [person];
          forbidden = false;
        }
      } catch (error) {
        // 404 = no such person (or an older TDX without this endpoint).
        // 403 = no TDPeople permission: we could not check, so the result is indeterminate.
        if (!(error instanceof TdxApiError && (error.status === 403 || error.status === 404))) throw error;
        if (error.status === 403) forbidden = true;
      }
    }

    const unique = [...new Map(matches.map(u => [u.UID, u])).values()];
    const active = unique.filter(u => u.IsActive !== false);
    const candidates = active.length ? active : unique;

    let resolution: RequestorResolution;
    if (candidates.length === 1) {
      const person = candidates[0]!;
      resolution = { email, uid: person.UID, name: person.FullName, method: "lookup" };
    } else if (candidates.length > 1) {
      throw new TdxApiError(
        0,
        `More than one TDX person matches ${email} (${candidates.map(c => c.FullName ?? c.UID).join(", ")}). ` +
          "Ask the service desk which record is correct, or submit the ticket in the TDX portal."
      );
    } else if (forbidden) {
      resolution = { email, method: "email-match" };
    } else {
      throw new TdxApiError(
        404,
        `No TDX person record matches ${email}. Check the address (it must be the requestor's TDX primary or alert email). ` +
          "This server does not create person records."
      );
    }
    this.peopleCache.set(key, { at: this.now(), value: resolution });
    return resolution;
  }

  /** URL a person can open, preferring TDX's own WebUiUrl. */
  ticketUrl(ticket: Pick<TdxTicket, "ID" | "WebUiUrl"> | number): string {
    const id = typeof ticket === "number" ? ticket : ticket.ID;
    if (this.config.ticketUrlTemplate) {
      return this.config.ticketUrlTemplate.replace(/\{appId\}/g, String(this.config.appId)).replace(/\{ticketId\}/g, String(id));
    }
    if (typeof ticket !== "number" && ticket.WebUiUrl) return ticket.WebUiUrl;
    const web = this.config.baseUrl.replace(/\/(SB)?TDWebApi$/i, (_m, sb: string | undefined) => `/${sb ?? ""}TDNext`);
    return `${web}/Apps/${this.config.appId}/Tickets/TicketDet?TicketID=${id}`;
  }

  // ---------------------------------------------------------------- transport

  private async request<T>(method: "GET" | "POST", path: string, options: RequestOptions): Promise<T> {
    const url = new URL(`${this.config.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const staticToken = !this.tokens.canRefresh;
    const errorContext = (rateLimitReset?: string): ErrorContext => ({
      ...options.context,
      appId: this.config.appId,
      staticToken,
      rateLimitReset
    });

    let refreshed = false;
    let rateLimited = false;
    let retried = false;

    for (;;) {
      const token = await this.tokens.getToken();
      const timeout = AbortSignal.timeout(this.config.timeoutMs);
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
            ...(options.body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {})
          },
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
        });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (error instanceof DOMException && error.name === "TimeoutError") {
          throw new TdxApiError(0, `TDX did not respond within ${this.config.timeoutMs / 1000}s while trying to ${options.context.action}. Try again shortly.`);
        }
        if (options.retrySafe && !retried) {
          retried = true;
          await this.sleep(1000);
          continue;
        }
        throw new TdxApiError(
          0,
          `Could not reach TDX at ${this.config.baseUrl} while trying to ${options.context.action}: ${(error as Error).message}. Check TDX_BASE_URL and your network/VPN.`
        );
      }

      if (response.status === 401 && this.tokens.canRefresh && !refreshed) {
        refreshed = true;
        this.tokens.invalidate(token);
        continue;
      }

      if (response.status === 429) {
        const reset = response.headers.get("X-RateLimit-Reset") ?? undefined;
        const resetAt = reset ? Date.parse(reset) : NaN;
        const wait = Number.isNaN(resetAt) ? MIN_RATE_LIMIT_WAIT_MS : Math.max(MIN_RATE_LIMIT_WAIT_MS, resetAt - this.now());
        if (!rateLimited && wait <= MAX_RATE_LIMIT_WAIT_MS) {
          rateLimited = true;
          await this.sleep(wait);
          continue;
        }
        throw new TdxApiError(429, httpErrorMessage(429, errorContext(reset)), extractErrorDetail(await response.text()));
      }

      if ([502, 503, 504].includes(response.status) && options.retrySafe && !retried) {
        retried = true;
        await this.sleep(1000);
        continue;
      }

      const text = await response.text();
      if (!response.ok) {
        const detail = extractErrorDetail(text);
        throw new TdxApiError(response.status, httpErrorMessage(response.status, errorContext(), detail), detail);
      }
      if (!text.trim()) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new TdxApiError(
          response.status,
          `TDX returned a non-JSON response while trying to ${options.context.action}. Check that TDX_BASE_URL points at the TDWebApi root (e.g. https://yourschool.teamdynamix.com/TDWebApi).`
        );
      }
    }
  }
}

function exactEmailMatches(people: TdxUser[], email: string): TdxUser[] {
  return people.filter(person =>
    [person.PrimaryEmail, person.AlertEmail, person.AlternateEmail, person.AuthenticationUserName, person.UserName].some(
      value => typeof value === "string" && value.trim().toLowerCase() === email
    )
  );
}
