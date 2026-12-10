/**
 * Journey-driven period projection. Never derive custom counts, rates or costs.
 * A missing/unsafe number remains null; zero remains zero. The function began
 * on By Round, but month and week cuts carry the same metric object and must
 * obey the same client-specific journey contract.
 */
const CORE = Object.freeze({
  impressions: "impr", clicks: "clicks", leads: "leads",
  attendance: "att", preview_purchases: "prevBuy", middle_purchases: "midBuy",
});

/** @param {unknown} value */
export function roundNumber(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * @typedef {{metric: string, metric_key: string, client_id: string|null,
 * source: string, event_type: string|null, is_core: boolean}} Vocabulary
 * @param {{
 * stages: import("./data").Stage[], vocabulary: Vocabulary[], clientId: string,
 * sourceKeepsSpend: boolean,
 * baseline: import("./data").Cut|null, total: import("./data").Cut|null,
 * cuts: import("./data").Cut[]
 * }} input
 */
export function projectJourneyPeriod(input) {
  const stages = [...input.stages].sort((a, b) => a.stage_order - b.stage_order);
  const definitions = stages.map((s) => {
    const name = s.stage_metric ?? "";
    const core = Object.hasOwn(CORE, name) ? /** @type {Record<string,string>} */ (CORE)[name] : undefined;
    const candidates = input.vocabulary.filter((v) =>
      v.metric === s.stage_metric && (v.client_id === null || v.client_id === input.clientId));
    const declared = candidates.length === 1 ? candidates[0] : null;
    let reason = "";
    if (!core) {
      if (!declared) reason = "measurement mapping is missing or ambiguous";
      else if (declared.is_core || !["ads", "events"].includes(declared.source)
        || !declared.metric_key || ["spend", "reach", "freq", "prevRev", "midRev", "prevPrice", "midPrice", "rev",
          "ctr", "leadgen", "attPct", "prevPct", "midPct", "cpm", "cpc", "cpl", "cpAtt",
          "cpa", "prevAov", "prevRoas", "midAov", "midRoas", "roas", ...Object.values(CORE)].includes(declared.metric_key))
        reason = "measurement mapping cannot be used safely";
      else if (input.vocabulary.filter((v) => !v.is_core
        && (v.client_id === null || v.client_id === input.clientId)
        && v.metric_key === declared.metric_key).length > 1)
        reason = "multiple declarations contribute to this measurement";
      else if (declared.source === "events" && declared.event_type === "sale")
        reason = "custom sale counts are unavailable because round credit may differ from the configured attribution";
      else if (declared.source === "events" && !declared.event_type)
        reason = "event type is not configured";
      else if (declared.source === "ads" && !input.sourceKeepsSpend)
        reason = "custom ads counts are unavailable with this source filter";
    }
    return {
      key: `journey:${s.stage_order}:${s.stage_slug}`,
      label: s.stage_name,
      metricKey: core ?? declared?.metric_key ?? null,
      reason,
    };
  });
  /** @param {import("./data").Cut|null} cut */
  const project = (cut) => {
    if (!cut) return null;
    const raw = /** @type {Record<string,unknown>} */ (cut.m ?? {});
    /** @type {{spend: number|null} & Record<string,number|null>} */
    const m = { spend: roundNumber(raw.spend) };
    for (const d of definitions)
      m[d.key] = d.reason || !d.metricKey ? null : roundNumber(raw[d.metricKey]);
    return { ...cut, m };
  };
  return {
    rows: [
      { key: "spend", label: "Ads Spent", fmt: /** @type {const} */ ("m") },
      ...definitions.map((d) => ({ key: d.key, label: d.label, fmt: /** @type {const} */ ("i") })),
    ],
    choices: definitions.map((d) => ({ key: d.key, label: d.label, metricKey: d.metricKey })),
    unavailable: definitions.filter((d) => d.reason).map((d) => `${d.label}: ${d.reason}.`),
    baseline: project(input.baseline),
    total: project(input.total),
    cuts: input.cuts.map((c) => project(c)).filter((c) => c !== null),
  };
}

/** Backwards-compatible name for existing round/reporting callers. */
export const projectRoundJourney = projectJourneyPeriod;

/**
 * Add the standard calculated spine to By Round without losing the configured
 * journey rows. The database already returns the same metric object for month
 * and round cuts; projectRoundJourney deliberately narrows it to safe journey
 * values. This display projection puts the verified raw calculations back and
 * suppresses rows that do not exist for this client, so a custom journey does
 * not acquire a wall of irrelevant Shely-only blanks.
 *
 * @param {ReturnType<typeof projectRoundJourney>} projection
 * @param {{
 * stages: import("./data").Stage[],
 * baseline: import("./data").Cut|null,
 * total: import("./data").Cut|null,
 * cuts: import("./data").Cut[],
 * spine: Array<{group:string}|{key:string,label:string,fmt:import("./spine").Fmt,highlight?:boolean}>
 * }} input
 */
export function completeJourneySpine(projection, input) {
  const rawCuts = [input.baseline, input.total, ...input.cuts].filter(Boolean);
  const hasValue = (key) => rawCuts.some((cut) => {
    const value = cut?.m?.[key];
    return value !== null && value !== undefined;
  });
  const configuredCore = new Set(input.stages.flatMap((stage) => {
    const key = /** @type {Record<string,string>} */ (CORE)[stage.stage_metric ?? ""];
    return key ? [key] : [];
  }));

  /** @type {Array<{group:string}|{key:string,label:string,fmt:import("./spine").Fmt,highlight?:boolean}>} */
  const rows = [{ group: "Metrics" }, ...projection.rows];
  let group = "Metrics";
  /** @type {Array<{key:string,label:string,fmt:import("./spine").Fmt,highlight?:boolean}>} */
  let pending = [];
  const flush = () => {
    if (!pending.length) return;
    if (group !== "Metrics") rows.push({ group });
    rows.push(...pending);
    pending = [];
  };
  for (const row of input.spine) {
    if ("group" in row) {
      flush();
      group = row.group;
      continue;
    }
    // Spend and configured core stages are already present above under their
    // client-supplied names. Everything else follows the ordinary spine order.
    if (row.key === "spend" || configuredCore.has(row.key) || !hasValue(row.key)) continue;
    pending.push(row);
  }
  flush();

  /** @param {import("./data").Cut|null} raw @param {any} projected */
  const merge = (raw, projected) => raw && projected
    ? { ...projected, m: { ...(raw.m ?? {}), ...(projected.m ?? {}) } }
    : projected;
  const byKey = new Map(input.cuts.map((cut) => [cut.cut_key, cut]));
  return {
    rows,
    baseline: merge(input.baseline, projection.baseline),
    total: merge(input.total, projection.total),
    cuts: projection.cuts.map((cut) => merge(byKey.get(cut.cut_key) ?? null, cut)),
  };
}

/** Backwards-compatible name for existing round callers. */
export const completeRoundSpine = completeJourneySpine;

/**
 * Adapt projected cells to the existing chart's outcome slot without re-reading
 * or calculating any measurement.
 * @param {ReturnType<typeof projectRoundJourney>} projection
 * @param {string} key
 */
export function journeyPlotCuts(projection, key) {
  return projection.cuts.map((c) => ({
    ...c, m: { spend: c.m.spend, leads: c.m[key] ?? null },
  }));
}


/** Backwards-compatible name for existing round callers. */
export const roundPlotCuts = journeyPlotCuts;
