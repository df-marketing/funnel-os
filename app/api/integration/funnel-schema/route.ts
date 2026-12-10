import { revalidatePath, revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { checkIntegrationKey, MISSING_INTEGRATION_KEY_MESSAGE } from "@/lib/integration/auth";
import { validateFunnelSchema } from "@/lib/integration/schema";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { FUNNEL_TAG } from "@/lib/supabase/read";
import { decideOwnership } from "@/lib/integration/ownership";
import { refuse } from "@/lib/integration/codes";
import { authorizeIntegrationRead, scopedReadStatus } from "@/lib/integration/read-auth";

export const runtime = "nodejs";

/** One slug that changed hands between pushes. See slugsMoved in the response. */
type SlugMoved = {
  slug: string;
  order: number;
  wasName: string | null;
  nowName: string | null;
  /** Which preserved fields this stage took without sending them. The dangerous set. */
  inherited: Array<"unitPrice" | "compareDimension" | "rateLabel">;
};

/** Read the stored GT journey through a tenant-scoped schema credential. */
export async function GET(request: Request) {
  const clientId = new URL(request.url).searchParams.get("clientId")?.trim() ?? "";
  if (!clientId) return NextResponse.json({ ok: false, code: "client_required" }, { status: 400 });
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  const access = await authorizeIntegrationRead({ request, db, clientId, capability: "schema_read" });
  if (access.code !== "ok") return NextResponse.json({ ok: false, code: access.code }, { status: scopedReadStatus(access.code) });
  const [client, owner, stages] = await Promise.all([
    db.from("v_clients").select("client_id, client_name, client_note, currency").eq("client_id", clientId).maybeSingle(),
    db.from("client_flags").select("source_client_id").eq("client_id", clientId).maybeSingle(),
    db.from("client_journey_config").select(
      "stage_order, stage_slug, stage_name, stage_metric, source_type, source_ref, compare_dimension, stage_rate_label, unit_price",
    ).eq("client_id", clientId).order("stage_order"),
  ]);
  const error = client.error ?? owner.error ?? stages.error;
  if (error) return NextResponse.json({ ok: false, code: "schema_read_failed", error: error.message }, { status: 500 });
  if (!client.data) return NextResponse.json({ ok: false, code: "unknown_client" }, { status: 404 });
  return NextResponse.json({
    ok: true,
    schemaVersion: 1,
    client: {
      id: client.data.client_id,
      name: client.data.client_name,
      note: client.data.client_note,
      currency: client.data.currency,
      sourceClientId: owner.data?.source_client_id ?? null,
    },
    stages: (stages.data ?? []).map((stage) => ({
      order: stage.stage_order,
      slug: stage.stage_slug,
      name: stage.stage_name,
      metric: stage.stage_metric,
      sourceType: stage.source_type,
      sourceRef: stage.source_ref,
      compareDimension: stage.compare_dimension,
      rateLabel: stage.stage_rate_label,
      unitPrice: stage.unit_price,
    })),
  });
}

/** AcqOS owns funnel shape; Funnel OS atomically replaces one known client's stages. */
export async function POST(request: Request) {
  const key = checkIntegrationKey(request);
  if (key === "unconfigured") return NextResponse.json({ error: MISSING_INTEGRATION_KEY_MESSAGE }, { status: 503 });
  if (key !== "ok") return new NextResponse(null, { status: 401 });

  const db = createAdminClient();
  if (!db) return NextResponse.json({ error: MISSING_KEY_MESSAGE }, { status: 503 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, errors: [{ stage: null, field: "body", message: "invalid JSON" }] }, { status: 400 });
  }

  const validated = validateFunnelSchema(body);
  if (!validated.ok) return NextResponse.json({ ok: false, errors: validated.errors }, { status: 400 });

  const schema = validated.value;

  // The validator checks a dimension looks like table.column; only the database
  // can say whether that column is there. Asked once for the whole payload, and
  // reported per stage so the answer names the row to go and fix.
  const wanted = [...new Set(schema.stages.map((stage) => stage.compareDimension).filter((d): d is string => d !== null))];
  if (wanted.length) {
    const { data: unknown, error: dimError } = await db.rpc("fo_unknown_dimensions", { p_dimensions: wanted });
    if (dimError) return NextResponse.json({ error: dimError.message }, { status: 500 });
    const missing = new Set((unknown ?? []) as string[]);
    if (missing.size) {
      return NextResponse.json({
        ok: false,
        errors: schema.stages
          .filter((stage) => stage.compareDimension && missing.has(stage.compareDimension))
          .map((stage) => ({
            stage: stage.order,
            field: "compareDimension",
            message: `no such column '${stage.compareDimension}' in this database`,
          })),
      }, { status: 400 });
    }
  }

  /**
   * The same split, one layer down: the validator says a metric looks like a
   * metric name, and journey_metrics says whether anyone declared it.
   *
   * Until 0048 this list was six values in TypeScript, so a client who measured
   * something else could not be described at all — SECOM's Appointment row
   * rendered '—' because the vocabulary was source code. Declaring one is now
   * an INSERT, and this is the check that makes a typo still fail loudly rather
   * than storing a stage nothing can ever count.
   */
  const metrics = [...new Set(schema.stages.map((stage) => stage.metric))];
  const { data: undeclared, error: metricError } = await db.rpc("fo_unknown_metrics", { p_metrics: metrics });
  if (metricError) return NextResponse.json({ error: metricError.message }, { status: 500 });
  const unknownMetrics = new Set((undeclared ?? []) as string[]);
  if (unknownMetrics.size) {
    return NextResponse.json({
      ok: false,
      errors: schema.stages
        .filter((stage) => unknownMetrics.has(stage.metric))
        .map((stage) => ({
          stage: stage.order,
          field: "metric",
          message:
            `no metric '${stage.metric}' is declared in this database. ` +
            `Declared metrics live in journey_metrics; add a row for it before pushing a stage that uses it.`,
        })),
    }, { status: 400 });
  }

  const { count, error: knownError } = await db
    .from("client_journey_config")
    .select("client_id", { count: "exact", head: true })
    .eq("client_id", schema.clientId);
  if (knownError) return NextResponse.json({ error: knownError.message }, { status: 500 });

  /**
   * THE HANDLE'S OWNER, VERIFIED AND NEVER ESTABLISHED.
   *
   * `createClient: true` on an existing client is deliberately treated as a
   * successful retry below — it replaces the funnel and reports created: false.
   * That is right for a retry and catastrophic for a collision, and the slug
   * alone cannot tell them apart: two AcqOS clients whose names both reduce to
   * "acme" produce the same handle, and the second push would silently replace
   * the first one's funnel.
   *
   * So the payload must carry sourceClientId — the GU clients.id — and it must
   * match whoever claimed the handle. Missing or malformed input is rejected
   * by validation; a mismatch is a 409, not an overwrite.
   *
   * It only ever CHECKS. Binding happens in /api/integration/client-handle at
   * signup, and AcqOS were right to insist on that split: if the first push
   * could establish the binding, an unclaimed handle would still be racy in
   * precisely the window the claim exists to close.
   *
   * Legacy clients can keep their existing rows and reports, but GU must claim
   * their handle before it can replace their journey through this route.
   */
  const { data: owner, error: ownerError } = await db
    .from("client_flags")
    .select("source_client_id")
    .eq("client_id", schema.clientId)
    .maybeSingle();
  if (ownerError) return NextResponse.json({ error: ownerError.message }, { status: 500 });

  const ownership = decideOwnership(owner, schema.sourceClientId);
  if (ownership === "unclaimed") {
    return refuse("handle_not_claimed", `handle '${schema.clientId}' has not been claimed by GU`);
  }
  if (ownership === "mismatch") {
    return refuse("handle_mismatch", `handle '${schema.clientId}' is claimed by a different GU client`);
  }

  // A client that isn't here can be opened, but only on purpose. Without the
  // flag an unknown id is overwhelmingly a mistyped one, and inventing a client
  // from it would put a second, near-identical account in the switcher that
  // nobody asked for and no import would ever fill.
  //
  // createClient on a client that DOES exist is not an error: a retried push
  // whose first attempt actually landed must not come back as a failure. It
  // replaces the funnel and reports created: false.
  if (!count && !schema.createClient) {
    return NextResponse.json({
      ok: false,
      error: `unknown clientId '${schema.clientId}'. If this is a new client, send createClient: true.`,
    }, { status: 404 });
  }

  const { data, error } = await db.rpc("replace_client_journey_schema", {
    p_client_id: schema.clientId,
    p_client_name: schema.clientName,
    p_stages: schema.stages,
    p_client_note: schema.clientNote,
    p_schema_version: schema.schemaVersion,
    p_generated_at: schema.generatedAt,
  });
  if (error) return NextResponse.json({ error: `Could not replace funnel schema: ${error.message}` }, { status: 500 });

  const outcome = (data ?? null) as {
    written?: boolean; created?: boolean; pricesPreserved?: string[];
    dimensionsPreserved?: string[]; rateLabelsPreserved?: string[];
    reason?: string; storedGeneratedAt?: string; incomingGeneratedAt?: string;
    slugsMoved?: SlugMoved[];
  } | null;

  // Refused, not failed: a newer funnel is already stored. Nothing was written,
  // so there is nothing to revalidate and no retry that would help.
  if (outcome?.written === false) {
    return NextResponse.json({
      ok: false,
      error: "stale push: a newer funnel is already stored for this client",
      storedGeneratedAt: outcome.storedGeneratedAt ?? null,
      incomingGeneratedAt: outcome.incomingGeneratedAt ?? null,
    }, { status: 409 });
  }

  if (schema.currency) {
    const { error: currencyError } = await db.from("client_flags").upsert(
      { client_id: schema.clientId, currency: schema.currency }, { onConflict: "client_id" },
    );
    if (currencyError) return NextResponse.json({ error: `Could not store currency: ${currencyError.message}` }, { status: 500 });
  }

  revalidatePath("/");
  revalidateTag(FUNNEL_TAG);
  // A price, breakdown or rate label the payload did not carry was kept from the
  // old rows rather than erased. Say so for each: the caller is entitled to know
  // the stored funnel is not exactly what it sent, and which parts of it it does
  // not own.
  // created comes back from the function, which is the only place that saw the
  // prior row count and the write in the same transaction.
  return NextResponse.json({
    ok: true,
    clientId: schema.clientId,
    created: outcome?.created === true,
    stagesWritten: schema.stages.length,
    pricesPreserved: outcome?.pricesPreserved ?? [],
    dimensionsPreserved: outcome?.dimensionsPreserved ?? [],
    rateLabelsPreserved: outcome?.rateLabelsPreserved ?? [],
    /* THE SMOKE ALARM. A slug that survived this push but is now attached to a
       differently-named stage — which, when `inherited` is non-empty, means a
       preserved value has just been written onto a stage it did not come from.

       Empty is the normal case and is NOT a guarantee: this compares names, so
       a reorder that keeps names aligned with slugs reports nothing, and a
       stage genuinely renamed in place reports a move that did not happen.

       Reported rather than refused, deliberately. The real fix needs a stable
       stage identity that AcqOS does not have; until somebody mints one, the
       most this can honestly do is stop the failure being silent. See
       docs/SLUG-IDENTITY-PROPOSAL.md. */
    slugsMoved: outcome?.slugsMoved ?? [],
    slugWarning: (outcome?.slugsMoved ?? []).some((m) => m.inherited.length > 0)
      ? "A preserved value landed on a stage with a different name than the one it came from. Check slugsMoved before trusting unitPrice, compareDimension or rateLabel on those stages."
      : null,
    syncedAt: new Date().toISOString(),
    currency: schema.currency,
  });
}
