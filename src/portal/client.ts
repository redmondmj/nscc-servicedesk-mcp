/**
 * TDX client-portal backend ("portal mode"): acts as the signed-in user through the
 * service desk portal in a headless browser.
 *
 * Reads load portal pages and parse their HTML in Node (parse.ts). Writes fill the
 * portal's own forms, because its WebForms/MVC pages carry hidden state and
 * anti-forgery tokens that are fragile to reproduce by hand. Text is composed and
 * sanitized by compose.ts before anything is typed into a form, and a write is never
 * retried after Submit/Save is clicked.
 */
import type { Page } from "playwright-core";
import { composeComment, composeTicket } from "../compose.js";
import type { PortalConfig, SanitizerSettings } from "../config.js";
import type { AcademicImpact, DisclosureContext } from "../format.js";
import { mergeRedactions, sanitizeText, type RedactionCounts } from "../sanitize.js";
import {
  findPostedEntry,
  parseFeedNames,
  parseServices,
  parseTicketDetail,
  parseTicketList,
  type PortalFeedJson,
  type PortalService,
  type PortalTicketDetail,
  type PortalTicketRow
} from "./parse.js";
import { isLoginUrl, PortalAuthError, PortalBrowser } from "./session.js";

export class PortalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortalError";
  }
}

const ID = {
  titleSearch: "#ctl00_ctl00_cpContent_cpContent_txtTitleLike",
  statusFilter: "#ctl00_ctl00_cpContent_cpContent_lbStatusClass",
  pagerLinks: "ul.pagination a",
  roomGroup: '[data-fieldtype="location_room"]',
  searchButton: "#ctl00_ctl00_cpContent_cpContent_btnSearch",
  commentButton: "#btnComment",
  commentEditor: "ctl00_ctl00_cpContent_cpContent_txtComments_txtEditor_txtBody",
  saveComment: "#ctl00_ctl00_cpContent_cpContent_btnSaveComment",
  requestForm: 'form[action*="NewForm"]',
  submitRequest: "#btnSubmit"
} as const;

/** Status filter values on the Ticket Requests page (TDX StatusClass). */
const ALL_STATUS_CLASSES = ["1", "2", "3", "4", "5"];
/** maxResults is at most 50, so two 30-row pages are enough; this only guards the loop. */
const MAX_LIST_PAGES = 5;

export interface PortalSearchInput {
  query?: string;
  maxResults: number;
  includeClosed: boolean;
}

export interface PortalFeedEntry {
  id: number;
  createdDate: string | null;
  author: string | null;
  bodyHtml: string;
  isCommunication: boolean;
}

export interface PortalTicket extends PortalTicketDetail {
  id: number;
  url: string;
  feed: PortalFeedEntry[];
}

export interface PortalCreateInput {
  title: string;
  description: string;
  academicImpact?: AcademicImpact;
  includeAIDisclosure: boolean;
  disclosure: DisclosureContext;
  serviceId?: number;
  location?: string;
  room?: string;
  /** Extra form fields by label, e.g. { "Due Date (mm/dd/yyyy)": "12/01/2026" }. */
  fields?: Record<string, string>;
}

export interface PreparedPortalTicket {
  serviceId: number;
  formUrl: string;
  title: string;
  /** HTML that goes into the form's rich-text description field. */
  descriptionHtml: string;
  /** Other fields to set, by label, in the order they are filled. */
  fields: [string, string][];
  redactions: RedactionCounts;
  notes: string[];
}

export interface FieldResult {
  label: string;
  requested: string;
  set: string | null;
  problem?: string;
}

export interface FormOutcome {
  submitted: boolean;
  ticketId: number | null;
  url: string | null;
  fields: FieldResult[];
  missingRequired: string[];
  validationErrors: string[];
  notes: string[];
}

export interface PreparedPortalComment {
  ticketId: number;
  bodyHtml: string;
  redactions: RedactionCounts;
}

interface FormGroup {
  label: string;
  kind: "lookup" | "richtext" | "textarea" | "select" | "radio" | "file" | "text" | "other";
  id: string;
  value: string;
  required: boolean;
  visible: boolean;
}

// Browser-side scripts are plain JavaScript strings, evaluated as-is, so no TypeScript
// or bundler helpers leak into the page.
const SCRIPT_FORM_GROUPS = `(() => {
  const norm = s => (s || '').replace(/\\s+/g, ' ').replace(/\\*\\s*$/, '').trim();
  const form = document.querySelector('${ID.requestForm}');
  if (!form) return [];
  return Array.from(form.querySelectorAll('.form-group')).map(g => {
    const labelEl = g.querySelector('label.control-label, label, .control-label');
    const label = norm(labelEl && labelEl.textContent);
    const lookup = g.querySelector('input[type=hidden][data-selectlookup]');
    const ta = g.querySelector('textarea');
    const sel = g.querySelector('select');
    const radios = g.querySelectorAll('input[type=radio]');
    const file = g.querySelector('input[type=file]');
    const inp = g.querySelector('input[type=text], input:not([type])');
    let kind = 'other', control = null, value = '';
    if (lookup) { kind = 'lookup'; control = lookup; value = lookup.value; }
    else if (ta && window.CKEDITOR && CKEDITOR.instances[ta.id]) { kind = 'richtext'; control = ta; value = CKEDITOR.instances[ta.id].getData(); }
    else if (ta) { kind = 'textarea'; control = ta; value = ta.value; }
    else if (sel) { kind = 'select'; control = sel; value = sel.value; }
    else if (radios.length) { kind = 'radio'; control = radios[0]; value = (Array.from(radios).find(r => r.checked) || {}).value || ''; }
    else if (file) { kind = 'file'; control = file; }
    else if (inp) { kind = 'text'; control = inp; value = inp.value; }
    const required = !!control && (control.getAttribute('aria-required') === 'true' || control.hasAttribute('data-val-required') || control.required);
    const style = window.getComputedStyle(g);
    const visible = g.offsetParent !== null && style.display !== 'none' && style.visibility !== 'hidden';
    return { label, kind, id: control ? (kind === 'radio' ? control.name : control.id) : '', value: String(value || '').slice(0, 300), required, visible };
  }).filter(f => f.label);
})()`;

const scriptSetRichText = (id: string, html: string) => `new Promise(resolve => {
  const ed = CKEDITOR.instances[${JSON.stringify(id)}];
  ed.setData(${JSON.stringify(html)}, { callback: () => { ed.updateElement(); resolve(ed.getData().length); } });
})`;

const scriptLookup = (id: string, text: string, extra: Record<string, string | number>) => `(async () => {
  const el = document.getElementById(${JSON.stringify(id)});
  const url = el.getAttribute('data-wsurl') || '';
  const param = el.getAttribute('data-wssearchparam') || 'searchText';
  const [path, qs] = url.split('?');
  const body = {};
  new URLSearchParams(qs || '').forEach((v, k) => { body[k] = /^\\d+$/.test(v) ? Number(v) : v; });
  Object.assign(body, ${JSON.stringify(extra)});
  body[param] = ${JSON.stringify(text)};
  const r = await fetch(path, { method: el.getAttribute('data-wsverb') || 'POST', credentials: 'include',
    headers: { 'Content-Type': el.getAttribute('data-wscontenttype') || 'application/json; charset=utf-8', Accept: 'application/json' },
    body: JSON.stringify(body) });
  if (!r.ok) return { ok: false, error: 'lookup HTTP ' + r.status, candidates: [] };
  const j = await r.json();
  const items = (j && j.d) || (Array.isArray(j) ? j : []);
  const want = ${JSON.stringify(text.toLowerCase())};
  const cap = i => String(i.caption || '').toLowerCase();
  // Only an exact or unambiguous match is used: never guess between several rooms or campuses.
  const exact = items.filter(i => cap(i) === want);
  const prefix = items.filter(i => cap(i).startsWith(want));
  // A lone search result counts only if it actually contains the requested text.
  const lone = items.length === 1 && cap(items[0]).includes(want) ? items[0] : null;
  const pick = exact.length === 1 ? exact[0] : !exact.length && prefix.length === 1 ? prefix[0] : lone;
  if (!pick) return { ok: false, candidates: (exact.length ? exact : prefix.length ? prefix : items).slice(0, 10).map(i => i.caption) };
  if (window.jQuery && jQuery.fn.select2) jQuery(el).select2('data', { value: pick.value, caption: pick.caption, jsondata: pick.jsondata });
  el.value = pick.value;
  if (window.jQuery) jQuery(el).trigger('change'); else el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, value: String(pick.value), caption: pick.caption, roomRequired: !!(pick.jsondata && pick.jsondata.roomrequired) };
})()`;

const SCRIPT_VALIDATE = `(() => {
  const form = document.querySelector('${ID.requestForm}');
  if (window.CKEDITOR) Object.values(CKEDITOR.instances).forEach(e => e.updateElement());
  let valid = null;
  try { if (window.jQuery && jQuery.fn.valid) valid = jQuery(form).valid(); } catch (e) {}
  const errors = Array.from(document.querySelectorAll('.field-validation-error, .validation-summary-errors li, label.error:not([style*="none"]), span.error'))
    .map(e => (e.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
  return { valid, errors: Array.from(new Set(errors)) };
})()`;


export class PortalClient {
  readonly mode = "portal" as const;

  constructor(
    readonly config: PortalConfig,
    private readonly sanitizer: SanitizerSettings,
    private readonly browser: PortalBrowser = new PortalBrowser(config)
  ) {}

  ticketUrl(ticketId: number): string {
    return `${this.config.portalUrl}/Requests/TicketRequests/TicketDet?TicketID=${ticketId}`;
  }

  async close(): Promise<void> {
    await this.browser.close();
  }

  /** Navigates and fails fast with PortalAuthError when TDX sends us to a sign-in page. */
  private async goto(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    if (!isLoginUrl(page.url())) return;
    // A still-valid Microsoft session can bounce straight back; never interact with a login page.
    await page.waitForURL(u => !isLoginUrl(u.href), { timeout: 15_000 }).catch(() => undefined);
    if (isLoginUrl(page.url())) throw new PortalAuthError();
    await page.waitForLoadState("domcontentloaded");
  }

  // ------------------------------------------------------------------ reads

  async searchTickets(input: PortalSearchInput): Promise<{ rows: PortalTicketRow[]; total: number | null }> {
    return this.browser.run(async page => {
      await this.goto(page, `${this.config.portalUrl}/Requests/TicketRequests/`);
      if (input.query || input.includeClosed) {
        if (input.query) await page.fill(ID.titleSearch, input.query);
        // The status list is a hidden <select> behind a multiselect widget; set it directly.
        if (input.includeClosed) await page.selectOption(ID.statusFilter, ALL_STATUS_CLASSES, { force: true });
        await this.postback(page, () => page.click(ID.searchButton));
      }
      const query = input.query?.toLowerCase();
      const rows: PortalTicketRow[] = [];
      let parsed = parseTicketList(await page.content(), this.config.portalUrl);
      const total = parsed.total;
      // The grid shows 30 requests a page; follow the pager until there are enough.
      for (let pageNo = 1; ; pageNo++) {
        rows.push(...(query ? parsed.rows.filter(r => r.title.toLowerCase().includes(query)) : parsed.rows));
        if (rows.length >= input.maxResults || pageNo >= MAX_LIST_PAGES) break;
        const next = page.locator(ID.pagerLinks).filter({ hasText: new RegExp(`^\\D*${pageNo + 1}\\D*$`) });
        if ((await next.count()) === 0) break;
        await this.postback(page, () => next.first().click());
        parsed = parseTicketList(await page.content(), this.config.portalUrl);
      }
      return { rows: rows.slice(0, input.maxResults), total };
    });
  }

  /** Resolves with the next comment-feed JSON the page loads, or null. Call before the action that loads it. */
  private feedResponse(page: Page, timeout = 20_000): Promise<PortalFeedJson | null> {
    return page
      .waitForResponse(r => r.url().includes("/Feed/Search"), { timeout })
      .then(r => r.json() as Promise<PortalFeedJson>)
      .catch(() => null);
  }

  /** Runs a WebForms postback (search, paging) and waits for the refreshed page. */
  private async postback(page: Page, trigger: () => Promise<void>): Promise<void> {
    const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/TicketRequests"));
    await trigger();
    await response;
    await page.waitForLoadState("domcontentloaded");
  }

  async getTicket(ticketId: number): Promise<PortalTicket> {
    return this.browser.run(async page => {
      const feedResponse = this.feedResponse(page);
      await this.goto(page, this.ticketUrl(ticketId));
      const detail = parseTicketDetail(await page.content());
      if (detail.id !== ticketId) {
        throw new PortalError(
          `Ticket ${ticketId} was not found in the service desk portal. The portal only shows requests you submitted or are a contact on; ` +
            "use tdx_search_tickets to list yours."
        );
      }
      const json = await feedResponse;
      // Author names are rendered into the page after the feed JSON arrives.
      await page.waitForSelector(".feed-participant-name", { timeout: 5_000 }).catch(() => undefined);
      const names = parseFeedNames(await page.content());
      const feed = (json?.entries ?? []).map(e => ({
        id: e.id,
        createdDate: e.createdDateUtc ? new Date(e.createdDateUtc).toISOString() : null,
        author: (e.uid && names[e.uid.toLowerCase()]) || null,
        bodyHtml: e.bodyHtml ?? "",
        isCommunication: Boolean(e.isCommunication)
      }));
      return { ...detail, id: ticketId, url: this.ticketUrl(ticketId), feed };
    });
  }

  async listServices(query?: string): Promise<PortalService[]> {
    const services = await this.browser.run(async page => {
      await this.goto(page, `${this.config.portalUrl}/Services/ServicesAtoZ`);
      return parseServices(await page.content(), this.config.portalUrl);
    });
    const q = query?.toLowerCase();
    return q ? services.filter(s => s.name.toLowerCase().includes(q)) : services;
  }

  // ------------------------------------------------------------------ comments

  prepareComment(input: { ticketId: number; comments: string; includeAIDisclosure: boolean; disclosure: DisclosureContext }): PreparedPortalComment {
    const composed = composeComment(
      { comments: input.comments, includeAIDisclosure: input.includeAIDisclosure, format: "html", disclosure: input.disclosure, allowedEmails: [] },
      this.sanitizer
    );
    return { ticketId: input.ticketId, bodyHtml: composed.body, redactions: composed.redactions };
  }

  /** Types the comment into the ticket's comment box; clicks Save unless dryRun. */
  async addComment(prepared: PreparedPortalComment, dryRun: boolean): Promise<{ posted: boolean; confirmed: boolean; entryId: number | null; createdDate: string | null }> {
    return this.browser.run(async page => {
      const initialFeed = this.feedResponse(page);
      await this.goto(page, this.ticketUrl(prepared.ticketId));
      if (parseTicketDetail(await page.content()).id !== prepared.ticketId) {
        throw new PortalError(`Ticket ${prepared.ticketId} was not found in the service desk portal, so no comment was added.`);
      }
      // Let the page's own feed load first, so the feed read after saving is the fresh one,
      // and so an identical earlier comment is not mistaken for this one.
      const knownIds = new Set((await initialFeed)?.entries?.map(e => e.id) ?? []);
      await page.click(ID.commentButton);
      await page.waitForFunction(`window.CKEDITOR && CKEDITOR.instances[${JSON.stringify(ID.commentEditor)}] && CKEDITOR.instances[${JSON.stringify(ID.commentEditor)}].status === 'ready'`);
      const length = (await page.evaluate(scriptSetRichText(ID.commentEditor, prepared.bodyHtml))) as number;
      if (!length) throw new PortalError("The comment box did not accept the text; nothing was posted.");
      if (dryRun) return { posted: false, confirmed: false, entryId: null, createdDate: null };

      const feedAfterSave = this.feedResponse(page, 45_000);
      await page.click(ID.saveComment); // never retried after this point
      let match = findPostedEntry((await feedAfterSave)?.entries ?? [], prepared.bodyHtml, knownIds);
      if (!match) {
        // Reading the ticket again is safe (a plain GET); saving again would not be.
        const reloaded = this.feedResponse(page);
        await this.goto(page, this.ticketUrl(prepared.ticketId)).catch(() => undefined);
        match = findPostedEntry((await reloaded)?.entries ?? [], prepared.bodyHtml, knownIds);
      }
      return {
        posted: true,
        confirmed: Boolean(match),
        entryId: match?.id ?? null,
        createdDate: match?.createdDateUtc ? new Date(match.createdDateUtc).toISOString() : null
      };
    });
  }

  // ------------------------------------------------------------------ new requests

  prepareCreate(input: PortalCreateInput): PreparedPortalTicket {
    const serviceId = input.serviceId ?? this.config.defaults.serviceId;
    if (!serviceId) {
      throw new PortalError(
        "No service chosen. Pass serviceId (the number in the portal URL /Requests/Service/<id>/...), or set TDX_PORTAL_SERVICE_ID. " +
          "tdx_list_ticket_options with category='services' lists them."
      );
    }
    const composed = composeTicket(
      {
        title: input.title,
        description: input.description,
        academicImpact: input.academicImpact,
        includeAIDisclosure: input.includeAIDisclosure,
        format: "html",
        disclosure: input.disclosure,
        allowedEmails: []
      },
      this.sanitizer
    );

    // Field values are free text going to TDX too, so they pass through the sanitizer.
    const redactions: RedactionCounts[] = [composed.redactions];
    const fields: [string, string][] = [];
    const add = (label: string, value: string | undefined) => {
      if (!value) return;
      const clean = sanitizeText(value, { ...this.sanitizer, allowedEmails: [] });
      redactions.push(clean.redactions);
      fields.push([label, clean.text]);
    };
    // Location before Location Room: the room list depends on the chosen location.
    add("Location", input.location ?? this.config.defaults.location);
    add("Location Room", input.room ?? this.config.defaults.room);
    add("Source", this.config.defaults.source);
    for (const [label, value] of Object.entries(input.fields ?? {})) add(label, value);

    return {
      serviceId,
      formUrl: `${this.config.portalUrl}/Requests/Service/${serviceId}/x/Request`,
      title: composed.title,
      descriptionHtml: composed.descriptionBody,
      fields,
      redactions: mergeRedactions(...redactions),
      notes: composed.notes
    };
  }

  /**
   * Opens the service's request form, fills it, runs the form's own validation, and
   * clicks Submit only when nothing is missing and dryRun is false.
   */
  async createTicket(prepared: PreparedPortalTicket, dryRun: boolean): Promise<FormOutcome> {
    return this.browser.run(async page => {
      await this.goto(page, prepared.formUrl);
      if ((await page.locator(ID.requestForm).count()) === 0) {
        throw new PortalError(`Service ${prepared.serviceId} has no request form you can submit in the portal. Pick another service.`);
      }
      await page.waitForFunction("!window.CKEDITOR || Object.values(CKEDITOR.instances).every(e => e.status === 'ready')").catch(() => undefined);

      const notes = [...prepared.notes];
      const results: FieldResult[] = [];
      let groups = (await page.evaluate(SCRIPT_FORM_GROUPS)) as FormGroup[];

      // Title and description.
      const titleGroup = groups.find(g => /^title$/i.test(g.label) && g.kind === "text");
      if (!titleGroup) throw new PortalError("The request form has no Title field this server recognizes.");
      await page.fill(`#${titleGroup.id}`, prepared.title);
      results.push({ label: titleGroup.label, requested: prepared.title, set: prepared.title });

      const richGroups = groups.filter(g => g.kind === "richtext");
      const descGroup = richGroups.find(g => /description|additional information|details/i.test(g.label)) ?? richGroups[0];
      if (!descGroup) throw new PortalError("The request form has no rich-text description field this server recognizes.");
      await page.evaluate(scriptSetRichText(descGroup.id, prepared.descriptionHtml));
      results.push({ label: descGroup.label, requested: "(ticket description)", set: `${prepared.descriptionHtml.length} characters of HTML` });

      let locationValue: string | undefined;
      for (const [label, value] of prepared.fields) {
        groups = (await page.evaluate(SCRIPT_FORM_GROUPS)) as FormGroup[];
        const group = groups.find(g => g.label.toLowerCase() === label.toLowerCase()) ?? groups.find(g => g.label.toLowerCase().startsWith(label.toLowerCase()));
        if (!group) {
          results.push({ label, requested: value, set: null, problem: "no field with this label on the form" });
          continue;
        }
        if (!group.visible) {
          results.push({ label: group.label, requested: value, set: null, problem: "field is hidden on this form (not needed)" });
          continue;
        }
        const isLocation = /^location$/i.test(group.label);
        // Choosing a location makes the portal fetch that location's rooms, then show (or
        // hide) the room field. Wait for that before filling the next field.
        const roomCheck = isLocation
          ? page.waitForResponse(r => r.url().includes("/Location?locationId="), { timeout: 10_000 }).catch(() => null)
          : undefined;
        results.push(await this.fillField(page, group, value, /room/i.test(group.label) && locationValue ? { locationId: Number(locationValue) } : {}));
        if (isLocation) {
          locationValue = results.at(-1)?.set ? await page.inputValue(`#${group.id}`) : undefined;
          if (locationValue && (await roomCheck)) {
            await page.waitForFunction(`(() => { const g = document.querySelector('${ID.roomGroup}'); return !g || g.offsetParent !== null; })()`, undefined, { timeout: 2_000 }).catch(() => undefined);
          }
        }
      }

      const validation = (await page.evaluate(SCRIPT_VALIDATE)) as { valid: boolean | null; errors: string[] };
      groups = (await page.evaluate(SCRIPT_FORM_GROUPS)) as FormGroup[];
      const missingRequired = groups.filter(g => g.required && g.visible && g.kind !== "file" && !g.value.trim()).map(g => g.label);

      const outcome: FormOutcome = {
        submitted: false,
        ticketId: null,
        url: null,
        fields: results,
        missingRequired,
        validationErrors: validation.errors,
        notes
      };
      if (dryRun || missingRequired.length || validation.valid === false) {
        if (!dryRun) notes.push("Not submitted: the form is incomplete. Supply the missing fields and try again.");
        return outcome;
      }

      const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => null);
      await page.click(ID.submitRequest); // never retried after this point: a retry could file a duplicate
      await navigation;
      outcome.submitted = true;
      const detail = parseTicketDetail(await page.content());
      if (detail.id) {
        outcome.ticketId = detail.id;
        outcome.url = this.ticketUrl(detail.id);
      } else {
        const after = (await page.evaluate(SCRIPT_VALIDATE).catch(() => ({ errors: [] }))) as { errors: string[] };
        outcome.validationErrors = after.errors;
        notes.push(
          after.errors.length
            ? "The portal rejected the form; the ticket was probably not created."
            : "Submitted, but the confirmation page did not show a ticket number. Check Ticket Requests in the portal before trying again."
        );
      }
      return outcome;
    });
  }

  private async fillField(page: Page, group: FormGroup, value: string, extra: Record<string, number>): Promise<FieldResult> {
    const result: FieldResult = { label: group.label, requested: value, set: null };
    const selector = `#${group.id}`;
    switch (group.kind) {
      case "text":
      case "textarea":
        await page.fill(selector, value);
        result.set = value;
        break;
      case "richtext":
        await page.evaluate(scriptSetRichText(group.id, value.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)));
        result.set = value;
        break;
      case "select": {
        const options = await page
          .locator(`${selector} option`)
          .evaluateAll(opts => opts.map(o => ({ value: (o as unknown as { value: string }).value, text: (o.textContent ?? "").trim() })));
        const want = value.toLowerCase();
        const prefix = options.filter(o => o.value && o.text.toLowerCase().startsWith(want));
        const pick = options.find(o => o.text.toLowerCase() === want) ?? (prefix.length === 1 ? prefix[0] : undefined);
        if (!pick) {
          result.problem = `no single option matches; options: ${options.filter(o => o.value).map(o => o.text).slice(0, 10).join(", ")}`;
          break;
        }
        // Form selects may be hidden behind an enhanced widget, too.
        await page.selectOption(selector, pick.value, { force: true });
        result.set = pick.text;
        break;
      }
      case "lookup": {
        const found = (await page.evaluate(scriptLookup(group.id, value, extra))) as { ok: boolean; caption?: string; candidates?: string[]; error?: string };
        if (found.ok) result.set = found.caption ?? value;
        else result.problem = found.error ?? `no single match; choices include: ${(found.candidates ?? []).join(", ") || "(none found)"}`;
        break;
      }
      case "radio": {
        const labels = await page
          .locator(`input[type=radio][name="${group.id}"]`)
          .evaluateAll(rs => rs.map(r => ({ id: r.id, text: (r.parentElement?.textContent ?? "").trim() })));
        const pick = labels.find(l => l.text.toLowerCase().startsWith(value.toLowerCase()));
        if (!pick) result.problem = `no choice matches; choices: ${labels.map(l => l.text).join(", ")}`;
        else {
          await page.check(`#${pick.id}`);
          result.set = pick.text;
        }
        break;
      }
      default:
        result.problem = `cannot fill a ${group.kind} field`;
    }
    return result;
  }
}
