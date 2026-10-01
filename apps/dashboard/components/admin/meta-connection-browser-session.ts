/**
 * The noVNC session lifecycle, with no React in it.
 *
 * Extracted from the viewer component for one specific reason: the single most
 * important guarantee in this feature is that tearing down the VIEWER can never
 * destroy the BROWSER. The most convincing way to demonstrate that is to make
 * the teardown function structurally incapable of it, and then test that
 * directly — without a DOM, a renderer, or a fake-timer dance standing between
 * the assertion and the fact.
 *
 * Look at the signature: this module receives a display target, a socket path,
 * a password and an RFB constructor. It has no reference to a server action, a
 * fetch, a MetaConnection, or anything else that could end a session. Its only
 * way to affect the outside world is `disconnect()`. "Unmount does not stop the
 * browser" is therefore not a rule this file follows — it is a rule this file
 * cannot break.
 *
 * The React component is a thin adapter over this: it dynamically imports
 * noVNC (keeping all DOM/canvas code out of server rendering), hands the
 * constructor in, and translates the callbacks into UI state.
 */

/** The subset of noVNC's RFB this module touches. */
export interface RfbHandle {
  viewOnly: boolean;
  clipViewport: boolean;
  scaleViewport: boolean;
  resizeSession: boolean;
  focus(options?: { focus?: boolean }): void;
  disconnect(): void;
  sendCredentials(credentials: { password: string }): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export type RfbConstructor = new (
  target: HTMLElement,
  url: string,
  options: {
    credentials: { password: string };
    wsProtocols: string[];
    shared: boolean;
  }
) => RfbHandle;

export interface RfbSessionCallbacks {
  onConnected(): void;
  onDisconnected(): void;
  onAuthFailed(): void;
  onCredentialsRequired(): void;
}

export interface RfbSession {
  /**
   * End the RFB/WebSocket session. This is VIEWER teardown: it closes the
   * socket to the display and nothing else. The browser, its display and its
   * bridge are untouched.
   *
   * Idempotent, so React 18/19 StrictMode's double-invoked effects (and any
   * future re-render path) cannot produce a double disconnect.
   */
  disconnect(): void;

  /**
   * Re-fit the remote framebuffer into the target's CURRENT size.
   *
   * noVNC normally keeps this in sync through a ResizeObserver on its internal
   * screen element, but that observer is not dependable for a container the app
   * resizes itself: measurements showed the canvas staying at a stale scale
   * after the viewer was zoomed, leaving the display small and letterboxed
   * inside a box that had correctly grown and scrolled.
   *
   * The fix uses noVNC's own public mechanism rather than anything private or
   * hand-rolled. Assigning `scaleViewport` runs `_updateScale()`, and assigning
   * `false` pins the display scale to 1.0 while `true` re-runs `autoscale()`
   * against the target as it is right now. Toggling between them therefore
   * forces exactly the computation the ResizeObserver would have done, using
   * the same code path, with no CSS transform and no access to internals — so
   * the canvas size, the internal scale and the pointer mapping (all derived
   * from the canvas rect) move together and stay consistent.
   */
  rescale(): void;
}

export interface StartRfbSessionInput {
  /** Element noVNC mounts its canvas into. */
  readonly target: HTMLElement;
  /** RELATIVE socket path from the server, grant query parameter included. */
  readonly socketPath: string;
  /** The page origin. The socket path is resolved against it. */
  readonly origin: string;
  /** Whether the page is HTTPS, which selects wss: over ws:. */
  readonly secure: boolean;
  /** Ephemeral RFB credential. Passed to the client and never stored. */
  readonly password: string;
  readonly Rfb: RfbConstructor;
  readonly callbacks: RfbSessionCallbacks;
}

/**
 * Build the absolute WebSocket URL for the viewer.
 *
 * Exported for testing because the scheme choice is security-relevant: noVNC
 * refuses to work outside a secure context, and picking `ws:` on an HTTPS page
 * would be a silent downgrade. The server supplies a RELATIVE path precisely
 * so the host and scheme are decided here, from the page itself, rather than
 * taken on trust from anywhere else.
 */
export function buildRfbSocketUrl(input: {
  socketPath: string;
  origin: string;
  secure: boolean;
}): string {
  const url = new URL(input.socketPath, input.origin);
  url.protocol = input.secure ? "wss:" : "ws:";
  return url.toString();
}

/**
 * Create and wire one noVNC session.
 *
 * Throws synchronously if the constructor rejects the target, so the caller can
 * surface a connect failure rather than being left with a silently dead viewer.
 */
export function startRfbSession(input: StartRfbSessionInput): RfbSession {
  const { callbacks, Rfb } = input;

  const rfb = new Rfb(
    input.target,
    buildRfbSocketUrl({
      socketPath: input.socketPath,
      origin: input.origin,
      secure: input.secure,
    }),
    {
      // The RFB password goes to the client as an in-memory credential and is
      // used for the challenge/response over the socket that is already open.
      // It is deliberately NOT part of the URL, and it is not retained here
      // after construction.
      credentials: { password: input.password },
      // Must match the sub-protocol Browser Control negotiates with websockify,
      // otherwise the upgrade path is ambiguous.
      wsProtocols: ["binary"],
      // Several admins may watch the same human browser at once.
      shared: true,
    }
  );

  // Interactive by design — this is a real browser, not a screenshot.
  rfb.viewOnly = false;
  // Letterbox-and-scale the fixed remote framebuffer into whatever space the
  // panel provides, instead of hardcoding a huge canvas.
  rfb.scaleViewport = true;
  rfb.clipViewport = false;
  // Deliberately OFF. This is what makes the viewer's zoom a pure client-side
  // scale: with `resizeSession` enabled, noVNC sends a SetDesktopSize request
  // whenever the container resizes, and a peer that honours it would change
  // Chromium's ACTUAL resolution — turning "make the login form easier to read"
  // into "re-rasterize the desktop at a new size", with different text metrics
  // and a blurrier frame. With it off, `_requestRemoteResize` returns
  // immediately and the remote stays at 1280x800 no matter how far the viewer
  // is zoomed; the frame is scaled by noVNC's own `autoscale`/`_rescale`, which
  // is also what keeps pointer mapping correct (`clientToElement` measures the
  // canvas rect, so a scaled, scrolled canvas still resolves to the right
  // framebuffer pixel).
  rfb.resizeSession = false;

  const onConnect = (): void => callbacks.onConnected();
  const onDisconnect = (): void => callbacks.onDisconnected();
  const onSecurityFailure = (): void => callbacks.onAuthFailed();
  const onCredentialsRequired = (): void => {
    // Should not fire — credentials are supplied up front. Answered anyway so a
    // re-prompt cannot leave the viewer wedged.
    rfb.sendCredentials({ password: input.password });
    callbacks.onCredentialsRequired();
  };

  rfb.addEventListener("connect", onConnect);
  rfb.addEventListener("disconnect", onDisconnect);
  rfb.addEventListener("securityfailure", onSecurityFailure);
  rfb.addEventListener("credentialsrequired", onCredentialsRequired);

  let closed = false;
  return {
    disconnect(): void {
      if (closed) return;
      closed = true;
      // Detach before closing so the resulting disconnect event does not drive
      // a state update on a component that may already be unmounting.
      rfb.removeEventListener("connect", onConnect);
      rfb.removeEventListener("disconnect", onDisconnect);
      rfb.removeEventListener("securityfailure", onSecurityFailure);
      rfb.removeEventListener("credentialsrequired", onCredentialsRequired);
      // The ONLY teardown this feature performs. No session stop, no browser
      // close, no display teardown — those are server-side decisions reached
      // through an action this module has no access to.
      rfb.disconnect();
    },
    rescale(): void {
      if (closed) return;
      // Synchronous back-to-back, so no paint happens at the intermediate 1:1
      // state. See `RfbSession.rescale` for why the observer alone is not
      // enough here.
      rfb.scaleViewport = false;
      rfb.scaleViewport = true;
    },
  };
}
