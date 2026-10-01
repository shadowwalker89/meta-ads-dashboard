"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MaximizeIcon, MinimizeIcon, Minus, Plus } from "lucide-react";
import type { BrowserViewerTicket } from "@/lib/meta-connection-browser";
import {
  startRfbSession,
  type RfbConstructor,
  type RfbSession,
} from "@/components/admin/meta-connection-browser-session";
import { Button } from "@/components/ui/button";
import { useDashboardLang } from "@/components/layout/language-provider";

/**
 * Embedded noVNC viewer for one Meta Connection's human browser.
 *
 * WHAT THIS COMPONENT OWNS
 *
 * The VIEWER. That is all. There is a deliberate asymmetry between the two
 * lifecycles in this system and this file is on one side of it:
 *
 *   viewer lifecycle   mount -> RFB -> disconnect -> unmount
 *   browser lifecycle  prepare -> (kept alive) -> explicit stop, or process exit
 *
 * Closing this viewer, navigating away, or unmounting the component calls
 * `session.disconnect()` and nothing else. It does not import the stop action,
 * does not receive one as a prop, and cannot reach one: the RFB lifecycle lives
 * in `meta-connection-browser-session.ts`, which has no server transport of any
 * kind in its signature. Ending a browser session requires a server-side call
 * that this subtree structurally cannot make.
 *
 * The user-visible consequence is the desired one: reopening the viewer
 * re-prepares, Browser Control reuses the still-running browser (including its
 * Meta login state), and the new connection gets a fresh single-use grant.
 *
 * CREDENTIAL HANDLING
 *
 * The RFB password arrives as a prop and is handed straight to the noVNC
 * client. It is then never rendered into the DOM, never written to
 * localStorage or sessionStorage, never included in any console call, and never
 * placed in the WebSocket URL — noVNC performs the RFB challenge over the
 * already-upgraded socket. The parent clears the ticket when the viewer closes,
 * so the password does not outlive the viewer. The URL carries only the
 * short-lived, single-use, connection-scoped viewer grant: the validated
 * Phase 7 transport contract, preserved exactly as it is.
 *
 * noVNC is imported dynamically inside the effect, so its DOM/canvas code is
 * never evaluated during server rendering and the RFB class only ever exists in
 * a browser.
 */

export type BrowserViewerState = "connecting" | "connected" | "failed" | "closed";

/**
 * Viewer zoom levels, as a multiplier of the fit-to-panel size.
 *
 * These scale the CANVAS, never the remote desktop: the framebuffer stays
 * 1280x800 (see `resizeSession = false` in the session layer), so raising the
 * zoom makes a small login form physically larger and easier to hit without
 * changing what Chromium renders.
 *
 * Above 100% the panel scrolls, exactly like zooming a document — that is the
 * honest behaviour, because the content is genuinely larger than the viewport
 * and noVNC maps the pointer from the canvas rect, so scrolled regions still
 * click in the right place.
 */
const ZOOM_LEVELS = [1, 1.25, 1.5, 1.75] as const;

type ZoomLevel = (typeof ZOOM_LEVELS)[number];

/**
 * Loads the noVNC module. Injectable so the component's own behaviour — states,
 * teardown, credential handling — can be tested without a real canvas or a real
 * RFB handshake. Defaults to the real dynamic import; production always uses the
 * default.
 */
export type RfbModuleLoader = () => Promise<{ default: RfbConstructor }>;

const loadRfbModule: RfbModuleLoader = () => import("@novnc/novnc");

export interface MetaConnectionBrowserViewerProps {
  ticket: BrowserViewerTicket;
  /** Disconnect the viewer and close the UI. Never stops the browser. */
  onClose: () => void;
  /** Test seam. Defaults to the real noVNC import. */
  loadRfb?: RfbModuleLoader;
}

export function MetaConnectionBrowserViewer({
  ticket,
  onClose,
  loadRfb = loadRfbModule,
}: MetaConnectionBrowserViewerProps) {
  const { strings: t } = useDashboardLang();
  const screenRef = useRef<HTMLDivElement | null>(null);
  /**
   * Held so the zoom effect can ask noVNC to re-fit after the container has
   * already taken its new size. A ref rather than state: the session is created
   * once per ticket and must not be a reason to re-render.
   */
  const sessionRef = useRef<RfbSession | null>(null);
  /**
   * The element that goes fullscreen: the viewer's ROOT, so the header — and
   * with it the zoom, fullscreen and close controls — stays visible and usable
   * while maximised. Fullscreening only the canvas would strand the user with
   * no way to leave except Escape.
   */
  const fullscreenRef = useRef<HTMLDivElement | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [state, setState] = useState<BrowserViewerState>("connecting");
  const [reason, setReason] = useState<string | null>(null);
  const [zoom, setZoom] = useState<ZoomLevel>(1);

  /**
   * Fail closed, with a user-safe message.
   *
   * noVNC's `securityfailure` event carries a server-supplied `reason` string.
   * That text is never rendered, because it originates from the VNC server and
   * is not written for end users. The message is chosen from the state noVNC
   * reported, never echoed from what it said.
   */
  const fail = useCallback((message: string) => {
    setState("failed");
    setReason(message);
  }, []);

  const zoomIn = useCallback(() => {
    setZoom((current) => {
      const next = ZOOM_LEVELS.find((level) => level > current);
      return next ?? current;
    });
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((current) => {
      const next = [...ZOOM_LEVELS].reverse().find((level) => level < current);
      return next ?? current;
    });
  }, []);

  /**
   * Re-fit after the zoom or the fullscreen state has changed the container size.
   *
   * Runs after the DOM is committed (this is a separate effect keyed on `zoom`
   * and `fullscreen`, not a call inside the click handler), so noVNC measures
   * the box at its new size rather than the old one.
   *
   * WHY A FRAME, NOT A STRAIGHT CALL
   *
   * Entering fullscreen changes the element's size as part of a browser-owned
   * layout transition, and `fullscreenchange` is delivered before that layout
   * has necessarily settled. Calling `rescale()` synchronously therefore
   * measures the box at its PRE-fullscreen size and writes a canvas size and an
   * internal scale that no longer match the box the user is now looking at.
   *
   * noVNC defers exactly this work for the same reason — its own resize handler
   * wraps the recomputation in `requestAnimationFrame`. This effect now uses
   * the same clock instead of racing it, so the measurement and the resulting
   * canvas size and pointer mapping all come from one settled geometry. (Both
   * the visible frame and noVNC's pointer mapping derive from the canvas rect
   * and the display scale, so those two staying in step is exactly what keeps
   * the remote cursor under the real pointer.)
   *
   * The frame is cancelled on cleanup so a resize never lands on a torn-down
   * session, and on a zoom/fullscreen change that happens again first.
   */
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      sessionRef.current?.rescale();
    });

    return () => cancelAnimationFrame(frame);
  }, [zoom, fullscreen]);

  /**
   * Follow the browser's own fullscreen state rather than only our own click,
   * so Escape, F11 and the browser's own exit affordance all stay in sync.
   */
  useEffect(() => {
    const onChange = (): void => {
      setFullscreen(document.fullscreenElement !== null);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  /**
   * While fullscreen, swallow Escape so it exits fullscreen ONLY.
   *
   * This matters because the viewer lives in a Radix Sheet, which also closes
   * on Escape. Without this, one Escape press would exit fullscreen AND tear
   * the viewer down, and the operator would have to reopen and re-verify. A
   * capture-phase listener on the fullscreen element runs before the document
   * listeners Radix uses, and stopping propagation there prevents them seeing
   * the key at all.
   *
   * The fullscreen element is a plain div inside the sheet, so this only
   * affects Escape while fullscreen is genuinely active.
   */
  useEffect(() => {
    if (!fullscreen) return;
    const element = fullscreenRef.current;
    if (!element) return;
    const swallowEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    element.addEventListener("keydown", swallowEscape, true);
    return () => element.removeEventListener("keydown", swallowEscape, true);
  }, [fullscreen]);

  const toggleFullscreen = useCallback(async () => {
    const element = fullscreenRef.current;
    if (!element) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await element.requestFullscreen();
      }
    } catch {
      // Fullscreen can be refused (permissions policy, unsupported). Leaving
      // the viewer in its current, working state is the right failure: the
      // button simply does nothing this time.
    }
  }, []);

  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;

    let disposed = false;
    let session: RfbSession | null = null;

    void (async () => {
      try {
        const { default: Rfb } = await loadRfb();
        if (disposed) return;

        session = startRfbSession({
          target: screen,
          socketPath: ticket.viewerSocketPath,
          origin: window.location.origin,
          secure: window.location.protocol === "https:",
          password: ticket.vncPassword,
          Rfb,
          callbacks: {
            onConnected: () => {
              if (disposed) return;
              setState("connected");
              setReason(null);
              // The canvas needs keyboard focus for typing to reach the remote
              // browser. Best-effort: the viewer still works via mouse.
              try {
                screen.focus();
              } catch {
                // ignore
              }
            },
            onDisconnected: () => {
              if (disposed) return;
              setState("closed");
            },
            onAuthFailed: () => {
              if (disposed) return;
              fail(t.browserViewerAuthFailed);
            },
            onCredentialsRequired: () => {
              // Handled inside the session; nothing further to do here.
            },
          },
        });
        if (disposed) {
          // Unmounted while the module was loading: tear the client down
          // immediately rather than leaving an orphan socket.
          session.disconnect();
          session = null;
          return;
        }
        sessionRef.current = session;
        // The container may already have settled at its final size while
        // noVNC was loading, so fit once now that the client exists.
        session.rescale();
      } catch {
        if (!disposed) fail(t.browserViewerConnectFailed);
      }
    })();

    return () => {
      disposed = true;
      // VIEWER teardown only. Deliberately no browser/session stop here.
      sessionRef.current = null;
      session?.disconnect();
      session = null;
    };
  }, [fail, loadRfb, t, ticket]);

  return (
    <div
      ref={fullscreenRef}
      data-slot="browser-viewer-root"
      className="flex min-h-0 flex-1 flex-col gap-3 bg-background"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-medium">{ticket.connectionName}</span>
          <ViewerStatus state={state} reason={reason} reused={ticket.reused} />
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon-sm"
            onClick={() => { void toggleFullscreen(); }}
            aria-label={fullscreen ? t.browserViewerExitFullscreen : t.browserViewerFullscreen}
            aria-pressed={fullscreen}
          >
            {fullscreen ? <MinimizeIcon aria-hidden="true" /> : <MaximizeIcon aria-hidden="true" />}
          </Button>
          <ViewerZoomControls zoom={zoom} onZoomIn={zoomIn} onZoomOut={zoomOut} />
          <Button variant="outline" size="sm" onClick={onClose}>
            {t.browserViewerClose}
          </Button>
        </div>
      </div>

      {/*
        dir="ltr" is deliberate and load-bearing. The dashboard is RTL, but the
        content on screen is a remote browser whose pixel layout is LTR.
        Forcing LTR on the viewport stops a bidi container from interfering with
        the canvas and with noVNC's pointer-coordinate mapping.

        SIZING, and one subtlety that is easy to get wrong:

        The 8/5 aspect matches the 1280x800 display Xvfb creates. That aspect
        only produces a correctly proportioned box if the box's HEIGHT is left
        to be derived from its width. This is a row-direction flex container, so
        the default `align-items: stretch` would force the box's height to the
        panel's height and the width would follow from the aspect ratio instead —
        inverting which dimension is authoritative. The result is a box that is
        wider than 8:5, which noVNC then fits by HEIGHT, leaving the canvas at
        its natural size and letterboxed inside a much wider panel. `items-start`
        removes the stretch so the width drives the height as intended.

        `shrink-0` keeps the zoomed box from being squashed back to the panel
        width, and the container scrolls in both directions instead, which is the
        honest behaviour for content that is genuinely larger than the viewport.
      */}
      <div className="flex min-h-0 flex-1 flex-col items-stretch overflow-auto">
        {/*
          CURSOR VISIBILITY WHILE FULLSCREEN

          In normal mode the remote cursor is drawn by noVNC's fallback
          cursor: a separate `position: fixed` canvas appended to
          `document.body` (noVNC `core/util/cursor.js`), which stacks above
          this Radix Sheet because it carries `z-index: 65535`.

          Entering fullscreen changes that. `requestFullscreen()` promotes this
          viewer's root to the browser's TOP LAYER, which paints above every
          node in the document — including that body-level cursor canvas,
          whatever its z-index. The remote cursor therefore disappears on
          screen, while noVNC's inline `cursor: none` on the RFB canvas
          suppresses the browser's own arrow at the same time, so neither cursor
          is visible. Pointer input is unaffected throughout: mouse handling is
          bound to the RFB canvas, which IS inside the fullscreen subtree, so
          hover and clicks keep reaching the remote browser. That is exactly the
          "the page reacts but there is no cursor" symptom.

          The fix is deliberately the smallest one that keeps real Fullscreen
          behaviour. While fullscreen is active we force a visible native cursor
          on the RFB canvas, so the pointer is always visible and still tracks
          the real mouse. Trade-off, accepted knowingly: the native arrow does
          not reproduce every remote cursor shape that the noVNC-rendered one
          would in normal mode. That is preferable to relocating noVNC's
          cursor canvas or reaching into its internals.

          Two details that matter for this to actually work:

          1. PRECEDENCE. noVNC writes `cursor: none` as an INLINE style on the
             canvas. An inline declaration beats any ordinary stylesheet rule,
             however specific, so a plain `cursor-default` class would silently
             do nothing. `!important` in a stylesheet is what outranks it, hence
             `cursor-default!` — the trailing `!` is required, not stylistic.

          2. DESCENDANT, NOT CHILD. noVNC wraps the canvas in its own
             `display:flex` container and appends THAT to our target
             (`core/rfb.js`: `_screen.appendChild(_canvas)` then
             `_target.appendChild(_screen)`). The canvas is therefore a
             grandchild here, so the selector uses `_` (a descendant combinator)
             rather than `>`. The `&>canvas` utilities above this note predate
             that nesting and do not match the canvas; they are left untouched
             because correcting them is outside this change.
        */}
        <div
          dir="ltr"
          className="relative aspect-[8/5] w-full shrink-0 overflow-hidden rounded-md border bg-black"
          style={{ width: `${zoom * 100}%` }}
        >
          <div
            ref={screenRef}
            data-slot="browser-viewer-screen"
            tabIndex={state === "connected" ? 0 : -1}
            aria-label={t.browserViewerCanvasLabel}
            className={[
              "absolute inset-0 [&>canvas]:mx-auto [&>canvas]:block [&>canvas]:max-h-full [&>canvas]:max-w-full",
              // CURSOR VISIBILITY IN FULLSCREEN — see the long note below.
              // Applied conditionally rather than via a data attribute so the
              // override exists only while fullscreen is genuinely active.
              fullscreen ? "[&_canvas]:cursor-default!" : "",
            ].join(" ")}
          />
          {state !== "connected" && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
              <p
                role="status"
                className={
                  state === "failed"
                    ? "max-w-sm rounded-md bg-background/90 px-3 py-2 text-sm text-destructive"
                    : "max-w-sm rounded-md bg-background/90 px-3 py-2 text-sm text-muted-foreground"
                }
              >
                {state === "connecting" && t.browserViewerConnecting}
                {state === "closed" && t.browserViewerClosed}
                {state === "failed" && (reason ?? t.browserViewerConnectFailed)}
              </p>
            </div>
          )}
        </div>
      </div>

      {state === "connected" && (
        <p className="text-xs text-muted-foreground">{t.browserViewerFocusHint}</p>
      )}
    </div>
  );
}

/**
 * [ − ] [ 125% ] [ + ]
 *
 * Zoom applies to the canvas only. Both buttons disable at the ends of the
 * range rather than silently doing nothing, so the current level is always
 * legible and it is obvious which way to go.
 */
function ViewerZoomControls({
  zoom,
  onZoomIn,
  onZoomOut,
}: {
  zoom: ZoomLevel;
  onZoomIn: () => void;
  onZoomOut: () => void;
}) {
  const { strings: t } = useDashboardLang();
  const atMinimum = zoom === ZOOM_LEVELS[0];
  const atMaximum = zoom === ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="outline"
        size="icon-sm"
        onClick={onZoomOut}
        disabled={atMinimum}
        aria-label={t.browserViewerZoomOut}
      >
        <Minus aria-hidden="true" />
      </Button>
      <span
        aria-live="polite"
        className="w-12 text-center text-xs tabular-nums text-muted-foreground"
      >
        {`${Math.round(zoom * 100)}%`}
      </span>
      <Button
        variant="outline"
        size="icon-sm"
        onClick={onZoomIn}
        disabled={atMaximum}
        aria-label={t.browserViewerZoomIn}
      >
        <Plus aria-hidden="true" />
      </Button>
    </div>
  );
}

function ViewerStatus({
  state,
  reason,
  reused,
}: {
  state: BrowserViewerState;
  reason: string | null;
  reused: boolean;
}) {
  const { strings: t } = useDashboardLang();
  if (state === "failed") {
    return (
      <span className="text-xs text-destructive">
        {reason ?? t.browserViewerConnectFailed}
      </span>
    );
  }
  if (state === "closed") {
    return <span className="text-xs text-muted-foreground">{t.browserViewerClosed}</span>;
  }
  return (
    <span className="text-xs text-muted-foreground">
      {reused ? t.browserViewerReused : t.browserViewerPrepared}
    </span>
  );
}
