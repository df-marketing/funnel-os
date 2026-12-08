import { headers } from "next/headers";
import { PeriodReporting } from "@/components/PeriodReporting";
import { ThisRoundPreview } from "@/components/ThisRoundPreview";
import { allowReportingPreview, isReportingPreviewView, type ReportingViewOpts } from "@/lib/funnel/reporting-preview";
import { StageComparisonPane } from "@/components/StageComparisonPane";
import { getDashboard, type FilterKey } from "@/lib/funnel/data";
import { SpineTable } from "@/components/SpineTable";
import { RoundJourney } from "@/components/RoundJourney";
import { FormAnswersPanel } from "@/components/FormAnswersPanel";
import { SpineChart } from "@/components/SpineChart";
import { RoundAnalysis } from "@/components/RoundAnalysis";
import { MonthlyReport } from "@/components/MonthlyReport";
import { InvestigationWorkspace } from "@/components/InvestigationWorkspace";
import { ReportBuilderWorkspace } from "@/components/ReportBuilderWorkspace";
import { buildReportResults } from "@/lib/reporting/report-presentation";
import { TopBar, JourneyStrip, SideNav, NotWired, PaneControls, WIRED } from "@/components/Shell";
import { ImportPane, UnmatchedPane } from "@/components/DataPanes";
import { AcqosPane } from "@/components/AcqosPane";
import { RulesPane } from "@/components/RulesPane";
import { loadWire } from "@/lib/funnel/wire";
import { loadDeclaredMetrics } from "@/lib/funnel/metrics";
import {
  DEFAULT_OPTS, defaultVsFor, GRAPHABLE, isObjective, isVs, vsOption, type ViewOpts,
} from "@/lib/funnel/chart";
import { keepsSpend } from "@/lib/funnel/filters";
import { notFound } from "next/navigation";
import { getAccess, mayRead, mayUseStaffView, visibleClients } from "@/lib/auth/access";

export const dynamic = "force-dynamic";

const TITLES: Record<string, [string, string]> = {
  import:      ["Import", "Four sources, each on its own cadence. Staleness is surfaced here and in the header."],
  unmatched:   ["Unmatched", "Rows parked rather than guessed at. Never counted, never dropped."],
  acqos:       ["AcqOS", "The wire to the planning side: what it sent us, and what it reads back."],
  rules:       ["Rules", "What a campaign name or a source column means. Change one and every past round restates \u2014 nothing is re-imported."],
  month:       ["By month", "Management's first question. Metrics down, months across — the same spine as every other view."],
  report:      ["Monthly report", "A read-only monthly reporting workflow: results first, evidence next, client communication last."],
  investigate: ["Investigation", "Internal evidence matrix across the variables GT can measure for the selected month."],
  week:        ["By week", "For a product that runs continuously. Weeks are always there; rounds only exist when one runs."],
  round:       ["By round", "One column per round. Adding 0826-02 adds a column, not a formula."],
  source:      ["By source", "Paid, organic, AOAI and unattributed — under the active credit rule."],
  roundsource: ["Round × source", "Both dimensions at once. Any dimension can be the columns; any other can split them."],
  targeting:   ["Targeted views", "Every round's spend on each audience, summed — like for like."],
  ads:         ["Ads", "Creative, not audience. Same rounds, cut by the ad that ran."],
  lp:          ["Landing page", "Only rounds where more than one page ran, so a page isn't credited for traffic it never saw."],
  class:       ["Attend class", "Attendance and closing by class variant — the view the old sheet protected at the cost of ROAS."],
  preview:     ["Preview offer", "The paid offer made in class."],
  middle:      ["Middle offer", "The back-end offer. Not one price — May closed at 1,197, 1,298.50, 1,400, 1,700 and 2,000."],
  product:     ["Product page", "Northsea Supply's journey has no class and no workshops."],
  checkout:    ["Checkout", "The last stage of Northsea's journey."],
  analysis:    ["This round", "What the round is doing while it runs."],
};

const NOT_WIRED_REASON: Record<string, string> = {
  product:  "Northsea Supply's product-page stage. Same engine, different journey — it appears when that account has rounds.",
  checkout: "Northsea's checkout stage. This tab does not exist in Shely's account at all.",
};

/**
 * Tabs whose columns can be drilled into, and what one of their columns IS.
 *
 * One list rather than a condition repeated per tab: the variant tab was added
 * to the drill machinery and left out of the way back, so it could be entered
 * and not left.
 */
const DRILL_NOUN: Record<string, string> = {
  targeting: "audiences",
  ads: "creatives",
  class: "sequences",
  lp: "landing pages",
};
const DRILLABLE = new Set(Object.keys(DRILL_NOUN));

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    client?: string; view?: string;
    product?: string; channel?: string; country?: string; source?: string; audience?: string; attribution?: string; periods?: string;
    roundBasis?: string;
    asset?: string;
    mode?: string; objective?: string; vs?: string; roundMetric?: string;
    reporting?: string; analysisRound?: string; analysisMetric?: string;
    reportMonth?: string;
    investigateMetric?: string;
    investigateMode?: string;
  }>;
}) {
  const params = await searchParams;
  /**
   * The filter lives in the address, not in component state. A filtered screen
   * is therefore a real thing you can reload, bookmark and send to someone —
   * and the server can render it, so there is no flash of unfiltered numbers.
   * An empty string is treated as absent, the same as the database treats it.
   */
  const filter: FilterKey = {
    product: params.product || null,
    channel: params.channel || null,
    country: params.country || null,
    source: params.source || null,
    audience: params.audience || null,
    attribution: params.attribution === "entry_paid" || params.attribution === "last_touch" || params.attribution === "last_paid" || params.attribution === "even_split" ? params.attribution : "entry",
    roundBasis: params.roundBasis === "event" ? "event" : "acquisition",
    periods: params.periods || null,
    // Which single asset the ads and targeting tabs are drilled into. Absent
    // means all of them, which is what those tabs have always shown.
    asset: params.asset || null,
  };
  /**
   * Drilling into one asset, and back out again.
   *
   * The same URL machinery as every other filter, so a single creative's whole
   * history is a link you can send to someone — which is the point: "look at
   * what happened to this ad in July" should not require telling them which
   * five controls to set.
   */
  const withAsset = (a: string | null) => {
    const q = new URLSearchParams();
    q.set("client", params.client ?? "");
    if (params.view) q.set("view", params.view);
    for (const k of ["product", "channel", "country", "source", "audience", "attribution", "periods", "roundBasis", "mode", "objective", "vs"] as const) {
      const v = params[k];
      if (v) q.set(k, v);
    }
    if (a) q.set("asset", a);
    if (data.reportingPreview) q.set("reporting", "preview");
    return `/?${q}`;
  };

  /** Table or graph, and what the graph is about. Same rule: the URL is the state. */
  const legacyOpts: ViewOpts = {
    mode: params.mode === "graph" ? "graph" : "table",
    roundMetric: params.roundMetric,
    objective: isObjective(params.objective) ? params.objective : DEFAULT_OPTS.objective,
    vs: isVs(params.vs) ? params.vs : defaultVsFor(params.view ?? ""),
  };
  /**
   * WHO IS ASKING — RESOLVED BEFORE ANYTHING IS FETCHED, AND NEVER CACHED.
   *
   * The order matters more than it looks. Every read below is held in a cache
   * for thirty minutes, keyed on the arguments it was called with — and
   * `client_id` being one of those arguments is the only reason one client's
   * page cannot be served to another. So the rule is:
   *
   *     authorise here, uncached, then read the cache for that client.
   *
   * Never the reverse. If the filtering ever moves from "the client_id passed
   * in" to "whatever this session may see", the cache stops being segmented and
   * starts handing one client another's figures — with no error, on a screen
   * that looks entirely correct. That is the single most expensive mistake
   * available in this file.
   *
   * While FUNNEL_REQUIRE_LOGIN is unset, getAccess() returns unrestricted and
   * none of this changes what anybody sees.
   */
  const access = await getAccess();
  const requestedView = params.view ?? "round";

  if (!mayUseStaffView(access, requestedView) || (params.client && access.clientIds?.length !== 0 && !mayRead(access, params.client))) notFound();

  const previewRequested = process.env.NODE_ENV === "development" && params.reporting === "preview"
    && isReportingPreviewView(requestedView)
    && allowReportingPreview({
      mode: process.env.NODE_ENV, host: (await headers()).get("host"),
      client: params.client, reporting: params.reporting,
    });
  const data = await getDashboard(params.client, requestedView, filter, access.clientIds, previewRequested);

  if (data.error) {
    return (
      <main className="main" style={{ maxWidth: 720, margin: "60px auto" }}>
        <div className="pane-head">
          <h1>Funnel OS</h1>
          <p>Reporting and attribution for DriveFunnels.</p>
        </div>
        {/*
          THE HINT IS FOR WHOEVER CAN ACT ON IT.
          "Run supabase/migrations/ALL.sql in the Supabase SQL editor" is the
          right next step for staff and unusable in front of a client: it names
          the stack, reads as an error they caused, and points at a tool they
          have no access to. They get told plainly instead, and told whose
          problem it is — which is the one thing they actually need.
        */}
        <div className="notice">
          <span className="ico">!</span>
          <div>
            <b>{access.staff ? data.error : "This report cannot be shown right now."}</b>
            <br />
            {access.staff
              ? data.errorHint
              : "DriveFunnels has been told. Nothing is wrong with your account, and no figures have been lost."}
          </div>
        </div>
      </main>
    );
  }

  /**
   * The switcher offers only what this person holds, and asking for anything
   * else is a 404 rather than a redirect. A redirect to their own client would
   * confirm the other one exists, which is a smaller leak than the figures and
   * still a leak.
   */
  const allowed = visibleClients(access, data.clients);

  /**
   * SIGNED IN AND GRANTED NOTHING IS NOT THE SAME AS ASKING FOR SOMEBODY ELSE'S
   * CLIENT.
   *
   * Found by testing: a freshly created account signed in successfully and was
   * shown a bare 404. The decision was right — an account with no grants reads
   * nothing — but the screen was wrong. This person authenticated, they are who
   * they said they were, and there is nothing to conceal from them; they are
   * simply waiting on somebody at DriveFunnels to give them a client. Telling
   * them that is not a leak, and a 404 sends them back to whoever set it up
   * saying the link is broken.
   *
   * The other case keeps its 404 below. Asking for a client you do not hold has
   * to be indistinguishable from asking for one that does not exist, or the
   * response itself confirms which clients we have.
   */
  if (!allowed.length) {
    return (
      <main className="main" style={{ maxWidth: 560, margin: "80px auto" }}>
        <div className="pane-head">
          <h1>No client yet</h1>
          <p>You are signed in{access.email ? ` as ${access.email}` : ""}.</p>
        </div>
        <div className="notice info">
          <span className="ico">?</span>
          <div>
            <b>This account has not been given access to a client.</b> Ask whoever
            sent you the link to grant it — nothing is wrong with your sign-in.
          </div>
        </div>
        <form action="/auth/signout" method="post" style={{ marginTop: 14 }}>
          <button className="btn" type="submit">Sign out</button>
        </form>
      </main>
    );
  }

  if (params.client && !allowed.some((c) => c.client_id === params.client)) notFound();

  const current = allowed.find((c) => c.client_id === params.client) ?? allowed[0];
  const view = data.view;
  const reportingPreview = data.reportingPreview;
  const opts: ReportingViewOpts = reportingPreview ? {
    ...legacyOpts, reportingPreview: true, previewVs: params.vs,
    analysisRound: params.analysisRound, analysisMetric: params.analysisMetric,
  } : legacyOpts;
  const previewPeriod = reportingPreview && (view === "month" || view === "week" || view === "source" || view === "roundsource") ? view : null;
  const previewAnalysis = reportingPreview?.analysis;
  // Drop a spoofed flag from shared links even if a legacy component copies
  // unknown query parameters verbatim.
  const routeParams = reportingPreview ? params : { ...params, reporting: undefined };
  /**
   * Only the AcqOS tab pays for the wire's bookkeeping — it is three reads that
   * every other tab would make and throw away. Fetched after getDashboard rather
   * than inside it for the same reason: `current` isn't known until the client
   * list has been resolved, and this is a tab nobody opens by accident.
   */
  const wire = view === "acqos" ? await loadWire(current.client_id) : null;
  // Only the Import tab needs to know what else THIS CLIENT measures, and it
  // needs it fresh — a metric declared a minute ago should have a dropzone.
  // Scoped to the client: what the database can measure and what this client
  // counts are different questions, and the heading answers the second.
  const declared = view === "import" ? await loadDeclaredMetrics(current.client_id) : [];
  /**
   * A stage tab is headed by the name the journey gives it, not by one this
   * file invented.
   *
   * The journey strip, the client switcher and the compare list all read
   * stage_name out of client_journey_config — which AcqOS owns and a client can
   * rename. TITLES is keyed by slug and said something different, so every one
   * of Shely's six stages disagreed with the button that opened it: the sidebar
   * offered "Paid Workshop Purchase ($297)" and the page it opened was headed
   * "Preview offer". Two names for one stage on one screen, with nothing saying
   * which of them the numbers belong to.
   *
   * The blurb stays as it is. It says what the tab CUTS BY, which is a
   * different question from what the stage is called and still worth answering
   * — "Targeted views" was never a bad description of an audience breakdown, it
   * was only a bad name for the Ad Impressions stage.
   */
  const stage = data.comparison?.stage ?? null;
  const genericComparison = data.comparison && !data.comparison.legacy ? data.comparison : null;
  const legacyView = data.comparison ? data.comparison.legacy : view;
  const [fallbackTitle, blurb] = TITLES[view] ?? [view, ""];
  const title = stage?.stage_name ?? fallbackTitle;
  /**
   * The graph replaces the table rather than sitting beside it. Two renderings
   * of the same numbers on one screen invites the question of which is
   * authoritative, and the answer would have to be "neither, they're the same",
   * which nobody believes about a chart and a table that disagree by a rounding.
   */
  const showGraph = !previewPeriod && legacyView !== null && view !== "round"
    && opts.mode === "graph" && GRAPHABLE.has(legacyView) && WIRED.has(legacyView);
  /**
   * Did choosing this channel actually blank anything?
   *
   * Read off the result rather than recomputed: with spend and revenue both
   * present, ROAS is arithmetic and cannot be null — so a null one under a
   * channel filter is 0028 having removed it. Asking the database again would
   * be a second round trip to learn what the first one already showed.
   */
  const m = (data.total?.m ?? {}) as Record<string, unknown>;
  const channelBlanked =
    !!data.filter.channel && m.roas == null && Number(m.spend ?? 0) > 0 && m.rev != null;
  const countryBlanked =
    !!data.filter.country && m.roas == null && Number(m.spend ?? 0) > 0 && m.rev != null;
  /**
   * Not read off the result like the two above: a source blanks by rule, not
   * by probe. The set keeps spend only when it is Paid Ads; keepsSpend mirrors
   * the database's own rule.
   */
  const sourceBlanked = !!data.filter.source && !keepsSpend(data.filter.source);

  return (
    <>
      <TopBar clients={allowed} current={current} imports={data.imports} filter={data.filter} opts={opts} email={access.email} staff={access.staff} />
      <JourneyStrip
        strip={data.strip}
        client={current.client_id}
        view={view}
        filter={data.filter}
        opts={opts}
      />

      <div className="shell">
        <SideNav
            staff={access.staff}
          stages={data.stages}
          client={current.client_id}
          view={view}
          unmatchedCount={data.unmatched?.waiting ?? 0}
          filter={data.filter}
          products={data.products}
          channels={data.channels}
          countries={data.countries}
          sources={data.sources}
          audiences={data.audiences}
          periods={data.periods}
          cadences={data.cadences}
          opts={opts}
          channelBlanked={channelBlanked}
          countryBlanked={countryBlanked}
          sourceBlanked={sourceBlanked}
        />

        <main className="main">
          {reportingPreview ? <p className="dim" data-reporting-preview>Reporting preview</p> : null}
          {view !== "round" && !genericComparison && !previewPeriod && !previewAnalysis ? <PaneControls client={current.client_id} view={view} filter={data.filter} opts={opts} /> : null}

          {/*
            Every tab that can be drilled into gets this, not just the two it was
            written for. The variant tab was left out and there was then no way
            back to both arms except editing the URL — a filter you cannot see is
            a filter you cannot undo, and one you can see but not clear is worse.

            First in the pane, above the plot and the table both. It was
            written after them and rendered after them too, so the only way
            out of a drilled-in tab sat below a screenful of numbers.
          */}
          {!genericComparison && DRILLABLE.has(view) && filter.asset ? (
            <div className="notice info" style={{ marginBottom: 12 }}>
              <span className="ico">→</span>
              <div>
                <b>{filter.asset}</b>, round by round — the columns are its rounds, oldest first.
                Every figure is the same arithmetic as the combined view, so these columns sum to
                that tab&rsquo;s column.{" "}
                Clear it with the <b>{filter.asset} ×</b> chip beside Table and Graph, or{" "}
                <a href={withAsset(null)}>go back to all {DRILL_NOUN[view] ?? "columns"}</a>.
              </div>
            </div>
          ) : null}

          {/*
            The same answer the chart gives, for the table — which otherwise
            draws an empty pane and says nothing at all, which is worse. A tab
            emptied by the period looks exactly like a broken one unless it says
            where the rows actually are.
          */}
          {!genericComparison && !previewPeriod && !previewAnalysis && !showGraph && !data.columns.length && data.elsewhere ? (
            <div className="notice info" style={{ marginBottom: 12 }}>
              <span className="ico">?</span>
              <div>
                <b>Nothing here, but not nothing.</b> This comparison has rows
                {data.elsewhere.length ? <> in {data.elsewhere.join(", ")}</> : null} — and the
                period you are on covers none of them. Choose <b>All time</b>, or one of those
                rounds, to see it.
              </div>
            </div>
          ) : null}

          {genericComparison ? <StageComparisonPane comparison={genericComparison} data={data}
            clientId={current.client_id} currency={current.currency} params={routeParams} reportingPreview={!!reportingPreview} /> : null}

          {showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineChart
                title="Input against outcome"
                sub={`ad spend against ${vsOption(opts.vs).label.toLowerCase()}`}
                cuts={data.columns}
                vs={opts.vs}
                elsewhere={data.elsewhere}
                currency={current.currency}
                notice={
                  <>
                    <b>The Total column is not plotted.</b> A total is not a point on this
                    axis — drawn beside the columns it is made of, it would tower over every
                    one of them and flatten the comparison the chart exists to show. It is on
                    the <b>Table</b> view, where a column of its own is exactly what it is.
                  </>
                }
                note={
                  <>
                    The left line never changes — it is what you spent. Everything above picks
                    the right one, so the chart always answers exactly one question of the same
                    rounds.
                  </>
                }
              />
            </>
          ) : null}

          {view === "import" ? <ImportPane imports={data.imports} client={current.client_id} declared={declared} currency={current.currency} /> : null}

          {/* `now` comes from the server so "6 minutes ago" renders the same
              string on both sides of hydration, and is measured by the clock
              that answered the request rather than the reader's. */}
          {view === "acqos" && wire ? (
            <AcqosPane wire={wire} client={current.client_id} now={new Date().toISOString()} />
          ) : null}

          {view === "rules" ? <RulesPane client={current.client_id} /> : null}

          {view === "unmatched" ? (
            <UnmatchedPane
              currency={current.currency}
              summary={data.unmatched}
              reasons={data.unmatchedReasons}
              rows={data.unmatchedRows}
            />
          ) : null}

          {view === "forms" ? (
            <>
              <div className="pane-head"><h1>Form answers</h1><p>What registrants submitted on their lead form.</p></div>
              <FormAnswersPanel rows={data.formAnswers} staff={access.staff} />
            </>
          ) : null}

          {previewPeriod ? <PeriodReporting data={data} view={previewPeriod} clientId={current.client_id}
            currency={current.currency} mode={opts.mode} requestedMetric={opts.previewVs} /> : null}

          {view === "month" && !showGraph && !previewPeriod ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Month comparison"
                sub="one column per calendar month · rounds rolled up, not re-added"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byMonth}
                notice={
                  <>
                    <b>A round belongs to the month it started in.</b> A round that straddles a month
                    boundary lands whole in its opening month rather than being cut in two — splitting
                    it would put the spend in one column and the class that spend paid for in the
                    next, and every closing rate would then be measured against a denominator from a
                    different month. Revenue still counts on the month of the round that produced the
                    lead, exactly as it does on <b>By round</b>.
                  </>
                }
                note={
                  <>
                    A month with a round but no data yet still gets a column, reading{" "}
                    &ldquo;—&rdquo; the whole way down. <b>By round</b> shows those rounds, so this
                    tab shows those months — hiding them would claim the months don&rsquo;t exist.
                    Reach is not added up here. It counts deduplicated people, so a month is not its
                    rounds&rsquo; reach summed — anyone reached in both would be counted twice. It is
                    read off the coarsest figure Meta reported instead, which is the only one that
                    was ever true for the whole month.
                  </>
                }
              />
            </>
          ) : null}

          {view === "report" ? <MonthlyReport data={data} clientId={current.client_id}
            currency={current.currency} params={routeParams} staff={access.staff} /> : null}

          {view === "investigate" ? <InvestigationWorkspace data={data} clientId={current.client_id}
            currency={current.currency} params={routeParams} /> : null}

          {view === "builder" ? <ReportBuilderWorkspace clientId={current.client_id}
            months={data.byMonth.map((cut) => ({ key: cut.cut_key, label: cut.cut_label }))}
            initialMonth={routeParams.reportMonth}
            results={buildReportResults({
              clientId: current.client_id, clientName: current.client_name ?? current.client_id,
              currency: current.currency, reportMonth: routeParams.reportMonth,
              stages: data.stages, vocabulary: data.vocabulary, byMonth: data.byMonth,
              baseline: data.baseline, filter: data.filter,
            })} /> : null}

          {view === "week" && !showGraph && !previewPeriod ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Week comparison"
                sub="one column per calendar week · rounds rolled up, not re-added"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byWeek}
                notice={
                  <>
                    <b>This tab appears for products that run weekly, not for every client.</b> A
                    product sold in rounds reports on <b>By round</b> instead, because there every
                    week would hold exactly one round and the two tables would be identical with the
                    week headings saying less. Which one you get is set on the product, so a client
                    running continuous traffic with no classes still has a spine to read.
                  </>
                }
                note={
                  <>
                    A round belongs to the week it started in, for the same reason it belongs to the
                    month it started in: splitting it would put the spend in one column and the
                    result that spend paid for in the next. A week with nothing in it gets no column
                    — a week nobody was working in is not the same as a week that failed. Reach is
                    not added up here, for the reason given on <b>By month</b>.
                  </>
                }
              />
            </>
          ) : null}

          {view === "round" ? <RoundJourney data={data} clientId={current.client_id}
            currency={current.currency} params={routeParams} reportingPreview={!!reportingPreview} /> : null}

          {view === "source" && !showGraph && !previewPeriod ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Source comparison"
                sub="one column per acquisition source · summed across every round"
                baseline={data.baseline}
                total={data.total}
                cuts={data.bySource}
                notice={
                  <>
                    <b>Only the paid column carries spend.</b> An AOAI member and an organic lead
                    cost nothing to acquire, so their spend isn&rsquo;t zero — it doesn&rsquo;t exist,
                    and every cost and ROAS row on those columns is blank rather than dividing by
                    nothing. Attribution is chosen separately in the Credit
                    control; it does not create another acquisition source.
                  </>
                }
                note={
                  <>
                    The columns sum to the total, and the total matches{" "}
                    <b>By round</b> — the same events, cut a different way. A source with no leads
                    yet has no column at all.
                  </>
                }
              />
            </>
          ) : null}

          {legacyView === "lp" && !showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title={filter.asset ? `${filter.asset}, round by round` : "Landing page comparison"}
                sub={
                  filter.asset
                    ? "the rounds this page ran in, oldest first"
                    : "one column per page · the campaign that pointed at it carries the spend, so cost per lead is answerable here"
                }
                baseline={data.baseline}
                total={data.total}
                cuts={data.byLanding}
                drillTo={filter.asset ? undefined : (c) => withAsset(c.cut_key)}
                notice={
                  <>
                    <b>The page is read from the campaign name, not stored.</b> Six spellings across
                    the account — <span className="num">LP1GHL</span>,{" "}
                    <span className="num">LP1GHLHenry</span>,{" "}
                    <span className="num">LP1GHL(0826_02)</span> — and the{" "}
                    <span className="num">LP1</span> / <span className="num">LP2</span> token is the
                    only thing they agree on. A campaign saying <span className="num">LP</span> with
                    no number is LP1, and a campaign naming no page at all is{" "}
                    <span className="num">Lead Form</span> — people converted on a direct form, so it
                    is an arm of the test rather than an absence. Campaigns that arrive as a bare
                    Meta ID, or with no campaign at all, name nothing and stay Not stated.
                  </>
                }
              />
            </>
          ) : null}

          {legacyView === "class" && !showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title={filter.asset ? `${filter.asset}, round by round` : "Variant comparison"}
                sub={
                  filter.asset
                    ? "the rounds this arm ran in, oldest first"
                    : "one column per arm · read Attendance % first, it is what a reminder sequence moves"
                }
                baseline={data.baseline}
                total={data.total}
                cuts={data.byVariant}
                drillTo={filter.asset ? undefined : (c) => withAsset(c.cut_key)}
                notice={
                  <>
                    <b>Spend is blank here, and that is the honest answer.</b> The ads were bought
                    before anyone was sorted into an arm, so no money belongs to one — splitting it
                    would invent a cost per lead nobody paid. What a variant moves is what happens
                    to people already here: <b>Attendance %</b>, then purchases.{" "}
                    <b>Read the rounds before believing the total.</b> An arm can win overall and
                    lose most rounds.
                  </>
                }
              />
            </>
          ) : null}

          {view === "roundsource" && !showGraph && !previewPeriod ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Round × source"
                sub="rounds across the top, each split by where the person came from"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byRoundSource}
                notice={
                  <>
                    <b>Each round&rsquo;s Total is taken from By round, not re-added here.</b> The two
                    tabs read the same number by construction, so they can&rsquo;t drift apart. A
                    source column only exists in a round where that source actually has rows —
                    an empty column would read as a zero that was measured.
                  </>
                }
                note={
                  <>
                    Leads and attendance count on the round whose class it was; revenue counts on
                    the round whose selected credit produced the lead. Splitting by source does not
                    change that credit; choose a model in the Credit control to compare it.
                  </>
                }
              />
            </>
          ) : null}

          {/*
            Drilled in, the columns stopped being assets and became rounds. That
            is a different question on the same tab, so it says so — and offers
            the way back, because a filter you cannot see is a filter you cannot
            undo.
          */}

          {legacyView === "targeting" && !showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Audience comparison"
                sub="every round's spend on each audience, summed"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byAdset}
                drillTo={filter.asset ? undefined : (c) => withAsset(c.group_key ?? c.cut_key)}
                notice={
                  <>
                    <b>Audiences are bridged from people to ads by</b>{" "}
                    <span className="num">events.ad_set → ads_performance.ad_set</span>. A paid
                    lead whose UTM went missing still cost money, so it lands in{" "}
                    <b>Unsplit spend</b> rather than nowhere — no ad set is not the same as no ad.
                    Organic and community leads have no column at all, because for them there was no
                    ad. That&rsquo;s why the columns don&rsquo;t sum to the total.
                  </>
                }
                note={
                  <>
                    Audiences at almost identical spend can differ by more than 2× on cost per
                    attendee — and the one that looks worst on cost per lead is often not the one
                    that looks worst on cost per attendee. In the sheet
                    those sit in different column blocks on different tabs at different spend levels —
                    the gap only becomes visible once rounds are summed.
                  </>
                }
              />
            </>
          ) : null}

          {legacyView === "ads" && !showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title="Creative comparison"
                sub="one column per ad · ordered by the leads it produced"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byAd}
                drillTo={filter.asset ? undefined : (c) => withAsset(c.group_key ?? c.cut_key)}
                notice={
                  <>
                    <b>Spend and impressions are per creative; reach and clicks are not.</b> Both
                    halves come from Meta&rsquo;s ad-level export, and both are additive, so cost per
                    lead by creative is answerable here. Reach is deduplicated people and is only
                    true at the level it was queried — the creatives add up to more than the ad sets
                    they ran in — so it is left blank rather than overstated, and CTR, CPM and CPC go
                    with it. Which ad produced a lead comes from a different source entirely,
                    GoHighLevel&rsquo;s <span className="num">utm_content</span>.
                    <br />
                    <br />
                    Attendance here can come to less than the figure on <b>By round</b>. An attendee
                    whose own opt-in row parked is known by email but has no lead, so nothing records
                    an ad for them — they can&rsquo;t be credited to a creative that may not exist,
                    and they appear on every tab cut by round and on none cut by ad.{" "}
                    <b>Targeted views</b> is short by the same people, for the same reason.
                  </>
                }
                note={
                  <>
                    <b>Ad ID only</b> is one column standing for every ad whose{" "}
                    <span className="num">utm_content</span> carried an ID instead of a name, because
                    a second tracking template writes{" "}
                    <span className="num">{"{{ad.id}}"}</span> where the others write the ad&rsquo;s
                    name. None of them appears in the ad-level export, so they carry leads and no
                    spend — and each one splits back out into its own column the moment Meta reports
                    an ad answering to that ID.
                    <br />
                    <br />
                    They are collapsed rather than dropped because those leads are real people, and
                    a tab that reads short of <b>By round</b> without saying why is the failure this
                    one is built to avoid. It is worth reading the row: leads, and no attendance at
                    all. Ads nobody can name produced nobody who came.
                  </>
                }
              />
            </>
          ) : null}


          {(legacyView === "preview" || legacyView === "middle") && !showGraph ? (
            <>
              <div className="pane-head">
                <h1>{title}</h1>
                <p>{blurb}</p>
              </div>
              <SpineTable
                currency={current.currency}
                title={`${title} by round`}
                sub="the same rounds as By round, with one offer's numbers filled in"
                baseline={data.baseline}
                total={data.total}
                cuts={data.byOffer}
                notice={
                  <>
                    <b>The other offer&rsquo;s rows are blank, not zero.</b> A round that sold no{" "}
                    {view === "preview" ? "preview" : "middle"} offer and a round whose{" "}
                    {view === "preview" ? "middle" : "preview"} numbers simply aren&rsquo;t this
                    tab&rsquo;s subject are different things, and only one of them is a measurement.
                    Spend, leads and attendance are the round&rsquo;s own and are shown in full.
                  </>
                }
                note={
                  <>
                    Both offer tabs read one view told apart by a product filter, so a metric
                    can&rsquo;t mean one thing here and another on the other tab. The numbers are the
                    same rows as <b>By round</b>, filtered rather than recomputed.
                  </>
                }
              />
            </>
          ) : null}

          {view === "analysis" && previewAnalysis ? <ThisRoundPreview
            data={previewAnalysis} clientId={current.client_id} currency={current.currency} params={routeParams}
            today={new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" })}
          /> : null}
          {view === "analysis" && !previewAnalysis ? (
            <RoundAnalysis
              staff={access.staff}
              currency={current.currency}
              cuts={data.columns}
              baseline={data.baseline}
              context={data.roundContext}
              objective={opts.objective}
              /* rendered on the server, so the day is named rather than inherited
                 from whatever zone the machine happens to be in */
              today={new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" })}
            />
          ) : null}

          {!genericComparison && !WIRED.has(view) ? (
            <NotWired title={title} blurb={blurb} reason={NOT_WIRED_REASON[view] ?? ""} />
          ) : null}
        </main>
      </div>

      <footer>
        {reportingPreview ? <><b>Funnel OS.</b> Local reporting preview. A dash means unavailable, not zero.</> : <>
          <b>Funnel OS.</b> Shely&rsquo;s figures are the master-sheet numbers, in the sheet&rsquo;s own
          metric order and grouping. Blank means absent, not zero — a rate with no denominator shows
          &ldquo;—&rdquo; and never <span className="num">#DIV/0!</span>.
        </>}
      </footer>
    </>
  );
}
