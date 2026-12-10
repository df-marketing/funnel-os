import { createHash } from "node:crypto";
import { EVENT_INGEST_SOURCES, type EventIngestSource } from "@/lib/integration/event-contract";

export const REPORTING_FEED_VERSION = "1.0" as const;
export const REPORTING_RECORD_TYPES = [
  "customer_profile", "segment_membership", "commercial_measurement",
  "nurture_outcome", "retention_measurement", "experiment_outcome",
  "acquisition_context",
] as const;
export type ReportingRecordType = (typeof REPORTING_RECORD_TYPES)[number];

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_RECORDS = 500;

export type ReportingRecord = {
  type: ReportingRecordType;
  externalId: string;
  version: string;
  observedAt: string;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  subjectRef: string | null;
  productRef: string | null;
  segmentRef: string | null;
  campaignRef: string | null;
  experimentRef: string | null;
  transactionRef: string | null;
  metricRef: string | null;
  status: string | null;
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  unit: string | null;
  currency: string | null;
  basis: string | null;
  withdrawn: boolean;
  backfill: boolean;
  correctsExternalId: string | null;
  correctsVersion: string | null;
  attributes: Record<string, unknown>;
  payloadHash: string;
};

export type ReportingFeed = {
  version: typeof REPORTING_FEED_VERSION;
  sourceSystem: EventIngestSource;
  sourceCompanyId: string;
  generatedAt: string;
  cursor: string | null;
  nextCursor: string | null;
  hasMore: boolean;
  records: ReportingRecord[];
};

type Result = { ok: true; value: ReportingFeed } | { ok: false; errors: { field: string; message: string }[] };

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max = 200) => {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean && clean.length <= max ? clean : null;
};
const ref = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null;
  const clean = text(value);
  return clean && ID.test(clean) ? clean : null;
};
const instant = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
};
const numeric = (value: unknown) => value === null || value === undefined
  ? null : typeof value === "number" && Number.isFinite(value) ? value : NaN;
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable)
  : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, stable(child)]))
    : value;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

export function validateReportingFeed(input: unknown): Result {
  const errors: { field: string; message: string }[] = [];
  const body = object(input);
  if (!body) return { ok: false, errors: [{ field: "body", message: "must be a JSON object" }] };
  if (body.version !== REPORTING_FEED_VERSION) errors.push({ field: "version", message: `must be ${REPORTING_FEED_VERSION}` });
  const sourceSystem = EVENT_INGEST_SOURCES.includes(body.sourceSystem as EventIngestSource) ? body.sourceSystem as EventIngestSource : null;
  if (!sourceSystem) errors.push({ field: "sourceSystem", message: "must be gu or gs" });
  const sourceCompanyId = ref(body.sourceCompanyId);
  if (!sourceCompanyId) errors.push({ field: "sourceCompanyId", message: "must be a stable source tenant ID" });
  const generatedAt = instant(body.generatedAt);
  if (!generatedAt) errors.push({ field: "generatedAt", message: "must be an ISO-8601 instant" });
  const cursor = body.cursor === null || body.cursor === undefined ? null : text(body.cursor, 500);
  const nextCursor = body.nextCursor === null || body.nextCursor === undefined ? null : text(body.nextCursor, 500);
  if (body.cursor !== null && body.cursor !== undefined && !cursor) errors.push({ field: "cursor", message: "is invalid" });
  if (body.nextCursor !== null && body.nextCursor !== undefined && !nextCursor) errors.push({ field: "nextCursor", message: "is invalid" });
  if (typeof body.hasMore !== "boolean") errors.push({ field: "hasMore", message: "must be boolean" });
  if (!Array.isArray(body.records)) errors.push({ field: "records", message: "must be an array" });
  else if (body.records.length > MAX_RECORDS) errors.push({ field: "records", message: `cannot exceed ${MAX_RECORDS} records per page` });

  const records: ReportingRecord[] = [];
  if (Array.isArray(body.records) && body.records.length <= MAX_RECORDS) body.records.forEach((raw, index) => {
    const row = object(raw);
    if (!row) { errors.push({ field: `records[${index}]`, message: "must be an object" }); return; }
    const type = REPORTING_RECORD_TYPES.includes(row.type as ReportingRecordType) ? row.type as ReportingRecordType : null;
    const externalId = ref(row.externalId);
    const version = ref(row.version);
    const observedAt = instant(row.observedAt);
    const effectiveFrom = row.effectiveFrom === null || row.effectiveFrom === undefined ? null : instant(row.effectiveFrom);
    const effectiveTo = row.effectiveTo === null || row.effectiveTo === undefined ? null : instant(row.effectiveTo);
    const attributes = row.attributes === undefined ? {} : object(row.attributes);
    const refs = {
      subjectRef: ref(row.subjectRef), productRef: ref(row.productRef), segmentRef: ref(row.segmentRef),
      campaignRef: ref(row.campaignRef), experimentRef: ref(row.experimentRef), transactionRef: ref(row.transactionRef),
      metricRef: ref(row.metricRef),
    };
    const value = numeric(row.value), numerator = numeric(row.numerator), denominator = numeric(row.denominator);
    const currency = row.currency === null || row.currency === undefined ? null : text(row.currency, 3)?.toUpperCase() ?? null;
    const withdrawn = row.withdrawn === undefined ? false : row.withdrawn;
    const backfill = row.backfill === undefined ? false : row.backfill;
    const correctsExternalId = ref(row.correctsExternalId);
    const correctsVersion = ref(row.correctsVersion);
    const field = `records[${index}]`;
    if (!type) errors.push({ field: `${field}.type`, message: `must be one of ${REPORTING_RECORD_TYPES.join(", ")}` });
    if (!externalId) errors.push({ field: `${field}.externalId`, message: "must be a stable source record ID" });
    if (!version) errors.push({ field: `${field}.version`, message: "must identify the source record version" });
    if (!observedAt) errors.push({ field: `${field}.observedAt`, message: "must be an ISO-8601 instant" });
    if (row.effectiveFrom != null && !effectiveFrom) errors.push({ field: `${field}.effectiveFrom`, message: "must be an ISO-8601 instant" });
    if (row.effectiveTo != null && !effectiveTo) errors.push({ field: `${field}.effectiveTo`, message: "must be an ISO-8601 instant" });
    if (!attributes) errors.push({ field: `${field}.attributes`, message: "must be an object" });
    for (const [name, parsed] of Object.entries(refs)) if (row[name] != null && !parsed) errors.push({ field: `${field}.${name}`, message: "must be a stable reference" });
    if ([value, numerator, denominator].some(Number.isNaN)) errors.push({ field, message: "value, numerator and denominator must be finite numbers" });
    if (denominator !== null && denominator < 0) errors.push({ field: `${field}.denominator`, message: "cannot be negative" });
    if (currency && !CURRENCY.test(currency)) errors.push({ field: `${field}.currency`, message: "must be an ISO currency" });
    if (typeof withdrawn !== "boolean") errors.push({ field: `${field}.withdrawn`, message: "must be boolean when supplied" });
    if (typeof backfill !== "boolean") errors.push({ field: `${field}.backfill`, message: "must be boolean when supplied" });
    if (row.correctsExternalId != null && !correctsExternalId) errors.push({ field: `${field}.correctsExternalId`, message: "must be a stable source record ID" });
    if (row.correctsVersion != null && !correctsVersion) errors.push({ field: `${field}.correctsVersion`, message: "must identify the corrected source version" });
    if ((correctsExternalId && !correctsVersion) || (!correctsExternalId && correctsVersion)) errors.push({ field, message: "correctsExternalId and correctsVersion must be supplied together" });
    if (type === "segment_membership" && (!refs.subjectRef || !refs.segmentRef)) errors.push({ field, message: "segment membership requires subjectRef and segmentRef" });
    if (type === "experiment_outcome" && !refs.experimentRef) errors.push({ field, message: "experiment outcomes require experimentRef" });
    if ((type === "commercial_measurement" || type === "retention_measurement") && (!refs.metricRef || !text(row.unit) || !text(row.basis, 500))) {
      errors.push({ field, message: `${type} requires metricRef, unit and reporting basis` });
    }
    if (errors.some((error) => error.field === field || error.field.startsWith(`${field}.`)) || !type || !externalId || !version || !observedAt || !attributes) return;
    const normalized = {
      type, externalId, version, observedAt, effectiveFrom, effectiveTo,
      ...refs, status: text(row.status), value, numerator, denominator,
      unit: text(row.unit, 80), currency, basis: text(row.basis, 500),
      withdrawn: withdrawn === true, backfill: backfill === true,
      correctsExternalId, correctsVersion, attributes,
    };
    records.push({ ...normalized, payloadHash: hash(normalized) });
  });
  if (errors.length || !sourceSystem || !sourceCompanyId || !generatedAt || typeof body.hasMore !== "boolean") return { ok: false, errors };
  return { ok: true, value: {
    version: REPORTING_FEED_VERSION, sourceSystem, sourceCompanyId, generatedAt,
    cursor, nextCursor, hasMore: body.hasMore, records,
  } };
}
