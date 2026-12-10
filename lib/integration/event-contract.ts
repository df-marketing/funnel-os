import { createHash } from "node:crypto";
import { normEmail, normPhone } from "@/lib/import/identity";

export const EVENT_CONTRACT_VERSION = "1.1" as const;
export const SUPPORTED_EVENT_CONTRACT_VERSIONS = ["1.0", EVENT_CONTRACT_VERSION] as const;
export const EVENT_INGEST_SOURCES = ["gu", "gs"] as const;
export const BUSINESS_EVENT_KINDS = [
  "enquiry", "acquisition", "purchase", "audit",
  "crm_progression", "qualification", "nurture", "refund", "retention",
] as const;

export type EventIngestSource = (typeof EVENT_INGEST_SOURCES)[number];
export type BusinessEventKind = (typeof BUSINESS_EVENT_KINDS)[number];
export type EventContractVersion = (typeof SUPPORTED_EVENT_CONTRACT_VERSIONS)[number];

export type IntegrationBusinessEvent = {
  originSystem: EventIngestSource;
  originEventId: string;
  kind: BusinessEventKind;
  name: string | null;
  occurredAt: string;
  subject: { key: string; email: string | null; phone: string | null };
  productRef: string | null;
  stageRef: string | null;
  roundId: string | null;
  amount: number | null;
  currency: string | null;
  transactionRef: string | null;
  reversesTransactionRef: string | null;
  correctsOriginEventId: string | null;
  attributes: Record<string, unknown>;
};

export type EventIngestEnvelope = {
  version: EventContractVersion;
  sourceSystem: EventIngestSource;
  sourceCompanyId: string;
  clientId: string;
  deliveryId: string;
  event: IntegrationBusinessEvent;
  payloadHash: string;
};

export type EventContractError = { field: string; message: string };
export type EventContractResult =
  | { ok: true; value: EventIngestEnvelope }
  | { ok: false; errors: EventContractError[] };

const CLIENT_ID = /^[a-z0-9_-]+$/;
const CURRENCY = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned && cleaned.length <= max ? cleaned : null;
}

function isoInstant(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, stable(child)]),
    );
  }
  return value;
}

/** Hash the logical fact, excluding transport identity so a GS relay cannot double-count a GU fact. */
export function logicalPayloadHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

export function validateEventEnvelope(input: unknown): EventContractResult {
  const errors: EventContractError[] = [];
  const body = record(input);
  if (!body) return { ok: false, errors: [{ field: "body", message: "must be a JSON object" }] };

  const version = SUPPORTED_EVENT_CONTRACT_VERSIONS.includes(body.version as EventContractVersion)
    ? body.version as EventContractVersion
    : null;
  if (!version) errors.push({ field: "version", message: `unsupported contract version; expected ${SUPPORTED_EVENT_CONTRACT_VERSIONS.join(" or ")}` });

  const sourceSystem = EVENT_INGEST_SOURCES.includes(body.sourceSystem as EventIngestSource)
    ? body.sourceSystem as EventIngestSource
    : null;
  if (!sourceSystem) errors.push({ field: "sourceSystem", message: "must be 'gu' or 'gs'" });

  const sourceCompanyId = text(body.sourceCompanyId, 200);
  if (!sourceCompanyId || !ID.test(sourceCompanyId)) {
    errors.push({ field: "sourceCompanyId", message: "is required and contains unsupported characters" });
  }

  const clientId = text(body.clientId, 100);
  if (!clientId || !CLIENT_ID.test(clientId)) {
    errors.push({ field: "clientId", message: "must be the claimed GT handle" });
  }

  const deliveryId = text(body.deliveryId, 200);
  if (!deliveryId || !ID.test(deliveryId)) {
    errors.push({ field: "deliveryId", message: "is required for transport receipt reconciliation" });
  }

  const rawEvent = record(body.event);
  if (!rawEvent) {
    errors.push({ field: "event", message: "must be a JSON object" });
    return { ok: false, errors };
  }

  const originSystem = EVENT_INGEST_SOURCES.includes(rawEvent.originSystem as EventIngestSource)
    ? rawEvent.originSystem as EventIngestSource
    : null;
  if (!originSystem) errors.push({ field: "event.originSystem", message: "must be 'gu' or 'gs'" });
  if (sourceSystem === "gu" && originSystem && originSystem !== "gu") {
    errors.push({ field: "event.originSystem", message: "GU may originate GU events only" });
  }

  const originEventId = text(rawEvent.originEventId, 200);
  if (!originEventId || !ID.test(originEventId)) {
    errors.push({ field: "event.originEventId", message: "is required and must remain stable across delivery paths" });
  }

  const kind = BUSINESS_EVENT_KINDS.includes(rawEvent.kind as BusinessEventKind)
    ? rawEvent.kind as BusinessEventKind
    : null;
  if (!kind) errors.push({ field: "event.kind", message: `must be one of: ${BUSINESS_EVENT_KINDS.join(", ")}` });
  if (version === "1.0" && kind && !["enquiry", "acquisition", "purchase", "audit"].includes(kind)) {
    errors.push({ field: "event.kind", message: "contract 1.0 supports enquiry, acquisition, purchase or audit only" });
  }

  const occurredAt = isoInstant(rawEvent.occurredAt);
  if (!occurredAt) errors.push({ field: "event.occurredAt", message: "must be an ISO-8601 timestamp with a date and time" });

  const rawSubject = record(rawEvent.subject);
  const subjectKey = rawSubject ? text(rawSubject.key, 200) : null;
  if (!subjectKey || !ID.test(subjectKey)) {
    errors.push({ field: "event.subject.key", message: "is required; names are not stable identity" });
  }
  const rawEmail = rawSubject ? text(rawSubject.email, 320) : null;
  const rawPhone = rawSubject ? text(rawSubject.phone, 40) : null;
  const email = normEmail(rawEmail);
  const phone = normPhone(rawPhone);
  if (rawEmail && !email) errors.push({ field: "event.subject.email", message: "is not a valid email address" });
  if (rawPhone && !phone) errors.push({ field: "event.subject.phone", message: "cannot be normalized safely" });
  if (kind !== "audit" && !email && !phone) {
    errors.push({ field: "event.subject", message: "a measured person event needs a valid email or phone" });
  }

  const amount = rawEvent.amount === null || rawEvent.amount === undefined
    ? null
    : typeof rawEvent.amount === "number" && Number.isFinite(rawEvent.amount) && rawEvent.amount >= 0
      ? rawEvent.amount
      : NaN;
  if (Number.isNaN(amount)) errors.push({ field: "event.amount", message: "must be a non-negative number" });
  const currencyText = text(rawEvent.currency, 3)?.toUpperCase() ?? null;
  if (currencyText && !CURRENCY.test(currencyText)) errors.push({ field: "event.currency", message: "must be a three-letter ISO currency" });
  if ((kind === "purchase" || kind === "refund") && (amount === null || !currencyText)) {
    errors.push({ field: "event.amount", message: `${kind} requires amount and currency` });
  }
  if (kind !== "purchase" && kind !== "refund" && amount !== null) {
    errors.push({ field: "event.amount", message: "money is accepted only on purchase or refund events" });
  }

  const transactionRef = rawEvent.transactionRef === null || rawEvent.transactionRef === undefined
    ? null : text(rawEvent.transactionRef, 200);
  if (rawEvent.transactionRef && (!transactionRef || !ID.test(transactionRef))) {
    errors.push({ field: "event.transactionRef", message: "must be a stable authoritative transaction ID" });
  }
  const reversesTransactionRef = rawEvent.reversesTransactionRef === null || rawEvent.reversesTransactionRef === undefined
    ? null : text(rawEvent.reversesTransactionRef, 200);
  if (rawEvent.reversesTransactionRef && (!reversesTransactionRef || !ID.test(reversesTransactionRef))) {
    errors.push({ field: "event.reversesTransactionRef", message: "must name the authoritative purchase transaction" });
  }
  if (version === "1.1" && kind === "purchase" && !transactionRef) {
    errors.push({ field: "event.transactionRef", message: "contract 1.1 purchases require an authoritative transaction ID" });
  }
  if (kind === "refund" && (!transactionRef || !reversesTransactionRef)) {
    errors.push({ field: "event.transactionRef", message: "refund requires its own transactionRef and reversesTransactionRef" });
  }
  if ((kind === "crm_progression" || kind === "qualification") && !text(rawEvent.stageRef, 200)) {
    errors.push({ field: "event.stageRef", message: `${kind} requires the source stage reference` });
  }

  const correctsOriginEventId = rawEvent.correctsOriginEventId === null || rawEvent.correctsOriginEventId === undefined
    ? null
    : text(rawEvent.correctsOriginEventId, 200);
  if (rawEvent.correctsOriginEventId && (!correctsOriginEventId || !ID.test(correctsOriginEventId))) {
    errors.push({ field: "event.correctsOriginEventId", message: "must be a stable producer event ID" });
  }
  if (correctsOriginEventId && correctsOriginEventId === originEventId) {
    errors.push({ field: "event.correctsOriginEventId", message: "a correction needs a new originEventId" });
  }

  const attributes = rawEvent.attributes === undefined ? {} : record(rawEvent.attributes);
  if (!attributes) errors.push({ field: "event.attributes", message: "must be a JSON object" });
  if (errors.length || !sourceSystem || !sourceCompanyId || !clientId || !deliveryId ||
      !version || !originSystem || !originEventId || !kind || !occurredAt || !subjectKey || !attributes) {
    return { ok: false, errors };
  }

  const event: IntegrationBusinessEvent = {
    originSystem,
    originEventId,
    kind,
    name: text(rawEvent.name, 200),
    occurredAt,
    subject: { key: subjectKey, email, phone },
    productRef: text(rawEvent.productRef, 200),
    stageRef: text(rawEvent.stageRef, 200),
    roundId: text(rawEvent.roundId, 200),
    amount,
    currency: currencyText,
    transactionRef,
    reversesTransactionRef,
    correctsOriginEventId,
    attributes,
  };
  // Contract 1.0 hashes must remain byte-for-byte compatible with facts that
  // were accepted before 1.1 added transaction lineage fields.
  const logicalEvent = version === "1.0"
    ? (({ transactionRef: _transactionRef, reversesTransactionRef: _reversesTransactionRef, ...legacy }) => legacy)(event)
    : event;
  const logical = { version, clientId, event: logicalEvent };
  return {
    ok: true,
    value: {
      version,
      sourceSystem,
      sourceCompanyId,
      clientId,
      deliveryId,
      event,
      payloadHash: logicalPayloadHash(logical),
    },
  };
}
