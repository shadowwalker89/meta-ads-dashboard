/**
 * Minimal jsdom + React 19 harness for the Dashboard's interaction tests.
 *
 * The repository's existing tests all render with `renderToStaticMarkup`, which
 * cannot run effects or fire events. The browser viewer is the first feature
 * whose behaviour lives in a `useEffect` (create an RFB client, tear it down on
 * unmount), so verifying it properly needs a real DOM.
 *
 * This file provides just enough of one — globals, a root, and an `act` wrapper
 * — and nothing more. It is deliberately not a test framework; it adds no
 * assertions and no matchers, so tests read as plain `node:test` like the rest
 * of the suite.
 *
 * `IS_REACT_ACT_ENVIRONMENT` is required by React 19 before `act` will run, and
 * without it React logs a warning and behaves differently under StrictMode.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as React from "react";

const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLCanvasElement",
  "Element",
  "Node",
  "Event",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "KeyboardEvent",
  "MouseEvent",
] as const;

interface Harness {
  dom: JSDOM;
  root: Root;
  container: HTMLElement;
  cleanup(): Promise<void>;
}

let installed = false;

/**
 * Install DOM globals once per process.
 *
 * Idempotent because many test files share one Node process, and re-installing
 * globals between tests would leak document state between them.
 */
function installGlobals(): JSDOM {
  if (installed) return (globalThis as any).__dashboardTestDom;

  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://crm.example.invalid/admin/meta-connections",
    pretendToBeVisual: true,
  });

  (globalThis as any).__dashboardTestDom = dom;
  for (const key of GLOBAL_KEYS) {
    const value = (dom.window as any)[key];
    if (value === undefined) continue;
    // Some of these (`navigator` on Node 22) are getter-only accessors on
    // globalThis, so a plain assignment throws. defineProperty replaces the
    // accessor instead.
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  // Radix primitives and the design-system components read these off the
  // global object rather than off `window`.
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout engine, so ResizeObserver does not exist. noVNC uses it
  // for viewport scaling; a no-op keeps the viewer constructible. Real scaling
  // is validated in the browser, not here.
  if (!(globalThis as any).ResizeObserver) {
    (globalThis as any).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  if (!(dom.window as any).ResizeObserver) {
    (dom.window as any).ResizeObserver = (globalThis as any).ResizeObserver;
  }
  installed = true;
  return dom;
}

/** Mount `element` into a fresh container and return an unmount helper. */
export async function mount(element: React.ReactElement): Promise<Harness> {
  const dom = installGlobals();
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);

  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });

  return {
    dom,
    root,
    container,
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** Run a state update or event handler inside `act`. */
export async function flush(fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn();
  });
}

/** Let queued microtasks and timers settle inside `act`. */
export async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export { act };
