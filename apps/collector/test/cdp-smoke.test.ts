/**
 * OPT-IN real-Chromium CDP smoke test. Not part of the normal unit suite.
 *
 * Run with:
 *
 *     COLLECTOR_CDP_SMOKE=1 pnpm --filter @repo/collector exec tsx test/cdp-smoke.test.ts
 *
 * WHAT IT PROVES, AND WHY IT CANNOT BE FAKED
 *
 * Everything else in this repository stubs Chromium, so the central claim of the
 * CDP bridge — "a collector process can attach to a browser Browser Control
 * already owns, drive one page, and let go of it without ending the human's
 * session" — rests on assertions about a fake. This test runs the real thing:
 * a real Chromium, a real persistent profile, a real loopback DevTools port, and
 * the real `connectOverCDP`.
 *
 * THE QUESTION IT SETTLES
 *
 * Playwright 1.62's `Browser` interface has NO `disconnect()` — `disconnect`
 * exists only as the name of an event. The only teardown on a `Browser` obtained
 * from `connectOverCDP` is `close()`. Whether that kills the underlying Chromium
 * or merely detaches the client decides whether the bridge can be built at all:
 * if it kills the browser, every scheduled collection would sign the operator out
 * of Meta across every open tab, and the whole approach is unusable.
 *
 * So the test measures it rather than assuming it. `KILLS_UNDERLYING_BROWSER`
 * below records the answer and the assertions then encode whichever behaviour is
 * real. If a future Playwright version changes it, this test fails loudly instead
 * of the bridge silently destroying sessions.
 *
 * SAFETY
 *
 *   - A throwaway profile in a fresh temp directory. Never `.collector-session`,
 *     never a real connection's profile, never the live browser.
 *   - `about:blank` and `data:` URLs only. No network, no Meta, no DNS.
 *   - Its own port, chosen by the OS from the ephemeral range, verified loopback.
 *   - The browser it launches is the test's own and the test closes it at the end.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const ENABLED = process.env.COLLECTOR_CDP_SMOKE === "1";

/**
 * Whether `browser.close()` on a CDP-attached browser terminates the Chromium
 * behind it. Filled in by the probe below and asserted against, so the answer is
 * recorded here rather than assumed.
 */
let KILLS_UNDERLYING_BROWSER: boolean | null = null;

/** Ask the OS for a free loopback port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("could not determine a free port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

/** Chromium wrote its DevTools port here inside the profile once it was listening. */
async function readDevToolsPort(profileDir: string): Promise<number | null> {
  const file = join(profileDir, "DevToolsActivePort");
  if (!existsSync(file)) return null;
  const { readFile } = await import("node:fs/promises");
  const [first] = (await readFile(file, "utf8")).split("\n");
  const port = Number(first);
  return Number.isInteger(port) && port > 0 ? port : null;
}

async function waitForDevToolsPort(profileDir: string, timeoutMs = 30_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const port = await readDevToolsPort(profileDir);
    if (port !== null) return port;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Chromium never reported a DevTools port");
}

const describeSmoke = ENABLED ? test : test.skip;

describeSmoke("cdp smoke: a real Chromium can be attached to, driven, and left running", async () => {
  const profileDir = await mkdtemp(join(tmpdir(), "cdp-smoke-profile-"));
  const port = await freePort();

  // This is the ONLY owner of this browser. Launched exactly as Browser Control
  // launches a human session: persistent context, headful on a real display is
  // not available here, so headless — the DevTools endpoint behaves identically.
  const owner = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  });

  let attached: Browser | undefined;

  try {
    const actualPort = await waitForDevToolsPort(profileDir);
    assert.ok(actualPort > 0, "Chromium opened a DevTools port");

    // 1. Attach, exactly as the Collector's client does.
    attached = await chromium.connectOverCDP(`http://127.0.0.1:${actualPort}`);
    assert.ok(attached, "connectOverCDP returned a browser handle");

    // 2. The persistent context is visible as contexts()[0]. This is the single
    //    assertion the entire bridge depends on: the human's own signed-in
    //    context, not a new one.
    const contexts = attached.contexts();
    assert.equal(
      contexts.length,
      1,
      "the attached browser exposes exactly one default context (the persistent one)"
    );
    const borrowed: BrowserContext = contexts[0];

    // 3. The borrowed context IS the owner's context, not a copy.
    assert.equal(
      borrowed,
      owner,
      "contexts()[0] is the same BrowserContext the launch owner holds"
    );

    // 4. Open a page, use it, close it — the exact collection lifecycle.
    const page = await borrowed.newPage();
    assert.ok(page, "a page can be opened on the borrowed context");
    await page.goto("about:blank");
    assert.equal(await page.title(), "", "the page is usable without any network");
    await page.close();

    // 5. The owner's original page is untouched.
    assert.ok(
      owner.pages().length >= 1,
      "the owner's own pages were never closed by the collector"
    );

    // 6. THE DECISIVE MEASUREMENT: does closing the attached handle end the
    //    underlying browser?
    await attached.close();
    attached = undefined;

    // Give the close a moment to propagate if it is going to.
    await new Promise((r) => setTimeout(r, 500));

    let ownerUsable = false;
    try {
      const survivor = await owner.newPage();
      await survivor.close();
      ownerUsable = true;
    } catch {
      ownerUsable = false;
    }

    KILLS_UNDERLYING_BROWSER = !ownerUsable;

    if (ownerUsable) {
      // The good case: `close()` on a CDP-attached handle detaches the client
      // and leaves Chromium and its persistent profile running.
      assert.ok(
        owner.pages().length >= 1,
        "the owner's pages survived the collector detaching"
      );
      console.log(
        "[cdp-smoke] RESULT: browser.close() on a CDP-attached handle DETACHES; " +
          "the underlying Chromium keeps running."
      );
    } else {
      // The bad case, and the reason this test exists. Recorded loudly rather
      // than asserted as acceptable: a bridge that must never call close() has no
      // supported teardown in Playwright 1.62, because Browser has no
      // disconnect(). That makes CDP attachment unsafe as designed and the
      // approach must not ship in this form.
      assert.fail(
        "browser.close() on a CDP-attached handle TERMINATED the underlying Chromium. " +
          "Playwright 1.62's Browser has no disconnect(), so there is no detach primitive: " +
          "any collector-side teardown would destroy the human's Meta session. " +
          "The CDP bridge must not be used in this Playwright version."
      );
    }
  } finally {
    // Only ever touches the throwaway browser this test created.
    if (attached) await attached.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await rm(profileDir, { recursive: true, force: true });
  }
});

describeSmoke("cdp smoke: the measured teardown behaviour is recorded", () => {
  assert.notEqual(
    KILLS_UNDERLYING_BROWSER,
    null,
    "the probe above must have run and recorded its result"
  );
});
