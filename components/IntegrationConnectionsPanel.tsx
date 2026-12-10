"use client";

import { useEffect, useMemo, useState } from "react";

type Source = "gu" | "gs";
type Capability = "event_write" | "reporting_read" | "schema_read" | "actuals_read" | "intelligence_read";
type Mapping = { mapping_id: string; entity_type: string; external_id: string; gt_reference: string; mapping_version: number };
type Binding = {
  source_system: Source;
  source_company_id: string;
  display_name: string | null;
  environment: "local" | "staging" | "production";
  endpoint_url: string | null;
  reporting_timezone: string | null;
  currency: string | null;
  capabilities: Capability[];
  enabled: boolean;
  validation_status: "not_validated" | "valid" | "invalid";
  last_validated_at: string | null;
  validation_error: string | null;
  credentials: { capability: Capability; masked: string | null; issued_at: string; last_used_at: string | null }[];
  streams: { stream_key: string; last_success_at: string | null; pending_count: number; failed_count: number; discrepancy_count: number; last_error: string | null }[];
  mappings: Mapping[];
};
type DiagnosticEvent = { business_event_id: string; origin_system: Source; origin_event_id: string; event_kind: string; occurred_at: string; received_at: string; projection_status: string; resolved_round_id: string | null; amount: number | null; currency: string | null };
type DiagnosticReceipt = { receipt_id: string; transport_source: Source; delivery_id: string; result: string; detail: string | null; received_at: string };
type Payload = { ok: boolean; clientId: string; gt: { baseUrl: string; eventEndpoint: string; contractVersion: string }; bindings: Binding[]; diagnostics: { events: DiagnosticEvent[]; receipts: DiagnosticReceipt[]; pending: number; counted: number; conflicts: number }; error?: string };

const SOURCE_LABEL: Record<Source, string> = { gu: "GroundUp", gs: "GroundStream" };
const CAPABILITIES: { key: Capability; label: string }[] = [
  { key: "event_write", label: "Measured event writes" },
  { key: "reporting_read", label: "Reporting intelligence reads" },
  { key: "schema_read", label: "Journey schema" },
  { key: "actuals_read", label: "GT actuals" },
  { key: "intelligence_read", label: "Versioned intelligence" },
];

function blank(source: Source): Binding {
  return {
    source_system: source, source_company_id: "", display_name: null,
    environment: source === "gs" ? "staging" : "production", endpoint_url: null,
    reporting_timezone: "Asia/Kuala_Lumpur", currency: null,
    capabilities: source === "gs" ? ["event_write", "reporting_read"] : ["schema_read", "actuals_read", "intelligence_read"],
    enabled: false, validation_status: "not_validated", last_validated_at: null,
    validation_error: null, credentials: [], streams: [], mappings: [],
  };
}

export function IntegrationConnectionsPanel({ clientId }: { clientId: string }) {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [forms, setForms] = useState<Record<Source, Binding>>({ gu: blank("gu"), gs: blank("gs") });
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [reportingSecret, setReportingSecret] = useState<Record<Source, string>>({ gu: "", gs: "" });
  const [mappingDraft, setMappingDraft] = useState<Record<Source, { entityType: string; externalId: string; gtReference: string }>>({
    gu: { entityType: "stage", externalId: "", gtReference: "" },
    gs: { entityType: "stage", externalId: "", gtReference: "" },
  });

  const load = async () => {
    const response = await fetch(`/api/integration/connections?clientId=${encodeURIComponent(clientId)}`, { cache: "no-store" });
    const body = await response.json() as Payload;
    setPayload(body);
    if (body.ok) setForms({
      gu: body.bindings.find((item) => item.source_system === "gu") ?? blank("gu"),
      gs: body.bindings.find((item) => item.source_system === "gs") ?? blank("gs"),
    });
  };
  useEffect(() => { void load(); }, [clientId]);

  const request = async (source: Source, action: string, extra: Record<string, unknown> = {}) => {
    const form = forms[source];
    setBusy(`${source}:${action}`); setMessage(null); setIssuedSecret(null);
    try {
      const response = await fetch("/api/integration/connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action, clientId, sourceSystem: source, sourceCompanyId: form.source_company_id,
          displayName: form.display_name, environment: form.environment,
          endpointUrl: form.endpoint_url, reportingTimezone: form.reporting_timezone,
          currency: form.currency, capabilities: form.capabilities, ...extra,
        }),
      });
      const body = await response.json() as { ok: boolean; code: string; error?: string; secret?: string; warning?: string };
      if (!body.ok) throw new Error(body.error ?? body.code);
      if (body.secret) setIssuedSecret(body.secret);
      setMessage(body.warning ?? body.code.replaceAll("_", " "));
      if (action === "save_reporting_key") setReportingSecret((old) => ({ ...old, [source]: "" }));
      if (action === "save_mapping") setMappingDraft((old) => ({ ...old, [source]: { ...old[source], externalId: "", gtReference: "" } }));
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Request failed"); }
    finally { setBusy(null); }
  };

  const update = (source: Source, patch: Partial<Binding>) => setForms((old) => ({
    ...old, [source]: { ...old[source], ...patch },
  }));
  const gt = payload?.gt;
  const canCopy = useMemo(() => typeof navigator !== "undefined" && Boolean(navigator.clipboard), []);
  const copy = async (text: string) => { if (canCopy) await navigator.clipboard.writeText(text); setMessage("Copied"); };

  if (!payload) return <p className="dim">Loading integration configuration…</p>;
  if (!payload.ok) return <div className="notice"><span className="ico">!</span><div><b>Integration setup is unavailable.</b><br />{payload.error ?? "Apply the managed connections migration first."}</div></div>;

  return <div className="integration-pane">
    <div className="pane-head"><h1>Client integrations</h1>
      <p>Bind this claimed GT handle to GroundUp and GroundStream. Saving never activates a connection; validate it before enabling.</p></div>
    <div className="integration-owned">
      <strong>GroundTruth-owned values</strong>
      <label>Claimed client handle <span><code>{clientId}</code><button className="btn tiny ghost" onClick={() => copy(clientId)}>Copy</button></span></label>
      <label>Live base URL <span><code>{gt?.baseUrl}</code><button className="btn tiny ghost" onClick={() => copy(gt?.baseUrl ?? "")}>Copy</button></span></label>
      <label>Event receiver <span><code>{gt?.eventEndpoint}</code><button className="btn tiny ghost" onClick={() => copy(gt?.eventEndpoint ?? "")}>Copy</button></span></label>
      <small>Contract {gt?.contractVersion}. Credentials are never included in copied registration details.</small>
    </div>
    {message ? <p className="integration-message">{message}</p> : null}
    {issuedSecret ? <div className="notice warn"><span className="ico">!</span><div>
      <b>Copy this newly issued key now. It will not be shown again.</b>
      <div className="integration-secret"><code>{issuedSecret}</code><button className="btn tiny" onClick={() => copy(issuedSecret)}>Copy key</button></div>
    </div></div> : null}
    <div className="integration-grid">{(["gu", "gs"] as Source[]).map((source) => {
      const form = forms[source];
      const setCapabilities = (key: Capability, checked: boolean) => update(source, {
        capabilities: checked ? [...new Set([...form.capabilities, key])] : form.capabilities.filter((item) => item !== key),
      });
      return <section className="integration-card" key={source}>
        <div className="integration-card-head"><div><h2>{SOURCE_LABEL[source]}</h2><p>{source === "gu" ? "GU supplies its client UUID." : "GS supplies its workspace UUID and approved read endpoint."}</p></div>
          <span className={`status ${form.validation_status}`}>{form.validation_status.replaceAll("_", " ")}</span></div>
        <div className="integration-fields">
          <label>{source === "gu" ? "GU client UUID" : "GS workspace UUID"}<input value={form.source_company_id} onChange={(e) => update(source, { source_company_id: e.target.value })} placeholder="Supplied by the other system" /></label>
          <label>Display name<input value={form.display_name ?? ""} onChange={(e) => update(source, { display_name: e.target.value || null })} /></label>
          <label>Environment<select value={form.environment} onChange={(e) => update(source, { environment: e.target.value as Binding["environment"] })}><option value="local">Local</option><option value="staging">Staging</option><option value="production">Production</option></select></label>
          <label>Approved endpoint<input value={form.endpoint_url ?? ""} onChange={(e) => update(source, { endpoint_url: e.target.value || null })} placeholder="https://…" /></label>
          <label>Reporting timezone<input value={form.reporting_timezone ?? ""} onChange={(e) => update(source, { reporting_timezone: e.target.value || null })} /></label>
          <label>Currency<input value={form.currency ?? ""} maxLength={3} onChange={(e) => update(source, { currency: e.target.value.toUpperCase() || null })} placeholder="SGD" /></label>
        </div>
        <fieldset><legend>Capabilities</legend>{CAPABILITIES.map((capability) => <label key={capability.key}><input type="checkbox" checked={form.capabilities.includes(capability.key)} onChange={(e) => setCapabilities(capability.key, e.target.checked)} />{capability.label}</label>)}</fieldset>
        <div className="integration-actions">
          <button className="btn" disabled={Boolean(busy) || !form.source_company_id} onClick={() => request(source, "save")}>Save disabled</button>
          <button className="btn ghost" disabled={Boolean(busy) || !form.source_company_id} onClick={() => request(source, "validate")}>Validate connection</button>
          {form.capabilities.filter((capability) => capability !== "reporting_read").map((capability) => <button key={capability} className="btn ghost" disabled={Boolean(busy) || !form.source_company_id} onClick={() => request(source, "issue_inbound_key", { capability })}>{form.credentials.some((item) => item.capability === capability) ? `Rotate ${capability}` : `Issue ${capability}`}</button>)}
          <button className="btn" disabled={Boolean(busy) || form.validation_status !== "valid"} onClick={() => request(source, "set_enabled", { enabled: !form.enabled })}>{form.enabled ? "Disable" : "Enable"}</button>
          {form.capabilities.includes("reporting_read") ? <button className="btn ghost" disabled={Boolean(busy) || !form.enabled} onClick={() => request(source, "sync_reporting")}>Sync reporting now</button> : null}
          {form.capabilities.includes("event_write") ? <button className="btn ghost" disabled={Boolean(busy) || !form.enabled} onClick={() => request(source, "reconcile_events")}>Reconcile pending events</button> : null}
        </div>
        {form.capabilities.includes("reporting_read") ? <div className="integration-secret-input"><label>Reporting-read key supplied by {SOURCE_LABEL[source]}<input type="password" autoComplete="new-password" value={reportingSecret[source]} onChange={(e) => setReportingSecret((old) => ({ ...old, [source]: e.target.value }))} /></label><button className="btn ghost" disabled={Boolean(busy) || !reportingSecret[source]} onClick={() => request(source, "save_reporting_key", { secret: reportingSecret[source] })}>Save encrypted key</button></div> : null}
        <div className="integration-mappings">
          <div><b>Tenant mappings</b><p className="dim">Version source IDs into stable GT references. Map a source stage to an events-backed <code>journey_metrics.metric</code> (legacy <code>lead</code>/<code>attendance</code> remain supported). Product mappings must resolve to GT’s declared preview or middle sale metric so financial meaning is never guessed. Mapping changes reconcile pending evidence; they never rewrite prior source payloads.</p></div>
          <div className="integration-mapping-form">
            <select value={mappingDraft[source].entityType} onChange={(e) => setMappingDraft((old) => ({ ...old, [source]: { ...old[source], entityType: e.target.value } }))}>
              {["client", "customer", "product", "stage", "segment", "cohort", "campaign", "ad_set", "ad", "asset", "landing_page", "experiment", "event", "transaction"].map((type) => <option value={type} key={type}>{type.replaceAll("_", " ")}</option>)}
            </select>
            <input placeholder="Source ID" value={mappingDraft[source].externalId} onChange={(e) => setMappingDraft((old) => ({ ...old, [source]: { ...old[source], externalId: e.target.value } }))} />
            <input placeholder="GT reference" value={mappingDraft[source].gtReference} onChange={(e) => setMappingDraft((old) => ({ ...old, [source]: { ...old[source], gtReference: e.target.value } }))} />
            <button className="btn ghost" disabled={Boolean(busy) || !form.source_company_id || !mappingDraft[source].externalId || !mappingDraft[source].gtReference} onClick={() => request(source, "save_mapping", mappingDraft[source])}>Save mapping</button>
          </div>
          {form.mappings.length ? <div className="integration-mapping-list">{form.mappings.map((mapping) => <div key={mapping.mapping_id}>
            <span><code>{mapping.entity_type}</code> · {mapping.external_id} → <b>{mapping.gt_reference}</b> · v{mapping.mapping_version}</span>
            <button className="btn tiny ghost" disabled={Boolean(busy)} onClick={() => request(source, "retire_mapping", { mappingId: mapping.mapping_id })}>Retire</button>
          </div>)}</div> : <small className="dim">No active mappings yet.</small>}
        </div>
        <div className="integration-health"><b>{form.enabled ? "Enabled" : "Disabled"}</b><span>{form.last_validated_at ? `Checked ${new Date(form.last_validated_at).toLocaleString()}` : "Never validated"}</span>{form.validation_error ? <span className="bad">{form.validation_error}</span> : null}
          {form.credentials.map((credential) => <span key={credential.capability}>{credential.capability}: {credential.masked ?? "configured"}{credential.last_used_at ? ` · last used ${new Date(credential.last_used_at).toLocaleString()}` : " · never used"}</span>)}
          {form.streams.map((stream) => <span key={stream.stream_key}>{stream.stream_key}: {stream.last_success_at ? `last success ${new Date(stream.last_success_at).toLocaleString()}` : "never synced"} · {stream.pending_count} pending · {stream.failed_count} failed · {stream.discrepancy_count} discrepancies</span>)}
        </div>
      </section>;
    })}</div>
    <section className="integration-card integration-diagnostics">
      <div className="integration-card-head"><div><h2>Delivery and projection diagnostics</h2><p>Latest 50 canonical facts and receipts for this GT client only.</p></div>
        <span className="status">{payload.diagnostics.counted} counted · {payload.diagnostics.pending} pending · {payload.diagnostics.conflicts} conflicts</span></div>
      {payload.diagnostics.events.length ? <div className="integration-diagnostic-list">{payload.diagnostics.events.map((event) => <div key={event.business_event_id}>
        <span><b>{event.event_kind.replaceAll("_", " ")}</b> · {event.origin_system.toUpperCase()} · <code>{event.origin_event_id}</code></span>
        <span>{event.projection_status.replaceAll("_", " ")}{event.resolved_round_id ? ` · ${event.resolved_round_id}` : ""}{event.amount !== null ? ` · ${event.currency ?? ""} ${event.amount}` : ""}</span>
        <small>occurred {new Date(event.occurred_at).toLocaleString()} · received {new Date(event.received_at).toLocaleString()}</small>
      </div>)}</div> : <p className="dim">No integration facts have been received for this client.</p>}
      {payload.diagnostics.receipts.length ? <details><summary>Recent transport receipts</summary><div className="integration-diagnostic-list">{payload.diagnostics.receipts.map((receipt) => <div key={receipt.receipt_id}>
        <span><b>{receipt.result}</b> · {receipt.transport_source.toUpperCase()} · <code>{receipt.delivery_id}</code></span><small>{new Date(receipt.received_at).toLocaleString()}{receipt.detail ? ` · ${receipt.detail}` : ""}</small>
      </div>)}</div></details> : null}
    </section>
  </div>;
}
