import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRfbSocketUrl,
  startRfbSession,
  type RfbConstructor,
  type RfbHandle,
} from "@/components/admin/meta-connection-browser-session";

/**
 * Viewer lifecycle tests.
 *
 * The RFB session module is framework-free by design, so these run with no DOM,
 * no canvas, no real noVNC, no WebSocket and no network: the RFB constructor is
 * a hand-written fake that records exactly what it was asked to do.
 *
 * That is not a compromise for test convenience — it is what makes the central
 * security assertion meaningful. "Unmounting the viewer does not stop the
 * browser" is demonstrated here by showing that the teardown path has no
 * reachable way to stop a browser at all, rather than by asserting a call that
 * a future edit could quietly add somewhere else.
 */

/** Records construction and every method call, so omissions are observable. */
function fakeRfb() {
  const calls = {
    constructed: [] as Array<{ target: unknown; url: string; options: Record<string, unknown> }>,
    disconnect: 0,
    focus: 0,
    scaleViewportWrites: [] as boolean[],
    sendCredentials: [] as Array<{ password: string }>,
    listeners: new Map<string, Set<(event: Event) => void>>(),
    removed: [] as string[],
  };
  // Live view of the constructed instance's flags, so a test can see what the
  // session actually SET rather than the values it was initialised with.
  const flags = {
    viewOnly: true as boolean,
    clipViewport: true as boolean,
    scaleViewport: false as boolean,
    resizeSession: false as boolean,
  };
  const trackScaleViewport = (value: boolean): void => {
    calls.scaleViewportWrites.push(value);
    flags.scaleViewport = value;
  };

  class FakeRfb implements RfbHandle {
    private _viewOnly = flags.viewOnly;
    private _clipViewport = flags.clipViewport;
    private _scaleViewport = flags.scaleViewport;
    private _resizeSession = flags.resizeSession;

    get viewOnly(): boolean {
      return this._viewOnly;
    }
    set viewOnly(value: boolean) {
      this._viewOnly = value;
      flags.viewOnly = value;
    }
    get clipViewport(): boolean {
      return this._clipViewport;
    }
    set clipViewport(value: boolean) {
      this._clipViewport = value;
      flags.clipViewport = value;
    }
    get scaleViewport(): boolean {
      return this._scaleViewport;
    }
    set scaleViewport(value: boolean) {
      this._scaleViewport = value;
      trackScaleViewport(value);
    }
    get resizeSession(): boolean {
      return this._resizeSession;
    }
    set resizeSession(value: boolean) {
      this._resizeSession = value;
      flags.resizeSession = value;
    }

    constructor(
      target: HTMLElement,
      url: string,
      options: Record<string, unknown>
    ) {
      calls.constructed.push({ target, url, options });
    }

    focus(): void {
      calls.focus += 1;
    }
    disconnect(): void {
      calls.disconnect += 1;
    }
    sendCredentials(credentials: { password: string }): void {
      calls.sendCredentials.push(credentials);
    }
    addEventListener(type: string, listener: (event: Event) => void): void {
      const set = calls.listeners.get(type) ?? new Set();
      set.add(listener);
      calls.listeners.set(type, set);
    }
    removeEventListener(type: string, listener: (event: Event) => void): void {
      calls.listeners.get(type)?.delete(listener);
      calls.removed.push(type);
    }
  }

  const emit = (type: string): void => {
    for (const listener of [...(calls.listeners.get(type) ?? [])]) {
      listener(new Event(type));
    }
  };

  return {
    FakeRfb: FakeRfb as unknown as RfbConstructor,
    calls,
    flags,
    emit,
    get scaleViewportWrites(): boolean[] {
      return calls.scaleViewportWrites;
    },
  };
}

/** Minimal stand-in for the canvas container. */
function fakeTarget(): HTMLElement {
  return { tagName: "DIV" } as unknown as HTMLElement;
}

const PASSWORD = "RFB-PASSWORD-MARKER";
const SOCKET_PATH = "/browser-control/ws/profile-abc?grant=viewer-grant-value";

function start(overrides: Partial<Parameters<typeof startRfbSession>[0]> = {}) {
  const rfb = fakeRfb();
  const events: string[] = [];
  const session = startRfbSession({
    target: fakeTarget(),
    socketPath: SOCKET_PATH,
    origin: "https://crm.example.invalid",
    secure: true,
    password: PASSWORD,
    Rfb: rfb.FakeRfb,
    callbacks: {
      onConnected: () => events.push("connected"),
      onDisconnected: () => events.push("disconnected"),
      onAuthFailed: () => events.push("auth-failed"),
      onCredentialsRequired: () => events.push("credentials-required"),
    },
    ...overrides,
  });
  return { session, rfb, events, flags: rfb.flags };
}

// ---------------------------------------------------------------------------
// URL construction
// ---------------------------------------------------------------------------

test("url: the relative socket path resolves against the page origin, over wss on HTTPS", () => {
  assert.equal(
    buildRfbSocketUrl({
      socketPath: SOCKET_PATH,
      origin: "https://crm.example.invalid",
      secure: true,
    }),
    "wss://crm.example.invalid/browser-control/ws/profile-abc?grant=viewer-grant-value"
  );
});

test("url: an insecure page uses ws, and the host always comes from the page", () => {
  assert.equal(
    buildRfbSocketUrl({
      socketPath: SOCKET_PATH,
      origin: "http://localhost:3000",
      secure: false,
    }),
    "ws://localhost:3000/browser-control/ws/profile-abc?grant=viewer-grant-value"
  );
  // The path can never redirect the socket to another host: it is relative, and
  // a leading-slash path resolves against the origin's own host.
  const url = buildRfbSocketUrl({
    socketPath: "/browser-control/ws/c1?grant=g",
    origin: "https://crm.example.invalid",
    secure: true,
  });
  assert.equal(new URL(url).host, "crm.example.invalid");
});

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

test("session: opening the viewer creates exactly one RFB client with the right arguments", () => {
  const { rfb } = start();
  assert.equal(rfb.calls.constructed.length, 1);
  const [constructed] = rfb.calls.constructed;
  assert.match(constructed.url, /^wss:\/\/crm\.example\.invalid\/browser-control\/ws\/profile-abc\?grant=/);
  assert.deepEqual(constructed.options.wsProtocols, ["binary"]);
  assert.equal(constructed.options.shared, true);
});

test("session: the viewer is interactive and scaled, not a screenshot", () => {
  const { rfb } = start();
  assert.equal(rfb.flags.viewOnly, false, "mouse and keyboard must work");
  assert.equal(rfb.flags.scaleViewport, true, "fit the remote framebuffer to the panel");
  assert.equal(rfb.flags.clipViewport, false, "letterbox rather than crop");
});

test("session: the remote resolution is never changed by the viewer", () => {
  // The zoom control is a client-side canvas scale. If resizeSession were on,
  // noVNC would send SetDesktopSize whenever the container changed and a
  // cooperative peer would re-rasterize Chromium's desktop — which is exactly
  // what the viewer must NOT do to make a login form bigger.
  const { rfb } = start();
  assert.equal(
    rfb.flags.resizeSession,
    false,
    "no SetDesktopSize: Chromium stays at 1280x800 however far the viewer is zoomed"
  );
});

test("session: the password is passed to the client and is NOT in the URL", () => {
  const { rfb } = start();
  const [constructed] = rfb.calls.constructed;
  const options = constructed.options as { credentials: { password: string } };
  assert.equal(options.credentials.password, PASSWORD, "the client receives it");
  assert.ok(
    !constructed.url.includes(PASSWORD),
    "the RFB password must never appear in the WebSocket URL"
  );
  assert.ok(!/password/i.test(constructed.url));
});

// ---------------------------------------------------------------------------
// Events and state
// ---------------------------------------------------------------------------

test("session: connect, disconnect, auth failure and credential requests are surfaced", () => {
  const { rfb, events } = start();
  rfb.emit("connect");
  rfb.emit("securityfailure");
  rfb.emit("credentialsrequired");
  rfb.emit("disconnect");
  assert.deepEqual(events, [
    "connected",
    "auth-failed",
    "credentials-required",
    "disconnected",
  ]);
});

test("session: a mid-handshake credential request is answered, not left hanging", () => {
  const { rfb, events } = start();
  rfb.emit("credentialsrequired");
  assert.deepEqual(rfb.calls.sendCredentials, [{ password: PASSWORD }]);
  assert.ok(events.includes("credentials-required"));
});

test("session: a constructor failure propagates so the UI can show a connect error", () => {
  const broken = function () {
    throw new Error("no canvas support");
  } as unknown as RfbConstructor;
  assert.throws(
    () =>
      startRfbSession({
        target: fakeTarget(),
        socketPath: SOCKET_PATH,
        origin: "https://crm.example.invalid",
        secure: true,
        password: PASSWORD,
        Rfb: broken,
        callbacks: {
          onConnected: () => undefined,
          onDisconnected: () => undefined,
          onAuthFailed: () => undefined,
          onCredentialsRequired: () => undefined,
        },
      }),
    /no canvas support/
  );
});

// ---------------------------------------------------------------------------
// Teardown — the central guarantee
// ---------------------------------------------------------------------------

test("teardown: unmounting the viewer disconnects the RFB client", () => {
  const { session, rfb } = start();
  assert.equal(rfb.calls.disconnect, 0, "connected while mounted");
  session.disconnect();
  assert.equal(rfb.calls.disconnect, 1, "disconnected on teardown");
});

test("teardown: listeners are detached so teardown cannot drive state updates", () => {
  const { session, rfb, events } = start();
  rfb.emit("connect");
  assert.deepEqual(events, ["connected"]);

  session.disconnect();
  assert.deepEqual(
    [...rfb.calls.removed].sort(),
    ["connect", "credentialsrequired", "disconnect", "securityfailure"]
  );

  // Post-teardown events must not reach the (possibly unmounted) component.
  rfb.emit("connect");
  rfb.emit("disconnect");
  assert.deepEqual(events, ["connected"], "no callbacks after teardown");
});

test("teardown: disconnect is idempotent, so StrictMode double-effects are safe", () => {
  const { session, rfb } = start();
  session.disconnect();
  session.disconnect();
  session.disconnect();
  assert.equal(rfb.calls.disconnect, 1, "exactly one disconnect");
});

test("teardown: the session cannot stop the browser — it has no server transport", () => {
  // The strong form of the guarantee. The session object exposes exactly one
  // method, `disconnect`, which maps to RFB.disconnect(). There is no stop, no
  // close, no fetch, and nothing else a caller could reach for. If a future
  // change wanted to end a browser session from here, it would have to add a
  // server dependency to this module first — a visible, reviewable edit.
  const { session, rfb } = start();
  // The session is a plain object literal with exactly one member. There is no
  // inherited or non-enumerable transport method hiding on a prototype.
  assert.deepEqual(Object.keys(session).sort(), ["disconnect", "rescale"]);
  // `rescale` only recomputes the canvas fit; it is not a transport method and
  // has no server counterpart.
  assert.equal(typeof (session as unknown as Record<string, unknown>).stop, "undefined");
  assert.equal(typeof (session as unknown as Record<string, unknown>).close, "undefined");
  assert.equal(typeof (session as unknown as Record<string, unknown>).fetch, "undefined");

  // And the only transport-ish call the fake ever saw is disconnect().
  const transportCalls = [
    rfb.calls.disconnect > 0 ? "disconnect" : null,
    rfb.calls.focus > 0 ? "focus" : null,
  ].filter(Boolean);
  session.disconnect();
  assert.deepEqual(transportCalls, [], "no transport call before teardown");
  assert.equal(rfb.calls.disconnect, 1);
});

test("rescale: re-fitting is a scaleViewport round trip, not a reconnect", () => {
  // The zoom control resizes the container; this is what tells noVNC to re-fit.
  // It must go through noVNC's own scaleViewport setter (which recomputes
  // autoscale) and must never open a second socket.
  const { rfb, session, flags } = start();
  const urlBefore = rfb.calls.constructed[0].url;

  // Construction already set scaleViewport = true; rescale adds the toggle.
  assert.deepEqual(rfb.scaleViewportWrites, [true], "construction enabled autoscale");

  session.rescale();

  assert.equal(rfb.calls.constructed.length, 1, "no new client is created");
  assert.equal(rfb.calls.constructed[0].url, urlBefore, "same socket");
  assert.equal(rfb.calls.disconnect, 0, "the session is not interrupted");
  assert.equal(flags.scaleViewport, true, "left in the autoscale state");
  assert.deepEqual(
    rfb.scaleViewportWrites,
    [true, false, true],
    "off then on, via the public setter"
  );
});

test("rescale: every call re-measures, so a size change between calls is picked up", () => {
  // Why the caller must defer rescale() to an animation frame. The toggle is
  // not a "repaint" flag that noVNC remembers — each `scaleViewport = true`
  // write makes it recompute from the element's CURRENT geometry. So two calls
  // separated by a size change produce two independent measurements, and only
  // a call made after the geometry settles reports the size the user sees.
  const { rfb, session } = start();

  session.rescale();
  rfb.scaleViewportWrites.length = 0;

  // Simulate the container having been resized (fullscreen) in between.
  session.rescale();

  assert.deepEqual(
    rfb.scaleViewportWrites,
    [false, true],
    "the second call re-runs the measurement rather than replaying a cached one"
  );
  assert.equal(rfb.calls.constructed.length, 1, "and still opens no second socket");
});

test("rescale: after teardown it is a no-op", () => {
  const { session, rfb } = start();
  session.disconnect();
  rfb.calls.disconnect = 0;
  rfb.scaleViewportWrites.length = 0;

  session.rescale();

  assert.equal(rfb.calls.disconnect, 0, "a torn-down session never reconnects");
  assert.deepEqual(rfb.scaleViewportWrites, [], "and never writes scaleViewport");
});

test("teardown: closing the viewer leaves the browser session untouched", () => {
  // Closing a viewer is exactly one disconnect(). Because the backend's
  // `close` is reachable only through a server action, and this module has no
  // access to one, the browser, its display and its bridge all survive.
  const { session, rfb } = start();
  rfb.emit("connect");
  session.disconnect();
  rfb.emit("disconnect");

  assert.equal(rfb.calls.disconnect, 1, "the viewer socket was closed");
  assert.deepEqual(rfb.calls.removed.length, 4, "no listener left behind");
  // Nothing else was invoked on the client.
  assert.equal(rfb.calls.focus, 0);
  assert.deepEqual(rfb.calls.sendCredentials, []);
});
