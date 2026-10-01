import type { MetaConnection } from "./entities";

/**
 * Connection readiness — whether a MetaConnection is operationally able to
 * collect, as opposed to whether anyone has asked it to.
 *
 * This is the ONE definition of readiness in the codebase. It is deliberately
 * shared so that the Dashboard's "Verified" badge and the Collector's
 * eligibility gate cannot drift apart: an operator must never be shown a
 * connection as Verified while the Collector simultaneously considers it not
 * ready (or vice versa).
 *
 * It is the pre-existing derived verification condition, unchanged and moved
 * here rather than invented:
 *
 *     status !== "disconnected"
 *     && provisioningState === "connected"
 *     && lastVerifiedAt !== null
 *
 * `status` still carries only its lifecycle meaning (active vs torn down), and
 * `provisioningState` + `lastVerifiedAt` still carry verification. This helper
 * does not reinterpret either field, and adds no fourth condition.
 *
 * READINESS IS NOT INTENT
 *
 * Readiness answers "may this connection be collected?" and is evaluated at
 * collection time. Operator intent — `campaignReportingEnabled` — answers "has
 * a human asked for reporting?" and is stored. Neither implies the other:
 *
 *   - a connection can be Ready but have reporting Stopped (deliberately idle);
 *   - a connection can have reporting Running but not be Ready (e.g. it was
 *     disconnected, or never verified).
 *
 * Keeping them separate is what lets reporting intent survive a disconnection
 * and resume automatically once the connection becomes usable again, instead of
 * being silently rewritten by an unrelated operational event.
 *
 * PURE BY CONSTRUCTION
 *
 * It reads three fields of one object and performs no I/O: no browser state, no
 * session files, no cookies, no credentials. A Ready connection is not a
 * promise that collection will succeed — a stale login can still fail at run
 * time, which the Collector reports honestly as a failed job.
 */
export function isMetaConnectionReady(connection: MetaConnection): boolean {
  return (
    connection.status !== "disconnected" &&
    connection.provisioningState === "connected" &&
    connection.lastVerifiedAt !== null
  );
}