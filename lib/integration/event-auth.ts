import { timingSafeEqual } from "node:crypto";
import type { EventIngestSource } from "@/lib/integration/event-contract";

export type EventIngestAccess = "ok" | "disabled" | "unconfigured" | "unauthorized";

function matches(expected: string, received: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const receivedBytes = Buffer.from(received);
  const sameLength = expectedBytes.length === receivedBytes.length;
  const candidate = sameLength ? receivedBytes : Buffer.alloc(expectedBytes.length);
  return timingSafeEqual(expectedBytes, candidate) && sameLength;
}

/** Event writes use source-specific keys; the broad GU integration key is deliberately insufficient. */
export function checkEventIngestAccess(request: Request, source: EventIngestSource): EventIngestAccess {
  if (process.env.INTEGRATION_EVENT_INGEST_ENABLED !== "true") return "disabled";
  const expected = source === "gu"
    ? process.env.GU_EVENT_INGEST_KEY
    : process.env.GS_EVENT_INGEST_KEY;
  if (!expected) return "unconfigured";
  return matches(expected, request.headers.get("x-integration-key") ?? "") ? "ok" : "unauthorized";
}
