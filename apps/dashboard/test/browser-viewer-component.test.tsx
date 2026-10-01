import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import type { BrowserViewerTicket } from "@/lib/meta-connection-browser";
import type { RfbConstructor, RfbHandle } from "@/components/admin/meta-connection-browser-session";
import { MetaConnectionBrowserViewer } from "@/components/admin/meta-connection-browser-viewer";
import { mount, flush, settle } from "./dom-harness";

/**
 * Viewer component interaction tests.
 *
 * The real component is mounted in a jsdom document and driven the way a user
 * would: mount, connect, close, unmount. The noVNC module is supplied through
 * the component's `loadRfb` seam, so no canvas, no WebSocket and no RFB
 * handshake is needed — what is asserted here is the component's own behaviour,
 * which is exactly the layer the Collector's real transport tests cannot cover.
 */

interface StubRfb {
  viewOnly: boolean;
  clipViewport: boolean;
  scaleViewport: boolean;
  resizeSession: boolean;
  disconnected: number;
  focused: number;
  scaleViewportWrites: boolean[];
  emit(type: string): void;
}

function createStub() {
  const created: StubRfb[] = [];
  const constructedUrls: string[] = [];
  const constructedOptions: Record<string, unknown>[] = [];
  const state = { constructorCalls: 0 };
  let failNextConstruct = false;

  class FakeRfb implements RfbHandle {
    viewOnly = true;
    clipViewport = true;
    resizeSession = false;
    disconnected = 0;
    focused = 0;
    /** Every write to scaleViewport, so rescale() is observable. */
    scaleViewportWrites: boolean[] = [];
    private _scaleViewport = false;
    private readonly listeners = new Map<string, Set<(event: Event) => void>>();

    get scaleViewport(): boolean {
      return this._scaleViewport;
    }
    set scaleViewport(value: boolean) {
      this._scaleViewport = value;
      this.scaleViewportWrites.push(value);
    }

    constructor(target: HTMLElement, url: string, options: Record<string, unknown>) {
      if (failNextConstruct) throw new Error("canvas unavailable");
      state.constructorCalls += 1;
      void target;
      constructedUrls.push(url);
      constructedOptions.push(options);
      created.push(this as unknown as StubRfb);
    }
    focus(): void {
      this.focused += 1;
    }
    disconnect(): void {
      this.disconnected += 1;
    }
    sendCredentials(): void {}
    addEventListener(type: string, listener: (event: Event) => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, listener: (event: Event) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    emit(type: string): void {
      for (const listener of [...(this.listeners.get(type) ?? [])]) {
        listener(new Event(type));
      }
    }
  }

  return {
    created,
    constructedUrls,
    constructedOptions,
    get constructorCalls() {
      return state.constructorCalls;
    },
    get scaleViewportWrites(): boolean[] {
      return created[created.length - 1]?.scaleViewportWrites ?? [];
    },
    latest: (): StubRfb => created[created.length - 1],
    failNext(): void {
      failNextConstruct = true;
    },
    loadRfb: async () => ({ default: FakeRfb as unknown as RfbConstructor }),
  };
}

const PASSWORD = "EPHEMERAL-PASSWORD-MARKER";
const TICKET: BrowserViewerTicket = {
  metaConnectionId: "conn-1",
  connectionName: "Primary account",
  viewerSocketPath: "/browser-control/ws/profile-abc?grant=viewer-grant",
  vncPassword: PASSWORD,
  reused: false,
  viewerExpiresAt: new Date(Date.now() + 60_000).toISOString(),
};

/**
 * Let queued animation frames run.
 *
 * The viewer re-fits inside `requestAnimationFrame`, and jsdom (with
 * `pretendToBeVisual`) delivers frames on a ~16ms timer. `settle()` waits 0ms,
 * so it is not long enough to flush one — these tests must wait out a real
 * frame. The extra margin makes the assertion independent of that cadence.
 */
async function settleFrames(): Promise<void> {
  await settle(50);
}

function render(overrides: Partial<Parameters<typeof MetaConnectionBrowserViewer>[0]> = {}) {
  const stub = createStub();
  const onClose = overrides.onClose ?? (() => undefined);
  return {
    stub,
    onClose,
    element: createElement(MetaConnectionBrowserViewer, {
      ticket: TICKET,
      onClose,
      loadRfb: stub.loadRfb,
      ...overrides,
    }),
  };
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

test("viewer: shows a connecting state and the connection name on mount", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    const text = harness.container.textContent ?? "";
    assert.match(text, /Primary account/, "the connection name is shown");
    assert.match(text, /در حال اتصال/, "a connecting state is shown before connect");
    assert.ok(
      harness.container.querySelector('[role="status"]'),
      "the state is announced via role=status"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: shows a connected state and focuses the canvas once connected", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    assert.equal(stub.created.length, 1, "opening the viewer creates one RFB client");
    assert.equal(stub.latest().viewOnly, false, "the viewer is interactive");

    await flush(() => stub.latest().emit("connect"));
    const text = harness.container.textContent ?? "";
    assert.ok(!/در حال اتصال/.test(text), "the connecting state is replaced");
    assert.ok(harness.container.querySelector('[role="status"]') === null, "overlay cleared");

    // The canvas must be focusable for typing to reach the remote browser.
    const focusable = harness.container.querySelector("[tabindex='0']");
    assert.ok(focusable, "the viewport becomes keyboard-focusable when connected");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: shows a closed state when the RFB session ends", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    await flush(() => stub.latest().emit("disconnect"));
    const text = harness.container.textContent ?? "";
    assert.match(text, /نمایشگر بسته شد/, "a viewer-closed state is shown");
    assert.match(text, /مرورگر همچنان فعال است/, "and it says the browser is still running");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: shows a safe, generic message on RFB auth failure", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    await flush(() => stub.latest().emit("securityfailure"));
    const text = harness.container.textContent ?? "";
    assert.match(text, /احراز هویت نمایشگر مرورگر ناموفق بود/, "a user-safe auth message");
    // The failure reason must not leak raw server text into the UI.
    assert.ok(!/security|handshake|reason:/i.test(text), text);
  } finally {
    await harness.cleanup();
  }
});

test("viewer: shows a connect-failed state when the client cannot be created", async () => {
  const stub = createStub();
  stub.failNext();
  const harness = await mount(
    createElement(MetaConnectionBrowserViewer, {
      ticket: TICKET,
      onClose: () => undefined,
      loadRfb: stub.loadRfb,
    })
  );
  try {
    await settle();
    const text = harness.container.textContent ?? "";
    assert.match(text, /اتصال به مرورگر برقرار نشد/, "a user-safe connect failure");
    assert.ok(!/canvas unavailable/.test(text), "internal error text is not surfaced");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

test("viewer: connects over wss to the server-supplied relative path", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    assert.equal(stub.constructedUrls.length, 1);
    const url = stub.constructedUrls[0];
    assert.ok(url.startsWith("wss://"), `expected wss, got ${url}`);
    assert.ok(
      url.includes("/browser-control/ws/profile-abc?grant=viewer-grant"),
      `unexpected path: ${url}`
    );
    assert.ok(!url.includes("127.0.0.1"), "the internal Browser Control host is not used");
    assert.ok(!url.includes("7443"), "the internal Browser Control port is not used");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: the password goes to the RFB client, never into the URL", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    const options = stub.constructedOptions[0] as { credentials: { password: string } };
    assert.equal(options.credentials.password, PASSWORD, "the client receives it");
    assert.ok(
      !stub.constructedUrls[0].includes(PASSWORD),
      "the RFB password must never appear in the WebSocket URL"
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Close semantics
// ---------------------------------------------------------------------------

test("viewer: the close control closes the UI and does not stop the browser", async () => {
  const closes: string[] = [];
  const { element, stub, onClose } = render({ onClose: () => closes.push("close") });
  const harness = await mount(element);
  try {
    await settle();
    const closeButton = [...harness.container.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("بستن نمایشگر")
    );
    assert.ok(closeButton, "a close-viewer control is rendered");
    await flush(() => closeButton?.click());

    assert.deepEqual(closes, ["close"], "closing the viewer calls back to the UI");
    // The browser session is a server-side thing this component cannot touch.
    assert.equal(stub.created.length, 1, "no new client was created");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: unmounting disconnects the RFB client", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  await settle();
  const client = stub.latest();
  assert.equal(client.disconnected, 0, "still connected while mounted");

  await harness.cleanup();
  assert.equal(client.disconnected, 1, "disconnected exactly once on unmount");
});

test("viewer: unmounting never calls a browser-stop operation", async () => {
  // The structural guarantee, asserted against the source. The viewer subtree
  // imports no stop/close operation at all, so "the browser was killed by an
  // unmount" is not a bug that can be introduced here — it would require adding
  // a server import to a module that deliberately has none.
  const sources = [
    "../components/admin/meta-connection-browser-viewer.tsx",
    "../components/admin/meta-connection-browser-session.ts",
  ].map((relative) =>
    readFileSync(new URL(relative, import.meta.url), "utf8")
  );
  for (const source of sources) {
    assert.ok(
      !/stopMetaConnectionBrowser|closeMetaConnectionBrowser|runCloseMetaConnectionBrowser/.test(
        source
      ),
      "the viewer must not import any browser-stop operation"
    );
    assert.ok(!/\bfetch\s*\(/.test(source), "the viewer must not make server calls itself");
  }

  // And behaviourally: unmounting disconnects the viewer and nothing else.
  const { element, stub } = render();
  const harness = await mount(element);
  await settle();
  const client = stub.latest();
  await harness.cleanup();
  assert.equal(client.disconnected, 1);
  assert.equal(client.focused, 0, "no other client method was invoked by teardown");
});

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

test("viewer: the password is never rendered into the DOM", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    assert.ok(
      !(harness.container.innerHTML ?? "").includes(PASSWORD),
      "the ephemeral RFB password must not appear in the DOM"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: neither the password nor the grant is persisted to web storage", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
      if (!storage) continue;
      const dump = JSON.stringify(
        Object.entries(storage as unknown as Record<string, string>)
      );
      assert.ok(!dump.includes(PASSWORD), "the password must not be persisted");
      assert.ok(!dump.includes("viewer-grant"), "the grant must not be persisted either");
    }
  } finally {
    await harness.cleanup();
  }
});

test("viewer: the canvas viewport forces LTR inside the RTL dashboard", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    assert.ok(
      harness.container.querySelector("[dir='ltr']"),
      "the viewport is explicitly LTR so pointer coordinates map correctly"
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Zoom
// ---------------------------------------------------------------------------

test("viewer: the zoom control starts at 100% and steps through the levels", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]');
    const zoomOut = harness.container.querySelector('[aria-label*="کوچک‌نمایی"], [aria-label*="Zoom out"]');
    assert.ok(zoomIn, "a zoom-in control is rendered");
    assert.ok(zoomOut, "a zoom-out control is rendered");

    const readZoom = (): string =>
      harness.container.querySelector("[aria-live='polite']")?.textContent ?? "";

    assert.equal(readZoom(), "100%", "default is fit-to-panel");

    await flush(() => (zoomIn as HTMLElement).click());
    assert.equal(readZoom(), "125%");
    await flush(() => (zoomIn as HTMLElement).click());
    assert.equal(readZoom(), "150%");
    await flush(() => (zoomIn as HTMLElement).click());
    assert.equal(readZoom(), "175%");

    await flush(() => (zoomOut as HTMLElement).click());
    assert.equal(readZoom(), "150%");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: zoom is clamped at both ends and the buttons disable", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]') as HTMLButtonElement;
    const zoomOut = harness.container.querySelector('[aria-label*="کوچک‌نمایی"], [aria-label*="Zoom out"]') as HTMLButtonElement;
    const readZoom = (): string => harness.container.querySelector("[aria-live='polite']")?.textContent ?? "";

    assert.equal(zoomOut.disabled, true, "cannot go below 100%");
    assert.equal(zoomIn.disabled, false);

    for (let level = 0; level < 10; level += 1) await flush(() => zoomIn.click());
    assert.equal(readZoom(), "175%", "clamped at the top level");
    assert.equal(zoomIn.disabled, true, "and says so");

    for (let level = 0; level < 10; level += 1) await flush(() => zoomOut.click());
    assert.equal(readZoom(), "100%", "clamped at the bottom level");
    assert.equal(zoomOut.disabled, true);
  } finally {
    await harness.cleanup();
  }
});

test("viewer: zoom grows the viewport box that noVNC fits the framebuffer into", async () => {
  // jsdom runs no layout, so rectangles are always 0 here. What this asserts is
  // the thing that actually drives noVNC: the SIZE OF THE TARGET ELEMENT, which
  // the library's ResizeObserver watches and then re-autoscales against. The
  // real geometry is verified in the browser during the end-to-end run.
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const box = (): HTMLElement => harness.container.querySelector("[dir='ltr']") as HTMLElement;
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]') as HTMLElement;
    const readZoom = (): string => harness.container.querySelector("[aria-live='polite']")?.textContent ?? "";

    assert.equal(box().style.width, "100%");
    for (const [level, percent] of [["125%", "125%"], ["150%", "150%"], ["175%", "175%"]] as const) {
      await flush(() => zoomIn.click());
      assert.equal(readZoom(), level);
      assert.equal(box().style.width, percent, `viewport box is ${percent} wide at ${level}`);
    }

    // Zooming back down returns to exactly 100%, so there is no drift.
    const zoomOut = harness.container.querySelector('[aria-label*="کوچک‌نمایی"], [aria-label*="Zoom out"]') as HTMLElement;
    for (let step = 0; step < 3; step += 1) await flush(() => zoomOut.click());
    assert.equal(box().style.width, "100%");

    // The 8/5 box is a class, not an inline style, so it holds at every level.
    assert.ok(box().className.includes("aspect-[8/5]"), box().className);
    // No CSS transform anywhere: that is what would break pointer mapping.
    assert.equal(box().style.transform, "");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: zooming does not create or reconnect the RFB client", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    const client = stub.latest();
    const urlBefore = stub.constructedUrls[0];

    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]') as HTMLElement;
    await flush(() => zoomIn.click());
    await flush(() => zoomIn.click());

    assert.equal(stub.constructorCalls, 1, "zoom is a repaint, not a reconnect");
    assert.equal(stub.constructedUrls[0], urlBefore, "same socket, same viewer grant");
    assert.equal(client.disconnected, 0, "the session is never interrupted by zooming");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: the viewport still forces LTR at every zoom level", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]') as HTMLElement;
    for (let level = 0; level < 3; level += 1) {
      assert.ok(
        harness.container.querySelector("[dir='ltr']"),
        "the remote viewport stays LTR so pointer mapping is unaffected"
      );
      await flush(() => zoomIn.click());
    }
  } finally {
    await harness.cleanup();
  }
});

test("viewer: zoom controls never expose the password", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]') as HTMLElement;
    await flush(() => zoomIn.click());
    assert.ok(!(harness.container.innerHTML ?? "").includes(PASSWORD));
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fullscreen
// ---------------------------------------------------------------------------

/** Installs a minimal, controllable Fullscreen API on the jsdom document. */
function installFullscreenApi() {
  const state = { element: null as Element | null, requested: 0, exited: 0, reject: false };
  const api = {
    get fullscreenElement() {
      return state.element;
    },
    requestFullscreen: async function (this: Element) {
      state.requested += 1;
      if (state.reject) throw new Error("fullscreen refused by permissions policy");
      state.element = this;
      document.dispatchEvent(new Event("fullscreenchange"));
    },
    exitFullscreen: async function () {
      state.exited += 1;
      state.element = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    },
  };
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => state.element,
  });
  Object.defineProperty(document, "exitFullscreen", {
    configurable: true,
    value: api.exitFullscreen,
  });
  Element.prototype.requestFullscreen = api.requestFullscreen;
  return state;
}

function fullscreenButton(harness: { container: HTMLElement }): HTMLElement {
  const button = harness.container.querySelector(
    '[aria-label*="تمام‌صفحه"], [aria-label*="ullscreen"]'
  ) as HTMLElement | null;
  assert.ok(button, "a fullscreen control is rendered");
  return button;
}

test("viewer: fullscreen enters, is reflected on the control, and exits again", async () => {
  const fs = installFullscreenApi();
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    const button = fullscreenButton(harness);
    assert.equal(button.getAttribute("aria-pressed"), "false", "starts not-fullscreen");

    await flush(() => button.click());
    await settle();
    assert.equal(fs.requested, 1, "requestFullscreen was called");
    assert.ok(fs.element, "we are fullscreen");
    assert.equal(
      fullscreenButton(harness).getAttribute("aria-pressed"),
      "true",
      "the control reflects the state"
    );

    await flush(() => fullscreenButton(harness).click());
    await settle();
    assert.equal(fs.exited, 1, "exitFullscreen was called");
    assert.equal(fs.element, null);
    assert.equal(fullscreenButton(harness).getAttribute("aria-pressed"), "false");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: fullscreen state is followed, not just self-reported", async () => {
  const fs = installFullscreenApi();
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    // Simulate the user leaving fullscreen with the browser's own affordance.
    await flush(() => {
      fs.element = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    assert.equal(
      fullscreenButton(harness).getAttribute("aria-pressed"),
      "false",
      "an external exit is picked up"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: fullscreen re-fits the canvas via the existing rescale mechanism", async () => {
  const fs = installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settleFrames();
    const before = stub.scaleViewportWrites.length;
    await flush(() => fullscreenButton(harness).click());
    await settleFrames();
    assert.ok(
      stub.scaleViewportWrites.length > before,
      "rescale() ran on entering fullscreen"
    );
    assert.equal(stub.constructorCalls, 1, "fullscreen never reconnects the RFB client");
    assert.equal(stub.latest().disconnected, 0, "the viewer session is uninterrupted");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fullscreen re-fit timing
//
// The re-fit is deliberately deferred to an animation frame, so that the
// measurement noVNC takes happens against settled fullscreen geometry instead
// of racing it. These tests pin that ordering, because a synchronous call
// passes every behavioural test in this file while still measuring the box at
// its pre-fullscreen size — which is exactly the bug that leaves the remote
// cursor out of step with the real pointer.
// ---------------------------------------------------------------------------

test("viewer: entering fullscreen re-fits on the next animation frame, not synchronously", async () => {
  installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settleFrames();
    const before = stub.scaleViewportWrites.length;

    // Act, then settle React WITHOUT letting any animation frame run. If the
    // re-fit were synchronous it would already have happened here.
    await flush(() => fullscreenButton(harness).click());
    assert.equal(
      stub.scaleViewportWrites.length,
      before,
      "no re-fit happens before the frame runs — the measurement is deferred"
    );

    await settleFrames();
    assert.ok(
      stub.scaleViewportWrites.length > before,
      "the deferred frame does run and re-fit"
    );
    assert.equal(stub.constructorCalls, 1, "still no RFB reconnect");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: leaving fullscreen also re-fits", async () => {
  const fs = installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await flush(() => fullscreenButton(harness).click());
    await settleFrames();
    const beforeExit = stub.scaleViewportWrites.length;

    await flush(() => fullscreenButton(harness).click());
    await settleFrames();

    assert.equal(fs.exited, 1, "exitFullscreen was called");
    assert.ok(
      stub.scaleViewportWrites.length > beforeExit,
      "exiting fullscreen re-fits too, not only entering"
    );
    assert.equal(stub.constructorCalls, 1, "still no RFB reconnect");
  } finally {
    await harness.cleanup();
  }
});

test("viewer: a pending re-fit frame is cancelled when the viewer unmounts", async () => {
  installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  await flush(() => fullscreenButton(harness).click());

  // Unmount while the frame is still pending, then let it come due. A frame
  // that ran here would touch a session that is on its way out.
  const before = stub.scaleViewportWrites.length;
  await harness.cleanup();
  await settleFrames();

  assert.equal(stub.scaleViewportWrites.length, before, "the cancelled frame never ran");
  assert.equal(stub.latest().disconnected, 1, "teardown still disconnected the client exactly once");
});

test("viewer: zoom re-fits through the same deferred path", async () => {
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settleFrames();
    const before = stub.scaleViewportWrites.length;

    const zoomIn = harness.container.querySelector(
      '[aria-label*="بزرگ‌نمایی"], [aria-label*="Zoom in"]'
    ) as HTMLElement;
    assert.ok(zoomIn, "a zoom control is rendered");
    await flush(() => zoomIn.click());
    await settleFrames();

    assert.ok(stub.scaleViewportWrites.length > before, "zooming still re-fits");
    assert.equal(stub.constructorCalls, 1, "zoom never reconnects the RFB client");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Cursor visibility in fullscreen
//
// The remote cursor is a noVNC-owned canvas appended to `document.body`, so
// the Fullscreen top layer paints over it. The viewer therefore forces a native
// cursor on the RFB canvas ONLY while fullscreen is active.
//
// These assert the mechanism the component actually uses — the override is a
// `cursor-default!` descendant utility on the screen element — and nothing
// about unrelated styling. jsdom cannot render a cursor, so the strongest
// meaningful assertion available here is that the override is present exactly
// when fullscreen is, and that the Tailwind selector can outrank noVNC's inline
// `cursor: none` (which is why the trailing `!` is load-bearing).
// ---------------------------------------------------------------------------

/** The rule that must beat noVNC's inline `cursor: none` on the RFB canvas. */
const FULLSCREEN_CURSOR_OVERRIDE = "[&_canvas]:cursor-default!";

function screenEl(harness: { container: HTMLElement }): HTMLElement {
  const screen = harness.container.querySelector<HTMLElement>(
    '[data-slot="browser-viewer-screen"]'
  );
  assert.ok(screen, "the RFB mount element is present");
  return screen;
}

test("viewer: the fullscreen cursor override is applied only while fullscreen", async () => {
  installFullscreenApi();
  const { element } = render();
  const harness = await mount(element);
  try {
    await settleFrames();

    assert.ok(
      !screenEl(harness).className.includes(FULLSCREEN_CURSOR_OVERRIDE),
      "normal mode leaves noVNC's own cursor behaviour alone"
    );

    await flush(() => fullscreenButton(harness).click());
    await settleFrames();

    assert.ok(
      screenEl(harness).className.includes(FULLSCREEN_CURSOR_OVERRIDE),
      "fullscreen forces a visible native cursor on the RFB canvas"
    );
    assert.ok(
      screenEl(harness).className.includes("!"),
      "the override must be !important — noVNC sets `cursor: none` inline, which beats any ordinary rule"
    );
    // Descendant combinator, not child: noVNC wraps the canvas in its own
    // container, so `&>canvas` would never match it.
    assert.ok(
      screenEl(harness).className.includes("[&_canvas]"),
      "the selector is a descendant combinator because the canvas is a grandchild"
    );

    await flush(() => fullscreenButton(harness).click());
    await settleFrames();

    assert.ok(
      !screenEl(harness).className.includes(FULLSCREEN_CURSOR_OVERRIDE),
      "leaving fullscreen removes the override again"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: the cursor override does not disturb anything else about fullscreen", async () => {
  installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settleFrames();
    const screenBefore = screenEl(harness).className;

    await flush(() => fullscreenButton(harness).click());
    await settleFrames();

    // Only the cursor utility is added — the rest of the element is untouched,
    // so nothing about sizing, zoom or scaling can have changed.
    const added = screenEl(harness)
      .className.split(" ")
      .filter((c) => c.length > 0 && !screenBefore.split(" ").includes(c));
    assert.deepEqual(added, [FULLSCREEN_CURSOR_OVERRIDE], "exactly one class is added, and it is the cursor override");

    // The committed deferred rescale still runs, and still without reconnecting.
    assert.ok(stub.scaleViewportWrites.length > 0, "the rAF rescale still happens");
    assert.equal(stub.constructorCalls, 1, "no RFB reconnect");
    assert.equal(stub.latest().disconnected, 0, "the session is uninterrupted");
    assert.equal(
      fullscreenButton(harness).getAttribute("aria-pressed"),
      "true",
      "fullscreen ARIA state is unchanged"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: a refused fullscreen request leaves the viewer working", async () => {
  const fs = installFullscreenApi();
  fs.reject = true;
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    await flush(() => fullscreenButton(harness).click());
    await settle();
    assert.equal(fs.element, null, "not fullscreen");
    assert.equal(stub.constructorCalls, 1, "the viewer is unaffected");
    assert.equal(stub.latest().disconnected, 0);
  } finally {
    await harness.cleanup();
  }
});

test("viewer: the fullscreen element contains the controls, so the user is never stranded", async () => {
  installFullscreenApi();
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    // The header (with zoom, fullscreen and close) must live INSIDE whatever
    // goes fullscreen, or the only way out would be Escape.
    const button = fullscreenButton(harness);
    const fullscreenHost = harness.container.querySelector(
      '[data-slot="browser-viewer-root"]'
    );
    assert.ok(fullscreenHost, "the viewer has an explicit fullscreen root");
    assert.ok(
      fullscreenHost.contains(button),
      "the fullscreen control lives inside the fullscreen root"
    );
    // Selected by hook, not by aria-label substring: the zoom controls' own
    // labels also contain that word, so a substring match would pick a button
    // instead of the viewport.
    const screen = fullscreenHost.querySelector('[data-slot="browser-viewer-screen"]');
    assert.ok(screen, "the viewport is inside the same fullscreen element");
    assert.ok(
      fullscreenHost.contains(screen),
      "viewport and controls share one fullscreen element"
    );
  } finally {
    await harness.cleanup();
  }
});

test("viewer: Escape is swallowed while fullscreen so it cannot tear the session down", async () => {
  const fs = installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  try {
    await settle();
    const host = harness.container.querySelector(
      '[data-slot="browser-viewer-root"]'
    ) as HTMLElement;
    assert.ok(host, "the viewer has a fullscreen root");

    // Stands in for the Radix sheet's own document-level Escape handler, which
    // is what would otherwise tear the viewer down on a single key press.
    const observed: string[] = [];
    const sheetEscape = (event: Event): void => {
      observed.push("sheet-closed");
      event.preventDefault();
    };
    const pressEscape = (): void => {
      host.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    };

    document.addEventListener("keydown", sheetEscape);
    try {
      // Baseline: outside fullscreen the sheet DOES see Escape.
      pressEscape();
      assert.deepEqual(
        observed,
        ["sheet-closed"],
        "sanity: without fullscreen the sheet closes normally"
      );

      await flush(() => fullscreenButton(harness).click());
      await settle();
      assert.ok(fs.element, "entering fullscreen worked");

      observed.length = 0;
      pressEscape();
      assert.deepEqual(observed, [], "the sheet must not see Escape while fullscreen");
      assert.equal(stub.latest().disconnected, 0, "and the RFB client is untouched");

      await flush(() => fullscreenButton(harness).click());
      await settle();
      assert.equal(fs.element, null, "leaving fullscreen worked");

      observed.length = 0;
      pressEscape();
      assert.deepEqual(
        observed,
        ["sheet-closed"],
        "normal sheet behaviour is restored once fullscreen ends"
      );
      assert.equal(stub.latest().disconnected, 0, "still no teardown in this test");
    } finally {
      document.removeEventListener("keydown", sheetEscape);
    }
  } finally {
    await harness.cleanup();
  }
});

test("viewer: unmounting while fullscreen still disconnects RFB only", async () => {
  const fs = installFullscreenApi();
  const { element, stub } = render();
  const harness = await mount(element);
  await settle();
  await flush(() => fullscreenButton(harness).click());
  await settle();
  assert.ok(fs.element, "in fullscreen");
  await harness.cleanup();
  assert.equal(stub.latest().disconnected, 1, "viewer teardown still just disconnects");
});

// ---------------------------------------------------------------------------
// Default size
// ---------------------------------------------------------------------------

test("viewer: the default is compact again, with zoom and fullscreen both available", async () => {
  const { element } = render();
  const harness = await mount(element);
  try {
    await settle();
    // No fullscreen and no full-width class on the viewport by default: the box
    // is simply `w-full` inside whatever the sheet gives it.
    const box = harness.container.querySelector("[dir='ltr']") as HTMLElement;
    assert.equal(box.style.width, "100%", "default is 100% of the panel, i.e. compact");
    assert.ok(!box.style.width.includes("vw"), "not viewport-wide by default");

    // Both escape hatches exist and work.
    const zoomIn = harness.container.querySelector('[aria-label*="بزرگ‌نمایی"]') as HTMLElement;
    await flush(() => zoomIn.click());
    assert.equal(
      (harness.container.querySelector("[aria-live='polite']") as HTMLElement).textContent,
      "125%",
      "zoom still available"
    );
    assert.ok(fullscreenButton(harness), "fullscreen available");
  } finally {
    await harness.cleanup();
  }
});
