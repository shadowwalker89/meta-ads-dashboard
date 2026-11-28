import type { BrowserContext, Page } from "playwright";
import { isSessionLoggedIn } from "./session-check.js";
import type {
  SessionHandoffDescriptor,
  SessionHandoffStore,
} from "./session-handoff.js";

/**
 * Meta Connection verification — the narrow, purpose-specific operation that
 * inspects an ALREADY RUNNING human browser session.
 *
 * This is deliberately not a general browser-automation API. It does exactly
 * one thing, which is the only thing the Dashboard needs and is not a scripting
 * surface: decide whether the open session is authenticated. It does not read,
 * capture, export or store the session's authentication state, so there is
 * nothing here that can be replayed into another browser. There is no navigate,
 * no click, no evaluate, and no way to name a URL from outside. A caller cannot
 * use it to drive the browser or to reach a page's contents.
 *
 * IT NEVER NAVIGATES
 *
 * The single most important property here. The operator may be mid-login, with
 * a half-filled form, on a page they chose. Verification looks at the tabs that
 * are already open and asks the canonical detector whether the session is live.
 * It does not call `goto`, does not open a tab, and does not reload. A failed
 * verification therefore leaves the browser exactly as it was, so the operator
 * can just fix the state and press the button again.
 *
 * IT REUSES THE CANONICAL DETECTOR
 *
 * `isSessionLoggedIn` from `session-check.ts` is the project's one and only
 * login check — already used by `PlaywrightCollector` — and it looks for the
 * Ads Manager "Campaigns" indicator. There is deliberately no second detector
 * here, which has a user-visible consequence worth stating plainly: a tab
 * sitting on facebook.com will NOT verify, because that indicator belongs to
 * Ads Manager. The operator opens the Ads Manager page in the same browser and
 * verifies again. That is the correct bar, not a limitation being papered over
 * — what is being asserted is Ads Manager access, so Ads Manager access is what
 * gets checked.
 */

/** What the caller is told. Carries no session material of any kind. */
export interface ConnectionVerificationResult {
  readonly verified: boolean;
  /** The connection that was inspected. Echoed for correlation only. */
  readonly connectionId: string;
  /** How many open tabs were inspected. */
  readonly pagesInspected: number;
  /**
   * Unused today: verification no longer captures session state, so this is
   * always absent. The field and its type are kept purely so the response
   * contract does not change shape; removing them is a separate cleanup.
   */
  readonly handoff?: SessionHandoffDescriptor;
}

/** How long a single tab is given to show the logged-in indicator. */
const DEFAULT_PAGE_TIMEOUT_MS = 15_000;

export interface ConnectionVerifierDeps {
  /**
   * Resolves the live context for a connection, or null when no browser is
   * currently running for it. Deliberately the existing accessor rather than a
   * new one, so "is there a browser" keeps meaning exactly what it meant before.
   */
  readonly getContext: (connectionId: string) => BrowserContext | null;
  /**
   * Retained for compatibility with the existing construction sites and the
   * public dependency contract, and deliberately unused here: this verifier
   * neither captures nor stores session state, so it must never write to it.
   * Removing the dependency and the store itself is a separately approved
   * cleanup, deliberately out of scope for disabling capture.
   */
  readonly handoffs: SessionHandoffStore;
  /** Injectable clock, so expiry and timestamps are testable. Also retained. */
  readonly now?: () => number;
  /** Per-tab budget for the logged-in indicator. */
  readonly pageTimeoutMs?: number;
  /** The canonical detector. Injectable only so tests can drive it directly. */
  readonly detectLoggedIn?: (page: Page, timeoutMs: number) => Promise<boolean>;
}

export class ConnectionVerifier {
  private readonly deps: ConnectionVerifierDeps;

  constructor(deps: ConnectionVerifierDeps) {
    this.deps = deps;
  }

  /**
   * Verify the open session for a connection.
   *
   * This is an inspection only. On success it reports what it saw and nothing
   * more: no cookies, localStorage or IndexedDB are read out of the context, and
   * nothing is written to the handoff store.
   *
   * Failure is a normal outcome, not an error: an operator who has not finished
   * logging in gets `verified: false` and an untouched browser. Only a genuine
   * operational fault (no context at all) is reported differently, and even
   * then it fails closed — never a browser teardown.
   */
  async verify(connectionId: string): Promise<ConnectionVerificationResult> {
    const context = this.deps.getContext(connectionId);
    if (!context) {
      // No browser running. Not a login failure — the operator simply has not
      // opened it. Reported as unverified with nothing inspected, which the
      // Dashboard renders as "open the browser first".
      return { verified: false, connectionId, pagesInspected: 0 };
    }

    const detect = this.deps.detectLoggedIn ?? isSessionLoggedIn;
    const timeoutMs = this.deps.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;

    // Only tabs that are actually open, and never close them afterwards.
    const pages = context.pages().filter((page) => !page.isClosed());
    let verified = false;
    for (const page of pages) {
      // One tab is enough; short-circuit so a verified session does not pay the
      // full timeout again on every remaining tab.
      if (await detect(page, timeoutMs)) {
        verified = true;
        break;
      }
    }

    if (!verified) {
      return { verified: false, connectionId, pagesInspected: pages.length };
    }

    // Success ends here. Deliberately no `storageState()` read and no write to
    // `deps.handoffs`: an authenticated browser is inspected, never harvested.
    // The browser, its tabs and its display are untouched by any of this.
    return {
      verified: true,
      connectionId,
      pagesInspected: pages.length,
    };
  }
}
