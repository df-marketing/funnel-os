/**
 * Exercises the import pipeline against a fake database.
 *
 * These are the rules that, if they break, silently corrupt every number in the
 * app — so they get tested rather than eyeballed:
 *   - quoted CSV fields with commas and newlines survive
 *   - a renamed required column refuses the import instead of writing blanks
 *   - plus-addressed emails and reformatted phones auto-resolve to one person
 *   - name-only rows park, never guess
 *   - a UTM lead is attributed by utm; a lead without one is attributed by date
 *     window and SAYS SO on the row
 *   - a sale with no lead event has no lead round: in revenue, out of ROAS
 *   - a refund on an already-committed sale raises a restatement warning
 *
 * Run: npx tsx scripts/test-import.ts
 */

import { parseCsv, writeCsv, toNumber, toDate, toTimestamp, localDay, inferDateOrder } from "../lib/import/csv";
import { mapColumns, SOURCES } from "../lib/import/sources";
import { buildTemplate } from "../lib/import/template";
import { buildIndex, matchRow, normPhone, normEmail, stripPlus } from "../lib/import/identity";
import { attributeLead, closeRoundFor, resolveProduct, roundFromCampaign, roundOwningCampaign, resolveRoundRef } from "../lib/import/attribute";
import { planImport, commitPlan, findRoundDateConflicts, ImportError, roundForWindow } from "../lib/import/pipeline";
import { parseClarityScroll, ClarityError, sessionsFrom, deviceFromName, pageKeyOf } from "../lib/import/clarity";
import {
  curveOf, biggestDrop, ceilingOf, coverageOf, runsFor, type ScrollRun,
} from "../lib/funnel/scroll";
import { cadencesFor, resolveSpine } from "../lib/funnel/cadence";
import { cutFor, narrowToAsset, monthOf } from "../lib/funnel/cuts";
import {
  toAdRows, toReachRows, adKey, newRows, clicksFrom, num, dayOf, roundOf, scrub,
  splitReach, coarseKey,
} from "../lib/meta/insights";
import { sliceWindow } from "../lib/meta/graph";
import { resolve, ruleOk, type DimensionValue } from "../lib/funnel/rules";
import { labelOf } from "../lib/funnel/spine";
import { NO_FILTER } from "../lib/funnel/data";
import { listOf, has, toggle, keepsSpend, windowKey, joinOr } from "../lib/funnel/filters";
import { WIRED } from "../components/Shell";
import {
  niceMax, axisMax, num, chartModel, lineRuns, colX, valueY, floorY, ticksFor, TICKS, GEO,
  colWidth, chartWidth, labelChars, wrapLabel, VS_OPTIONS, vsOption, isVs, DEFAULT_OPTS, AMOUNT_OF, defaultVsFor, type VsKey,
} from "../lib/funnel/chart";
import {
  compare, movesFor, issuesIn, rankedIssues, tooThinIn, missedTargetIn, diffAssets,
  candidatesFrom, roundProgress, moveChip, MIN_SAMPLE, MIN_ASSET_OUTCOME,
  OBJECTIVE_OUTCOME, outcomeOf,
} from "../lib/funnel/analysis";

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const eq = (name: string, a: unknown, b: unknown) =>
  ok(name, JSON.stringify(a) === JSON.stringify(b), `\n       got ${JSON.stringify(a)}\n       want ${JSON.stringify(b)}`);

console.log("\nCSV");
{
  const csv = 'Day,Ad set name,"Amount spent (SGD)",Impressions\n2026-05-14,"Cold_Broad, 25-45","1,378.24",30257\n';
  const { headers, rows } = parseCsv(csv);
  eq("headers", headers, ["Day", "Ad set name", "Amount spent (SGD)", "Impressions"]);
  eq("quoted comma survives", rows[0]["Ad set name"], "Cold_Broad, 25-45");
  eq("thousands separator", toNumber(rows[0]["Amount spent (SGD)"]), 1378.24);

  const multi = parseCsv('a,b\n"line one\nline two",2\n');
  eq("embedded newline", multi.rows[0].a, "line one\nline two");
  eq("escaped quotes", parseCsv('a\n"say ""hi"""\n').rows[0].a, 'say "hi"');
  eq("BOM stripped", parseCsv('﻿a,b\n1,2\n').headers[0], "a");
  eq("day-first dates", toDate("05/06/2026"), "2026-06-05");
  eq("negative in parens", toNumber("(45.00)"), -45);

  // Resolving a parked row replays it as CSV, so writeCsv has to survive
  // everything parseCsv was careful about. A join(",") here would corrupt on
  // the way out the exact values that were protected on the way in.
  const nasty = { a: 'Cold_Broad, 25-45', b: 'say "hi"', c: "line one\nline two", d: "" };
  const back = parseCsv(writeCsv(Object.keys(nasty), [nasty])).rows[0];
  eq("csv round-trips a comma", back.a, nasty.a);
  eq("csv round-trips a quote", back.b, nasty.b);
  eq("csv round-trips a newline", back.c, nasty.c);
  eq("csv round-trips a blank", back.d, "");
}

// Every export here is written in UTC+8 and the server is not. A time with no
// zone on it moved an 8pm webinar to 4am the next morning, which silently costs
// a class its closing credit — so these are the tests that must not regress.
console.log("\nTime zone");
{
  // Zoom writes the meeting's local clock with no offset at all
  eq("zoom time is read as UTC+8", toTimestamp("05/19/2026 07:32:09 PM"), "2026-05-19T11:32:09.000Z");
  eq("24h local time", toTimestamp("2026-08-05 20:04"), "2026-08-05T12:04:00.000Z");
  eq("midnight is not noon", toTimestamp("05/19/2026 12:15:00 AM"), "2026-05-18T16:15:00.000Z");
  eq("noon is not midnight", toTimestamp("05/19/2026 12:15:00 PM"), "2026-05-19T04:15:00.000Z");

  // an explicit offset is the file telling us; never second-guess it
  eq("GHL offset is trusted", toTimestamp("2026-05-19T00:00:24+08:00"), "2026-05-18T16:00:24.000Z");
  eq("Z is trusted", toTimestamp("2026-05-19T09:00:00Z"), "2026-05-19T09:00:00.000Z");

  // date with no time = end of the LOCAL day, so a same-day sale still lands
  // after the class that closed it
  eq("date only is end of the SG day", toTimestamp("2026-05-19"), "2026-05-19T15:59:59.000Z");

  // one slash rule for dates and timestamps alike
  eq("19 can't be a month, so month-first", toDate("05/19/2026"), "2026-05-19");
  eq("19 first means day-first", toDate("19/05/2026"), "2026-05-19");
  eq("ambiguous stays day-first", toDate("05/06/2026"), "2026-06-05");
  eq("timestamp uses the same rule as the date", toTimestamp("05/06/2026 10:00")?.slice(0, 10), "2026-06-05");
  eq("impossible date is refused, not coerced", toDate("19/19/2026"), null);

  eq("junk is null, not epoch", toTimestamp("No data available."), null);

  // Instants are stored in UTC and bucketed by the LOCAL day. A 4am opt-in on
  // the 23rd is a 23rd opt-in, even though its UTC day is the 22nd — and round
  // windows are local calendar dates, so that is the clock they must share.
  eq("early morning keeps its local day", localDay("2026-05-22T19:56:17Z"), "2026-05-23");
  eq("late evening keeps its local day", localDay("2026-05-23T15:00:00Z"), "2026-05-23");
  eq("just before local midnight", localDay("2026-05-23T15:59:59Z"), "2026-05-23");
  eq("just after local midnight", localDay("2026-05-23T16:00:00Z"), "2026-05-24");

  // the bug this actually caused: nine leads filed into the previous round
  const rounds = [
    { round_id: "0526-02", client_id: "shely", start_date: "2026-05-13", end_date: "2026-05-19", session_dates: ["2026-05-19"] },
    { round_id: "0526-03", client_id: "shely", start_date: "2026-05-23", end_date: "2026-05-27", session_dates: ["2026-05-27"] },
  ];
  const dawn = attributeLead(toTimestamp("2026-05-23 03:56:17")!, null, rounds, []);
  eq("a 4am opt-in belongs to the round that opened that morning", dawn.roundId, "0526-03");
}

console.log("\nColumn mapping");
{
  const headers = ["Day", "Ad set name", "Amount spent (SGD)", "Impressions", "Reach", "Outbound clicks"];
  const { map, missing } = mapColumns(SOURCES.ads, headers);
  eq("maps aliases", map.spend, "Amount spent (SGD)");
  eq("nothing missing", missing, []);

  // Meta renames the spend column — this must break loudly
  const renamed = mapColumns(SOURCES.ads, ["Day", "Ad set name", "Impressions"], map);
  ok("renamed required column is reported missing", renamed.missing.includes("spend"));
  ok("rename is described", renamed.broken.some((b) => b.includes("Amount spent")));

  // remembered mapping wins over alias guessing
  const remembered = mapColumns(SOURCES.ads, headers, { spend: "Amount spent (SGD)", date: "Day" });
  eq("remembered mapping reused", remembered.map.date, "Day");
}

console.log("\nIdentity");
{
  eq("email lowercased/trimmed", normEmail("  MeiLin.W@Gmail.com "), "meilin.w@gmail.com");
  eq("plus alias stripped", stripPlus("meilin.w+2@gmail.com"), "meilin.w@gmail.com");
  eq("SG phone to E.164", normPhone("+65 9123 4567"), "+6591234567");
  eq("bare 8-digit SG", normPhone("91234567"), "+6591234567");
  eq("unparseable phone stays null", normPhone("n/a"), null);

  const index = buildIndex([
    { contact_id: "c1", email: "meilin.w@gmail.com", phone: "+6591234567" , client_id: "shely" },
    { contact_id: "c2", email: "j.tan@gmail.com", phone: null , client_id: "shely" },
  ]);

  eq("exact email", matchRow(index, "meilin.w@gmail.com", null, false).kind, "exact");
  const plus = matchRow(index, "meilin.w+2@gmail.com", null, false);
  eq("plus-addressed auto-resolves", plus.kind, "auto");
  eq("auto to the same person", (plus as any).contactId, "c1");
  const phone = matchRow(index, null, "+65 9123 4567", false);
  eq("reformatted phone is exact once normalised", phone.kind, "exact");

  const nameOnly = matchRow(index, null, null, false);
  eq("name-only parks", nameOnly.kind, "park");
  eq("name-only offers nothing", (nameOnly as any).bestGuess, null);

  eq("unknown buyer parks, never invented", matchRow(index, "raj@nowhere.sg", null, false).kind, "park");
  eq("unknown lead creates a contact", matchRow(index, "raj@nowhere.sg", null, true).kind, "new");
}

console.log("\nAttribution");
{
  const rounds = [
    { round_id: "0526-02", client_id: "shely", start_date: "2026-05-13", end_date: "2026-05-19", session_dates: ["2026-05-19"] },
    { round_id: "0526-03", client_id: "shely", start_date: "2026-05-23", end_date: "2026-05-27", session_dates: ["2026-05-27"] },
  ];
  const runs = [
    { ad_set: "Cold_Broad", round_id: "0526-02", date: "2026-05-14" },
    { ad_set: "Cold_Broad", round_id: "0526-03", date: "2026-05-24" },
  ];

  const utm = attributeLead("2026-05-24T09:00:00Z", "Cold_Broad", rounds, runs);
  eq("utm picks the round the ad set ran in", [utm.roundId, utm.method], ["0526-03", "utm"]);

  const win = attributeLead("2026-05-14T09:00:00Z", null, rounds, runs);
  eq("no utm falls back to date window", [win.roundId, win.method], ["0526-02", "date_window"]);

  const gap = attributeLead("2026-05-21T09:00:00Z", null, rounds, runs);
  eq("between rounds no longer infers an earlier destination", [gap.roundId, gap.method], [null, null]);

  eq("close round is the most recent attendance before purchase",
    closeRoundFor("2026-05-27T22:00:00Z", [
      { round_id: "0526-02", event_date: "2026-05-19T20:00:00Z" },
      { round_id: "0526-03", event_date: "2026-05-27T20:00:00Z" },
    ]), "0526-03");
  eq("attendance after the purchase is ignored",
    closeRoundFor("2026-05-20T10:00:00Z", [
      { round_id: "0526-02", event_date: "2026-05-19T20:00:00Z" },
      { round_id: "0526-03", event_date: "2026-05-27T20:00:00Z" },
    ]), "0526-02");
  eq("no attendance means no close round", closeRoundFor("2026-05-20T10:00:00Z", []), null);

  eq("product preview", resolveProduct("2-hour preview workshop"), "preview");
  eq("product middle", resolveProduct("2-Day Middle Funnel Workshop"), "middle");
  eq("unknown product", resolveProduct("t-shirt"), null);
}

// ── fake database ──────────────────────────────────────────────────────────
type Tables = Record<string, any[]>;
function fakeDb(tables: Tables) {
  const build = (rows: any[]) => {
    let out = [...rows];
    const api: any = {
      select: () => api,
      eq: (c: string, v: any) => { out = out.filter((r) => r[c] === v); return api; },
      in: (c: string, v: any[]) => { out = out.filter((r) => v.includes(r[c])); return api; },
      not: (c: string, _op: string, _v: any) => { out = out.filter((r) => r[c] != null); return api; },
      is: (c: string, v: any) => { out = out.filter((r) => (r[c] ?? null) === v); return api; },
      range: (from: number, to: number) => { out = out.slice(from, to + 1); return api; },
      order: () => api,
      maybeSingle: async () => ({ data: out[0] ?? null, error: null }),
      single: async () => ({ data: out[0] ?? null, error: null }),
      then: (res: any) => Promise.resolve({ data: out, error: null }).then(res),
    };
    return api;
  };
  return {
    from: (t: string) => build(tables[t] ?? []),
    rpc: async () => ({ data: null, error: null }),
  } as any;
}

/**
 * A fake that also WRITES. The read-only one above cannot reach commitPlan, and
 * that gap let a real bug through: re-importing a source left the previous
 * upload's parked rows in the queue, so the same eight people were counted
 * twice and "revenue held" nearly doubled. Every rule the plan gets right can
 * still be undone on the way to disk.
 */
function writableDb(tables: Tables) {
  const build = (name: string) => {
    const all = (tables[name] ??= []);
    let out = [...all];
    let pending: any = null;
    const api: any = {
      select: () => api,
      insert: async (rows: any) => { all.push(...(Array.isArray(rows) ? rows : [rows])); return { error: null }; },
      update: (patch: any) => { pending = patch; return api; },
      // A scroll re-import replaces the curve it supersedes rather than
      // upserting it, so the writable fake has to be able to delete or that
      // path is never exercised. `depths` follow through ON DELETE CASCADE in
      // Postgres; here the cascade is spelled out.
      delete: () => { pending = "delete"; return api; },
      eq:   (c: string, v: any) => { out = out.filter((r) => r[c] === v); return api; },
      neq:  (c: string, v: any) => { out = out.filter((r) => r[c] !== v); return api; },
      in:   (c: string, v: any[]) => { out = out.filter((r) => v.includes(r[c])); return api; },
      not:  (c: string) => { out = out.filter((r) => r[c] != null); return api; },
      is:   (c: string, v: any) => { out = out.filter((r) => (r[c] ?? null) === v); return api; },
      order: () => api,
      range: (f: number, t: number) => { out = out.slice(f, t + 1); return api; },
      maybeSingle: async () => ({ data: out[0] ?? null, error: null }),
      single: async () => ({ data: out[0] ?? null, error: null }),
      then: (res: any) => {
        if (pending === "delete") {
          const gone = new Set(out);
          const kept = all.filter((r) => !gone.has(r));
          all.length = 0; all.push(...kept);
          if (name === "scroll_runs") {
            const ids = new Set(out.map((r) => r.run_id));
            const d = (tables.scroll_depths ??= []);
            const keep = d.filter((r: any) => !ids.has(r.run_id));
            d.length = 0; d.push(...keep);
          }
        } else if (pending) out.forEach((r) => Object.assign(r, pending));
        return Promise.resolve({ data: out, error: null }).then(res);
      },
    };
    return api;
  };
  /*
   * `rpc` too, because commitPlan calls fo_refresh_lookups() at the end.
   *
   * The stub records the calls rather than ignoring them: refreshing the
   * campaign lookup after an import is the thing that stops a newly imported
   * campaign reading as having no market, and a stub that silently swallowed
   * the call would let that regress without a test noticing.
   */
  const rpcCalls: string[] = [];
  return {
    from: build,
    rpc: async (name: string) => { rpcCalls.push(name); return { data: null, error: null }; },
    rpcCalls,
  } as any;
}

const ROUNDS = [
  { round_id: "0526-02", client_id: "shely", start_date: "2026-05-13", end_date: "2026-05-19", session_dates: ["2026-05-19"] },
  { round_id: "0526-03", client_id: "shely", start_date: "2026-05-23", end_date: "2026-05-27", session_dates: ["2026-05-27"] },
];

console.log("\nImport preview — cross-round dates require review");
{
  const conflicts = findRoundDateConflicts([
    { event_type: "sale", round_id: "0526-02", event_date: "2026-05-23T10:00:00+08:00" },
    { event_type: "sale", round_id: "0526-02", event_date: "2026-05-23T11:00:00+08:00" },
    { event_type: "lead", round_id: "0526-02", event_date: "2026-05-14T10:00:00+08:00" },
  ], ROUNDS);
  eq("two cross-round sales are grouped into one confirmation", conflicts, [{
    eventType: "sale",
    assignedRoundId: "0526-02", assignedRoundLabel: "0526-02",
    dateRoundId: "0526-03", dateRoundLabel: "0526-03", count: 2,
  }]);

  const ambiguous = findRoundDateConflicts([
    { event_type: "sale", round_id: "0526-02", event_date: "2026-05-23T10:00:00+08:00" },
  ], [...ROUNDS, { ...ROUNDS[1], round_id: "0526-03-b" }]);
  eq("an ambiguous date does not invent a warning destination", ambiguous, []);
}

console.log("\nPipeline — leads");
{
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "known@example.sg", phone: null , client_id: "shely" }],
    events: [],
    ads_performance: [{ ad_set: "Cold_Broad", round_id: "0526-02", date: "2026-05-14" }],
    v_column_map: [],
  });
  const csv = [
    "Email,Phone,Created,utm_campaign",
    "known@example.sg,,2026-05-14,Cold_Broad",       // exact match, utm
    "fresh@example.sg,91234567,2026-05-15,",          // new contact, date window
    ",,2026-05-15,",                                  // name only -> parked
  ].join("\n");

  const plan = await planImport(db, { source: "leads", clientId: "shely", fileName: "leads.csv", text: csv });
  eq("exact match counted", plan.counts.matchedExact, 1);
  eq("new contact created", plan.counts.newContacts, 1);
  eq("nameless row parked", plan.counts.parked, 1);
  eq("one attributed by utm", plan.attribution.utm, 1);
  eq("one attributed by date window", plan.attribution.dateWindow, 1);
  eq("two lead events staged", plan.ops.events.length, 2);
  eq("method stored on the row", plan.ops.events[0].attribution_method, "utm");
  eq("utm lead is Paid Ads", plan.ops.events[0].source, "Paid Ads");
  eq("non-utm lead is Organic", plan.ops.events[1].source, "Organic");
  ok("nothing written during planning", plan.ops.events.every((e) => e.event_id));
}

// GoHighLevel writes three tracking tags and they mean three different things.
// The app used to read one column called utm_campaign and expect the AUDIENCE in
// it — so a raw GHL export imported perfectly and attributed nothing, because
// every lead arrived carrying a round name where an ad set was expected. The only
// reason the numbers were right was a hand-edited file.
console.log("\nLeads — a raw GoHighLevel export attributes correctly");
{
  const ROUND_ADS = [{ ad_set: "Cold_Broad", round_id: "0526-02", date: "2026-05-14" }];
  const db = () => fakeDb({
    rounds: ROUNDS, contacts: [], events: [], ads_performance: ROUND_ADS, v_column_map: [],
  });

  // exactly what GHL exports, untouched
  const raw = await planImport(db(), {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: [
      "Email,Phone,Created,utm_medium,utm_content,utm_source,utm_term,utm_campaign",
      "a@example.sg,,2026-05-14,df,Static_LetAISell,META,Cold_Broad,DF_SG_Preview_Sprint1_0526_02",
    ].join("\n"),
  });
  const lead = raw.ops.events[0];
  eq("the audience comes from utm_term", lead.ad_set, "Cold_Broad");
  eq("the ad comes from utm_content", lead.ad, "Static_LetAISell");
  eq("utm_campaign stays the round's campaign", lead.utm_campaign, "DF_SG_Preview_Sprint1_0526_02");
  eq("so attribution is known, not inferred", lead.attribution_method, "utm");
  eq("and it is Paid Ads", lead.source, "Paid Ads");

  // files built before this change put the audience in a column called
  // utm_campaign — they must keep working, so utm_campaign is the last alias
  const legacy = await planImport(db(), {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: ["email,phone,event_date,source,utm_campaign", "b@example.sg,,2026-05-14,Paid Ads,Cold_Broad"].join("\n"),
  });
  eq("an older file still finds its audience", legacy.ops.events[0].ad_set, "Cold_Broad");
  eq("and is still attributed by utm", legacy.ops.events[0].attribution_method, "utm");

  // a lead with no audience at all is organic and stays out of every audience column
  const none = await planImport(db(), {
    source: "leads", clientId: "shely", fileName: "x.csv",
    text: ["email,event_date", "c@example.sg,2026-05-14"].join("\n"),
  });
  eq("no audience means no ad set", none.ops.events[0].ad_set, null);
  eq("and organic, attributed by date window", none.ops.events[0].source, "Organic");
  eq("...which is recorded as such", none.ops.events[0].attribution_method, "date_window");

  // 17 real leads carry a raw Meta Ad ID in utm_content instead of a name
  const byId = await planImport(db(), {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: ["Email,Created,utm_term,utm_content", "d@example.sg,2026-05-14,Cold_Broad,120249101765580425"].join("\n"),
  });
  eq("an Ad ID in utm_content is kept as-is", byId.ops.events[0].ad, "120249101765580425");
}

// A Meta ad-set export has no clicks column at all. Storing the blank as 0 made
// every audience read "Outbound CTR 0.00%" and "Reach 0" — measurements, both
// false. Null sums away, so a round total built from one row that HAS clicks and
// sixty that don't still comes to the right number.
console.log("\nAds — a blank count is absent, not zero");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const plan = await planImport(db, {
    source: "ads", clientId: "shely", fileName: "adsets.csv",
    text: [
      "date,ad_set,spend,impressions,reach,clicks",
      "2026-05-15,Cold_Broad,273.90,5237,,",          // the export gave no reach or clicks
      "2026-05-15,,84.20,1566,12672,479",             // the round-level correction row
      "2026-05-16,Cold_Broad,0,0,,",                  // Meta writes an explicit 0 for spend
    ].join("\n"),
  });
  eq("a blank clicks cell stays absent", plan.ops.ads[0].clicks, null);
  eq("a blank reach cell stays absent", plan.ops.ads[0].reach, null);
  eq("a stated impressions figure is kept", plan.ops.ads[0].impressions, 5237);
  eq("a stated clicks figure is kept", plan.ops.ads[1].clicks, 479);
  eq("spend 0 is a measurement and stays 0", plan.ops.ads[2].spend, 0);
  eq("an explicit 0 impressions stays 0", plan.ops.ads[2].impressions, 0);
}

// A campaign-level Meta export has no ad set and no ad name, so every campaign
// running on the same day used to collapse to one dedupe key and all but the
// first were counted as duplicates. On a real 75-row export that landed 10 rows,
// discarded 50, and reported a round's spend as 0.00 — a wrong number produced
// by the code path whose entire job is to stop double-counting.
console.log("\nAds — two campaigns on one day are two rows, not a duplicate");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const plan = await planImport(db, {
    source: "ads", clientId: "shely", fileName: "campaigns.csv",
    text: [
      "Reporting starts,Campaign name,Amount spent (SGD),Impressions,Reach",
      "2026-05-15,DF_SG_Preview_Sprint1_0526_02,273.90,5237,3574",
      "2026-05-15,DF_SG_Preview_Sprint1AI_0526_02,84.20,1566,900",
      "2026-05-15,Dormant campaign,0,0,0",
    ].join("\n"),
  });
  eq("all three campaigns are kept", plan.ops.ads.length, 3);
  eq("none is mistaken for a repeat", plan.counts.duplicates, 0);
  eq("the spend is the sum, not the first row",
     Number(plan.ops.ads.reduce((s, a) => s + Number(a.spend), 0).toFixed(2)), 358.1);
  eq("the campaign name is stored", plan.ops.ads[1].campaign, "DF_SG_Preview_Sprint1AI_0526_02");

  // re-uploading the same file must still be a no-op
  const again = await planImport(fakeDb({
    rounds: ROUNDS, contacts: [], events: [], v_column_map: [],
    ads_performance: plan.ops.ads.map((a) => ({ ...a })),
  }), {
    source: "ads", clientId: "shely", fileName: "campaigns.csv",
    text: [
      "Reporting starts,Campaign name,Amount spent (SGD),Impressions,Reach",
      "2026-05-15,DF_SG_Preview_Sprint1_0526_02,273.90,5237,3574",
      "2026-05-15,DF_SG_Preview_Sprint1AI_0526_02,84.20,1566,900",
      "2026-05-15,Dormant campaign,0,0,0",
    ].join("\n"),
  });
  eq("re-uploading the same campaigns writes nothing", again.ops.ads.length, 0);
  eq("...and says all three were seen before", again.counts.duplicates, 3);
}

// A buyer with a phone and no email is ordinary in a payments export, and the
// same normalisation runs on both, so matching on one is as sound as the other.
// Before this, those rows could only ever park.
console.log("\nPhone is an identity in sales and attendance too");
{
  const KNOWN = { contact_id: "c9", email: null, phone: "+60122157534", client_id: "shely" };
  const mk = (extra: any[] = []) => fakeDb({
    rounds: ROUNDS, contacts: [KNOWN], ads_performance: [], v_column_map: [],
    events: [{ event_id: "l9", contact_id: "c9", round_id: "0526-02", event_type: "lead",
      event_date: "2026-05-14T02:00:00.000Z", product: null, amount: null, refund_amount: null,
      lead_round_id: "0526-02", source: "Paid Ads" }, ...extra],
  });

  eq("sales takes a phone column", SOURCES.sales.fields.some((f) => f.field === "phone"), true);
  eq("attendance takes one too", SOURCES.attendance.fields.some((f) => f.field === "phone"), true);

  const sale = await planImport(mk(), {
    source: "sales", clientId: "shely", fileName: "s.csv",
    text: "event_date,email,phone,product,amount\n2026-05-20,,60122157534,Preview Offer,297",
  });
  eq("a buyer with no email still matches on their number", sale.counts.matchedExact, 1);
  eq("and the sale is written, not held", sale.ops.events.length, 1);
  eq("it belongs to the round that produced the lead", sale.ops.events[0].lead_round_id, "0526-02");

  const att = await planImport(mk(), {
    source: "attendance", clientId: "shely", fileName: "a.csv",
    text: "round_id,email,phone\n0526-02,,+6012 215 7534",
  });
  eq("attendance matches a reformatted number", att.ops.events.length, 1);

  // Re-uploading a file that was FIXED must not leave the old parked row
  // holding revenue the app has just started counting.
  const rawParked = { event_date: "2026-05-20", email: "", phone: "60122157534",
    product: "Preview Offer", amount: "297" };
  const withQueue = fakeDb({
    rounds: ROUNDS, contacts: [KNOWN], ads_performance: [], v_column_map: [],
    events: [{ event_id: "l9", contact_id: "c9", round_id: "0526-02", event_type: "lead",
      event_date: "2026-05-14T02:00:00.000Z", product: null, amount: null, refund_amount: null,
      lead_round_id: "0526-02", source: "Paid Ads" }],
    unmatched_rows: [{ row_id: "u1", client_id: "shely", source: "sales",
      raw_data: rawParked, resolved_at: null, revenue_held: 297 }],
  });
  const again = await planImport(withQueue, {
    source: "sales", clientId: "shely", fileName: "s.csv",
    text: "event_date,email,phone,product,amount\n2026-05-20,,60122157534,Preview Offer,297",
  });
  eq("the sale is now countable", again.ops.events.length, 1);
  eq("and its parked row is retired, not left holding the same money",
     again.ops.supersededParked, [{ row_id: "u1", contact_id: "c9" }]);
}

// Resolving a parked row used to stamp resolved_at and stop, so an accepted
// sale left the queue, dropped out of "revenue held", and was still counted
// nowhere — 297 of real money quietly stopped being tracked. Resolution now
// replays the row through this same pipeline with the identity supplied, so it
// has to produce exactly the event an ordinary import would have.
console.log("\nUnmatched — resolving replays the real import");
{
  const ATTENDED = { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "attendance",
    event_date: "2026-05-19T12:00:00.000Z", product: null, amount: null, refund_amount: null,
    lead_round_id: "0526-02", source: "Paid Ads" };
  const LEAD = { event_id: "e0", contact_id: "c1", round_id: "0526-02", event_type: "lead",
    event_date: "2026-05-14T02:00:00.000Z", product: null, amount: null, refund_amount: null,
    lead_round_id: "0526-02", source: "Paid Ads" };
  const db = () => fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "known@example.sg", phone: null, client_id: "shely" }],
    events: [LEAD, ATTENDED],
    ads_performance: [],
    v_column_map: [],
  });

  // the parked row exactly as it sat in the queue: no email in the export
  const parked = "event_date,email,product,amount,name\n2026-05-20,,Preview Offer,297,Someone";

  const asIs = await planImport(db(), { source: "sales", clientId: "shely", fileName: "r.csv", text: parked });
  eq("without an identity it parks, as it did on import", asIs.counts.parked, 1);
  eq("and holds the money", asIs.ops.unmatched[0].revenue_held, 297);

  const resolved = await planImport(db(), {
    source: "sales", clientId: "shely", fileName: "r.csv", text: parked, asContactId: "c1",
  });
  eq("naming the person produces the event", resolved.ops.events.length, 1);
  eq("nothing is left parked", resolved.counts.parked, 0);
  eq("the money is real now, not held", resolved.ops.events[0].amount, 297);
  // the whole reason to replay rather than just stamp the row: attribution
  eq("revenue lands on the round that produced the lead", resolved.ops.events[0].lead_round_id, "0526-02");
  eq("purchase stays with the class actually attended", resolved.ops.events[0].round_id, "0526-02");
  eq("it keeps the lead that produced it", resolved.ops.events[0].lead_round_id, "0526-02");

  // resolving the same row twice must not double-count the money
  const already = await planImport(db2(), {
    source: "sales", clientId: "shely", fileName: "r.csv", text: parked, asContactId: "c1",
  });
  eq("a sale already imported is a duplicate, not a second 297", already.ops.events.length, 0);
  eq("...and is reported as such", already.counts.duplicates, 1);

  function db2() {
    return fakeDb({
      rounds: ROUNDS,
      contacts: [{ contact_id: "c1", email: "known@example.sg", phone: null, client_id: "shely" }],
      events: [LEAD, ATTENDED, { event_id: "e2", contact_id: "c1", round_id: "0526-02", event_type: "sale",
        event_date: "2026-05-20T15:59:59.000Z", product: "preview", amount: 297, refund_amount: 0,
        lead_round_id: "0526-02", source: "Paid Ads" }],
      ads_performance: [],
      v_column_map: [],
    });
  }

  // naming the person does not fix a row that was ALSO missing something else
  const stillBroken = await planImport(db(), {
    source: "sales", clientId: "shely", fileName: "r.csv", asContactId: "c1",
    text: "event_date,email,product,amount,name\n,,Preview Offer,297,Someone",
  });
  eq("a row with no date stays parked even once the person is known", stillBroken.ops.events.length, 0);
  eq("and says what is still wrong", stillBroken.ops.unmatched[0].guess_method, "missing date or amount");
}

// "Name only, no contact detail" was grouping rows that had contact detail —
// a lead with an email but no opt-in date was filed under "no contact detail"
// with its address right there in the row. Four problems, four fixes, four
// reasons.
console.log("\nPipeline — a parked row says why it was parked");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });

  try {
    await planImport(db, {
      source: "leads", clientId: "shely", fileName: "leads.csv",
      text: "Email,Created\ndated@example.sg,2026-05-14\nnodate@example.sg,",
    });
    eq("a file with a lead missing its date cannot be staged", true, false);
  } catch (e) {
    eq("the whole Leads file is now refused", e instanceof ImportError, true);
    eq("the incomplete row says what is missing", (e as ImportError).detail?.[0]?.includes("missing or invalid opt-in date"), true);
  }
  const leads = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: "Email,Created\ndated@example.sg,2026-05-14\n,2026-05-14",
  });
  const by = (reason: string) => leads.ops.unmatched.filter((u) => u.reason === reason);
  eq("the valid dated row with no contact detail still parks", by("name_only").length, 1);
  eq("the row with no contact detail still is", by("name_only")[0].guess_method, null);

  // A stranger in an attendance file is a stranger, not a buyer. matchRow used
  // to call every unmatched-but-contactable row "bought_without_lead" whatever
  // file it came from, so a Zoom export with real emails would have filled the
  // queue with people who bought nothing.
  const att = await planImport(db, {
    source: "attendance", clientId: "shely", fileName: "att.csv",
    text: ["Session,Email", "0526-02,stranger@example.sg"].join("\n"),
  });
  eq("a stranger who attended did not buy anything",
     att.ops.unmatched.map((u) => u.reason), ["unknown_person"]);

  const sale = await planImport(db, {
    source: "sales", clientId: "shely", fileName: "sales.csv",
    text: ["event_date,email,product,amount", "2026-05-20,stranger@example.sg,Preview Offer,297"].join("\n"),
  });
  eq("...but a stranger who paid is revenue with no lead behind it",
     sale.ops.unmatched.map((u) => u.reason), ["bought_without_lead"]);
  eq("and the money is held", sale.ops.unmatched[0].revenue_held, 297);
}

// An empty cell is absent, not an empty value. A Meta export with a blank Ad set
// name wrote ad_set = '' — not null — so Targeted views grew an audience whose
// name was the empty string: a column with no header holding every dollar.
console.log("\nPipeline — a blank cell is null, not \"\"");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const csv = [
    "date,campaign,ad set name,ad,spend,impressions,reach,clicks",
    "2026-05-14,,,,1378.24,30257,12672,479",
    "2026-05-24, , , ,1153.22,22669,10131,377",   // whitespace is just as blank
  ].join("\n");

  const plan = await planImport(db, { source: "ads", clientId: "shely", fileName: "ads.csv", text: csv });
  eq("both ads rows staged", plan.ops.ads.length, 2);
  eq("blank ad set is null", plan.ops.ads[0].ad_set, null);
  eq("whitespace ad set is null", plan.ops.ads[1].ad_set, null);
  eq("blank campaign is null", plan.ops.ads[0].campaign, null);
  eq("spend still read", plan.ops.ads[0].spend, 1378.24);
  eq("the two rounds are still told apart", [plan.ops.ads[0].round_id, plan.ops.ads[1].round_id], ["0526-02", "0526-03"]);
  // both rows key on `round|date|''|''` only because the nulls collapse the same
  // way — they must still not be seen as duplicates of each other
  eq("distinct rows are not deduped", plan.counts.duplicates, 0);
}

console.log("\nPipeline — sales");
{
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [
      { contact_id: "c1", email: "buyer@example.sg", phone: null , client_id: "shely" },
      { contact_id: "c2", email: "nolead@example.sg", phone: null , client_id: "shely" },
    ],
    events: [
      { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead", event_date: "2026-05-14T09:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
      // 8pm SG, which is 12:00Z. Written as 20:00Z this test used to pass for
      // the wrong reason: the sale's date-only timestamp was landing at 23:59Z
      // instead of end-of-day SG, so both sides were eight hours out together.
      { event_id: "e2", contact_id: "c1", round_id: "0526-03", event_type: "attendance", event_date: "2026-05-27T12:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
    ],
    ads_performance: [],
    v_column_map: [],
  });
  const csv = [
    "Date,Email,Product,Amount,Refunded",
    "2026-05-27,buyer@example.sg,2-hour preview workshop,297,0",
    "2026-05-27,nolead@example.sg,2-hour preview workshop,297,0",
    "2026-05-27,ghost@example.sg,2-hour preview workshop,297,0",
  ].join("\n");

  const plan = await planImport(db, { source: "sales", clientId: "shely", fileName: "sales.csv", text: csv });
  const sale = plan.ops.events[0];
  eq("revenue credited to the lead round", sale.lead_round_id, "0526-02");
  eq("purchase credited to the class attended", sale.round_id, "0526-03");
  eq("counted in ROAS through its lead round", sale.lead_round_id, "0526-02");

  const noLead = plan.ops.events[1];
  eq("known buyer with no lead is still revenue", noLead.product, "preview");
  eq("but excluded from ROAS", noLead.lead_round_id, null);

  // A stranger who pays is introduced by the payment, not parked. Parking them
  // was indefensible once you looked at the queue: Assign wants an existing
  // contact and there is none, so the only working control was Dismiss, which
  // discards the money. See mayIntroduce in pipeline.ts.
  const ghost = plan.ops.events[2];
  eq("unknown buyer is introduced by the sale", plan.counts.parked, 0);
  eq("a contact is created for them", plan.ops.contacts.length, 1);
  eq("their money is counted", ghost.amount, 297);
  eq("in the round it arrived in", ghost.round_id, "0526-03");
  eq("with no acquisition round to claim", ghost.lead_round_id, null);
  eq("and no ad credit", ghost.lead_round_id, null);
}

console.log("\nPipeline — Meta's duplicate suffix is not a different audience");
{
  const db = fakeDb({
    rounds: ROUNDS, contacts: [], events: [], v_column_map: [],
    ads_performance: [{ round_id: "0526-02", date: "2026-05-14", ad_set: "Cold_Broad", ad: "Static_LetAISell", spend: "10", impressions: 100, reach: 90, clicks: 5 }],
  });
  const plan = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: [
      "Email,Created,Source,utm_term,utm_content",
      // Duplicating an ad set in Ads Manager names it "X - Copy"; the tracking
      // link keeps the old name after the ad set is renamed back. 23 leads and
      // 78 creative rows split away from their own spend this way.
      "a@example.sg,2026-05-14,Paid Ads,Cold_Broad – Copy,Static_LetAISell – Copy",
      "b@example.sg,2026-05-14,Paid Ads,Cold_Broad - Copy 2,Static_LetAISell - copy",
      // A dash that went through the wrong decoder. The September export named
      // its creatives this way and 103 leads kept a suffix the strip existed to
      // remove, because the dash class did not include the mojibake sequence.
      "e@example.sg,2026-05-14,Paid Ads,Cold_Broad \u00e2\u20ac\u201c Copy,Static_LetAISell \u00e2\u20ac\u201c Copy",
      "c@example.sg,2026-05-14,Paid Ads,Cold_Broad,Static_LetAISell",
    ].join("\n"),
  });
  const sets = plan.ops.events.map((e) => e.ad_set);
  const ads = plan.ops.events.map((e) => e.ad);
  eq("every dash and case lands on one audience", new Set(sets).size, 1);
  eq("which is the one that has the spend", sets[0], "Cold_Broad");
  eq("and one creative", new Set(ads).size, 1);
  eq("named as the ads file names it", ads[0], "Static_LetAISell");
  // A name that merely contains the word must survive untouched.
  const keep = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "l2.csv",
    text: "Email,Created,Source,utm_term\nd@example.sg,2026-05-14,Paid Ads,Copywriting_Coaches",
  });
  eq("a name that is not a suffix is left alone", keep.ops.events[0].ad_set, "Copywriting_Coaches");
}

console.log("\nPipeline — a round can run two countries");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const plan = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "l.csv",
    // 0926-01 ran both at once — DF_SG_ and DF_MY_ campaigns side by side.
    // Market is derived from campaign dimensions when the report is read; it
    // is deliberately not copied into every imported event row.
    text: [
      "Email,Created,Source,utm_campaign",
      "sg@example.sg,2026-05-14,Paid Ads,DF_SG_Preview_Sprint1_0526_02_LP1GHL",
      "my@example.sg,2026-05-14,Paid Ads,DF_MY_Preview_Sprint1_0526_02_LP1GHL",
      "none@example.sg,2026-05-14,Organic,",
    ].join("\n"),
  });
  const by = (e: string) => plan.ops.events.find((x) =>
    plan.ops.contacts.some((c) => c.contact_id === x.contact_id && c.email === e))!;
  eq("the SG campaign is retained for market resolution", by("sg@example.sg").utm_campaign, "DF_SG_Preview_Sprint1_0526_02_LP1GHL");
  eq("the MY campaign is retained for market resolution", by("my@example.sg").utm_campaign, "DF_MY_Preview_Sprint1_0526_02_LP1GHL");
  eq("no campaign stays absent", by("none@example.sg").utm_campaign, null);
}

console.log("\nPipeline — the arm of a test is read, never inferred");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const plan = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "l.csv",
    // The header Shely's own Registration Lists use. 357 people carried it for
    // four rounds while the app could not read the column.
    text: [
      "Round,Email,Created,Source,WA Sequence",
      "a@example.sg,2026-05-14,Paid Ads,x".replace(/^/, "0526-02,"),
      "0526-02,b@example.sg,2026-05-14,Paid Ads,WA Sequence A",
      "0526-02,c@example.sg,2026-05-14,Paid Ads,WA Sequence B",
      "0526-02,d@example.sg,2026-05-14,Paid Ads,",
    ].join("\n"),
  });
  const by = (e: string) => plan.ops.events.find((x) =>
    plan.ops.contacts.some((c) => c.contact_id === x.contact_id && c.email === e))!;
  eq("the column is recognised by the name the export uses", by("b@example.sg").variant, "WA Sequence A");
  eq("and the other arm", by("c@example.sg").variant, "WA Sequence B");
  // Blank is not a control group and must not be turned into one.
  eq("no arm stated is null, not a bucket", by("d@example.sg").variant, null);
  eq("nothing is invented from the source", by("a@example.sg").variant, "x");
}

console.log("\nPipeline — a headcount survives being counted twice");
{
  const ROSTER = ["Session,Email,Name", "0526-02,,Katherine", "0526-02,,Marcus"].join("\n");
  const t: Tables = { rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [], unmatched_rows: [], import_batches: [] };
  const run = async (batchId: string) => {
    const db = writableDb(t);
    const plan = await planImport(db, { source: "attendance", clientId: "shely", fileName: "a.csv", text: ROSTER });
    (t.import_batches ??= []).push({ batch_id: batchId, client_id: "shely", source: "attendance", status: "staged",
      coverage_start: plan.coverage.start, coverage_end: plan.coverage.end });
    await commitPlan(db, batchId, plan);
    return plan;
  };
  await run("r1");
  eq("two heads counted", (t.events ?? []).filter((e) => e.event_type === "attendance").length, 2);
  // The bug: the name was the write key and was never stored, so the second
  // import could not recognise them. 578 attendances became 790 this way.
  const second = await run("r2");
  eq("re-importing the same roster adds nobody", (t.events ?? []).filter((e) => e.event_type === "attendance").length, 2);
  eq("and says they were already there", second.counts.duplicates, 2);
  eq("the handle is stored, not the person", (t.events ?? [])[0].anon_key, "anon:katherine");
  eq("and no contact was invented", (t.contacts ?? []).length, 0);
}

console.log("\nCuts — a tab drills only when something is drilled into");
{
  // It regressed exactly once: a set naming "ads" was tested before the branch
  // that handles "ads", so the tab drew rounds whether or not an asset was
  // chosen. These four are the whole contract.
  eq("ads, nothing selected, compares creatives", cutFor("ads", null), "ad");
  eq("ads, one selected, compares its rounds", cutFor("ads", "Static_X"), "adround");
  eq("targeting, nothing selected, compares audiences", cutFor("targeting", null), "adset");
  eq("targeting, one selected, compares its rounds", cutFor("targeting", "Cold_Broad"), "adsetround");
  // Everything else ignores it entirely.
  eq("an asset does not change By round", cutFor("round", "Cold_Broad"), "round");
  eq("nor By month", cutFor("month", "Cold_Broad"), "month");

  /**
   * The table and the plot read the same list. They did not once: the table was
   * narrowed and the chart was not, so a drilled-in screen showed one audience
   * in the table and all six in the graph beside it.
   */
  const cols = [
    { group_key: "Cold_Broad", cut_key: "Cold_Broad·0526-02" },
    { group_key: "Cold_Broad", cut_key: "Cold_Broad·0526-03" },
    { group_key: "Cold_BusinessOwners", cut_key: "Cold_BusinessOwners·0526-02" },
  ];
  eq("drilled in, only that asset's rounds", narrowToAsset(cols, "targeting", "Cold_Broad").length, 2);
  eq("not drilled in, every asset", narrowToAsset(cols, "targeting", null).length, 3);
  eq("the same on the ads tab", narrowToAsset(cols, "ads", "Cold_Broad").length, 2);
  // A stray ?asset= on another tab must not silently empty it.
  eq("a stray asset cannot narrow By round", narrowToAsset(cols, "round", "Cold_Broad").length, 3);
  eq("nor By source", narrowToAsset(cols, "source", "Cold_Broad").length, 3);
  eq("the leads stage narrows too", narrowToAsset(cols, "lp", "Cold_Broad").length, 2);
  /*
    An asset means something on ONE tab. Carried to another it matches no column
    and the tab renders empty with a chip still naming it — a creative selected
    on Landing Page Clicks, then Live Webinar Attendance clicked, and that tab
    compares reminder sequences.
  */
  eq("a creative is nothing to the sequences tab",
     narrowToAsset(cols, "class", "Static_GoViralonSocialWithoutShowingYourFace").length, 0);

  // The variant tab drills the same way — an arm, then that arm's rounds.
  /*
    The two stage tabs that carry a dimension of their own. Leads compares the
    landing page — what turns a click into a lead — and Live Webinar Attendance
    compares the reminder sequence, which is what that stage is actually
    testing. It used to compare rounds.session_label, one distinct label per
    round, which made it By round wearing different words.
  */
  eq("the attendance stage compares sequences", cutFor("class", null), "variant");
  eq("and one sequence's rounds", cutFor("class", "WA Sequence A"), "variantround");
  eq("the leads stage compares landing pages", cutFor("lp", null), "landing");
  /*
    COUNTRY. The brief's own definition of done, and the branch shipped without
    it: with no country selected every figure must be what it was before the
    filter existed. A filter that quietly moves an unfiltered number looks like
    it works.
  */
  eq("country is off by default", NO_FILTER.country, null);
  eq("and travels in the URL like the rest", "country" in NO_FILTER, true);
  /*
    SOURCE. Same definition of done as country: with nothing selected the
    figures must be exactly what they were before the filter existed. And the
    tab it replaces still resolves to a cut, so an old ?view=source link lands
    on a table rather than a 404.
  */
  eq("source is off by default", NO_FILTER.source, null);
  eq("and travels in the URL like the rest", "source" in NO_FILTER, true);
  eq("the retired By source view still reads its cut", cutFor("source"), "source");
  /*
    EVERY FILTER IS A SET. Pressed buttons are the selection, nothing pressed
    is everything, and the set is one comma-separated string end to end. The
    helpers are pure so the mechanism is tested here rather than by clicking.
  */
  eq("period is a set too, off by default", NO_FILTER.periods, null);
  eq("an empty set is everything", listOf(null).length, 0);
  eq("and so is an empty string", listOf("").length, 0);
  eq("one value is a one-member set", listOf("Paid Ads").join("|"), "Paid Ads");
  eq("toggling in adds a member", toggle("Paid Ads", "Organic"), "Paid Ads,Organic");
  eq("toggling out removes it", toggle("Paid Ads,Organic", "Paid Ads"), "Organic");
  eq("removing the last member is null, not empty string", toggle("Organic", "Organic"), null);
  eq("membership reads the set", has("Paid Ads,Organic", "Organic"), true);
  eq("and not its substrings", has("Previous Paid Ads", "Paid Ads"), false);
  eq("a window is its own dates", windowKey("2026-05-13", "2026-05-28"), "2026-05-13..2026-05-28");
  eq("a note joins with 'or'", joinOr("Paid Ads,AOAI,Organic"), "Paid Ads, AOAI or Organic");
  /* The only spend-owning source is Paid Ads. Attribution chooses where sales
     credit lands; it does not invent a second source for earlier ad spend. */
  eq("no source selected keeps spend", keepsSpend(null), true);
  eq("Paid Ads keeps spend", keepsSpend("Paid Ads"), true);
  eq("retired Previous Paid Ads does not keep spend", keepsSpend("Paid Ads,Previous Paid Ads"), false);
  eq("Previous Paid Ads alone blanks", keepsSpend("Previous Paid Ads"), false);
  eq("Paid Ads + Organic blanks", keepsSpend("Paid Ads,Organic"), false);
  eq("Organic blanks", keepsSpend("Organic"), false);
  // A stage that reads a cut must be listed as wired, or the tab renders its
  // table AND the "not wired yet" panel underneath it.
  eq("every tab with a cut is wired",
     ["month","week","round","source","roundsource","targeting","ads","lp","class","preview","middle"]
       .every((v) => WIRED.has(v) && cutFor(v) !== null), true);
  eq("and one page's rounds", cutFor("lp", "LP1"), "landinground");
  eq("the attendance stage opens on show rate", defaultVsFor("class"), "attPct");
  /*
    Every tab the router will drill must also offer the way back. The variant
    tab was wired into the drill and left out of the banner that clears it, so
    it could be entered and not left except by editing the URL.
  */
  const DRILLABLE = ["targeting", "ads", "class", "lp"];
  eq("every drillable tab is one the router drills",
     DRILLABLE.every((v) => cutFor(v, "x") !== cutFor(v, null)), true);
  eq("and no other tab is drillable",
     ["month", "week", "round", "source", "roundsource", "analysis", "preview", "middle"]
       .every((v) => cutFor(v, "x") === cutFor(v, null)), true);
}

console.log("\nPipeline — the list a lead was on beats a guess about dates");
{
  const db = fakeDb({
    rounds: ROUNDS, contacts: [], events: [], v_column_map: [],
    // Cold_Broad ran in 0526-02, so a lead carrying it is evidence about that
    // round's spend regardless of which list they later appeared on.
    ads_performance: [{ round_id: "0526-02", date: "2026-05-14", ad_set: "Cold_Broad", ad: "A", spend: "10", impressions: 100, reach: 90, clicks: 5 }],
  });
  const plan = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: [
      "Round,Email,Created,Source,utm_term",
      // Registered on the 14th — inside 0526-02's window — for 0526-03's class.
      // People sign up before the ads run; the date window cannot know that and
      // filed 74 of one real list's 97 people under the previous round.
      "0526-03,early@example.sg,2026-05-14,Organic,",
      // A UTM still wins: a click on a round's ad is evidence about that ad.
      "0526-03,clicked@example.sg,2026-05-14,Paid Ads,Cold_Broad",
    ].join("\n"),
  });
  const by = (e: string) => plan.ops.events.find((x) => x.event_date && plan.ops.contacts.some(
    (c) => c.contact_id === x.contact_id && c.email === e))!;
  eq("the named round wins over the date window", by("early@example.sg").round_id, "0526-03");
  eq("and is recorded as declared, not guessed", by("early@example.sg").attribution_method, "declared");
  // The UTM records which AD they clicked — ad_set and ad still carry it, and
  // every audience figure is built from those. It does not decide which class
  // they signed up for: 90 of Shely's leads clicked one round's ad and
  // registered for a later round's webinar.
  eq("the named round outranks even a utm", by("clicked@example.sg").round_id, "0526-03");
  eq("but the ad they clicked is still recorded", by("clicked@example.sg").ad_set, "Cold_Broad");
  eq("preview counts the two explicitly placed earlier opt-ins", plan.leadRoundGuard?.destinations,
     [{ roundId: "0526-03", label: "0526-03", count: 2, declaredOutsideWindow: 2 }]);
  try {
    await planImport(db, {
      source: "leads", clientId: "shely", fileName: "leads.csv",
      text: "Round,Email,Created\n9999-99,typo@example.sg,2026-05-14",
    });
    eq("an unknown round never falls back", true, false);
  } catch (e) {
    eq("an unknown round blocks even inside a real date window", e instanceof ImportError, true);
    eq("the import identifies the row, not its contact", (e as ImportError).detail?.[0]?.startsWith("Data row 1:"), true);
  }
}

console.log("\nPipeline — a lead dated after the sale did not produce the sale");
{
  // Bought at 0526-02's class on the 19th, then registered for 0526-03 on the
  // 23rd. Live, five buyers did exactly this and $2,094 followed the later
  // opt-in into a round that had not met them — $397 of it into September.
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "late@example.sg", phone: null, client_id: "shely" }],
    events: [
      { event_id: "e1", contact_id: "c1", round_id: "0526-03", event_type: "lead", event_date: "2026-05-23T09:00:00Z", lead_round_id: "0526-03", source: "Paid Ads", product: null, amount: null, refund_amount: null },
    ],
    ads_performance: [], v_column_map: [],
  });
  const plan = await planImport(db, {
    source: "sales", clientId: "shely", fileName: "s.csv",
    text: "Date,Email,Product,Amount\n2026-05-19,late@example.sg,2-hour preview workshop,297\n",
  });
  const s = plan.ops.events[0];
  eq("the later opt-in does not claim it", s.lead_round_id, null);
  eq("so the money stays where it arrived", s.round_id, "0526-02");
  eq("and earns no ad credit", s.lead_round_id, null);
  // The opt-in still names them. It must not sell to them: a purchase made
  // before the opt-in was not produced by the advertising that followed it.
  eq("a later Paid Ads opt-in cannot claim the sale for the ads", s.source, null);
}

console.log("\nPipeline — the round that acquired someone is the first one");
{
  // Registered in May, again in June, bought in June. May acquired them; June
  // inherited them. Taking the later lead would erase Previous Paid Ads, which
  // is the whole distinction that bucket exists to draw.
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "twice@example.sg", phone: null, client_id: "shely" }],
    events: [
      { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead", event_date: "2026-05-14T09:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
      { event_id: "e2", contact_id: "c1", round_id: "0526-03", event_type: "lead", event_date: "2026-05-23T09:00:00Z", lead_round_id: "0526-03", source: "Organic", product: null, amount: null, refund_amount: null },
    ],
    ads_performance: [], v_column_map: [],
  });
  const plan = await planImport(db, {
    source: "sales", clientId: "shely", fileName: "s.csv",
    text: "Date,Email,Product,Amount\n2026-05-27,twice@example.sg,2-hour preview workshop,297\n",
  });
  const s = plan.ops.events[0];
  eq("credited to the round that acquired them, not the latest", s.lead_round_id, "0526-02");
  eq("the acquiring round's source travels with it", s.source, "Paid Ads");
  eq("and it counts in ROAS", s.lead_round_id, "0526-02");
}

console.log("\nPipeline — a payment names a buyer, or it parks");
{
  const db = fakeDb({
    rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [],
  });
  // Neither address nor number: matchRow returns name_only before it ever reads
  // the introduce flag, so nothing is invented from nothing.
  const plan = await planImport(db, {
    source: "sales", clientId: "shely", fileName: "sales.csv",
    text: ["Date,Email,Phone,Product,Amount", "2026-05-27,,,2-hour preview workshop,297"].join("\n"),
  });
  eq("a payment naming nobody still parks", plan.counts.parked, 1);
  eq("no contact is invented for it", plan.ops.contacts.length, 0);
  eq("its revenue is held", plan.ops.unmatched[0].revenue_held, 297);
}

console.log("\nPipeline — the sales file names a source only when the lead cannot");
{
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "buyer@example.sg", phone: null, client_id: "shely" }],
    events: [
      { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead", event_date: "2026-05-14T09:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
    ],
    ads_performance: [], v_column_map: [],
  });
  const plan = await planImport(db, {
    source: "sales", clientId: "shely", fileName: "sales.csv",
    text: [
      "Date,Email,Phone,Product,Amount,Source",
      // has a lead: the lead's source wins, the file's column is ignored
      "2026-05-27,buyer@example.sg,,2-hour preview workshop,297,Organic",
      // no lead: the file is the only thing that knows
      "2026-05-27,,+6591155040,2-hour preview workshop,297,Organic",
    ].join("\n"),
  });
  eq("a payments file cannot restate an acquisition", plan.ops.events[0].source, "Paid Ads");
  eq("but it can name one nobody else knows", plan.ops.events[1].source, "Organic");
  eq("which still earns no ad credit", plan.ops.events[1].lead_round_id, null);
}

console.log("\nPipeline — refunds restate");
{
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "buyer@example.sg", phone: null , client_id: "shely" }],
    events: [
      { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead", event_date: "2026-05-14T09:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
      // 9pm SG on the 19th = 13:00Z. Written as 21:00Z this is 5am on the 20th
      // locally, and the refund row dated "2026-05-19" would no longer find it.
      { event_id: "s1", contact_id: "c1", round_id: "0526-02", event_type: "sale", event_date: "2026-05-19T13:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: "preview", amount: "297", refund_amount: "0" },
    ],
    ads_performance: [],
    v_column_map: [],
  });
  const csv = [
    "Date,Email,Product,Amount,Refunded,Refunded at",
    "2026-05-19,buyer@example.sg,2-hour preview workshop,297,297,2026-06-02",
  ].join("\n");

  const plan = await planImport(db, { source: "sales", clientId: "shely", fileName: "refunds.csv", text: csv });
  eq("no new row, it is a change", plan.diff.newRows, 0);
  eq("one changed row", plan.diff.changedRows, 1);
  ok("restatement is warned about", plan.diff.restatements.some((r) => r.includes("0526-02") && r.includes("restate")));
  eq("refund carries its date", plan.ops.refundUpdates[0].refund_date, "2026-06-02");
}

console.log("\nPipeline — refuses a broken mapping");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  let threw: ImportError | null = null;
  try {
    await planImport(db, { source: "sales", clientId: "shely", fileName: "bad.csv", text: "Date,Email\n2026-05-19,a@b.sg" });
  } catch (e) { threw = e as ImportError; }
  ok("import refused", threw instanceof ImportError);
  ok("names the missing fields", (threw?.detail ?? []).some((d) => d.includes("product") || d.includes("amount")));
}

console.log("\nPipeline — idempotent re-import");
{
  const existing = [
    { event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead", event_date: "2026-05-14T09:00:00Z", lead_round_id: "0526-02", source: "Paid Ads", product: null, amount: null, refund_amount: null },
  ];
  const db = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "known@example.sg", phone: null , client_id: "shely" }],
    events: existing,
    ads_performance: [],
    v_column_map: [],
  });
  const csv = "Email,Phone,Created,utm_campaign\nknown@example.sg,,2026-05-14,\n";
  const plan = await planImport(db, { source: "leads", clientId: "shely", fileName: "again.csv", text: csv });
  eq("re-importing the same row writes nothing", plan.ops.events.length, 0);
  eq("it is reported as already present", plan.counts.duplicates, 1);
}

/**
 * The downloadable templates are a promise: "fill this in and it will import."
 * Each one is checked against the real mapper, so the promise can't rot when a
 * field is added to SOURCES and the example table isn't updated to match.
 */
// Re-uploading the same file is normal — people re-drop a file to check they
// committed it. The events dedupe; the parked rows have to as well, or the
// queue doubles and stops meaning "rows waiting".
console.log("\nRe-uploading the same file");
{
  const csv = [
    "Session,Email,Join time",
    "0526-02,known@example.sg,2026-05-19 20:04",
    "0526-02,,2026-05-19 20:06",           // name only — parks
  ].join("\n");

  const tables = () => ({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "known@example.sg", phone: null, client_id: "shely" }],
    events: [], ads_performance: [], v_column_map: [],
    unmatched_rows: [] as any[],
  });

  const first = tables();
  const p1 = await planImport(fakeDb(first), { source: "attendance", clientId: "shely", fileName: "a.csv", text: csv });
  eq("first pass parks the nameless row", p1.counts.parked, 1);
  eq("first pass writes the known one", p1.diff.newRows, 1);

  // commit it, then drop the identical file again
  const second = tables();
  second.events = p1.ops.events as any[];
  second.unmatched_rows = p1.ops.unmatched as any[];

  const p2 = await planImport(fakeDb(second), { source: "attendance", clientId: "shely", fileName: "a.csv", text: csv });
  eq("second pass writes nothing", p2.diff.newRows, 0);
  eq("second pass parks NOTHING again", p2.counts.parked, 0);
  eq("the re-seen rows are counted as duplicates", p2.counts.duplicates, 2);

  // a row already dealt with must not come back either
  const resolved = tables();
  resolved.events = p1.ops.events as any[];
  resolved.unmatched_rows = (p1.ops.unmatched as any[]).map((u) => ({ ...u, resolved_at: "2026-05-20T00:00:00Z" }));
  const p3 = await planImport(fakeDb(resolved), { source: "attendance", clientId: "shely", fileName: "a.csv", text: csv });
  ok("a resolved row can be parked again — it left the queue on purpose", p3.counts.parked === 1);
}

// Meta exports an empty report as one row reading "No data available.". It
// parses, it maps, and it produces nothing — so it used to stage a commit
// button for zero rows and then mark the source freshly imported.
console.log("\nA file with nothing usable in it");
{
  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const empty = ['"Reporting starts","Amount spent (SGD)"', '"No data available."'].join("\n");

  let refused: ImportError | null = null;
  try {
    await planImport(db, { source: "ads", clientId: "shely", fileName: "ads.csv", text: empty });
  } catch (e) { refused = e as ImportError; }

  ok("an empty Meta export is refused, not staged", refused instanceof ImportError);
  ok("and it says why", Boolean(refused?.message.includes("could be used")));

  // but a file where only SOME rows are unusable still imports the rest
  const partial = [
    "Day,Amount spent (SGD),Ad set name",
    "2026-05-14,412.50,Cold_Broad",
    "not a date,99.00,Cold_Broad",
  ].join("\n");
  const plan = await planImport(db, { source: "ads", clientId: "shely", fileName: "ads.csv", text: partial });
  eq("one good row still lands", plan.diff.newRows, 1);
}

console.log("\nTemplates");
{
  for (const source of ["ads", "leads", "attendance", "sales"] as const) {
    const { headers, rows } = parseCsv(buildTemplate(source));
    const { missing, unused } = mapColumns(SOURCES[source], headers);
    eq(`${source}: every required field maps`, missing, []);
    eq(`${source}: no stray columns`, unused, []);
    eq(`${source}: the "#" legend is not read as data`, rows.length, 2);
    ok(
      `${source}: example rows fill every required field`,
      SOURCES[source].fields
        .filter((f) => f.required)
        .every((f) => rows.every((r) => (r[f.field] ?? "").trim() !== "")),
    );
  }
  // Every date in an example row has to survive the real converters, or the
  // template teaches a format the importer would reject.
  for (const source of ["ads", "leads", "attendance", "sales"] as const) {
    const { rows } = parseCsv(buildTemplate(source));
    for (const field of ["date", "event_date"]) {
      const values = rows.map((r) => r[field]).filter((v) => v);
      if (!values.length) continue;
      ok(`${source}: example ${field} parses`, values.every((v) => toDate(v) !== null));
    }
  }
  // Attendance advises a timestamp over a bare date because it decides the
  // closing credit — so the example must actually carry one.
  const att = parseCsv(buildTemplate("attendance")).rows[0]["event_date"];
  ok("attendance example carries a time, as its own note advises", /\d:\d/.test(att));

  // A hash in the first cell is what makes the legend skippable; prove it is
  // scoped to that position and doesn't eat a real value elsewhere.
  const withHash = parseCsv("email,note\na@b.sg,#1 priority\n");
  eq("a hash inside a row is kept", withHash.rows[0]["note"], "#1 priority");
}

// ── Dropping all four files before committing any of them ──────────────────
// The bug this catches is not in the arithmetic — every preview below is
// correct. It is that all three previews are computed against an EMPTY
// database, because a preview reads what has been committed and not what is
// sitting on the next dropzone. Committing in that state attributes every lead
// by date window and parks every attendee and every buyer.
console.log("\nPipeline — import order");
{
  const empty = () => fakeDb({
    rounds: ROUNDS, contacts: [], events: [], ads_performance: [], unmatched_rows: [], v_column_map: [],
  });

  const leads = await planImport(empty(), {
    source: "leads", clientId: "shely", fileName: "2-leads.csv",
    text: "Email,Phone,Created,utm_term\na@x.sg,,2026-05-14,Cold_Broad\nb@x.sg,,2026-05-15,Cold_Broad\n",
  });
  eq("no ads committed: nothing attributes by ad set", leads.attribution.utm, 0);
  eq("no ads committed: everything falls to the date window", leads.attribution.dateWindow, 2);
  ok("no ads committed: leads can still specify a round explicitly", !!leads.prerequisite?.includes("explicit Round"));

  const att = await planImport(empty(), {
    source: "attendance", clientId: "shely", fileName: "3-attendance.csv",
    text: "round_id,email,event_date,minutes_watched\n0526-02,a@x.sg,2026-05-19 20:04,74\n",
  });
  eq("no leads committed: every attendee parks", att.counts.parked, 1);
  eq("no leads committed: nothing is written", att.ops.events.length, 0);
  ok("no leads committed: attendance names the missing file", !!att.prerequisite?.includes("leads file"));

  const sale = await planImport(empty(), {
    source: "sales", clientId: "shely", fileName: "4-sales.csv",
    text: "event_date,email,product,amount\n2026-05-20,a@x.sg,preview,297\n",
  });
  eq("no leads committed: every buyer parks", sale.counts.parked, 1);
  ok("no leads committed: sales names the missing file", !!sale.prerequisite?.includes("leads file"));

  // ...and once the file it depends on IS in, the warning goes away rather
  // than nagging forever.
  const withPeople = fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "a@x.sg", phone: null, client_id: "shely" }],
    events: [{ event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead",
               event_date: "2026-05-14", lead_round_id: "0526-02", product: null, amount: null,
               refund_amount: null, source: "Paid Ads" }],
    ads_performance: [{ ad_set: "Cold_Broad", round_id: "0526-02", date: "2026-05-14" }],
    unmatched_rows: [], v_column_map: [],
  });
  const ok2 = await planImport(withPeople, {
    source: "attendance", clientId: "shely", fileName: "3-attendance.csv",
    text: "round_id,email,event_date,minutes_watched\n0526-02,a@x.sg,2026-05-19 20:04,74\n",
  });
  eq("in order: the attendee is counted", ok2.ops.events.length, 1);
  ok("in order: no warning", ok2.prerequisite === null);

  const leadsOk = await planImport(withPeople, {
    source: "leads", clientId: "shely", fileName: "2-leads.csv",
    text: "Email,Phone,Created,utm_term\nc@x.sg,,2026-05-14,Cold_Broad\n",
  });
  eq("in order: the lead attributes by ad set", leadsOk.attribution.utm, 1);
  ok("in order: no warning", leadsOk.prerequisite === null);
}

// ── A period-level Meta export dates every row to the window's first day ───
// 1-31 May falls inside no round, so the date rule finds nothing and the whole
// file used to be refused. The campaign name carries the round.
console.log("\nAds — period-level export");
{
  eq("campaign names the round", roundFromCampaign("DF_SG_Preview_Sprint1_0526_02", ROUNDS)?.round_id, "0526-02");
  eq("underscores match hyphens", roundFromCampaign("DF_SG_Preview_Sprint1_0526_03_AI", ROUNDS)?.round_id, "0526-03");
  ok("a campaign naming no round resolves to nothing", roundFromCampaign("New Leads campaign", ROUNDS) === null);
  ok("no campaign, no round", roundFromCampaign(null, ROUNDS) === null);
  // longest id first, so a shorter id can never swallow a longer one
  const both = [...ROUNDS, { round_id: "0526-0", client_id: "shely", start_date: "2026-05-01", end_date: "2026-05-02", session_dates: [] }];
  eq("longest round id wins", roundFromCampaign("camp_0526_02", both)?.round_id, "0526-02");
  // A campaign can contain a real round code shared by two markets. The
  // country prefix is then part of the identity; choosing the first row would
  // quietly send MY spend to SG.
  const twoMarkets = [
    { ...ROUNDS[0], country: "SG" },
    { ...ROUNDS[0], country: "MY" },
  ];
  eq("campaign market scopes an otherwise identical round", roundFromCampaign("DF_MY_Preview_0526_02", twoMarkets)?.country, "MY");

  const db = fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });
  const plan = await planImport(db, {
    source: "ads", clientId: "shely", fileName: "ads.csv",
    text: [
      "Reporting starts,Reporting ends,Campaign name,Ad set name,Amount spent (SGD),Impressions,Reach",
      "2026-05-01,2026-05-31,DF_SG_Preview_Sprint1_0526_02,Cold_Broad,259.95,5825,4083",
      "2026-05-01,2026-05-31,DF_SG_Preview_Sprint1_0526_03_AI,Cold_Broad,44.83,1044,969",
    ].join("\n"),
  });
  eq("both rows land", plan.ops.ads.length, 2);
  eq("first row routed by campaign", (plan.ops.ads[0] as any).round_id, "0526-02");
  eq("the _AI campaign routes to the same round", (plan.ops.ads[1] as any).round_id, "0526-03");
  // coverage spans the reporting window, not just its first day
  eq("coverage starts at the window start", plan.coverage.start, "2026-05-01");
  eq("coverage ends at the window end", plan.coverage.end, "2026-05-31");

  /*
   * A DAY OF SPEND BELONGS TO THE ROUND IT WAS SPENT DURING.
   *
   * This assertion was the other way round for a day: campaign name first,
   * date second. The reasoning was sound — a reporting date cannot choose
   * between two overlapping market rounds — but the market filter above is
   * what solves that, and putting the NAME first solves it by breaking
   * something else.
   *
   * Campaigns keep running after their round closes. Measured on the live
   * account, name-first re-files $7,500.26 across nine rounds the moment
   * anything is re-imported, the largest single move being $2,947.15 out of
   * 0926-01 into 0826-03. The account total stays 20,474.78 throughout, so
   * nothing on screen would have said so and the tie to the client's own sheet
   * would have broken silently.
   *
   * 14 May sits inside 0526-02's window. The money bought 0526-02's leads
   * whatever the campaign is called.
   */
  const dated = await planImport(fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] }), {
    source: "ads", clientId: "shely", fileName: "ads.csv",
    text: "date,campaign,ad_set,spend\n2026-05-14,DF_SG_Preview_Sprint1_0526_03,Cold_Broad,10",
  });
  eq("a date inside a round beats the round the campaign is named for",
     (dated.ops.ads[0] as any).round_id, "0526-02");
}

// ── rounds that run at the same time ───────────────────────────────────────
/*
 * FWD i-Care's three exports, called Round 1, 2 and 3, all report the window
 * 2026-07-01 → 2026-10-06. They are not three weeks; they are three
 * experiments that ran concurrently. Every day in that window is therefore
 * covered by three rounds, so the DATE rule — which decides for every other
 * client — comes back with three answers for all 148 rows.
 *
 * The importer has always refused rather than guessed there. What was missing
 * was anything for it to decide WITH: roundFromCampaign only recognises a
 * round code inside the name, and these campaigns carry none.
 */
console.log("\nAds — rounds that run concurrently");
{
  const WIN = { client_id: "icare", start_date: "2026-07-01", end_date: "2026-10-06", session_dates: [], market: "MY" };
  const ICARE = [
    { ...WIN, round_id: "1026-01", code: "1026-01",
      campaigns: ["FWD_iCareChi_META_MOFU_Sales_2026", "FWD_iCareEng_META_MOFU_Sales_2026"] },
    { ...WIN, round_id: "1026-02", code: "1026-02",
      campaigns: ["FWD_iCareChi_META_MOFU_Sales_2026_SingleAttribution",
                  "FWD_iCareEng_META_MOFU_Sales_2026_SingleAttribution_PurchaseOptimised"] },
    { ...WIN, round_id: "1026-03", code: "1026-03",
      campaigns: ["FWD_iCareChi_META_MOFU_Sales_2026_40To49", "FWD_iCareEng_META_MOFU_Sales_2026_50To60"] },
  ];

  eq("the round that owns a campaign",
     roundOwningCampaign("FWD_iCareChi_META_MOFU_Sales_2026_40To49", ICARE)?.round_id, "1026-03");
  eq("case and padding are not part of the name",
     roundOwningCampaign("  fwd_icareeng_meta_mofu_sales_2026  ", ICARE)?.round_id, "1026-01");
  ok("a campaign nobody claims resolves to nothing",
     roundOwningCampaign("FWD_iCareEng_META_MOFU_Sales_2026_70Plus", ICARE) === null);
  ok("no campaign, no round", roundOwningCampaign(null, ICARE) === null);
  ok("a blank campaign is not a name", roundOwningCampaign("   ", ICARE) === null);

  /* THE PREFIX TRAP, which is why this is exact equality and not a match.
     Round 1's name is a prefix of all four of the others. A substring rule
     files everything to Round 1; longest-match — the tie-break
     roundFromCampaign uses for 0526-03 against 0526-031 — reverses it, because
     Round 1's whole name is LONGER than the suffix that distinguishes Round 2. */
  eq("a longer name is not the name it starts with",
     roundOwningCampaign("FWD_iCareChi_META_MOFU_Sales_2026_SingleAttribution", ICARE)?.round_id, "1026-02");
  eq("and the short one is still itself",
     roundOwningCampaign("FWD_iCareChi_META_MOFU_Sales_2026", ICARE)?.round_id, "1026-01");

  /* Two rounds claiming one name is refused at creation and by a trigger on
     the table. If it is there anyway, resolve to nothing — the caller warns and
     leaves the row out, which is what this path does with every ambiguity. */
  const clashing = [ICARE[0], { ...ICARE[1], campaigns: ["FWD_iCareChi_META_MOFU_Sales_2026"] }];
  ok("two rounds claiming one campaign resolves to neither",
     roundOwningCampaign("FWD_iCareChi_META_MOFU_Sales_2026", clashing) === null);

  // The whole chain, through planImport, on rows shaped like the real export.
  const rows = [
    "Reporting starts,Reporting ends,Campaign name,Ad set name,Ad name,Amount spent (MYR),Impressions,Reach",
    "2026-07-01,2026-10-06,FWD_iCareChi_META_MOFU_Sales_2026,Broad,Creative_A,391.83,12000,9000",
    "2026-07-01,2026-10-06,FWD_iCareEng_META_MOFU_Sales_2026_SingleAttribution_PurchaseOptimised,Broad,Creative_B,288.00,8000,6000",
    "2026-07-01,2026-10-06,FWD_iCareChi_META_MOFU_Sales_2026_40To49,Age40,Creative_C,200.04,5000,4100",
  ].join("\n");
  const plan = await planImport(
    fakeDb({ rounds: ICARE, contacts: [], events: [], ads_performance: [], v_column_map: [] }),
    { source: "ads", clientId: "icare", fileName: "icare.csv", text: rows });

  eq("all three rows land", plan.ops.ads.length, 3);
  eq("round 1's campaign goes to round 1", (plan.ops.ads[0] as any).round_id, "1026-01");
  eq("round 2's goes to round 2", (plan.ops.ads[1] as any).round_id, "1026-02");
  eq("round 3's goes to round 3", (plan.ops.ads[2] as any).round_id, "1026-03");
  eq("and nothing was refused for being ambiguous",
     plan.warnings.filter((w) => w.includes("More than one round covers")).length, 0);

  /* A campaign no round claims is still refused — the row is left out and the
     warning says what to do about it, rather than only that it happened. Two
     rows, because a file where EVERY row is unusable is refused outright by
     refuseIfNothingUsable and there would be no plan to look at. */
  const orphan = await planImport(
    fakeDb({ rounds: ICARE, contacts: [], events: [], ads_performance: [], v_column_map: [] }),
    { source: "ads", clientId: "icare", fileName: "icare.csv",
      text: ["Reporting starts,Reporting ends,Campaign name,Ad set name,Amount spent (MYR),Impressions,Reach",
             "2026-07-01,2026-10-06,FWD_iCareChi_META_MOFU_Sales_2026,Broad,391.83,12000,9000",
             "2026-07-01,2026-10-06,FWD_iCareEng_META_MOFU_Sales_2026_70Plus,Broad,12.00,100,90"].join("\n") });
  eq("the claimed row lands and the unclaimed one does not", orphan.ops.ads.length, 1);
  eq("and it is the claimed one", (orphan.ops.ads[0] as any).round_id, "1026-01");
  ok("the warning names the campaign and the fix",
     orphan.warnings.some((w) => w.includes("70Plus") && w.includes("name the campaigns they own")));

  /* And a file in which NOTHING can be placed is still refused outright rather
     than staged as a commit that would write zero rows. */
  let refused = "";
  try {
    await planImport(
      fakeDb({ rounds: ICARE, contacts: [], events: [], ads_performance: [], v_column_map: [] }),
      { source: "ads", clientId: "icare", fileName: "icare.csv",
        text: ["Reporting starts,Reporting ends,Campaign name,Ad set name,Amount spent (MYR),Impressions,Reach",
               "2026-07-01,2026-10-06,FWD_iCareEng_META_MOFU_Sales_2026_70Plus,Broad,12.00,100,90"].join("\n") });
  } catch (e) { refused = e instanceof Error ? e.message : String(e); }
  ok("a file where no row can be placed is refused, not staged",
     refused.includes("could be used"));

  /* SHELY IS UNAFFECTED. Her rounds are consecutive weeks, so the date returns
     exactly one answer and this step is never reached — which is what keeps
     "a day of spend belongs to the round it was spent during" intact. */
  const shely = await planImport(
    fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] }),
    { source: "ads", clientId: "shely", fileName: "ads.csv",
      text: "date,campaign,ad_set,spend\n2026-05-14,DF_SG_Preview_Sprint1_0526_03,Cold_Broad,10" });
  eq("one round covers the day, so the date still decides",
     (shely.ops.ads[0] as any).round_id, "0526-02");
}

// ── which way round a column of slash dates is written ─────────────────────
/*
 * Slash order is decided ONCE from the whole column, which is the entire
 * point. A single value only proves the order when one half exceeds 12, so
 * judging values one at a time reads one column two different ways — and the
 * value it reads wrongly is the ambiguous one, which by definition looks fine.
 *
 * SHELY'S ATTENDANCE, 9 Oct 2026. One column, four dates: 9/17, 9/24, 9/30
 * and 10/6. The first three can only be month-first. The fourth fell to the
 * day-first default and was stored as 10 June 2026. Forty attendances and six
 * sales moved four months, round 1026-01 showed nobody at its class, and
 * nothing threw.
 */
console.log("\nSlash dates are read one way per column, not per value");
{
  const SHELY_ATT = ["9/17/2026", "9/24/2026", "9/30/2026", "10/6/2026"];
  eq("the column that caused this", inferDateOrder(SHELY_ATT), "mdy");
  eq("and 10/6 now follows it", toDate("10/6/2026", inferDateOrder(SHELY_ATT)), "2026-10-06");
  eq("which it did not before", toDate("10/6/2026"), "2026-06-10");

  eq("a day above 12 proves day-first", inferDateOrder(["17/9/2026", "6/10/2026"]), "dmy");
  eq("and 6/10 follows that instead", toDate("6/10/2026", inferDateOrder(["17/9/2026"])), "2026-10-06");

  /* Nothing decisive in the column: the old default stands, because these are
     SG exports and the built-in parser would silently pick US order. */
  eq("nothing proves either way", inferDateOrder(["6/10/2026", "5/6/2026"]), "ambiguous");
  eq("so day-first still wins", toDate("6/10/2026", "ambiguous"), "2026-10-06");
  eq("unchanged with no column at all", toDate("05/06/2026"), "2026-06-05");

  /* Both orders in one column is not something a single rule can fix. Say so
     rather than pick, and read each value on its own terms. */
  eq("two formats in one column", inferDateOrder(["17/9/2026", "9/17/2026"]), "conflict");
  eq("a value that proves itself is still believed under conflict",
    toDate("9/17/2026", "conflict"), "2026-09-17");

  /* A row that contradicts its column is read on its own terms rather than
     forced into an impossible month. */
  eq("17/9 inside a month-first column", toDate("17/9/2026", "mdy"), "2026-09-17");

  /* ISO is never ambiguous and must not be touched by any of this. */
  eq("ISO ignores the column verdict", toDate("2026-10-06", "dmy"), "2026-10-06");
  eq("inferDateOrder ignores ISO", inferDateOrder(["2026-10-06", "2026-09-17"]), "ambiguous");
  eq("and ignores blanks", inferDateOrder([null, undefined, "", "9/17/2026"]), "mdy");

  /* Timestamps take the same verdict — the sales file carries a time. */
  eq("a timestamp follows its column too",
    toTimestamp("10/6/2026 20:00", "mdy"), "2026-10-06T12:00:00.000Z");
  eq("and without one it does not", toTimestamp("10/6/2026 20:00"), "2026-06-10T12:00:00.000Z");
}

// ── a round runs however many classes it runs ───────────────────────────────
console.log("\nRounds — more than one class");
{
  const two = [
    { round_id: "0526-01", client_id: "shely", start_date: "2026-05-04", end_date: "2026-05-08",
      session_dates: ["2026-05-05", "2026-05-07"] },
    ...ROUNDS,
  ];
  eq("an attendance file naming the first class finds the round",
     resolveRoundRef("2026-05-05", two), "0526-01");
  eq("and so does one naming the second",
     resolveRoundRef("2026-05-07", two), "0526-01");
  eq("a date that is nobody's class still finds nothing",
     resolveRoundRef("2026-05-06", two), null);
  eq("a round with no class recorded doesn't throw",
     resolveRoundRef("2026-05-05", [{ round_id: "x", client_id: "shely",
       start_date: "2026-05-01", end_date: "2026-05-02", session_dates: [] }]), null);
  eq("the round id still wins over any date", resolveRoundRef("0526-03", two), "0526-03");
}

// ── channel is recorded, and the assumption is announced ────────────────────
console.log("\nAds — channel");
{
  const base = "date,campaign,ad_set,spend\n2026-05-14,DF_SG_Preview_Sprint1_0526_03,Cold_Broad,10";
  const db = () => fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });

  const silent = await planImport(db(), { source: "ads", clientId: "shely", fileName: "a.csv", text: base });
  eq("a file with no platform column reads as meta", (silent.ops.ads[0] as any).channel, "meta");
  eq("and says so rather than deciding quietly",
     silent.warnings.some((w) => w.includes("No platform column")), true);

  const named = await planImport(db(), {
    source: "ads", clientId: "shely", fileName: "a.csv",
    text: "date,campaign,ad_set,spend,platform\n2026-05-14,DF_SG_Preview_Sprint1_0526_03,Cold_Broad,10,Google Ads",
  });
  eq("a named platform wins", (named.ops.ads[0] as any).channel, "google");
  eq("and no assumption is announced",
     named.warnings.some((w) => w.includes("No platform column")), false);

  for (const [written, expected] of [["Facebook", "meta"], ["TikTok Ads", "tiktok"], ["Snapchat", "other"]]) {
    const p = await planImport(db(), {
      source: "ads", clientId: "shely", fileName: "a.csv",
      text: `date,campaign,ad_set,spend,channel\n2026-05-14,DF_SG_Preview_Sprint1_0526_03,Cold_Broad,10,${written}`,
    });
    eq(`"${written}" is recorded as ${expected}`, (p.ops.ads[0] as any).channel, expected);
  }

  // 0022 took "channel" off the leads source aliases — it now means the ad
  // platform, and reading it as a lead's source would be a different answer.
  const leads = await planImport(
    fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] }),
    { source: "leads", clientId: "shely", fileName: "l.csv",
      text: "email,created,channel\na@b.com,2026-05-14,Meta" },
  );
  eq("a leads column headed 'channel' is not read as the lead's source",
     leads.columnMap.source, undefined);
  eq("and is listed back as unused", leads.unusedColumns.includes("channel"), true);
}

// ── the queue must not double-count a re-import ─────────────────────────────
console.log("\nCommit — re-importing a source preserves waiting rows once");
{
  const SALES = "event_date,email,phone,product,amount\n2026-05-20,,+6591234567,preview,297\n";
  const held = (t: Tables) =>
    (t.unmatched_rows ?? []).filter((r) => !r.resolved_at)
      .reduce((s, r) => s + Number(r.revenue_held ?? 0), 0);
  const waiting = (t: Tables) => (t.unmatched_rows ?? []).filter((r) => !r.resolved_at).length;

  const run = async (t: Tables, batchId: string, text: string) => {
    const db = writableDb(t);
    const plan = await planImport(db, { source: "sales", clientId: "shely", fileName: "s.csv", text });
    (t.import_batches ??= []).push({
      batch_id: batchId, client_id: "shely", source: "sales", status: "staged",
      coverage_start: plan.coverage.start, coverage_end: plan.coverage.end,
    });
    await commitPlan(db, batchId, plan);
    return plan;
  };

  const t: Tables = { rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [], unmatched_rows: [], import_batches: [] };
  await run(t, "b1", SALES);
  eq("first import parks the unmatched buyer", waiting(t), 1);
  eq("and holds their money", held(t), 297);

  await run(t, "b2", SALES);
  eq("re-importing the same file does not park them twice", waiting(t), 1);
  eq("so revenue held stays put instead of doubling", held(t), 297);
  eq("the row retains its original batch",
     (t.unmatched_rows ?? []).filter((r) => r.import_batch_id === "b1" && !r.resolved_at).length, 1);

  /**
   * The case that actually bit: the file was EDITED between uploads. A changed
   * column defeats the identical-row guard, so the row parks again under a new
   * id and the old copy stays. Live, that took the queue to 17 rows holding
   * 8,649 against a file describing 9 rows and 4,473.
   */
  const t3: Tables = { rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [], unmatched_rows: [], import_batches: [] };
  await run(t3, "d1", "event_date,email,phone,product,amount,evidence\n2026-05-20,,+6591234567,preview,297,first guess\n");
  await run(t3, "d2", "event_date,email,phone,product,amount,evidence\n2026-05-20,,+6591234567,preview,297,supervisor confirmed\n");
  eq("an edited re-upload does not leave its predecessor behind", waiting(t3), 1);
  eq("and the money is held once, not twice", held(t3), 297);
  eq("changed non-identity evidence does not resolve the original queue row",
     (t3.unmatched_rows ?? []).find((r) => r.import_batch_id === "d1")?.resolved_by ?? null, null);

  // A later period says nothing about an earlier one, so it must not retire it.
  const t2: Tables = { rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [], unmatched_rows: [], import_batches: [] };
  await run(t2, "c1", SALES);
  // Dated outside every round, like SALES above, so it parks for the reason
  // this test is about rather than for want of a buyer — a payment carrying a
  // number now introduces one (see mayIntroduce) and would not queue at all.
  await run(t2, "c2", "event_date,email,phone,product,amount\n2026-05-30,,+6599999999,preview,297\n");
  eq("a different period leaves the earlier queue alone", waiting(t2), 2);
  eq("and both amounts are still held", held(t2), 594);
}

/**
 * ── CADENCE ────────────────────────────────────────────────────────────────
 * Which of By week and By round is in the sidebar.
 *
 * Tested because the failure is silent in the worst way: no error, no wrong
 * number, just a nav entry that isn't there — which reads as a feature nobody
 * built rather than a bug. The By week tab was already deleted once on the
 * strength of one client's data, so the rule that replaced that decision is
 * worth pinning down.
 */
{
  const workshop = { product_id: "shely-webinar", cadence: "round" as const };
  const evergreen = { product_id: "shely-demo-evergreen", cadence: "week" as const };
  const both = [workshop, evergreen];

  eq("a round product offers By round only",
     cadencesFor([workshop], null).join(","), "round");
  eq("a weekly product offers By week only",
     cadencesFor([evergreen], null).join(","), "week");
  eq("a client selling both, unfiltered, offers both",
     cadencesFor(both, null).join(","), "round,week");
  eq("filtering to the workshop drops the week tab",
     cadencesFor(both, "shely-webinar").join(","), "round");
  eq("filtering to the evergreen product drops the round tab",
     cadencesFor(both, "shely-demo-evergreen").join(","), "week");
  eq("a filter naming a product this client doesn't have falls back to rounds",
     cadencesFor(both, "someone-elses-product").join(","), "round");

  // A database that hasn't run 0026 returns products with no cadence at all.
  // Its sidebar must look exactly as it did, not lose its Overview tabs.
  eq("products with no cadence column still get By round",
     cadencesFor([{ product_id: "shely-webinar" }], null).join(","), "round");
  eq("and a client with no products row at all still gets By round",
     cadencesFor([], null).join(","), "round");

  eq("standing on By round with only weeks lands on By week",
     resolveSpine("round", ["week"]), "week");
  eq("standing on By week with only rounds lands on By round",
     resolveSpine("week", ["round"]), "round");
  eq("both cadences leave By round alone", resolveSpine("round", ["round", "week"]), "round");
  eq("both cadences leave By week alone", resolveSpine("week", ["round", "week"]), "week");
  eq("a tab that is neither is never rewritten", resolveSpine("source", ["week"]), "source");
  eq("including the one it would otherwise collide with", resolveSpine("month", ["week"]), "month");
}

/**
 * ── CHART ──────────────────────────────────────────────────────────────────
 * A chart fails silently by construction: nothing throws when a point is at the
 * wrong height, and a missing round drawn as a zero looks like a measured
 * collapse. These pin the things that would be wrong without being loud.
 */
{
  const cut = (k: string, m: Record<string, unknown>) =>
    ({ cut_key: k, cut_label: k, cut_sub: null, m }) as never;

  eq("an axis top sits above the highest point", niceMax(1294.04), 2000);
  eq("and lands on a round number, not the value", niceMax(41), 50);
  eq("an all-zero series still gets a usable ceiling", niceMax(0), 1);
  eq("so does a series of nothing but blanks", niceMax(-Infinity), 1);

  // Gridline labels have to land ON their lines. A count axis of 0..25 across
  // four gaps put labels at 6.25 and printed them as 6.
  eq("a count ceiling divides evenly by the gridline count", axisMax(21, "i") % (TICKS - 1), 0);
  eq("so every gridline label is a whole person", axisMax(21, "i"), 28);
  eq("21 attendees therefore read 0, 7, 14, 21, 28", ticksFor(axisMax(21, "i")).join(","), "0,7,14,21,28");
  eq("money keeps its round ceiling", axisMax(1294.04, "m"), 2000);
  eq("and there are five gridlines, floor to ceiling", ticksFor(2000).join(","), "0,500,1000,1500,2000");

  eq("a numeric string from PostgREST is a number", num("1294.04"), 1294.04);
  eq("null stays null", num(null), null);
  eq("empty string is absent, not zero", num(""), null);
  eq("and so is a value that isn't a number", num("n/a"), null);

  const rounds = [
    cut("0526-02", { spend: "1294.04", att: 21, cpAtt: "61.62" }),
    cut("0526-03", { spend: "1153.22", att: 19, cpAtt: "60.70" }),
    cut("DEMO-W1", { spend: "500.00", att: null, cpAtt: null }),
  ];

  const eff = chartModel(rounds, "cpAtt");
  eq("spend is always the left line", eff.left.label, "Ads Spent");
  eq("and it owns the left axis", eff.left.axis, "left");
  eq("the right line is the objective's efficiency", eff.right.label, "Cost per attendance");
  eq("on its own axis", eff.right.axis, "right");
  eq("two scales, not one", eff.left.max === eff.right.max, false);

  const obj = chartModel(rounds, "att");
  eq("picking the amount puts it on the right line", obj.right.label, "Overall Attendance");
  eq("but never the left one", obj.left.label, "Ads Spent");

  eq("a blank attendance stays blank rather than becoming 0", obj.right.points[2].value, null);
  eq("but its spend is still plotted", obj.left.points[2].value, 500);
  eq("a series with values is not marked empty", obj.right.empty, false);

  // The one that matters: the line must not run through a round nobody measured.
  eq("the right line stops at the gap instead of crossing it",
     lineRuns(eff.right.points, eff.right.max).length, 1);
  eq("and covers only the rounds that have a number",
     lineRuns(eff.right.points, eff.right.max)[0].length, 2);

  const holed = chartModel(
    [cut("a", { cpAtt: "10" }), cut("b", { cpAtt: null }), cut("c", { cpAtt: "30" })],
    "cpAtt",
  );
  const r2 = lineRuns(holed.right.points, holed.right.max);
  eq("a gap in the middle splits the line into two runs", r2.length, 2);
  eq("left run has one point", r2[0].length, 1);
  eq("right run has one point", r2[1].length, 1);

  eq("a round with nothing on either line is named under the chart",
     chartModel([cut("Q", { spend: null, att: null, cpAtt: null })], "cpAtt").blanks.join(","), "Q");
  eq("a round with any value is not", eff.blanks.length, 0);

  // Geometry: the top of the scale is the top of the plot, the floor is the floor.
  eq("a value at the ceiling reaches the top of the plot", valueY(2000, 2000), floorY() - GEO.plotH);
  eq("half the ceiling is half way up", valueY(1000, 2000), floorY() - GEO.plotH / 2);
  eq("zero sits on the floor", valueY(0, 2000), floorY());
  eq("columns are evenly spaced", Math.round(colX(1, 6) - colX(0, 6)), Math.round(colWidth(6)));

  // Columns divide the target width instead of being a fixed size, so two
  // rounds spread across the pane rather than huddling in its left third.
  eq("two columns split the plot between them", Math.round(colWidth(2)), 620);
  eq("and the chart still fills the target width", chartWidth(2), GEO.targetW);
  eq("enough columns and each one hits the floor width", colWidth(10), GEO.minCol);
  eq("past the floor it stops shrinking and starts scrolling", colWidth(40), GEO.minCol);
  eq("so forty columns are wider than the target", chartWidth(40) > GEO.targetW, true);

  // Ad set names are five times their column wide; SVG does not wrap text.
  eq("a short label is left alone", wrapLabel("0526-02", 20).join("|"), "0526-02");
  eq("a long name breaks at the seam nearest its middle",
     wrapLabel("Cold_ConsultantsServiceProviders", 18).join("|"), "Cold_Consultants|ServiceProviders");
  eq("camelCase counts as a seam",
     wrapLabel("ConsultantsServiceProviders", 16).join("|"), "Consultants|ServiceProviders");
  eq("a name with no seam at all is cut mid-word, not dropped",
     wrapLabel("A".repeat(24), 10).join("|"), "AAAAAAAAAA|AAAAAAAAA…");
  eq("and what it cut is flagged with an ellipsis",
     wrapLabel("A".repeat(24), 10)[1].endsWith("…"), true);
  eq("and never more than two lines", wrapLabel("a_b_c_d_e_f_g_h_i_j_k_l", 6).length, 2);
  eq("more columns means fewer characters each", labelChars(20) < labelChars(4), true);

  eq("ROAS is reachable as its own option",
     chartModel([cut("x", { rev: "5067" })], "roas").right.label, "Overall ROAS");
  eq("and up is better there", chartModel([cut("x", { rev: "5067" })], "roas").vs.betterWhen, "higher");

  /**
   * One control, nine options. It used to be four objectives x two readings,
   * which put the same metric name in both rows at once. Frequency was the
   * ninth: drilled into one asset, it is the reading that shows an audience
   * going numb, and no view that sums the rounds together can.
   */
  eq("ten ways to read spend, and no repeats",
     new Set(VS_OPTIONS.map((o) => o.short)).size, 10);
  eq("four are the outcome itself", VS_OPTIONS.filter((o) => o.kind === "amount").length, 4);
  eq("six are its efficiency", VS_OPTIONS.filter((o) => o.kind === "efficiency").length, 6);
  // A variant has no spend, so a cost per opens blank there. What an arm moves
  // is the share of its own leads that showed up.

  eq("every other tab keeps the general default", defaultVsFor("round"), DEFAULT_OPTS.vs);
  eq("show rate reads up", vsOption("attPct").betterWhen, "higher");
  /*
    A link leaves out whatever the page would choose anyway. Compared against
    the GLOBAL default rather than the tab's, the variant tab's own "Cost per
    attendance" link dropped vs= entirely — and the page then read the omission
    as show rate, so clicking one button lit up another.
  */
  const omitted = (view: string, vs: VsKey) => vs === defaultVsFor(view);
  eq("a tab omits only its own default", omitted("class", "attPct"), true);
  eq("and keeps everything else", omitted("class", "cpAtt"), false);
  eq("elsewhere the global default is still the one omitted", omitted("round", "cpAtt"), true);
  eq("and show rate is carried there", omitted("round", "attPct"), false);
  // Frequency is impressions over reach and reach is not additive (0016), so
  // it must NOT bring a count to draw beside spend the way the others do.
  eq("frequency has no amount to draw beside it", AMOUNT_OF.freq, undefined);
  eq("every other efficiency does",
     VS_OPTIONS.filter((o) => o.kind === "efficiency" && o.key !== "freq")
       .every((o) => !!AMOUNT_OF[o.key]), true);
  // Attendance % is attendance over LEADS, so its amount is attendance — not
  // the revenue or spend the money-side efficiencies pair with.
  eq("show rate draws the attendance behind it", AMOUNT_OF.attPct?.metric, "att");
  eq("no short label appears in both rows",
     VS_OPTIONS.filter((o) => o.kind === "amount")
       .some((a) => VS_OPTIONS.some((b) => b.kind === "efficiency" && b.short === a.short)), false);
  eq("ROAS sits with the efficiencies but still reads up",
     [vsOption("roas").kind, vsOption("roas").betterWhen].join("/"), "efficiency/higher");
  eq("an unknown vs in the URL falls back rather than throwing", isVs("nonsense"), false);
  eq("and the default is a real option", isVs(DEFAULT_OPTS.vs), true);
}

/**
 * ── THIS ROUND · THE CRO STEPS ─────────────────────────────────────────────
 * This screen makes CLAIMS -- that a metric got worse, that something changed
 * upstream, that an audience is worth cutting. Every one of them is arithmetic
 * that can be wrong quietly, so every one of them is pinned here.
 */
{
  const M = (o: Record<string, unknown>) => o as never;

  // Direction: a cost going up is bad, a rate going up is good, spend is neither.
  eq("a rising cost per lead is worse", compare("cpl", M({ cpl: 12, leads: 100 }), M({ cpl: 10 }), null, null).verdict, "worse");
  eq("a falling cost per lead is better", compare("cpl", M({ cpl: 8, leads: 100 }), M({ cpl: 10 }), null, null).verdict, "better");
  eq("a rising attendance rate is better", compare("attPct", M({ attPct: 30, leads: 100 }), M({ attPct: 20 }), null, null).verdict, "better");
  eq("spend is never judged", compare("spend", M({ spend: 9999 }), M({ spend: 10 }), null, null).verdict, "flat");
  eq("a 1% wobble is not a move", compare("roas", M({ roas: 1.01, prevBuy: 50 }), M({ roas: 1.0 }), null, null).verdict, "flat");

  // Absent must never be compared to anything.
  eq("absent now means no verdict", compare("cpl", M({ cpl: null }), M({ cpl: 10 }), null, null).verdict, "unknown");
  eq("absent before means no verdict", compare("cpl", M({ cpl: 10 }), M({ cpl: null }), null, null).verdict, "unknown");
  eq("and no percentage either", compare("cpl", M({ cpl: 10 }), M({ cpl: null }), null, null).deltaPct, null);
  eq("a move from zero has no percentage", compare("leads", M({ leads: 40 }), M({ leads: 0 }), null, null).deltaPct, null);
  eq("but it is still judged", compare("leads", M({ leads: 40 }), M({ leads: 0 }), null, null).verdict, "better");

  // The promise in the mockup's own footer: never rank on a thin denominator.
  const thinRate = compare("prevPct", M({ prevPct: 10, att: 6 }), M({ prevPct: 20 }), null, null);
  eq("a rate on six attendees is marked thin", thinRate.thin, true);
  eq("and it says what it rests on", thinRate.sample, 6);
  eq("the same rate on forty is not thin",
     compare("prevPct", M({ prevPct: 10, att: 40 }), M({ prevPct: 20 }), null, null).thin, false);
  eq("a count is never thin -- it IS the count",
     compare("leads", M({ leads: 3 }), M({ leads: 9 }), null, null).thin, false);

  // A round with plenty of leads and almost no buyers: the rates resting on
  // leads are actionable, the ones resting on attendance and purchases are not.
  const now = M({ spend: 1000, leads: 100, att: 12, prevBuy: 1, cpl: 20, attPct: 10, prevPct: 5, roas: 0.5 });
  const before = M({ spend: 900, leads: 120, att: 12, prevBuy: 1, cpl: 7.5, attPct: 41, prevPct: 12, roas: 2.0 });
  const moves = movesFor(now, before, null, { cpl: 9 });

  eq("issues are the material, non-thin, worse ones",
     issuesIn(moves).map((m) => m.key).sort().join(","), "attPct,cpl,leads");
  eq("rates resting on 12 attendees and 1 buyer are held back",
     tooThinIn(moves).map((m) => m.key).sort().join(","), "prevPct,roas");
  eq("ROAS on a single sale is never ranked, however far it fell",
     issuesIn(moves).some((m) => m.key === "roas"), false);
  eq("missing a target is reported separately",
     missedTargetIn(moves).map((m) => m.key).join(","), "cpl");
  eq("and only where a target exists", missedTargetIn(movesFor(now, before, null, {})).length, 0);

  // The arrow follows the number; the colour follows whether that is good.
  eq("a cost going up shows an up arrow", moveChip(issuesIn(moves).find((m) => m.key === "cpl")!).text.startsWith("▲"), true);
  eq("and reads bad", moveChip(issuesIn(moves).find((m) => m.key === "cpl")!).tone, "bad");

  // Step 3 -- what changed upstream. Share, not amount: a round that spent twice
  // as much moved every amount and redistributed nothing.
  const A = (name: string, spend: number, leads: number, share: number, round = "R2") =>
    ({ round_id: round, kind: "audience" as const, name, spend, leads, spend_share: share });
  const changes = diffAssets(
    [A("Broad", 400, 20, 40), A("Coaches", 300, 10, 30), A("New_One", 300, 5, 30)],
    [A("Broad", 200, 20, 20, "R1"), A("Coaches", 300, 10, 30, "R1"), A("Gone", 500, 9, 50, "R1")],
  );
  eq("a new audience is flagged", changes.filter((c) => c.change === "added").map((c) => c.name).join(","), "New_One");
  eq("one that stopped running is flagged", changes.filter((c) => c.change === "dropped").map((c) => c.name).join(","), "Gone");
  eq("a 20-point share move is a redistribution",
     changes.filter((c) => c.change === "reweighted").map((c) => c.name).join(","), "Broad");
  eq("and an unchanged share is not mentioned", changes.some((c) => c.name === "Coaches"), false);
  eq("doubling every amount with the same shares changes nothing",
     diffAssets([A("Broad", 800, 20, 50), A("Coaches", 800, 10, 50)],
                [A("Broad", 400, 20, 50, "R1"), A("Coaches", 400, 10, 50, "R1")]).length, 0);

  // Step 7 -- candidates, and the two cases the arithmetic can stand behind.
  const cands = candidatesFrom(
    [A("Dead", 500, 0, 20), A("Pricey", 900, 12, 30), A("Fine", 900, 60, 40), A("Tiny", 12, 0, 10)],
    "0826-01",
  );
  eq("money spent for no leads is a candidate to cut",
     cands.shown.filter((c) => c.kind === "cut").map((c) => c.headline.split(" ")[0]).join(","), "Dead");
  eq("a CPL far off the round's own is a candidate to watch",
     cands.shown.filter((c) => c.kind === "watch").map((c) => c.headline.split(" ")[0]).join(","), "Pricey");
  eq("and a normal one is left alone", cands.shown.some((c) => c.headline.startsWith("Fine")), false);
  eq("no spend at all proposes nothing", candidatesFrom([], "0826-01").shown.length, 0);

  /**
   * The floors. The first real run of this screen proposed a creative at 3.5x
   * the round's CPL on TWO leads -- one more lead would have halved that.
   */
  eq("a CPL multiple on too few leads is not proposed",
     candidatesFrom([A("Noise", 400, 2, 20), A("Fine", 1600, 100, 80)], "R").shown.length, 0);
  eq("the same asset with ten leads is",
     candidatesFrom([A("Noise", 400, 10, 20), A("Fine", 1600, 100, 80)], "R")
       .shown.filter((c) => c.kind === "watch").length, 1);
  eq("and an asset that never spent a lead's worth is not blamed for having none",
     cands.shown.some((c) => c.headline.startsWith("Tiny")), false);

  // A capped list must never read as a complete one.
  const many = Array.from({ length: 9 }, (_, i) => A(`Dead${i}`, 500, 0, 5));
  const capped = candidatesFrom([...many, A("Fine", 4500, 300, 55)], "R");
  eq("the candidate list stops at six", capped.shown.length, 6);
  eq("and says how many it left out", capped.dropped, 3);
  eq("a short list drops nothing", cands.dropped, 0);

  // A move out of zero has no percentage, but it is not "no comparison".
  const outOfZero = compare("midBuy", M({ midBuy: 2 }), M({ midBuy: 0 }), null, null);
  eq("0 to 2 reads as a move, not a blank", moveChip(outOfZero).text, "▲ from 0");
  eq("and it reads as good", moveChip(outOfZero).tone, "good");
  // Into zero is not the same case: it divides by the old figure and has a
  // perfectly good percentage, so it keeps one.
  const intoZero = compare("midBuy", M({ midBuy: 0 }), M({ midBuy: 2 }), null, null);
  eq("2 to 0 keeps its percentage", moveChip(intoZero).text, "▼ 100.0%");
  eq("and it reads as bad", moveChip(intoZero).tone, "bad");
  eq("absent still reads as no comparison",
     moveChip(compare("midBuy", M({ midBuy: null }), M({ midBuy: 2 }), null, null)).tone, "none");

  // How far through the round we are -- the difference between judging a round
  // on day 2 and on day 12.
  eq("mid-round says which day", roundProgress("2026-08-05", "2026-08-18", "2026-08-10"), "day 6 of 14");
  eq("the first day is day 1", roundProgress("2026-08-05", "2026-08-18", "2026-08-05"), "day 1 of 14");
  eq("a finished round says so", roundProgress("2026-08-05", "2026-08-18", "2026-08-20"), "finished · ran 14 days");
  eq("one that hasn't started counts down", roundProgress("2026-08-05", "2026-08-18", "2026-08-01"), "starts in 4 days");
  eq("and no dates means no claim", roundProgress(null, "2026-08-18", "2026-08-10"), null);
}

console.log("\nTHE OBJECTIVE AS A LENS");
{
  const M = (o: Record<string, unknown>) => o as any;
  const mv = (now: any, prev: any) => movesFor(M(now), M(prev), null, {});

  // Step 5 RANKS, it does not filter. CTR collapsing is still a problem when
  // the objective is attendance — it just isn't the first thing to read.
  // att stays at 60 so cpAtt is not thin — a rate resting on under MIN_SAMPLE is
  // excluded from step 5 entirely, which is correct and would hide the point.
  const moves = mv(
    { att: 60,  cpAtt: 60, ctr: 1.0, midBuy: 1, impr: 100000, leads: 200 },
    { att: 120, cpAtt: 30, ctr: 2.0, midBuy: 4, impr: 100000, leads: 200 },
  );
  const ranked = rankedIssues(moves, "att");
  eq("the objective's own metrics come first",
     ranked.slice(0, 2).map((m) => m.key).sort(), ["att", "cpAtt"]);
  eq("and they are marked", ranked.slice(0, 2).every((m) => m.onObjective), true);
  eq("exactly those two", ranked.filter((m) => m.onObjective).length, 2);
  eq("everything else is still listed", ranked.some((m) => m.key === "ctr"), true);
  eq("but not marked", ranked.find((m) => m.key === "ctr")!.onObjective, false);
  eq("nothing is dropped by ranking", ranked.length, issuesIn(moves).length);

  // Same moves, objective switched: neither leads nor CPL has an issue, so
  // nothing is pinned and the list falls back to biggest-move-first.
  const onLeadsObj = rankedIssues(moves, "leads");
  eq("a different objective marks nothing here", onLeadsObj.some((m) => m.onObjective), false);
  eq("and the order is then purely by size",
     onLeadsObj.map((m) => m.key), ["cpAtt", "midBuy", "att", "ctr"]);
  eq("which is a different order from the one above",
     ranked.map((m) => m.key), ["cpAtt", "att", "midBuy", "ctr"]);

  // ── step 7 now judges an asset on what the objective asks for ───────────
  const A = (name: string, spend: number, leads: number, att: number, buys: number, rev: number) =>
    ({ round_id: "R", kind: "audience" as const, name, spend, leads,
       spend_share: null, att, prev_buys: buys, rev });

  // Cheap leads, no attendees. Invisible to the old screen, which is the point.
  const assets = [
    A("Cold_Broad",   1000, 100, 20, 5, 5000),
    A("Cold_Cheap",    500,  80,  0, 0,    0),
    A("Cold_Costly",  1000,  20, 20, 5, 5000),
  ];

  const onLeads = candidatesFrom(assets, "R", "leads");
  eq("on leads, the expensive one is the candidate",
     onLeads.shown.map((c) => c.kind), ["watch"]);
  ok("and it is named by cost per lead", /cost per lead/.test(onLeads.shown[0].headline),
     `\n       got ${onLeads.shown[0].headline}`);
  eq("Cold_Cheap is not blamed — it bought leads", onLeads.shown.some((c) => /Cold_Cheap/.test(c.evidence)), false);

  // Same three assets, objective switched: now the cheap-lead audience that
  // produced nobody is the finding, and the "costly" one is fine.
  const onAtt = candidatesFrom(assets, "R", "att");
  eq("on attendance, the one that produced nobody surfaces",
     onAtt.shown.map((c) => c.kind), ["cut"]);
  // The finding a cost-per-lead screen cannot make: the audience works, and
  // the people it brings do not turn up.
  ok("and it names both halves of the finding",
     /brought 80 leads and no attendees/.test(onAtt.shown[0].headline),
     `\n       got ${onAtt.shown[0].headline}`);
  ok("saying plainly why CPL missed it",
     /cost per lead this looks like a working audience/.test(onAtt.shown[0].detail),
     `\n       got ${onAtt.shown[0].detail}`);
  // An asset with NO leads is a different case and must not get that wording —
  // it is as likely to be broken tracking as a bad audience.
  const noLeads = candidatesFrom(
    [A("Cold_Broad", 1000, 100, 20, 5, 5000), A("Cold_Dark", 500, 0, 0, 0, 0)], "R", "att");
  ok("an asset with no leads is called out as tracking, not conversion",
     /no lead carries its name/.test(noLeads.shown[0].detail),
     `\n       got ${noLeads.shown[0].detail}`);
  eq("Cold_Costly is no longer a candidate", onAtt.shown.some((c) => /Cold_Costly/.test(c.evidence)), false);
  eq("the noun follows the objective", [onLeads.noun, onAtt.noun], ["lead", "attendee"]);

  // THE REAL CASE. 0526-03's best audience produced three attendees against a
  // floor of ten, so nothing is ranked and the screen says how short it fell.
  const thin = candidatesFrom(
    [A("Cold_A", 400, 40, 3, 0, 0), A("Cold_B", 400, 40, 2, 0, 0)], "0526-03", "att");
  eq("too few outcomes means nothing is ranked", thin.shown.length, 0);
  eq("and the shortfall is reported, not left blank",
     [thin.tooThin?.best, thin.tooThin?.floor], [3, MIN_ASSET_OUTCOME]);
  eq("an empty list is not silently a clean bill", thin.tooThin !== null, true);
  eq("with only one kind present, that is the kind reported",
     [thin.tooThin?.kinds, thin.tooThin?.all], [["audience"], true]);

  // 0526-02 exactly: six audiences all under the floor, one creative well over
  // it. Pooling the two passes on the creative and the screen would then claim
  // it had compared audiences it never looked at.
  const C = (name: string, spend: number, leads: number, att: number) =>
    ({ round_id: "R", kind: "creative" as const, name, spend, leads,
       spend_share: null, att, prev_buys: 0, rev: 0 });
  const mixed = candidatesFrom(
    [A("Cold_A", 260, 29, 4, 0, 0), A("Cold_B", 213, 30, 6, 0, 0),
     C("Static_Big", 400, 50, 21), C("Static_Small", 73, 9, 3)],
    "0526-02", "att");
  eq("one kind thin and one not is not 'all'", mixed.tooThin?.all, false);
  eq("and it names the kind that could not be compared", mixed.tooThin?.kinds, ["audience"]);
  eq("the best is taken from the THIN kind, not the pool", mixed.tooThin?.best, 6);

  // A round with NO attendance imported must not propose cutting every audience.
  const none = candidatesFrom(
    [A("Cold_A", 400, 40, 0, 0, 0), A("Cold_B", 400, 40, 0, 0, 0)], "R", "att");
  eq("a nought the whole round shares blames nobody", none.shown.length, 0);
  eq("and it is reported as the round's, not the asset's", none.roundHasNone, true);

  // Before 0033 the columns don't exist. Absent must not read as zero.
  const old = [{ round_id: "R", kind: "audience" as const, name: "Cold_A",
                 spend: 400, leads: 40, spend_share: null }];
  eq("a database without 0033 says so", candidatesFrom(old, "R", "att").unavailable, true);
  eq("rather than cutting every audience", candidatesFrom(old, "R", "att").shown.length, 0);
  eq("and leads still work without it", candidatesFrom(old, "R", "leads").unavailable, false);

  // Revenue's ratio runs the OTHER WAY — low ROAS is the problem, not high.
  const rev = candidatesFrom(
    [A("Good", 1000, 100, 50, 20, 4000), A("Bad", 1000, 100, 50, 20, 500)], "R", "rev");
  eq("on revenue the poor return is the candidate",
     rev.shown.map((c) => c.evidence.split(" ")[0]), ["Bad"]);
  ok("and it is named as ROAS", /ROAS/.test(rev.shown[0].headline),
     `\n       got ${rev.shown[0].headline}`);
  eq("revenue is judged on preview purchases, as ROAS already is",
     OBJECTIVE_OUTCOME.rev.count, "prev_buys");

  eq("outcomeOf reads the objective's field", outcomeOf(assets[0], "att"), 20);
  eq("and returns null when the column is absent", outcomeOf(old[0], "att"), null);
}

console.log("\nCLARITY SCROLL");
{
  // A real export, trimmed to five readings. Every quirk that matters is in
  // here: the BOM, the metadata block, the blank lines, the US date order, and
  // page views that disagree with the curve's own base.
  const CLARITY = '﻿' + [
    '"Project name","Shely\'s Landing Page 0526-03"',
    '"Date range","05/25/2026 12:00 AM - 05/27/2026 11:59 PM"',
    "",
    "",
    '"Visited URL matches regex","^https://webinar\\.memiai\\.online/x$"',
    "",
    '"Page views","60"',
    "",
    "",
    '"Metric","Scroll"',
    "",
    '"Scroll depth","No. of visitors","% drop off"',
    '"5","55","5.17"',
    '"10","35","39.66"',
    '"50","28","51.72"',
    '"95","26","55.17"',
    '"100","15","74.14"',
    "",
  ].join("\n");

  const c = parseClarityScroll(CLARITY, "Clarity_Scroll_Mobile_x.csv");

  eq("the project name survives its apostrophe", c.page_label, "Shely's Landing Page 0526-03");
  eq("device comes off the file name", c.device, "mobile");
  eq("a file that names no device says so", deviceFromName("Clarity_Scroll_x.csv"), "all");

  // Clarity is a Microsoft product and writes MM/DD/YYYY. toDate() resolves an
  // ambiguous slash date DAY-first, which is right for the SG exports it was
  // written for and would put this export a month out.
  eq("US date order, not the shared day-first rule", c.captured_from, "2026-05-25");
  eq("and the far end too", c.captured_to, "2026-05-27");
  eq("the shared reader would have disagreed", toDate("05/06/2026"), "2026-06-05");

  // THE DENOMINATOR. Page views is 60 and the curve is built on 58: a view that
  // never fired a scroll event is a view and is not on the curve. Reading the
  // 60 would understate every band by 3.3% and nothing would show it.
  eq("sessions come from the curve, not from page views", c.sessions, 58);
  eq("page views are kept anyway", c.page_views, 60);
  eq("every row agrees on the base", sessionsFrom(c.points).spread, 0);
  eq("all five readings survive", c.points.length, 5);
  eq("and they are in depth order", c.points.map((p) => p.depth), [5, 10, 50, 95, 100]);

  /* PAGE IDENTITY. The key is the address, and the whole reason it exists is
     that two pages in one round/device/window must not look like a re-export of
     each other — which once deleted LP1 when LP2 arrived. */
  eq("the query-string group Clarity always appends comes off",
     pageKeyOf("^https://webinar\\.memiai\\.online/ai-avatar-discovery-webinar(\\?.*)?$", "Shely's Landing Page 0726-01"),
     "webinar.memiai.online/ai-avatar-discovery-webinar");
  eq("and the two real pages stay different keys",
     pageKeyOf("^https://webinar\\.memiai\\.online/memi-ai-discovery-webinar-2(\\?.*)?$", null),
     "webinar.memiai.online/memi-ai-discovery-webinar-2");
  eq("a trailing .* is scaffolding too", pageKeyOf("^https://memi\\.ai/webinar-reg.*$", null), "memi.ai/webinar-reg");
  /* But an alternation is part of the address. Stripping it would collapse two
     pages onto one key, which is this function's one job to prevent. */
  eq("a trailing alternation is NOT scaffolding",
     pageKeyOf("^https://memi\\.ai/(pricing|plans)$", null), "memi.ai/(pricing|plans)");
  eq("no filter at all falls back to the project name",
     pageKeyOf(null, "Shely's Landing Page 0726-01"), "shely's landing page 0726-01");

  // Wrong file, refused by name rather than half-read.
  ok("a clicks export is refused", (() => {
    try { parseClarityScroll(CLARITY.replace('"Scroll"', '"Clicks"'), "x.csv"); return false; }
    catch (e) { return e instanceof ClarityError && /not Scroll/.test(e.message); }
  })());
  ok("a file with no curve in it is refused", (() => {
    try { parseClarityScroll('"Project name","x"\n"Metric","Scroll"\n', "x.csv"); return false; }
    catch (e) { return e instanceof ClarityError; }
  })());

  // ── the curve, as shares ────────────────────────────────────────────────
  const curve = curveOf(c.points, c.sessions);
  eq("the first band's loss is the bounce", curve[0].lost, 3);
  eq("stated as a share", Number(curve[0].lostPts.toFixed(2)), 5.17);
  eq("retention at the bottom", Number(curve[4].pct.toFixed(2)), 25.86);

  // The worst step is the SECOND reading here, and the loop has to start from
  // sessions rather than from the first reading or it could never say so.
  const worst = biggestDrop(curve)!;
  eq("the biggest fall is found", worst.depth, 10);
  eq("and it is 20 sessions", worst.lost, 20);

  // ── the constraint ──────────────────────────────────────────────────────
  // 0526-03: 141 leads on 377 clicks = 37.40%. At 95% depth 44.83% are still
  // reading; at 100% only 25.86% are. So the form is at or above 95%.
  const leadGen = (141 / 377) * 100;
  const bounded = ceilingOf(curve, leadGen);
  eq("the form is bounded above the last band", bounded.kind, "bounded");
  eq("at the deepest band that clears lead gen", (bounded as { depth: number }).depth, 95);

  // If everyone who converted was still present at the bottom, scroll is not
  // the constraint — and saying "the form is above 100%" would be nonsense.
  eq("a curve that clears it everywhere is unbounded",
     ceilingOf(curve, 10).kind, "unbounded");

  // More conversions than scrollers is not a finding, it is a contradiction.
  eq("and one that clears it nowhere is impossible",
     ceilingOf(curve, 99).kind, "impossible");
  eq("no lead gen means no claim", ceilingOf(curve, null).kind, "unknown");

  // ── coverage ────────────────────────────────────────────────────────────
  const thin = coverageOf(58, 377);
  eq("58 sessions against 377 clicks is a sample", thin.thin, true);
  eq("and the share is stated", Number(thin.pct!.toFixed(1)), 15.4);
  eq("full coverage is not thin", coverageOf(340, 377).thin, false);
  eq("but a small sample is, however complete", coverageOf(12, 12).thin, true);
  // Clarity seeing more than the ads bought is organic traffic, not an error.
  const over = coverageOf(500, 377);
  eq("more sessions than clicks is its own case", over.over, true);
  eq("and it is not called thin", over.thin, false);

  // ── which round a window describes ──────────────────────────────────────
  const R = (id: string, s: string, e: string) =>
    ({ round_id: id, client_id: "shely", start_date: s, end_date: e, session_dates: [] });
  const rs = [R("0526-02", "2026-05-13", "2026-05-19"), R("0526-03", "2026-05-23", "2026-05-27")];
  eq("a window inside a round picks it",
     roundForWindow("2026-05-25", "2026-05-27", rs)?.round.round_id, "0526-03");
  // Overlap, not containment: "last 7 days" over a 5-day round is the ordinary
  // case and refusing it would refuse most real exports.
  const wide = roundForWindow("2026-05-21", "2026-05-27", rs)!;
  eq("a wider window still picks the round it covers", wide.round.round_id, "0526-03");
  eq("and reports how much of it actually overlapped", [wide.days, wide.span], [5, 7]);
  eq("most overlap wins when two rounds are in range",
     roundForWindow("2026-05-18", "2026-05-24", rs)?.round.round_id, "0526-02");
  eq("a window touching no round picks none",
     roundForWindow("2026-05-20", "2026-05-22", rs), null);
  eq("and no dates at all picks none", roundForWindow(null, null, rs), null);

  // Two device exports of one round are shown separately, largest first — they
  // are not summable, so this only decides reading order.
  const run = (id: string, dev: string, n: number): ScrollRun => ({
    run_id: id, round_id: "0526-03", page_label: null, device: dev, sessions: n,
    page_views: null, captured_from: null, captured_to: null, points: [],
  });
  eq("the biggest sample is read first",
     runsFor([run("a", "desktop", 20), run("b", "mobile", 58)], "0526-03").map((r) => r.run_id),
     ["b", "a"]);
  eq("another round's curve is not shown", runsFor([run("a", "mobile", 58)], "DEMO-W1").length, 0);

  // ── the whole way through the importer ──────────────────────────────────
  const tables: any = { rounds: ROUNDS, round_sessions: [], scroll_runs: [], scroll_depths: [], import_batches: [] };
  const wdb = writableDb(tables);
  const plan = await planImport(wdb, {
    source: "scroll", clientId: "shely", fileName: "Clarity_Scroll_Mobile.csv", text: CLARITY,
  });

  eq("the round comes off the date range", plan.ops.scroll!.run.round_id, "0526-03");
  eq("a scroll import writes no events", plan.ops.events.length, 0);
  eq("and parks nobody", plan.ops.unmatched.length, 0);
  eq("the curve is what it writes", plan.diff.newRows, 5);
  eq("coverage is the export's own window", [plan.coverage.start, plan.coverage.end],
     ["2026-05-25", "2026-05-27"]);
  ok("page views disagreeing with the base is said out loud",
     plan.warnings.some((w) => /60 page views/.test(w) && /58 sessions/.test(w)),
     `\n       ${plan.warnings.join("\n       ")}`);

  await commitPlan(wdb, "batch-1", plan);
  eq("one run is stored", tables.scroll_runs.length, 1);
  eq("with all five readings", tables.scroll_depths.length, 5);

  /*
   * AND THE CURVE IS ON THE RUN, which is the only copy anything reads.
   *
   * 0092 moved the read side to scroll_runs.points and left the write side
   * writing scroll_depths, so for a while every import produced a run with an
   * empty curve. Nothing threw; the row appeared with the right sessions and no
   * readings, which on screen is indistinguishable from a page nobody has
   * measured. The assertions above passed throughout — they checked the audit
   * table, not the surface v_scroll_runs exposes.
   */
  eq("the curve is written onto the run, not only into scroll_depths",
     (tables.scroll_runs[0].points ?? []).length, 5);
  eq("keyed as the view and curveOf() expect",
     Object.keys(tables.scroll_runs[0].points[0]).sort(), ["depth", "drop_off_pct", "visitors"]);
  eq("and it carries the real readings",
     tables.scroll_runs[0].points.map((p: any) => p.depth), [5, 10, 50, 95, 100]);
  eq("the two copies cannot disagree — same depths in both",
     tables.scroll_runs[0].points.map((p: any) => p.depth),
     tables.scroll_depths.map((d: any) => d.depth_pct));

  /*
   * THE CAMPAIGN LOOKUP IS CACHED, SO A COMMIT HAS TO REFRESH IT.
   *
   * mv_campaign_dimensions is a materialised view — five views read it and
   * rebuilding it per query was about half the database floor. It only changes
   * when a file lands or a rule is edited, and a file has just landed. Until
   * the refresh runs, a campaign introduced by this import has no row and reads
   * as having no market and no landing page.
   *
   * Pinned here because the failure is invisible: the import succeeds, the
   * numbers are almost right, and the only symptom is attribution quietly
   * understating for whatever is new.
   */
  ok("committing refreshes the campaign lookup",
     (wdb as any).rpcCalls.includes("fo_refresh_lookups"),
     `\n       rpc calls: ${JSON.stringify((wdb as any).rpcCalls)}`);

  // Re-exporting the same days is how late data arrives. It must REPLACE:
  // two copies of one measurement would read as twice the traffic.
  const again = await planImport(wdb, {
    source: "scroll", clientId: "shely", fileName: "Clarity_Scroll_Mobile.csv", text: CLARITY,
  });
  eq("a re-export is a change, not an insert", [again.diff.newRows, again.diff.changedRows], [0, 5]);
  ok("and it says it would restate what is stored", again.diff.restatements.length === 1);

  await commitPlan(wdb, "batch-2", again);
  eq("there is still only one run", tables.scroll_runs.length, 1);
  eq("and still only five readings", tables.scroll_depths.length, 5);
  eq("and the replacement carries its curve too",
     (tables.scroll_runs[0].points ?? []).length, 5);

  /*
   * TWO LANDING PAGES ARE TWO MEASUREMENTS, NOT ONE RE-EXPORT.
   *
   * A round can run LP1 and LP2 — this app compares them on a tab of its own —
   * and each has its own curve. The replace test above matched on round, device
   * and window and nothing else, so importing LP2 over LP1 looked like the same
   * export arriving twice and DELETED LP1. Two pages measured, one silently
   * gone, and the screen showing the survivor as if it described the round.
   *
   * The page comes off the URL filter rather than "Project name", because the
   * project name is what a person typed into Clarity and carries the round on
   * the real exports — keying on it would make one unchanged page look like a
   * new page every round, which is the same fault pointing the other way.
   */
  eq("the page is recorded off the URL filter",
     tables.scroll_runs[0].page_key, "webinar.memiai.online/x");

  const otherPage = await planImport(wdb, {
    source: "scroll", clientId: "shely", fileName: "Clarity_Scroll_Mobile.csv",
    text: CLARITY.replace("online/x$", "online/lp2$"),
  });
  eq("a second landing page is an insert, not a change",
     [otherPage.diff.newRows, otherPage.diff.changedRows], [5, 0]);
  ok("and it restates nothing", otherPage.diff.restatements.length === 0);

  await commitPlan(wdb, "batch-3", otherPage);
  eq("both pages are kept", tables.scroll_runs.length, 2);
  eq("with both curves", tables.scroll_depths.length, 10);
  eq("and they are told apart by page",
     tables.scroll_runs.map((r: any) => r.page_key).sort(),
     ["webinar.memiai.online/lp2", "webinar.memiai.online/x"]);

  // The same page again still replaces, so fixing the loss did not cost the
  // thing the replace was for.
  const lp2Again = await planImport(wdb, {
    source: "scroll", clientId: "shely", fileName: "Clarity_Scroll_Mobile.csv",
    text: CLARITY.replace("online/x$", "online/lp2$"),
  });
  eq("re-exporting one of them is still a change",
     [lp2Again.diff.newRows, lp2Again.diff.changedRows], [0, 5]);
  await commitPlan(wdb, "batch-4", lp2Again);
  eq("and neither page is duplicated", tables.scroll_runs.length, 2);

  // A window no round covers is refused with the rounds named, not filed
  // against whichever round happens to be nearest.
  ok("a window outside every round is refused", await (async () => {
    try {
      await planImport(writableDb({ rounds: ROUNDS, round_sessions: [] }), {
        source: "scroll", clientId: "shely", fileName: "x.csv",
        text: CLARITY.replace("05/25/2026", "09/25/2026").replace("05/27/2026", "09/27/2026"),
      });
      return false;
    } catch (e) {
      return e instanceof ImportError && /No round overlaps/.test(e.message)
          && (e.detail ?? []).some((d) => /0526-03/.test(d));
    }
  })());
}

// A third of Shely's webinar room joins on a forwarded link, so those people
// never opted in and the export carries a display name and nothing else. Every
// one of them used to park, which read as a show rate of 32% against a real one
// near 60% — and read that way silently, because a parked row is invisible on
// every screen except the queue.
//
// "We don't know WHO" and "we don't know IF" are different facts. The first is
// countable.
console.log("\nUnidentified — counted as a headcount, attached to nobody");
{
  const db = () => fakeDb({ rounds: ROUNDS, contacts: [], events: [], ads_performance: [], v_column_map: [] });

  const att = await planImport(db(), {
    source: "attendance", clientId: "shely", fileName: "zoom.csv",
    text: [
      "round_id,name,email,phone,source,minutes_watched",
      "0526-02,Amy Teo,amy@x.com,,META Ads,88",   // has an address: resolvable, so it parks
      "0526-02,Katherine,,,Organic,71",            // name only
      "0526-02,Philip,,,Organic,64",               // name only
      "0526-02,,,,Organic,12",                     // nothing at all
    ].join("\n"),
  });
  eq("the named organic attendees are counted", att.counts.unidentified, 2);
  eq("a row with an address but no match still parks", att.counts.parked, 2);
  eq("only the two anonymous heads are written", att.ops.events.length, 2);
  const anon = att.ops.events.filter((e) => e.contact_id === null);
  eq("two of them have nobody attached", anon.length, 2);
  eq("they carry the round they were in", anon[0].round_id, "0526-02");
  eq("and the source the export gave", anon[0].source, "Organic");
  eq("but no acquisition round to claim", anon[0].lead_round_id, null);
  ok("they are labelled, not disguised", anon.every((e) => e.match_status === "unidentified"));

  // Idempotence is the whole reason the name is read. Without a stable handle
  // a re-dropped roster would count the same room twice.
  const again = await planImport(db(), {
    source: "attendance", clientId: "shely", fileName: "zoom.csv",
    text: [
      "round_id,name,email,phone,source,minutes_watched",
      "0526-02,Katherine,,,Organic,71",
      "0526-02,Katherine,,,Organic,71",
    ].join("\n"),
  });
  eq("the same name twice in one round is one head", again.counts.unidentified, 1);
  eq("and the second is a duplicate, not a park", again.counts.duplicates, 1);

  // Same rule on the leads side, and it must not promote anyone into paid.
  const leads = await planImport(db(), {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: [
      "name,email,phone,event_date,source,utm_term",
      "Judy Weng,,,2026-05-15,Organic,",
      "Nisa de Souza,,,2026-05-15,AOAI,",
      "Ghost,,,2026-05-15,,Cold_Broad",           // an ad set but still no address
    ].join("\n"),
  });
  eq("named organic leads are counted", leads.counts.unidentified, 3);
  eq("the export's own source is kept", leads.ops.events[1].source, "AOAI");
  eq("a bare ad set does not make someone paid", leads.ops.events[2].source, "Organic");
  ok("no contact is invented for any of them", leads.ops.contacts.length === 0);
}

{
  // ── A ROUND IS FILED UNDER THE MONTH IT IS NAMED FOR ──────────────────────
  // Rounds are MMYY-NN and run about a week, so two of Shely's twelve open in
  // the month before the one they are called after. Filing them by start_date
  // put 0826-01 in July and 0926-01 in August — and September, having no round
  // that started in it, was never offered as a period at all.
  const r = (round_id: string, start_date: string, end_date: string) =>
    ({ round_id, start_date, end_date });

  eq("a round inside its month is filed there",
     monthOf(r("0726-02", "2026-07-09", "2026-07-14")), "2026-07");
  eq("a round opening the month before is filed by its name",
     monthOf(r("0826-01", "2026-07-31", "2026-08-06")), "2026-08");
  eq("and so is the September round that opens in August",
     monthOf(r("0926-01", "2026-08-28", "2026-09-03")), "2026-09");
  eq("a name that misses the round's dates is not believed",
     monthOf(r("0126-01", "2026-08-28", "2026-09-03")), "2026-08");
  eq("nor is a month that is not a month",
     monthOf(r("9926-01", "2026-08-28", "2026-09-03")), "2026-08");
  eq("a round_id in no known shape falls back to when it ran",
     monthOf(r("demo-w1", "2026-08-28", "2026-09-03")), "2026-08");

  // Every round lands in exactly one month, and all five months exist.
  const shely = [
    r("0526-02", "2026-05-13", "2026-05-19"), r("0526-03", "2026-05-23", "2026-05-28"),
    r("0626-01", "2026-06-05", "2026-06-09"), r("0626-02", "2026-06-19", "2026-06-23"),
    r("0726-01", "2026-07-01", "2026-07-07"), r("0726-02", "2026-07-09", "2026-07-14"),
    r("0726-03", "2026-07-15", "2026-07-21"), r("0726-04", "2026-07-22", "2026-07-30"),
    r("0826-01", "2026-07-31", "2026-08-06"), r("0826-02", "2026-08-07", "2026-08-20"),
    r("0826-03", "2026-08-21", "2026-08-27"), r("0926-01", "2026-08-28", "2026-09-03"),
  ];
  const by = new Map<string, number>();
  for (const x of shely) by.set(monthOf(x), (by.get(monthOf(x)) ?? 0) + 1);
  eq("five months are offered, not four", by.size, 5);
  eq("September has the round it is named for", by.get("2026-09"), 1);
  eq("August has three, including the one that opened in July", by.get("2026-08"), 3);
  eq("July keeps its four", by.get("2026-07"), 4);
  eq("every round is filed exactly once",
     [...by.values()].reduce((a, b) => a + b, 0), shely.length);
}

{
  // ── META "PULL NOW": THE TRANSLATION ──────────────────────────────────────
  // Every one of these is a trap the AcqOS brief paid for live, or a rule this
  // app already enforces that a pull could quietly break.
  const rounds = [{ round_id: "0926-01" }, { round_id: "0826-01" }, { round_id: "0526-02" }];

  // A number Meta did not send is not a zero. ads_performance columns default
  // to 0, so an absent field would arrive looking measured.
  eq("an absent field is null, not zero", num(undefined), null);
  eq("an empty string is null too", num(""), null);
  eq("a real zero survives as zero", num("0"), 0);
  eq("a number is a number", num("123.45"), 123.45);

  // Trap 5.7 — three click metrics, none interchangeable.
  const clicky = {
    clicks: "500", inline_link_clicks: "120",
    actions: [{ action_type: "outbound_click", value: "90" },
              { action_type: "post_engagement", value: "400" }],
  };
  eq("link clicks are the default reading", clicksFrom(clicky, "link"), 120);
  eq("outbound clicks come out of actions, not the top level", clicksFrom(clicky, "outbound"), 90);
  eq("all-clicks includes likes and profile taps", clicksFrom(clicky, "all"), 500);
  eq("no outbound action is null, not zero", clicksFrom({ actions: [] }, "outbound"), null);

  // The account's local day. Appending Z shifts a Singapore account eight hours.
  eq("a date_start is the account's own day", dayOf({ date_start: "2026-08-28" }), "2026-08-28");
  eq("an instant is not a day", dayOf({ date_start: "2026-08-28T00:00:00Z" }), null);

  // The round comes from the campaign, by the same rule the CSV import uses.
  eq("a campaign names its round through underscores",
     roundOf("DF_SG_Preview_Sprint1_0926_01_LP1GHL", rounds), "0926-01");
  eq("a campaign naming no round is not guessed into one",
     roundOf("DF_MY_Preview_Sprint1_1026_01", rounds), null);

  const pulled = toAdRows([
    { date_start: "2026-08-28", campaign_name: "DF_SG_Preview_Sprint1_0926_01_LP1GHL",
      adset_name: "Cold_Broad", ad_name: "Static_A",
      spend: "163.11", impressions: "9001", clicks: "77", inline_link_clicks: "41" },
    // a campaign for a round nobody has created — the main use case, refused
    { date_start: "2026-08-28", campaign_name: "DF_MY_Preview_Sprint1_1026_01_LP1",
      adset_name: "Cold_Broad", ad_name: "Static_A", spend: "20.00", impressions: "500" },
    // Meta sent no spend for this one. Absent, not zero.
    { date_start: "2026-08-29", campaign_name: "DF_MY_Preview_Sprint1_0926_01_LP1",
      adset_name: "Cold_Broad", ad_name: "Static_B", impressions: "700", inline_link_clicks: "3" },
  ], rounds);

  eq("rows whose round exists are written", pulled.rows.length, 2);
  eq("a campaign with no round is refused", pulled.skipped.length, 1);
  eq("and it is named, not silently dropped", pulled.skipped[0].reason, "no_round_for_campaign");
  eq("the refused campaign is reported back",
     pulled.skipped[0].campaign, "DF_MY_Preview_Sprint1_1026_01_LP1");
  eq("clicks default to link clicks", pulled.rows[0].clicks, 41);
  eq("unsent spend stays absent", pulled.rows[1].spend, null);
  ok("reach is never written per ad (0016)", pulled.rows.every((r) => r.reach === null));
  ok("every row is marked as meta", pulled.rows.every((r) => r.channel === "meta"));

  // 0016 — reach only at campaign level, with ad_set null, which is what the
  // views key on. Six ad sets of 0526-02 summed to 20,665 against a true 11,380.
  const reach = toReachRows([
    { date_start: "2026-05-13", campaign_name: "DF_SG_Preview_Sprint1_0526_02", reach: "11380" },
  ], rounds);
  eq("campaign reach is written", reach.rows[0].reach, 11380);
  eq("with no ad set, which is what 0016's rule reads", reach.rows[0].ad_set, null);
  eq("and no ad", reach.rows[0].ad, null);
  eq("spend is not written twice", reach.rows[0].spend, null);
  eq("nor are impressions", reach.rows[0].impressions, null);

  // Trap 5.1 — the window overlaps on purpose, so the second write must be a
  // no-op. Pressing the button five times equals pressing it once.
  const already = pulled.rows.map(adKey);
  eq("a pull that repeats loaded history writes nothing",
     newRows(pulled.rows, already).length, 0);
  eq("a genuinely new row is still written",
     newRows([...pulled.rows, { ...pulled.rows[0], date: "2026-08-30" }], already).length, 1);
  eq("a row repeated inside one pull is written once",
     newRows([pulled.rows[0], pulled.rows[0]], []).length, 1);
  eq("the key is the pipeline's own",
     adKey({ round_id: "0926-01", date: "2026-08-28", campaign: "C", ad_set: "A", ad: "X" }),
     "0926-01|2026-08-28|C|A|X");

  // Trap 5.2 — a multi-day range without time_increment returns ONE date stamped
  // on every row. It looked present and was worthless, twice, in production.
  const fiveDays = toAdRows(
    ["2026-08-28", "2026-08-29", "2026-08-30", "2026-08-31", "2026-09-01"].map((d) => ({
      date_start: d, campaign_name: "DF_SG_Preview_Sprint1_0926_01", ad_name: "A", spend: "10",
    })), rounds);
  eq("a five-day pull carries five distinct dates",
     new Set(fiveDays.rows.map((r) => r.date)).size, 5);

  // The token rides in paging.next. AcqOS leaked a live one this way.
  eq("a token never survives into anything printable",
     scrub("https://graph.facebook.com/x?access_token=EAABs3cret&after=abc"),
     "https://graph.facebook.com/x?access_token=REDACTED&after=abc");
  ok("and not in an error message either",
     !scrub("failed: access_token=EAABs3cret").includes("EAABs3cret"));
}

{
  // ── REACH IS THE ONE NUMBER A PULL MUST NOT MERGE ─────────────────────────
  // 0016 sums every ad_set-null row. The CSV already leaves exactly one per
  // round — ALL CAMPAIGNS 0726-02, holding 48,287 — so a campaign-level pull
  // adding a second would roughly double the reach and halve the frequency,
  // beside a spend that stayed perfectly correct.
  const rounds2 = [{ round_id: "0726-02" }, { round_id: "0926-01" }];
  const reachRows = toReachRows([
    { date_start: "2026-07-09", campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1", reach: "31000" },
    { date_start: "2026-08-28", campaign_name: "DF_SG_Preview_Sprint1_0926_01_LP1", reach: "9000" },
  ], rounds2).rows;

  // 0726-02 is already measured by the CSV; 0926-01 is not.
  const already = [coarseKey("0726-02")];
  const split = splitReach(reachRows, already);

  eq("a round the CSV already measured is left alone", split.write.length, 1);
  eq("and the withheld row is named, not dropped", split.withheld.length, 1);
  eq("with the reason on it", split.withheld[0].reason, "reach_already_measured");
  eq("the unmeasured round still gets its reach", split.write[0].round_id, "0926-01");
  eq("carrying the figure", split.write[0].reach, 9000);

  // Two campaigns in one round-day cannot be added either: 0526-03's two report
  // 7,902 and 4,863 against a true 10,131.
  const twoCampaigns = toReachRows([
    { date_start: "2026-08-28", campaign_name: "DF_SG_Preview_Sprint1_0926_01_LP1", reach: "7902" },
    { date_start: "2026-08-28", campaign_name: "DF_MY_Preview_Sprint1_0926_01_LP1", reach: "4863" },
  ], rounds2).rows;
  const two = splitReach(twoCampaigns, []);
  eq("a round gets one reach row even from two campaigns", two.write.length, 1);
  eq("and the second is named rather than added", two.withheld.length, 1);

  // The whole point, stated as the acceptance test: pulling over loaded history
  // leaves the reported reach exactly where it was.
  const nothingNew = splitReach(
    toReachRows([{ date_start: "2026-07-09",
                   campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1", reach: "31000" }],
                rounds2).rows,
    [coarseKey("0726-02")]);
  eq("a pull over 0726-02 writes no reach at all", nothingNew.write.length, 0);

  // The case the live dry run exposed: the coarse row is dated 9 July and covers
  // the whole round, so the OTHER days must be withheld too. Keyed per day, four
  // of these got through and would have been summed into the 48,287.
  const wholeWindow = splitReach(
    toReachRows(
      ["2026-07-09", "2026-07-10", "2026-07-11", "2026-07-12", "2026-07-13"].map((d) => ({
        date_start: d, campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1", reach: "9000",
      })), rounds2).rows,
    [coarseKey("0726-02")]);
  eq("no day of a measured round writes reach", wholeWindow.write.length, 0);
  eq("and all five are named", wholeWindow.withheld.length, 5);
}

{
  // ── THE ROUND IS THE DAY'S, NOT THE CAMPAIGN NAME'S ───────────────────────
  // DF_SG_Preview_Sprint1_0726_01_AI_LP kept spending after 0726-01 closed, so
  // $596.99 of it falls inside 0726-02's window and the CSV filed it there.
  // Matching on the name instead moves that money into 0726-01, where $1,148.99
  // of the same campaign already sits, and counts the same spend twice.
  const dated = [
    { round_id: "0726-01", start_date: "2026-07-01", end_date: "2026-07-07" },
    { round_id: "0726-02", start_date: "2026-07-09", end_date: "2026-07-14" },
  ];

  eq("a day inside a round belongs to that round, whatever the campaign is called",
     roundOf("DF_SG_Preview_Sprint1_0726_01_AI_LP", dated, "2026-07-12"), "0726-02");
  eq("and the same campaign inside its own window stays there",
     roundOf("DF_SG_Preview_Sprint1_0726_01_AI_LP", dated, "2026-07-03"), "0726-01");
  eq("a day in no round falls back to the name",
     roundOf("DF_SG_Preview_Sprint1_0726_01_AI_LP", dated, "2026-07-08"), "0726-01");
  eq("a day in no round with a nameless campaign is refused",
     roundOf(null, dated, "2026-07-08"), null);

  // End to end: the whole 9-13 July window, exactly as Meta returns it.
  const july = toAdRows([
    { date_start: "2026-07-12", campaign_name: "DF_SG_Preview_Sprint1_0726_01_AI_LP",
      ad_name: "A", spend: "596.99" },
    { date_start: "2026-07-10", campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1",
      ad_name: "B", spend: "1380.63" },
  ], dated);
  eq("both land in 0726-02, which is when the money was spent",
     new Set(july.rows.map((r) => r.round_id)).size, 1);
  eq("and that round is 0726-02", july.rows[0].round_id, "0726-02");
  eq("nothing is refused", july.skipped.length, 0);

  // The API returns a row for every live ad every day, including days it did
  // nothing. Meta's UI export drops those, so the CSV has 144 where the API has
  // 147. Writing them moves no number and adds columns of zeroes to tabs that
  // had no column at all.
  const withEmpties = toAdRows([
    { date_start: "2026-07-11", campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1",
      adset_name: "Cold_Broad", ad_name: "Dormant", spend: "0", impressions: "0" },
    { date_start: "2026-07-11", campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1",
      adset_name: "Cold_Broad", ad_name: "Live", spend: "12.50", impressions: "300" },
    // no spend, but it WAS shown — a real measurement, kept
    { date_start: "2026-07-11", campaign_name: "DF_SG_Preview_Sprint1_0726_02_LP1",
      adset_name: "Cold_Broad", ad_name: "Seen", spend: "0", impressions: "44" },
  ], dated);
  eq("an all-nothing row is not written", withEmpties.rows.length, 2);
  eq("and it is counted, not dropped in silence", withEmpties.skipped.length, 1);
  eq("with its own reason", withEmpties.skipped[0].reason, "measured_nothing");
  ok("a row with impressions but no spend is kept",
     withEmpties.rows.some((r) => r.ad === "Seen"));
}

{
  // ── A LONG WINDOW IS ASKED FOR IN PIECES ──────────────────────────────────
  // 25 Feb to 27 Apr at ad level fails on this account — "An unknown error
  // occurred" — while the same range as monthly requests works every time. A
  // person asking for February to April is asking something reasonable, so the
  // splitting happens here rather than in their head.
  const slices = sliceWindow("2026-02-25", "2026-04-27");
  ok("a 62-day window is split", slices.length > 1);
  eq("the first slice starts where asked", slices[0][0], "2026-02-25");
  eq("the last slice ends where asked", slices[slices.length - 1][1], "2026-04-27");
  ok("no slice is longer than 28 days", slices.every(([a, b]) =>
    (Date.parse(b) - Date.parse(a)) / 86_400_000 <= 27));

  // Contiguous and non-overlapping: a gap loses a day of spend, an overlap
  // fetches one twice — harmless thanks to the dedupe key, but it would make
  // the row counts lie.
  for (let i = 1; i < slices.length; i++) {
    const prevEnd = Date.parse(slices[i - 1][1]);
    const thisStart = Date.parse(slices[i][0]);
    eq(`slice ${i} starts the day after slice ${i - 1} ends`,
       (thisStart - prevEnd) / 86_400_000, 1);
  }

  eq("a short window is left alone", sliceWindow("2026-07-09", "2026-07-13").length, 1);
  eq("and keeps its dates",
     sliceWindow("2026-07-09", "2026-07-13")[0].join(".."), "2026-07-09..2026-07-13");
  eq("a single day is one slice", sliceWindow("2026-09-08", "2026-09-08").length, 1);
}

{
  // ── A RULE IS A ROW ───────────────────────────────────────────────────────
  // 0073 moves what a campaign name MEANS out of two functions and into rows.
  // These are the seeded rules, verbatim, checked against every campaign name
  // that actually exists in the database. If any of these fail, the migration
  // would move a number.
  const MARKET: DimensionValue[] = [
    { key: "SG", ord: 10, rules: [{ field: "campaign", op: "regex", value: "^DF_SG_" }] },
    { key: "MY", ord: 20, rules: [{ field: "campaign", op: "regex", value: "^DF_MY_" }] },
  ];
  const PAGE: DimensionValue[] = [
    { key: "(not a page)", ord: 5, flags: { none: true }, rules: [
      { field: "campaign", op: "is_empty", value: "" },
      { field: "campaign", op: "contains", value: "{{" },
      { field: "campaign", op: "regex", value: "^\\s*[0-9][0-9\\s,._-]*$" },
    ] },
    { key: "LP2", ord: 10, rules: [{ field: "campaign", op: "regex", value: "LP\\s*2" }] },
    { key: "LP1", ord: 20, rules: [
      { field: "campaign", op: "regex", value: "LP\\s*1" },
      { field: "campaign", op: "regex", value: "LP" },
    ] },
    { key: "Lead Form", ord: 90, flags: { catch_all: true } },
  ];
  const market = (c: string | null) => resolve(MARKET, { campaign: c });
  const page   = (c: string | null) => resolve(PAGE,   { campaign: c });

  // Market, on real campaign names.
  eq("a Singapore campaign resolves SG", market("DF_SG_Preview_Sprint1_0526_02"), "SG");
  eq("a Malaysia campaign resolves MY", market("DF_MY_Preview_Sprint1_0926_01_LP1GHL"), "MY");
  eq("a campaign naming no market resolves nothing", market("AOAI"), null);
  eq("and so does the synthetic reach row", market("ALL CAMPAIGNS 0926-01"), null);
  eq("and a null campaign", market(null), null);
  // The one deliberate difference from fo_country, which returned any two
  // letters after DF_ — a market nobody defined, in no list and on no filter.
  eq("an undefined prefix is Unknown, not a market nobody declared",
     market("DF_TH_Preview_Sprint1_0126_01"), null);

  // Landing page, on every distinct shape in the data.
  eq("LP2 wins over LP, which it contains", page("DF_SG_Preview_Sprint1_0726_03_LP2GHL"), "LP2");
  eq("LP2 with the round code in brackets", page("DF_SG_Preview_Sprint1_0726_04_LP2GHL(0826-02)"), "LP2");
  eq("LP1 proper", page("DF_SG_Preview_Sprint1_0726_02_LP1GHL"), "LP1");
  eq("LP1 with a name after it", page("DF_SG_Preview_Sprint1_0726_023_LP1GHLHenry"), "LP1");
  eq("LP1 with a suffix", page("DF_SG_Preview_Sprint1_0826_03_LP1GHL_AcqOS"), "LP1");
  eq("a bare LP is LP1, as the client confirmed", page("DF_SG_Preview_Sprint1_0626_02_LP"), "LP1");
  eq("and the other bare one", page("DF_SG_Preview_Sprint1_0726_01_AI_LP"), "LP1");
  eq("a campaign naming no page is the lead form",
     page("DF_SG_Preview_Sprint1_0526_02"), "Lead Form");
  eq("and so is an organic name", page("AOAI"), "Lead Form");
  eq("and the demo client's campaigns", page("DEMO \u2014 Evergreen (Google)"), "Lead Form");

  // The exclusions, which must outrank the catch-all.
  eq("an unrendered merge tag is not a page", page("{{campaign.name}}"), null);
  eq("a blank campaign is not a page", page(""), null);
  eq("a null campaign is not a page", page(null), null);
  eq("a bare Meta id is not a page", page("120210983746510456"), null);
  eq("nor an exported id list", page("120210983746510456, 120210983746510457"), null);

  // The mechanism itself.
  eq("an unimplemented operator matches nothing, rather than everything",
     ruleOk({ field: "campaign", op: "sideways" as never, value: "x" }, { campaign: "x" }), false);
  eq("a rule can read the source column, which is what makes affiliate work",
     resolve([{ key: "Affiliate", ord: 10,
                rules: [{ field: "source", op: "contains", value: "affiliate" }] }],
             { campaign: "no token here", source: "Affiliate Partner" }), "Affiliate");
  eq("and the ad set, for audience",
     resolve([{ key: "Cold", ord: 10,
                rules: [{ field: "ad_set", op: "starts_with", value: "Cold_" }] }],
             { campaign: "x", ad_set: "Cold_BusinessOwners" }), "Cold");
  eq("matching is case-insensitive, because people type campaign names",
     page("df_sg_preview_sprint1_0726_03_lp2ghl"), "LP2");
  eq("order decides, so a value sitting higher wins",
     resolve([{ key: "B", ord: 1, rules: [{ op: "contains", value: "LP" }] },
              { key: "A", ord: 2, rules: [{ op: "contains", value: "LP" }] }],
             { campaign: "LP" }), "B");
  eq("nothing matching resolves to nothing, not to the first value",
     resolve(MARKET, { campaign: "nothing here" }), null);
}

{
  // ── WHICH ROUND A DAY OF SPEND BELONGS TO ─────────────────────────────────
  // Market narrows, date decides, name is the fallback. Each of the three has
  // a case below that fails if the order is wrong.
  const R = (round_id: string, start_date: string, end_date: string, country: string | null = null) =>
    ({ round_id, start_date, end_date, country });

  // The real case. DF_SG_..._0726_01_AI_LP kept spending after 0726-01 closed;
  // $596.99 of it burned inside 0726-02's week and belongs to 0726-02. Name-
  // first sends it back to 0726-01 and re-files $7,500.26 across nine rounds.
  const sg = [R("0726-01", "2026-07-01", "2026-07-07"), R("0726-02", "2026-07-09", "2026-07-14")];
  const pickSG = toAdRows([{ date_start: "2026-07-12", spend: "596.99",
    campaign_name: "DF_SG_Preview_Sprint1_0726_01_AI_LP", ad_name: "A" }], sg);
  eq("spend belongs to the round it was spent during, not the one named",
     pickSG.rows[0].round_id, "0726-02");

  // Inside its own window it stays put.
  eq("and the same campaign inside its own week stays there",
     toAdRows([{ date_start: "2026-07-03", spend: "10",
       campaign_name: "DF_SG_Preview_Sprint1_0726_01_AI_LP", ad_name: "A" }], sg).rows[0].round_id,
     "0726-01");

  // The fallback: a period-level export dates every row to the window's first
  // day, so no round contains it and the name is all that is left.
  eq("a day inside no round falls back to the campaign name",
     toAdRows([{ date_start: "2026-07-08", spend: "10",
       campaign_name: "DF_SG_Preview_Sprint1_0726_01_AI_LP", ad_name: "A" }], sg).rows[0].round_id,
     "0726-01");
  eq("and with no name either, it is refused rather than guessed",
     toAdRows([{ date_start: "2026-07-08", spend: "10", campaign_name: "Shely Lead Campaign",
       ad_name: "A" }], sg).skipped[0].reason, "no_round_for_campaign");
}

{
  // ── A MONEY LABEL CARRIES THE CLIENT'S CURRENCY ───────────────────────────
  // The currency used to be written into twenty-one labels, which is how the
  // app came to say SGD to a Malaysian client. Every money row already declares
  // itself with fmt "m", so it is appended once instead.
  eq("a money label takes the client's currency",
     labelOf({ label: "Ads Spent", fmt: "m" }, "MYR"), "Ads Spent (MYR)");
  eq("a count label takes none",
     labelOf({ label: "Overall Attendance", fmt: "i" }, "MYR"), "Overall Attendance");
  eq("a rate label takes none",
     labelOf({ label: "Attendance %", fmt: "p" }, "MYR"), "Attendance %");
  eq("no currency set reads exactly as it did before",
     labelOf({ label: "Total Revenue", fmt: "m" }, null), "Total Revenue (SGD)");
  eq("and so does an undefined one",
     labelOf({ label: "CPL", fmt: "m" }), "CPL (SGD)");
  eq("legacy RM is normalised upstream, so whatever arrives is printed",
     labelOf({ label: "CPA", fmt: "m" }, "MYR"), "CPA (MYR)");
}

{
  // ── A CODE IS NOT UNIQUE ONCE MARKETS SCOPE IT ────────────────────────────
  // round_id is unique; code is not. A registration list saying 0526-01 can
  // mean the Malaysian round or the Singaporean one, and picking either is a
  // coin flip that lands people in the wrong market's numbers.
  const R = (round_id: string, code: string, market: string | null) => ({
    round_id, code, market, client_id: "shely",
    start_date: "2026-05-13", end_date: "2026-05-19", session_dates: [] as string[],
  });
  const both = [R("SG-0526-01", "0526-01", "SG"), R("MY-0526-01", "0526-01", "MY")];
  const one  = [R("0526-02", "0526-02", "SG")];

  eq("the immutable id always wins", resolveRoundRef("SG-0526-01", both), "SG-0526-01");
  eq("a code only one round holds needs no hint", resolveRoundRef("0526-02", one), "0526-02");
  eq("an ambiguous code with a hint resolves",
     resolveRoundRef("0526-01", both, "MY"), "MY-0526-01");
  eq("and the other way", resolveRoundRef("0526-01", both, "SG"), "SG-0526-01");
  eq("an ambiguous code with NO hint is refused, not guessed",
     resolveRoundRef("0526-01", both), null);
  eq("a hint naming no round it holds is refused too",
     resolveRoundRef("0526-01", both, "TH"), null);
  eq("a hint is ignored when the code was never ambiguous",
     resolveRoundRef("0526-02", one, "MY"), "0526-02");
  eq("a code nobody holds is still refused", resolveRoundRef("9999-99", both), null);

  // The fallback that used to fire on an ambiguous code and pick one.
  const dated = [{ ...R("SG-0526-01", "0526-01", "SG"), session_dates: ["2026-05-19"] },
                 { ...R("MY-0526-01", "0526-01", "MY"), session_dates: ["2026-05-20"] }];
  eq("an ambiguous code does not fall through to a session date",
     resolveRoundRef("0526-01", dated), null);
  eq("but a session date on its own still resolves",
     resolveRoundRef("2026-05-20", dated), "MY-0526-01");
}

{
  // ── A DUPLICATE LEAD IS STILL ENRICHED ────────────────────────────────────
  // Form questions arrive on a contacts export months after the lead did, so
  // nearly every row naming an answer is a row this app already has. Skipping
  // it as a duplicate is right for the event and threw the answer away with it:
  // on the first real export, 1,407 of 1,469 rows were skipped and the answers
  // reached 47 people.
  const existing = [{
    event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead",
    event_date: "2026-05-14", product: null, amount: null, refund_amount: null,
    lead_round_id: "0526-02", source: "Paid Ads", anon_key: null,
    utm_campaign: null, answers: {},
  }];
  const db = fakeDb({
    rounds: ROUNDS, contacts: [{ contact_id: "c1", email: "a@b.com", phone: null, client_id: "shely" }],
    events: existing, ads_performance: [], v_column_map: [],
  });
  const again = await planImport(db, {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: [
      "Email,Created,What is your current profession?",
      "a@b.com,2026-05-14,Business Owner",
    ].join("\n"),
  });
  eq("the lead is not written twice", again.ops.events.length, 0);
  eq("it is still counted a duplicate", again.counts.duplicates, 1);
  eq("but its answer is queued as an update", again.ops.answerUpdates.length, 1);
  eq("against the row that already exists", again.ops.answerUpdates[0].event_id, "e1");
  eq("carrying the answer",
     (again.ops.answerUpdates[0].answers as Record<string, string>)["What is your current profession?"],
     "Business Owner");
  eq("and the diff says a row changed", again.diff.changedRows, 1);

  // Only ever adds. Re-importing an older export must not overwrite a newer
  // answer with a stale one.
  const held = [{ ...existing[0], answers: { "What is your current profession?": "Coach" } }];
  const stale = await planImport(fakeDb({
    rounds: ROUNDS, contacts: [{ contact_id: "c1", email: "a@b.com", phone: null, client_id: "shely" }],
    events: held, ads_performance: [], v_column_map: [],
  }), {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: "Email,Created,What is your current profession?\na@b.com,2026-09-02,Business Owner",
  });
  eq("a stored answer is never overwritten", stale.ops.answerUpdates.length, 0);
  eq("and nothing is reported as changed", stale.diff.changedRows, 0);

  // A row with no answers at all changes nothing.
  const bare = await planImport(fakeDb({
    rounds: ROUNDS, contacts: [{ contact_id: "c1", email: "a@b.com", phone: null, client_id: "shely" }],
    events: existing.map((e) => ({ ...e, answers: {} })), ads_performance: [], v_column_map: [],
  }), {
    source: "leads", clientId: "shely", fileName: "ghl.csv",
    text: "Email,Created\na@b.com,2026-05-14",
  });
  eq("a duplicate carrying nothing queues nothing", bare.ops.answerUpdates.length, 0);
}

{
  // ── A CONTACTS EXPORT ENRICHES AND CREATES NOTHING ────────────────────────
  // GoHighLevel's contacts list is where the form answers live, and it carries
  // no round, campaign, ad set or source. Its date is when the CONTACT was
  // made, not when anybody opted in. Through the normal path that produced 47
  // new leads placed by a date guess, twenty-odd of them people already
  // counted, given a second lead row in a round they never registered for.
  const seed = [{
    event_id: "e1", contact_id: "c1", round_id: "0526-02", event_type: "lead",
    event_date: "2026-05-14", product: null, amount: null, refund_amount: null,
    lead_round_id: "0526-02", source: "Paid Ads", anon_key: null,
    utm_campaign: null, answers: {},
  }];
  const withKnown = () => fakeDb({
    rounds: ROUNDS,
    contacts: [{ contact_id: "c1", email: "known@x.com", phone: null, client_id: "shely" }],
    events: seed.map((e) => ({ ...e })), ads_performance: [], v_column_map: [],
  });

  const contacts = await planImport(withKnown(), {
    source: "leads", clientId: "shely", fileName: "Export_Contacts.csv",
    text: [
      "Email,Created,What is your current profession?",
      "known@x.com,2026-05-14,Business Owner",     // already here — enrich
      "known@x.com,2026-05-24,Business Owner",     // same person, a round they never joined
      "stranger@x.com,2026-05-14,Coach",           // never seen at all
    ].join("\n"),
  });
  eq("no lead is created from a contacts export", contacts.ops.events.length, 0);
  eq("and no contact either", contacts.ops.contacts.length, 0);
  eq("the one it already had is enriched", contacts.ops.answerUpdates.length, 1);
  ok("and it says why",
     contacts.warnings.some((w) => /no new lead will be created/i.test(w)));

  // The rule needs BOTH halves. A thin leads file naming no campaign is still
  // a leads file — organic people, placed by the round their date falls in.
  const thin = await planImport(withKnown(), {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: "email,event_date\nnobody@x.com,2026-05-14",
  });
  eq("a thin leads file still creates its lead", thin.ops.events.length, 1);
  ok("and says nothing about enriching",
     !thin.warnings.some((w) => /no new lead will be created/i.test(w)));

  // And a proper leads export carrying answers AND attribution creates as usual.
  const full = await planImport(withKnown(), {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: [
      "email,event_date,utm_term,What is your current profession?",
      "fresh@x.com,2026-05-14,Cold_Broad,Coach",
    ].join("\n"),
  });
  eq("a real leads export still creates leads", full.ops.events.length, 1);
  eq("carrying the answer with it",
     (full.ops.events[0].answers as Record<string, string>)["What is your current profession?"],
     "Coach");

  /*
   * A CRM FIELD IS NOT A FORM ANSWER.
   *
   * "Keep every column I was not told to use" swept up GoHighLevel's own
   * bookkeeping. Tags and Last Activity reached the Form answers screen as
   * questions, and being on 1,394 and 1,149 leads they outranked the three
   * the form actually asked, which 976 people answered. "Last Activity"
   * offered a timestamp as its most popular reply, shared by 256 people.
   *
   * Both directions are pinned: the system columns are dropped, and the real
   * question in the same row still survives — an exclusion list is only safe
   * while it stays narrower than the thing it sits inside.
   */
  const crm = await planImport(withKnown(), {
    source: "leads", clientId: "shely", fileName: "leads.csv",
    text: [
      "email,event_date,utm_term,Tags,Last Activity,Business Name,What is your current profession?",
      "crm@x.com,2026-05-14,Cold_Broad,\"0526-02, 0526-03\",Sep 03 2026 07:45 PM,Acme Pte Ltd,Consultant",
    ].join("\n"),
  });
  const stored = crm.ops.events[0].answers as Record<string, string>;
  eq("the lead is still created", crm.ops.events.length, 1);
  eq("the CRM's tag column is not an answer", stored["Tags"], undefined);
  eq("nor is its activity timestamp", stored["Last Activity"], undefined);
  eq("nor the company it filed them under", stored["Business Name"], undefined);
  eq("the question the form asked survives", stored["What is your current profession?"], "Consultant");
  eq("and it is the only thing kept", Object.keys(stored).length, 1);

  /*
   * The other half of the same rule. A contacts export whose only extras are
   * CRM columns carries no answers at all, so it is not an enrichment file —
   * it is a leads file with nothing to say, and must not be granted the
   * enrich-only exemption on the strength of columns nobody answered.
   */
  const bookkeeping = await planImport(withKnown(), {
    source: "leads", clientId: "shely", fileName: "Export_Contacts.csv",
    text: "Email,Created,Tags,Last Activity\nnobody@x.com,2026-05-14,0526-02,Sep 03 2026 07:45 PM",
  });
  ok("a file of nothing but CRM columns is not treated as an enrichment",
     !bookkeeping.warnings.some((w) => /no new lead will be created/i.test(w)));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
