import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateReportingFeed } from "../lib/integration/reporting-contract";
import { broadUtcWindow, reportingDay, reportingMonth } from "../lib/integration/reporting-time";

const feed = {
  version: "1.0",
  sourceSystem: "gs",
  sourceCompanyId: "workspace-001",
  generatedAt: "2026-12-10T09:00:00+08:00",
  cursor: null,
  nextCursor: "cursor-001",
  hasMore: true,
  records: [
    {
      type: "commercial_measurement",
      externalId: "commercial:nov:ltv",
      version: "3",
      observedAt: "2026-11-30T23:59:59+08:00",
      metricRef: "customer_ltv_90d",
      productRef: "product-a",
      value: 1234.5,
      unit: "currency_per_customer",
      currency: "sgd",
      basis: "90-day realized net revenue / eligible acquired customers",
      numerator: 123450,
      denominator: 100,
      backfill: true,
      attributes: { historicalBackfill: true },
    },
    {
      type: "experiment_outcome",
      externalId: "experiment:exp-12:outcome",
      version: "1",
      observedAt: "2026-11-30T23:59:59+08:00",
      experimentRef: "exp-12",
      metricRef: "purchase_rate",
      status: "inconclusive",
      value: 0,
      numerator: 0,
      denominator: 12,
      unit: "ratio",
      attributes: {},
    },
  ],
};

const valid = validateReportingFeed(feed);
assert.equal(valid.ok, true, "a versioned GS reporting page is accepted");
if (!valid.ok) throw new Error("unreachable");
assert.equal(valid.value.records[0].currency, "SGD");
assert.equal(valid.value.records[1].value, 0, "measured zero remains zero rather than absence");
assert.equal(valid.value.records[1].status, "inconclusive", "inconclusive experiments remain visible");
assert.equal(valid.value.records[0].backfill, true, "historical backfill is explicit rather than inferred from an attribute");
assert.equal(valid.value.records[1].withdrawn, false, "missing withdrawal flag remains backward-compatible and active");

const retry = validateReportingFeed(JSON.parse(JSON.stringify(feed)));
assert.equal(retry.ok, true);
if (!retry.ok) throw new Error("unreachable");
assert.equal(retry.value.records[0].payloadHash, valid.value.records[0].payloadHash, "the same version hashes deterministically");

assert.equal(validateReportingFeed({ ...feed, sourceCompanyId: "bad tenant name" }).ok, false, "tenant identity must be stable");
assert.equal(validateReportingFeed({ ...feed, records: [{ ...feed.records[0], basis: null }] }).ok, false, "commercial evidence must state its basis");
assert.equal(validateReportingFeed({ ...feed, records: [{ ...feed.records[1], experimentRef: null }] }).ok, false, "experiment outcomes must name the experiment");
assert.equal(validateReportingFeed({ ...feed, records: [{ ...feed.records[0], correctsExternalId: "old", correctsVersion: null }] }).ok, false, "correction lineage must name both record and version");
assert.equal(validateReportingFeed({ ...feed, hasMore: true, nextCursor: null }).ok, true, "cursor advancement is a transport check performed by the sync worker");
assert.equal(reportingDay("2026-11-30T16:30:00.000Z", "Asia/Kuala_Lumpur"), "2026-12-01", "reporting days respect the configured timezone");
assert.equal(reportingMonth("2026-11-30T16:30:00.000Z", "Asia/Kuala_Lumpur"), "2026-12", "month boundaries use reporting time rather than UTC");
assert.deepEqual(broadUtcWindow("2026-12-01", "2026-12-31"), {
  from: "2026-11-30T00:00:00.000Z", toExclusive: "2027-01-02T00:00:00.000Z",
});

const migration = readFileSync(new URL("../supabase/migrations/20261210140000_integration_reporting_feed.sql", import.meta.url), "utf8");
assert.match(migration, /integration_reporting_records/, "reporting evidence has a canonical table separate from GT events");
assert.match(migration, /unique \(gt_client_id, source_system, source_company_id, external_id, source_version\)/, "source versions are idempotent per tenant");
assert.match(migration, /for update of s skip locked/, "scheduled workers claim streams without double-processing");
assert.match(migration, /revoke all on function claim_integration_reporting_streams\(integer\) from public, anon, authenticated/, "browser roles cannot claim workers");
assert.match(migration, /grant execute on function claim_integration_reporting_streams\(integer\) to service_role/, "only the server worker may claim streams");
assert.match(migration, /claim_integration_reporting_stream\(p_stream_id uuid\)/, "manual recovery syncs use an atomic per-stream lease");
assert.match(migration, /withdrawn boolean not null default false/, "withdrawals are new versions rather than deletes");
assert.match(migration, /corrects_external_id text/, "correction lineage is stored explicitly");
assert.match(migration, /backfill boolean not null default false/, "backfill is explicit evidence metadata");
assert.match(migration, /revoke all on function claim_integration_reporting_stream\(uuid\) from public, anon, authenticated/, "browser roles cannot claim manual sync leases");
assert.match(migration, /grant execute on function claim_integration_reporting_stream\(uuid\) to service_role/, "only the GT server may claim a manual sync lease");

console.log("versioned integration reporting feed: ok");
