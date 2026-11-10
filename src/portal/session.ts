/**
 * Browser session for the TDX client portal ("portal mode").
 *
 * NSCC's TDX refuses Web API tokens to ordinary accounts, so portal mode acts through
 * the client portal with the user's own signed-in session:
 *
 * - `npm run auth` opens a visible Edge window (persistent profile). The user signs in
 *   with Microsoft SSO/MFA; the cookies are saved to storage-state.json.
 * - The MCP server loads that file into a headless browser. It never opens a login
 *   window itself: when the session has expired it fails fast and says to run auth again.
 *
 * storage-state.json is a credential. It lives outside the repo, in the user's home
 * directory, and is never logged.
 */
import { chmod, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

export type BrowserChannel = "msedge" | "chrome" | "chromium";

export interface PortalSettings {
  /** e.g. https://servicedesk.nscc.ca/TDClient/1770/Portal (no trailing slash) */
  portalUrl: string;
  /** Where the browser profile and storage state live. */
  sessionDir: string;
  browserChannel: BrowserChannel;
  /** Optional explicit browser executable (overrides the channel). */
  executablePath?: string;
  timeoutMs: number;
  /** Close the headless browser after this long without use. */
  idleCloseMs: number;
}

export const DEFAULT_SESSION_DIR = join(homedir(), ".nscc-servicedesk-mcp");
export const storageStatePath = (dir: string) => join(dir, "storage-state.json");
export const profileDir = (dir: string) => join(dir, "browser-profile");

export class PortalAuthError extends Error {
  constructor(message = "The service desk session has expired or does not exist.") {
    super(
      `${message} Run \`npm run auth\` in the nscc-servicedesk-mcp folder, sign in in the window that opens, then retry. ` +
        "(The server never opens a sign-in window itself.)"
    );
    this.name = "PortalAuthError";
  }
}

const LOGIN_HOSTS = /(^|\.)login\.microsoftonline\.com$|(^|\.)login\.live\.com$|shib.*\.teamdynamix\.com$/i;

/** True when the page has landed on a sign-in page instead of the portal. */
export function isLoginUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return LOGIN_HOSTS.test(parsed.hostname) || /\/Login\.aspx$/i.test(parsed.pathname) || /\/Shibboleth\.sso\//i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function launchOptions(settings: PortalSettings) {
  return settings.executablePath
    ? { executablePath: settings.executablePath }
    : settings.browserChannel === "chromium"
      ? {}
      : { channel: settings.browserChannel };
}

/**
 * Interactive sign-in for `npm run auth`. Opens a visible browser at the portal's
 * login page, waits until the user is back on the portal signed in, then saves the
 * session cookies.
 */
export async function interactiveLogin(settings: PortalSettings, log: (msg: string) => void, waitMs = 10 * 60_000): Promise<string> {
  await mkdir(settings.sessionDir, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(profileDir(settings.sessionDir), {
    ...launchOptions(settings),
    headless: false,
    viewport: null
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const target = `${settings.portalUrl}/Requests/TicketRequests/`;
    const loginUrl = `${settings.portalUrl}/Login.aspx?ReturnUrl=${encodeURIComponent(new URL(target).pathname)}`;
    log(`Opening ${new URL(settings.portalUrl).host}. Sign in with your NSCC account in the browser window (MFA included).`);
    log(`Waiting up to ${Math.round(waitMs / 60_000)} minutes. If you can't see the window, check the taskbar.`);
    await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: settings.timeoutMs });
    await page.bringToFront();
    // Any signed-in portal page counts, wherever TDX lands after sign-in.
    await page.waitForURL(url => url.href.startsWith(settings.portalUrl) && !isLoginUrl(url.href), { timeout: waitMs });
    await page.waitForLoadState("domcontentloaded");
    if (!(await isSignedIn(page))) throw new Error("Reached the portal, but it does not show a signed-in user.");
    const path = storageStatePath(settings.sessionDir);
    await context.storageState({ path });
    await chmod(path, 0o600).catch(() => {});
    return path;
  } finally {
    await context.close();
  }
}

/** Signed-in portal pages have a Sign Out link; anonymous pages have Sign In. */
export async function isSignedIn(page: Page): Promise<boolean> {
  return (await page.locator('a[href*="Logout"], a:has-text("Sign Out")').count()) > 0;
}

/**
 * One headless browser for the server, loaded with the saved session. Operations run
 * one at a time; the browser closes after a period of inactivity and on shutdown.
 */
export class PortalBrowser {
  private browser?: Browser;
  private context?: BrowserContext;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;

  constructor(private readonly settings: PortalSettings) {}

  get stateFile(): string {
    return storageStatePath(this.settings.sessionDir);
  }

  /** Runs `fn` with a fresh page, serialized with every other operation. */
  run<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const task = this.queue.then(() => this.withPage(fn));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    clearTimeout(this.idleTimer);
    const context = await this.ensureContext();
    const page = await context.newPage();
    page.setDefaultTimeout(this.settings.timeoutMs);
    try {
      const result = await fn(page);
      // Persist refreshed cookies so the session lasts as long as TDX allows.
      await context.storageState({ path: this.stateFile }).catch(() => {});
      return result;
    } catch (error) {
      // Drop an expired session, so the next call loads whatever `npm run auth` saves.
      if (error instanceof PortalAuthError) await this.close();
      throw error;
    } finally {
      await page.close().catch(() => {});
      this.idleTimer = setTimeout(() => void this.close(), this.settings.idleCloseMs);
      this.idleTimer.unref();
    }
  }

  private async ensureContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    try {
      await stat(this.stateFile);
    } catch {
      throw new PortalAuthError("No saved service desk session was found.");
    }
    this.browser = await chromium.launch({ ...launchOptions(this.settings), headless: true });
    this.context = await this.browser.newContext({ storageState: this.stateFile });
    return this.context;
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    await browser?.close().catch(() => {});
  }
}
