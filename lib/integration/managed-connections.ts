import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const INTEGRATION_SOURCES = ["gu", "gs"] as const;
export const CONNECTION_CAPABILITIES = [
  "event_write", "reporting_read", "schema_read", "actuals_read", "intelligence_read",
] as const;

export type IntegrationSource = (typeof INTEGRATION_SOURCES)[number];
export type ConnectionCapability = (typeof CONNECTION_CAPABILITIES)[number];

const CLIENT = /^[a-z0-9_-]+$/;
const COMPANY = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const CURRENCY = /^[A-Z]{3}$/;
const TIMEZONE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+$/;

export type ConnectionInput = {
  clientId: string;
  sourceSystem: IntegrationSource;
  sourceCompanyId: string;
  displayName: string | null;
  environment: "local" | "staging" | "production";
  endpointUrl: string | null;
  reportingTimezone: string | null;
  currency: string | null;
  capabilities: ConnectionCapability[];
};

export function parseConnectionInput(input: unknown):
  | { ok: true; value: ConnectionInput }
  | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "body must be a JSON object" };
  const body = input as Record<string, unknown>;
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const sourceSystem = INTEGRATION_SOURCES.includes(body.sourceSystem as IntegrationSource)
    ? body.sourceSystem as IntegrationSource : null;
  const sourceCompanyId = typeof body.sourceCompanyId === "string" ? body.sourceCompanyId.trim() : "";
  const environment = ["local", "staging", "production"].includes(String(body.environment))
    ? body.environment as ConnectionInput["environment"] : "staging";
  const displayName = typeof body.displayName === "string" && body.displayName.trim()
    ? body.displayName.trim().slice(0, 120) : null;
  const reportingTimezone = typeof body.reportingTimezone === "string" && body.reportingTimezone.trim()
    ? body.reportingTimezone.trim() : null;
  const currency = typeof body.currency === "string" && body.currency.trim()
    ? body.currency.trim().toUpperCase() : null;
  const capabilities = Array.isArray(body.capabilities)
    ? [...new Set(body.capabilities.filter((item): item is ConnectionCapability =>
      CONNECTION_CAPABILITIES.includes(item as ConnectionCapability)))] : [];

  if (!CLIENT.test(clientId)) return { ok: false, error: "clientId must be a claimed GT handle" };
  if (!sourceSystem) return { ok: false, error: "sourceSystem must be gu or gs" };
  if (!COMPANY.test(sourceCompanyId)) return { ok: false, error: "sourceCompanyId is required and contains unsupported characters" };
  if (reportingTimezone && !TIMEZONE.test(reportingTimezone)) return { ok: false, error: "reportingTimezone must be an IANA timezone" };
  if (reportingTimezone) {
    try { new Intl.DateTimeFormat("en", { timeZone: reportingTimezone }).format(new Date()); }
    catch { return { ok: false, error: "reportingTimezone is not a recognized IANA timezone" }; }
  }
  if (currency && !CURRENCY.test(currency)) return { ok: false, error: "currency must be a three-letter ISO currency" };

  let endpointUrl: string | null = null;
  if (typeof body.endpointUrl === "string" && body.endpointUrl.trim()) {
    try {
      const parsed = new URL(body.endpointUrl.trim());
      if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        return { ok: false, error: "endpointUrl cannot contain credentials, query parameters or fragments" };
      }
      endpointUrl = parsed.toString().replace(/\/$/, "");
    } catch { return { ok: false, error: "endpointUrl must be an absolute URL" }; }
  }

  return { ok: true, value: {
    clientId, sourceSystem, sourceCompanyId, displayName, environment,
    endpointUrl, reportingTimezone, currency, capabilities,
  } };
}

export function integrationSecretHash(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function issueIntegrationSecret(source: IntegrationSource): { secret: string; prefix: string; hash: string } {
  const prefix = `gt_${source}_${randomBytes(4).toString("hex")}`;
  const secret = `${prefix}_${randomBytes(32).toString("base64url")}`;
  return { secret, prefix, hash: integrationSecretHash(secret) };
}

function encryptionKey(): Buffer | null {
  const raw = process.env.INTEGRATION_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  try {
    const decoded = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    return decoded.length === 32 ? decoded : null;
  } catch { return null; }
}

export function encryptIntegrationSecret(secret: string): string | null {
  const key = encryptionKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptIntegrationSecret(value: string): string | null {
  const key = encryptionKey();
  const parts = value.split(".");
  if (!key || parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1], "base64url"));
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], "base64url")), decipher.final(),
    ]).toString("utf8");
  } catch { return null; }
}

export function approvedEndpoint(value: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try { url = new URL(value); }
  catch { return { ok: false, error: "endpoint is not a valid URL" }; }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && local)) {
    return { ok: false, error: "production integration endpoints must use HTTPS" };
  }
  if (url.username || url.password) return { ok: false, error: "endpoint URLs cannot contain credentials" };
  const allowed = (process.env.INTEGRATION_ALLOWED_ORIGINS ?? "").split(",")
    .map((item) => item.trim()).filter(Boolean);
  if (!local && !allowed.includes(url.origin)) {
    return { ok: false, error: "endpoint origin is not in INTEGRATION_ALLOWED_ORIGINS" };
  }
  return { ok: true, url };
}

export function maskedCredential(prefix: string | null | undefined): string | null {
  return prefix ? `${prefix}_••••••••` : null;
}
