/**
 * Deterministic, server-side resolution of the Collector's OWN persistent
 * profile for a Meta connection.
 *
 * IDENTITY
 *
 * The only identifier accepted here is `MetaConnection.id` — the row's primary
 * key. `MetaConnection.profileId` also exists and is a perfectly valid UUID, and
 * it is tempting to use it because Browser Control already does. This module
 * deliberately does not, for two reasons:
 *
 *   1. `profileId` is a second identifier for the same thing. Deriving a
 *      filesystem path from it means a row carries two competing notions of
 *      "which browser is mine", and the one used on disk would be the one
 *      nobody thinks about when a connection is renamed or re-keyed.
 *   2. `profileId` exists to key Browser Control's own connection registry. A
 *      Collector profile keyed off it inherits that lifecycle coupling for no
 *      benefit.
 *
 * The primary key is the identity every other layer already agrees on, so this
 * is the value the Collector passes. It comes from `AdAccount.metaConnectionId`,
 * i.e. from the database — never from a request, a query parameter, or the
 * Dashboard.
 *
 * WHY A SEPARATE NAMESPACE IS NOT OPTIONAL
 *
 * Browser Control stores human browsers at:
 *
 *     .collector-session/connections/<profileId>/
 *
 * That is the operator's signed-in browser, and Chromium holds an exclusive
 * `SingletonLock` on it while running. If the Collector's profile were placed in
 * that same directory — which the obvious-looking layout
 * `connections/<metaConnectionId>/` would produce — then a Collector run for
 * connection A could launch the human browser belonging to connection B, or
 * fight it for the lock. That is the single worst failure this stage could
 * have, so the Collector lives under its own sibling directory and this module
 * is the only thing that decides where:
 *
 *     .collector-session/                      <- root, shared parent only
 *         connections/<profileId>/             <- HUMAN browsers (Browser Control)
 *         collector-connections/<metaConnId>/  <- COLLECTOR browsers (this module)
 *
 * The two trees can never overlap because the directory names differ, and this
 * module re-asserts that after resolving, so a future edit to the layout cannot
 * quietly reintroduce the overlap.
 *
 * WHY THIS IS SAFE AGAINST CLIENT INPUT
 *
 * The identifier is server-side, but this module treats it as untrusted anyway,
 * because the cost of being wrong is an arbitrary filesystem path handed to
 * `launchPersistentContext`:
 *
 *   1. it must match a conservative allowlist (`[A-Za-z0-9_-]`, 1..128 chars),
 *      which admits no `.`, `/`, `\`, no `..`, and no separators at all;
 *   2. the resolved path is re-checked to be strictly inside the Collector
 *      namespace, so even a logic error above cannot escape the root.
 *
 * There is no path concatenation from untrusted input anywhere: the identifier is
 * validated before it is ever joined, and the final path is verified after.
 */

import { isAbsolute, join, relative, resolve } from "node:path";

/**
 * The Collector-only subdirectory. Deliberately NOT `connections`, which belongs
 * to Browser Control's human browsers.
 */
export const COLLECTOR_PROFILES_DIRECTORY = "collector-connections";

/** The human namespace. Named here only so the overlap check below can cite it. */
export const HUMAN_PROFILES_DIRECTORY = "connections";

/** Conservative allowlist. No dots, no separators, no NUL, no whitespace. */
const PROFILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export class InvalidProfileIdError extends Error {
  constructor() {
    super("Invalid Meta connection profile identifier");
    this.name = "InvalidProfileIdError";
  }
}

/** The default Collector root, matching `BrowserSessionManager`'s default. */
export const DEFAULT_COLLECTOR_ROOT_DIR = "./.collector-session";

/**
 * Resolve the persistent Collector profile directory for a connection.
 *
 * @param rootDir  The Collector root (`.collector-session`). Parent of both the
 *                 human and Collector namespaces; only the location, never an
 *                 authority.
 * @param metaConnectionId The `meta_connections.id` primary key.
 * @throws {InvalidProfileIdError} when the identifier is not a plain safe token.
 */
export function resolveCollectorProfilePath(rootDir: string, metaConnectionId: string): string {
  if (typeof metaConnectionId !== "string" || !PROFILE_ID_PATTERN.test(metaConnectionId)) {
    throw new InvalidProfileIdError();
  }

  const root = resolve(rootDir);
  const target = resolve(root, COLLECTOR_PROFILES_DIRECTORY, metaConnectionId);

  // Defence in depth. The allowlist above already makes escape impossible; this
  // turns any future relaxation of that allowlist into a hard failure instead of
  // an arbitrary path reaching Playwright.
  if (!isInside(root, target)) {
    throw new InvalidProfileIdError();
  }

  // Defence in depth #2: the human namespace is off limits even if someone later
  // sets COLLECTOR_PROFILES_DIRECTORY to the same value Browser Control uses.
  const humanNamespace = resolve(root, HUMAN_PROFILES_DIRECTORY);
  if (isInside(humanNamespace, target) || target === humanNamespace) {
    throw new InvalidProfileIdError();
  }

  return target;
}

/**
 * Whether `target` is strictly inside `parent`.
 *
 * Compares with `relative` rather than string prefixing, because
 * `/a/connections-evil` starts with `/a/connections` but is not inside it.
 */
function isInside(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The directory holding every Collector profile under a root.
 *
 * Exposed so callers can pre-create it with restrictive permissions and so tests
 * can assert isolation without duplicating the constant.
 */
export function collectorProfilesRoot(rootDir: string): string {
  return resolve(rootDir, COLLECTOR_PROFILES_DIRECTORY);
}

/** Convenience: the deterministic path as a relative, loggable form. */
export function describeCollectorProfile(rootDir: string, metaConnectionId: string): string {
  return join(COLLECTOR_PROFILES_DIRECTORY, metaConnectionId);
}
