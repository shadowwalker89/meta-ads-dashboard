/**
 * Ambient types for `@novnc/novnc` (noVNC 1.7.0).
 *
 * The package publishes plain ESM JavaScript with no declarations, and its
 * `exports` map exposes exactly one entry (`./core/rfb.js`), so a `@types/*`
 * package is neither installed nor installable-by-path. This file declares the
 * narrow surface the viewer component actually uses.
 *
 * It is deliberately NOT a full type stub of noVNC. A local declaration that
 * matches reality is worth more here than a comprehensive one that does not:
 * every member below was read out of `core/rfb.js` at the pinned version, so if
 * a future noVNC upgrade changes one of these signatures, the build breaks
 * instead of silently accepting a call that would throw at runtime.
 */
declare module "@novnc/novnc" {
  export interface RFBView {
    addEventListener(type: string, listener: (event: Event) => void): void;
  }

  export default class RFB extends EventTarget {
    constructor(
      target: HTMLElement,
      urlOrChannel: string,
      options?: {
        credentials?: { username?: string; password?: string; target?: string };
        shared?: boolean;
        repeaterID?: string;
        wsProtocols?: string[];
      }
    );

    /** Interactive when false (the default). */
    viewOnly: boolean;
    /** Restrict the viewport to the container without scaling. */
    clipViewport: boolean;
    /** Letterbox-and-scale the remote framebuffer into the container. */
    scaleViewport: boolean;
    /** Ask the peer to resize the desktop when the container changes. */
    resizeSession: boolean;
    /**
     * NOTE: noVNC 1.7's RFB has NO `scale` property. Scaling is controlled
     * solely by `scaleViewport`, whose setter re-runs the internal autoscale
     * against the target's current size. A `scale` member was previously
     * declared here and did not exist at runtime — it is removed so this stub
     * cannot mislead the next reader into writing a call that would throw.
     */

    readonly view: RFBView;

    /** End the RFB/websocket session. Viewer teardown only. */
    disconnect(): void;
    /** Move keyboard focus into the remote session. */
    focus(options?: { focus?: boolean }): void;
    blur(): void;
    /** Answer a mid-handshake credential challenge. */
    sendCredentials(credentials: { username?: string; password?: string; target?: string }): void;
    sendCtrlAltDel(): void;
  }
}
