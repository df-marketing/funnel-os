export const SOURCE_CLIENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type HandleOwner = { source_client_id: string | null } | null;
export type OwnershipDecision = "owned" | "unclaimed" | "mismatch";

/** Normalise the GU clients.id value once at the integration boundary. */
export function sourceClientIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return SOURCE_CLIENT_ID.test(id) ? id : null;
}

/**
 * A write-side integration call may proceed only when client-handle already
 * bound this exact GU client to this exact GT handle.
 */
export function decideOwnership(owner: HandleOwner, sourceClientId: string): OwnershipDecision {
  if (!owner?.source_client_id) return "unclaimed";
  return owner.source_client_id.toLowerCase() === sourceClientId.toLowerCase()
    ? "owned"
    : "mismatch";
}
