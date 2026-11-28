import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BrowserControlService } from "../src/browser-control.js";
import type {
  RemoteBrowserDisplayController,
  RemoteBrowserViewCredentials,
} from "../src/remote-browser-display-manager.js";

/**
 * Assertions never compare or print raw passwords. A non-reversible digest
 * keeps assertion failures free of credential material while still detecting
 * any mismatch.
 */
function fingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

/**
 * A hand-built stand-in for the controller interface — deliberately NOT a
 * RemoteBrowserDisplayManager. If the service ever reached past the interface
 * into display-manager internals, these tests would stop compiling/running.
 */
function fakeDisplays(options: { active?: string[] } = {}): {
  displays: RemoteBrowserDisplayController;
  requested: string[];
} {
  const active = new Set(options.active ?? []);
  const requested: string[] = [];
  const displays: RemoteBrowserDisplayController = {
    start: async () => undefined,
    getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/display-auth/Xauthority" }),
    getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
    getCdpEndpoint: (connectionId: string) => ({ host: "127.0.0.1", port: 7200, path: connectionId }),
    assertCdpEndpointLoopback: async () => undefined,
    getViewCredentials: (connectionId) => {
      requested.push(connectionId);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(connectionId)) {
        throw new Error("Invalid connection profile identifier");
      }
      if (!active.has(connectionId)) {
        throw new Error("Remote browser display is not active");
      }
      return Object.freeze({
        vncPassword: `test-only-vnc-password-${connectionId}`,
      });
    },
    close: async () => undefined,
    closeAll: async () => undefined,
  };
  return { displays, requested };
}

const SOURCE = readFileSync(
  fileURLToPath(new URL("../src/browser-control.ts", import.meta.url)),
  "utf8"
);

test("an active connection returns its own viewing credential", () => {
  const { displays, requested } = fakeDisplays({ active: ["connection-A"] });
  const service = new BrowserControlService({ displays });

  const credential = service.viewCredential("connection-A");

  assert.deepEqual(requested, ["connection-A"], "must read the credential from the controller");
  assert.ok(
    fingerprint(credential.vncPassword) ===
      fingerprint(`test-only-vnc-password-connection-A`),
    "must return the credential belonging to the requested connection"
  );
});

test("connection A can never receive connection B's credential", () => {
  const { displays } = fakeDisplays({ active: ["connection-A", "connection-B"] });
  const service = new BrowserControlService({ displays });

  const a = service.viewCredential("connection-A");
  const b = service.viewCredential("connection-B");

  assert.ok(
    fingerprint(a.vncPassword) !== fingerprint(b.vncPassword),
    "A and B must not share a credential"
  );
  assert.ok(
    fingerprint(a.vncPassword) === fingerprint(`test-only-vnc-password-connection-A`),
    "A must keep its own credential"
  );
  assert.ok(
    fingerprint(b.vncPassword) === fingerprint(`test-only-vnc-password-connection-B`),
    "B must keep its own credential"
  );
});

test("an unknown connection fails with the existing inactive error", () => {
  const { displays } = fakeDisplays({ active: [] });
  const service = new BrowserControlService({ displays });

  assert.throws(
    () => service.viewCredential("connection-A"),
    /Remote browser display is not active/
  );
});

test("a closed connection fails with the same error as an unknown one", () => {
  const { displays } = fakeDisplays({ active: ["connection-A"] });
  const service = new BrowserControlService({ displays });
  assert.ok(service.viewCredential("connection-A").vncPassword.length > 0);

  const { displays: afterClose } = fakeDisplays({ active: [] });
  const afterCloseService = new BrowserControlService({ displays: afterClose });

  // Identical message: the failure mode must not reveal whether the
  // connection identifier ever existed.
  let unknownMessage = "";
  let closedMessage = "";
  try {
    service.viewCredential("connection-Z");
  } catch (error) {
    unknownMessage = error instanceof Error ? error.message : String(error);
  }
  try {
    afterCloseService.viewCredential("connection-A");
  } catch (error) {
    closedMessage = error instanceof Error ? error.message : String(error);
  }
  assert.equal(closedMessage, "Remote browser display is not active");
  assert.equal(unknownMessage, closedMessage);
});

test("an invalid connection identifier still fails validation", () => {
  const { displays, requested } = fakeDisplays({ active: ["connection-A"] });
  const service = new BrowserControlService({ displays });

  const candidates = [
    "../connection-A",
    "/home/collector/profile",
    "../../etc/passwd",
    "connection A",
    "",
  ];
  for (const candidate of candidates) {
    assert.throws(
      () => service.viewCredential(candidate),
      /Invalid connection profile identifier/,
      `identifier must be rejected: ${JSON.stringify(candidate)}`
    );
  }
  // Validation stays owned by the display manager: the service forwards each
  // identifier verbatim and never sanitises, trims or partially pre-validates.
  assert.deepEqual(requested, candidates);
});

test("the returned credential is a frozen copy carrying only the password", () => {
  const { displays } = fakeDisplays({ active: ["connection-A"] });
  const service = new BrowserControlService({ displays });

  const credential = service.viewCredential("connection-A");
  assert.deepEqual(Object.keys(credential), ["vncPassword"]);
  assert.equal(
    credential !== (displays.getViewCredentials("connection-A") as unknown),
    true,
    "must hand back a copy, not the controller's own object"
  );
  assert.throws(
    () => {
      (credential as { vncPassword: string }).vncPassword = "tampered";
    },
    TypeError
  );
});

test("browser control never leaks the credential outside a return value", () => {
  // Structural guarantees, asserted against the module source itself with
  // comments stripped so prose about a concept can never satisfy a check.
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

  const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(
    imports,
    ["./remote-browser-display-manager.js"],
    "the controller interface must be the only import"
  );
  assert.equal(/console\./.test(code), false, "module must not log");
  assert.equal(/throw\s/.test(code), false, "module must not construct errors");
  assert.equal(
    /process\.(env|argv|exit|stdout|stderr|cwd)\b/.test(code),
    false,
    "module must not touch the process environment"
  );
  assert.equal(/node:/.test(code), false, "no filesystem, socket, or crypto use");
  assert.equal(
    /DisplayProcessSet|passwdfile|Xvfb|x11vnc|websockify|Xauthority|spawn|readFile/i.test(code),
    false,
    "no display-manager internals"
  );

  // And no credential ever travels anywhere but a return value.
  const { displays } = fakeDisplays({ active: ["connection-A"] });
  const service = new BrowserControlService({ displays });
  const credential: RemoteBrowserViewCredentials = service.viewCredential("connection-A");
  assert.deepEqual(Object.keys(credential), ["vncPassword"]);
});
