# GU → GT ← GS integration readiness

Status: **GT contract hardening is built and regression-tested; the three additive migrations are applied to GT production and the release is pushed to `dekjie-branch`. Managed bindings and streams remain disabled until an operator validates and enables them.**

This packet implements the GT/Laptop B portion of `GU_GT_GS_UnifiedMapping.xlsx` without changing existing imports, reports, client handles or production data.

## Tested source baseline

- Repository: GroundTruth / Funnel OS
- Base commit: `c606759f95b877a05b83203a2679ef58fec6b644`
- Release branch: `dekjie-branch`
- Runtime inspected: Node.js 24.22.3, Next.js 15, Supabase JS 2.45
- Test backend: isolated Supabase API `127.0.0.1:56321`, database `127.0.0.1:56322`; isolated GT app `127.0.0.1:3002`
- Production database: migrations `20261210120000`, `20261210130000` and `20261210140000` applied without enabling bindings or changing existing contact, event, round or journey counts

## Stable identity crosswalk

GT reporting continues to use the claimed GT handle (`clientId`). A GU UUID or GS tenant ID never replaces it.

| Company | GU `clients.id` | GT claimed handle | GS staging tenant ID | Binding enabled |
|---|---|---|---|---|
| Test Company A | `11111111-1111-4111-8111-111111111111` | `integration_test_a` | `gs-tenant-a` | no (returned to disabled after test) |
| Test Company B | `22222222-2222-4222-8222-222222222222` | `integration_test_b` | `gs-tenant-b` | no (returned to disabled after test) |

GT stores transport authorization in `integration_source_bindings`:

- `source_system`: `gu` or `gs`
- `source_company_id`: GU client UUID or GS staging tenant ID
- `gt_client_id`: the existing claimed GT handle
- `enabled`: defaults to `false`

Every source/company pair must be agreed across the three laptops before enabling it.

## Existing GU → GT contracts preserved

- `POST /api/integration/client-handle` reserves the GT handle for a GU `sourceClientId`.
- `POST /api/integration/funnel-schema` replaces the GU-owned journey after ownership verification.
- `POST /api/integration/client-user` grants the GU user access only under the existing account rules.
- `GET /api/integration/funnel-schema`, `GET /api/integration/actuals` and `GET /api/integration/intelligence` read by GT handle and support tenant-scoped credentials. The prior shared/read-only key remains a compatibility fallback.

### Tenant-scoped read contract

New least-privilege read credentials use `x-integration-key` together with:

- `x-integration-source: gu|gs`
- `x-source-company-id: <GU client UUID or GS workspace ID>`
- `clientId=<claimed GT handle>` in the route query

GT verifies the source binding owns that handle, the binding is enabled, and the exact capability is enabled before comparing the credential hash:

| Route | Capability |
|---|---|
| `GET /api/integration/funnel-schema?clientId=...` | `schema_read` |
| `GET /api/integration/actuals?clientId=...&from=YYYY-MM-DD&to=YYYY-MM-DD` | `actuals_read` |
| `GET /api/integration/intelligence?clientId=...&from=YYYY-MM-DD&to=YYYY-MM-DD` | `intelligence_read` |

Failure codes distinguish `unknown_binding`, `tenant_mismatch`, `binding_disabled`, `capability_disabled`, `unauthorized` and server configuration failure. GT staff issue/rotate each inbound capability independently; the cleartext key is shown once and only its SHA-256 hash is stored.

## New measured-event contract

`POST /api/integration/events`

The route is unavailable unless all three gates pass:

1. `INTEGRATION_EVENT_INGEST_ENABLED=true`
2. the caller supplies its binding-specific event-write key in `x-integration-key` (legacy source-wide keys remain compatible only for bindings that have not been rotated to scoped auth)
3. the matching row in `integration_source_bindings` exists, matches the requested GT handle and has `enabled=true`

The broad `INTEGRATION_SHARED_KEY` does not authorize event writes.

Before sending a fact, a caller can use `POST /api/integration/events/validate` with the same key and `{ sourceSystem, sourceCompanyId, clientId }`. This verifies credential, ownership, environment, enabled state and supported contract versions without inserting a fact, receipt or projection.

### Request

```json
{
  "version": "1.1",
  "sourceSystem": "gu",
  "sourceCompanyId": "GU_CLIENT_UUID",
  "clientId": "claimed_gt_handle",
  "deliveryId": "gu-outbox-attempt-unique-id",
  "event": {
    "originSystem": "gu",
    "originEventId": "gu-form:ORIGINAL_SUBMISSION_ID",
    "kind": "enquiry",
    "name": "Native form submitted",
    "occurredAt": "2026-12-09T02:30:00+08:00",
    "subject": {
      "key": "stable-source-contact-id",
      "email": "person@example.com",
      "phone": "+60123456789"
    },
    "productRef": "optional-source-product-id",
    "stageRef": "lead",
    "roundId": "optional-explicit-GT-round-id",
    "amount": null,
    "currency": null,
    "transactionRef": null,
    "reversesTransactionRef": null,
    "correctsOriginEventId": null,
    "attributes": {
      "utm_source": "meta"
    }
  }
}
```

Contract 1.0 remains accepted unchanged. Contract 1.1 supports `enquiry`, `acquisition`, `purchase`, `audit`, `crm_progression`, `qualification`, `nurture`, `refund` and `retention`:

- enquiry/acquisition project to a GT `lead` when a round resolves;
- purchase projects to a GT `sale` and requires non-negative `amount` plus ISO currency;
- contract 1.1 purchases also require an authoritative `transactionRef`;
- refunds require their own `transactionRef`, the reversed purchase's `reversesTransactionRef`, amount and currency; they affect the projected sale only after that purchase resolves unambiguously;
- CRM progression and qualification retain their source `stageRef` and remain `pending_mapping` until an explicit tenant stage mapping points to an events-backed `journey_metrics.metric`; GT then resolves the configured event type/product for that client (client-scoped definitions win over global definitions);
- nurture and retention remain canonical customer evidence rather than being mislabeled as leads or sales;
- audit is retained but never counted as a sale or funnel conversion;
- transport/message delivery is represented by `integration_transport_receipts`, not by a sale.

### Responses

- `202 accepted`: canonical fact and receipt saved. Check `event.counted`; it may be false with `projectionStatus=pending_round`.
- `200 duplicate`: the same logical payload was already accepted; no second GT fact is counted.
- `409 event_conflict`: the same original producer ID was reused with changed content.
- `409 delivery_conflict`: one transport delivery ID was reused with changed content.
- `403 tenant_mismatch`: the source company is bound to a different GT handle.
- `404 unknown_binding`: no agreed crosswalk exists.
- `422 correction_*`: correction target/kind/round is invalid.
- `503 event_ingest_disabled`, `binding_disabled` or key/database unconfigured.

Successful responses return:

```json
{
  "ok": true,
  "code": "accepted",
  "receipt": {
    "id": "RECEIPT_UUID",
    "receivedAt": "UTC_TIMESTAMP",
    "duplicate": false
  },
  "event": {
    "id": "CANONICAL_BUSINESS_EVENT_UUID",
    "originSystem": "gu",
    "originEventId": "gu-form:ORIGINAL_SUBMISSION_ID",
    "projectedEventId": "GT_EVENTS_UUID_OR_NULL",
    "projectionStatus": "counted",
    "counted": true
  }
}
```

## Deduplication and correction semantics

- Logical key: `(GT handle, original producer system, original producer event ID)`.
- A GS relay must preserve GU's `originSystem` and `originEventId`; direct GU and GS-relayed copies then count once.
- Transport identity (`sourceSystem`, source company, delivery ID) is stored separately from the logical fact.
- Exact replay returns the prior fact and never creates a second projected GT event.
- Changed content under the same producer ID is a `409`; the accepted fact is preserved.
- A correction uses a new `originEventId` plus `correctsOriginEventId`.
- A correction preserves the prior canonical payload, marks it superseded and updates the single projected GT fact atomically.
- A correction cannot silently turn a previously counted fact into an unresolved fact.
- Product aliases may map to GT's declared preview/middle sale metrics. GT refuses a managed financial mapping that does not resolve to an existing sale metric/product rather than guessing its monetary meaning.

## Managed connection screen

Authorized GT staff have a client-scoped **Integrations** view. It provides:

- the claimed GT handle, trusted GT base URL, event endpoint and current contract version;
- separate GU client and GS workspace bindings, saved disabled by default;
- independently revocable `event_write`, `schema_read`, `actuals_read` and `intelligence_read` credentials (hashed at rest), plus outbound reporting-read credentials (AES-256-GCM encrypted at rest);
- HTTPS and origin allowlisting for outbound reporting checks, plus identity verification against the configured source company/workspace;
- explicit validation before enablement, masked rotation metadata and an audit trail;
- versioned mappings for customer, product, stage, segment/cohort, campaign/media, landing page, experiment, event and transaction references;
- recent canonical facts, receipts, counted/pending states, stream health and discrepancy counts without exposing secrets.

Validated reporting-read bindings also create a disabled `reporting_intelligence` stream. Once explicitly enabled:

- `/api/integration/sync` claims due streams with a five-minute database lease. The current Vercel Hobby deployment invokes it daily; staff can run a validated stream immediately from the Integrations view, and an approved external scheduler or a Vercel plan upgrade can call the same authenticated route every 15 minutes without a code change;
- the worker resumes from the stored cursor and accepts at most 500 records per page and 10 pages per run;
- source system and workspace/client identity must match the binding on every page;
- identical versions are ignored, a changed payload under the same source version becomes a discrepancy, and no prior version is deleted;
- canonical records are stored separately in `integration_reporting_records` and do not silently restate existing GT imports or metrics;
- the staff-only **Integrated intelligence** view shows commercial, retention, segment, nurture, acquisition and experiment evidence with its unit, basis, version, timezone and freshness;
- `GET /api/integration/intelligence` provides the same latest-version evidence to an authorized GU read client without exposing raw attributes or credentials.

Required production configuration before this can be enabled:

- `GT_PUBLIC_BASE_URL`
- `INTEGRATION_CREDENTIAL_ENCRYPTION_KEY`
- `INTEGRATION_ALLOWED_ORIGINS`
- the existing global ingestion gate `INTEGRATION_EVENT_INGEST_ENABLED=true`
- `CRON_SECRET` for the scheduled reporting worker

Applying the migrations does not enable a binding or sync stream. Activation still requires a successful operator validation.

### Reporting feed page

The protected GS/GU read endpoint returns one cursor page:

```json
{
  "version": "1.0",
  "sourceSystem": "gs",
  "sourceCompanyId": "WORKSPACE_UUID",
  "generatedAt": "2026-12-10T09:00:00+08:00",
  "cursor": null,
  "nextCursor": "opaque-next-cursor",
  "hasMore": false,
  "records": [{
    "type": "commercial_measurement",
    "externalId": "commercial:2026-11:ltv90",
    "version": "3",
    "observedAt": "2026-11-30T23:59:59+08:00",
    "metricRef": "customer_ltv_90d",
    "value": 1234.5,
    "unit": "currency_per_customer",
    "currency": "SGD",
    "numerator": 123450,
    "denominator": 100,
    "basis": "90-day realized net revenue / eligible acquired customers",
    "withdrawn": false,
    "backfill": true,
    "correctsExternalId": null,
    "correctsVersion": null,
    "attributes": { "historicalBackfill": true }
  }]
}
```

Supported record types are `customer_profile`, `segment_membership`, `commercial_measurement`, `nurture_outcome`, `retention_measurement`, `experiment_outcome` and `acquisition_context`. Measured zero remains `0`; missing values remain `null`; inconclusive results remain explicitly labelled. A withdrawal is a new version with `withdrawn:true`, not a delete. A correction supplies both `correctsExternalId` and `correctsVersion`. Backfill is explicit and remains evidence rather than silently triggering or replacing current GT facts.

## Occurrence, receipt and reporting semantics

- `occurredAt` is producer occurrence time.
- `receivedAt` is assigned by GT and never replaces occurrence time.
- A supplied `roundId` must belong to the requested GT client.
- Without `roundId`, GT projects only when the occurrence date resolves to exactly one client round.
- Ambiguous or missing rounds retain the canonical fact with `pending_round`; the response clearly says `counted:false`.
- Existing acquisition/event `roundBasis` remains query behavior and is not rewritten by ingestion.

## Verification still required across the three systems

1. GU must implement/call the scoped validation and read contracts with the agreed source/client headers; its reviewed readiness report explicitly describes a tested foundation, not completed automatic integration.
2. GS must publish its own staging contracts and credentials; GT cannot prove GS form/context/intelligence behavior from the GT repository.
3. Apply only the three reviewed additive GT migrations to an isolated database and run the database-backed ingestion/reconciliation harness. Local Docker was unavailable during this hardening pass, so the new SQL changes have static/type/build coverage but not a fresh database runtime proof yet.
4. Run coordinated synthetic Company A/B deliveries from the real GU and GS applications. Prove tenant isolation, exact replay, changed-payload conflict, correction/withdrawal, producer downtime recovery and backfill before production activation.
5. Record release SHA, deployment URL/environment, applied migration hashes and operator recovery evidence. API success by itself is not end-to-end completion.

## Local code and regression results

These checks ran against the isolated worktree and local GT database. They do not substitute for the final coordinated three-laptop test.

| Workbook GT continuity area | Check | Result |
|---|---|---|
| GT-02 rounds | `test:rounds` | 73 passed |
| GT-03 import mapping/preview | `test:import` | 722 passed |
| GT-04 Meta configured actions | `test:meta-dynamic` | passed |
| GT-05 commit/unmatched behavior | covered by `test:import` | passed |
| GT-06 client claim/access | `test:client-integration`, `test:access` | passed; 28 access assertions |
| GT-07 journey schema sync | `test:integration` | passed |
| GT-08 journey overview/filters | `test:import`, `test:period`, `test:rules` | passed |
| GT-09 table/graph round semantics | `test:period`, This Round preview | passed |
| GT-10 custom metric wiring | `test:integration`, `test:meta-dynamic` | passed |
| GT-11 This Round diagnosis | `scripts/this-round-preview.test.mts` | 5 passed |
| GT-12 monthly results | `test:monthly-report` | passed |
| GT-13 finding review | `test:report-workflow` | passed |
| GT-14 PowerPoint export | `test:report-powerpoint` | passed |
| GT-15 ownership/handoff boundary | `test:integration-events` | passed |
| GT-15 scoped read/validation boundary | `test:integration-read-auth`, `test:managed-integrations`, `test:reporting-feed` | passed |
| GT-15 database-backed handoff | `test:integration-events-db` | passed: disabled gate, A/B isolation, GU retry, GS relay dedupe, changed-payload conflict, correction lineage, pending round, actuals reconciliation |
| Whole application | TypeScript no-emit, production Next.js build | passed; event validation, schema, actuals and intelligence routes present in build |

Earlier isolated testing applied only `20261209120000_versioned_integration_event_ingestion.sql`. This hardening pass did not apply `20261210120000_managed_integration_connections.sql`, `20261210130000_extended_integration_event_contract.sql` or `20261210140000_integration_reporting_feed.sql` anywhere. No hosted database or client data was read or changed.

The sandbox restore lacked the normal server-side read grants on existing GT tables. Read-only `service_role` access was restored locally so the existing `/api/integration/actuals` route could be exercised; no production permissions changed. The route was also updated to pass the complete current `fo_cut` signature, avoiding ambiguity while older and newer overloads coexist during a rolling migration.

## Rollback

1. Set `INTEGRATION_EVENT_INGEST_ENABLED=false` and redeploy the isolated app, or set each binding `enabled=false`.
2. Roll back application code if necessary, but **do not drop the three integration tables**. Acknowledged facts and receipts remain auditable.
3. Existing GT imports/reporting continue to use the unchanged `events` and reporting schema.
4. If an integration projection must be corrected, issue a traced correction; do not delete receipts or rewrite producer history.
