import type {
  RemoteBrowserDisplayController,
  RemoteBrowserViewCredentials,
} from "./remote-browser-display-manager.js";

/**
 * Browser Control.
 *
 * The narrow, in-process boundary that turns the low-level display-manager
 * API into a browser-control-facing operation. Its only job is to hand an
 * already-authorized caller the credential it needs to complete the RFB
 * handshake with an isolated browser display.
 *
 * It is deliberately a plain callable service, exactly like
 * CollectionScheduler — NOT a process, NOT a server, NOT a background task.
 * Nothing here binds a port, opens a socket, or spawns a child process.
 *
 * Dependency direction:
 *
 *   authorized in-process caller (future: Browser Control transport)
 *              ↓
 *   BrowserControlService.viewCredential(connectionId)
 *              ↓
 *   RemoteBrowserDisplayController.getViewCredentials(connectionId)
 *              ↓
 *   RemoteBrowserDisplayManager  (owns the per-connection display state)
 *
 * This layer depends ONLY on the RemoteBrowserDisplayController interface. It
 * never touches DisplayProcessSet, passwd files, x11vnc, websockify, X11 or
 * any filesystem path, so the display manager stays free to change how it
 * isolates displays without touching this boundary.
 *
 * What this phase deliberately does NOT do — all of it belongs to a later
 * phase and must be reviewed on its own before it exists:
 *
 *   - No HTTP endpoint and no listener. The Collector has no server of any
 *     kind (apps/collector/src/index.ts is a one-shot batch process), so
 *     adding one here would mean inventing a server architecture, not
 *     extending an existing boundary.
 *   - No authorization. The Collector has no authentication layer, so
 *     "authorized caller" is a precondition of this API, not something this
 *     API verifies. A transport that cannot authenticate the caller must not
 *     be attached to it.
 *   - No websocket endpoint, display number, VNC port or credential-file path
 *     in the returned value. Those stay on the controller; only the
 *     credential crosses this boundary.
 *
 * Secret handling — vncPassword is a live RFB credential:
 *
 *   - It is never logged, never put in an error message, never placed in a
 *     URL or query parameter, and never persisted.
 *   - The returned object is a frozen copy, so a caller cannot reach back
 *     into the display manager's state through it.
 *   - The only legitimate way to move it is the response body of an
 *     authenticated transport, delivered to a viewer the caller has already
 *     authorized. Handing it to a human is the caller's responsibility.
 */

/**
 * Credential required to complete the RFB handshake with one isolated
 * display. Read-only, and deliberately identical in shape to the display
 * manager's own credential type — the browser-control layer owns this
 * boundary so the display manager's credential shape can change later
 * without leaking through.
 */
export interface BrowserControlViewCredential {
  readonly vncPassword: string;
}

export interface BrowserControlServiceDeps {
  /** The only dependency. Always satisfied in-process via DI. */
  displays: RemoteBrowserDisplayController;
}

export class BrowserControlService {
  private readonly displays: RemoteBrowserDisplayController;

  constructor(deps: BrowserControlServiceDeps) {
    this.displays = deps.displays;
  }

  /**
   * Resolve the viewing credential for a connection whose isolated display is
   * already active.
   *
   * This does not start, prepare or stop anything. Lifecycle stays with
   * BrowserSessionManager; a caller that needs the display up must arrange
   * that first, then read the credential through here.
   *
   * Errors are propagated from the display manager unchanged, so an invalid
   * identifier still fails validation and an unknown, closed or otherwise
   * inactive connection still fails with "Remote browser display is not
   * active". The two cases are deliberately indistinguishable, so this method
   * cannot be used to discover which connection identifiers exist.
   */
  viewCredential(connectionId: string): BrowserControlViewCredential {
    const credentials: RemoteBrowserViewCredentials =
      this.displays.getViewCredentials(connectionId);
    return Object.freeze({ vncPassword: credentials.vncPassword });
  }
}
