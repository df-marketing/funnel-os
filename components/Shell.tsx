import { isReportingPreviewClient, isReportingPreviewView, type ReportingViewOpts } from "@/lib/funnel/reporting-preview";
import { previewPeriodChoices } from "@/lib/funnel/preview-periods";
import { stageComparisonView } from "@/lib/funnel/stage-comparison";
import Link from "next/link";
import { fmtCount } from "@/lib/funnel/spine";
import { RefreshButton } from "./RefreshButton";
import { SignOut } from "./SignOut";
import { SOURCES, type SourceKey } from "@/lib/import/sources";
import type {
  Client, Stage, StripCard, ImportStatus, Product, ChannelOption, CountryOption, SourceOption, AudienceOption, FilterKey, Cadence,
} from "@/lib/funnel/data";
import {
  DEFAULT_OPTS, defaultVsFor, OBJECTIVE_KEYS, OBJECTIVES, GRAPHABLE, VS_OPTIONS,
} from "@/lib/funnel/chart";
import { listOf, has, toggle, windowKey, joinOr } from "@/lib/funnel/filters";

/**
 * Every link carries the whole filter, so a filtered screen survives clicking
 * to another tab and can be pasted to someone else and land the same.
 * Empty values are dropped rather than sent as "" — the URL should say what is
 * set, not carry blank filters on every page.
 */
const href = (client: string, view: string, f?: FilterKey, o?: ReportingViewOpts, from?: string) => {
  const q = new URLSearchParams({ client, view });
  if (f?.product) q.set("product", f.product);
  if (f?.channel) q.set("channel", f.channel);
  if (f?.country) q.set("country", f.country);
  if (f?.source) q.set("source", f.source);
  if (f?.audience) q.set("audience", f.audience);
  if (f?.attribution && f.attribution !== "entry") q.set("attribution", f.attribution);
  if (f?.periods) q.set("periods", f.periods);
  if (view === "round" && f?.roundBasis === "event") q.set("roundBasis", "event");
  /*
    The asset does NOT follow you to another tab.
    Product, channel, country and period mean the same thing everywhere, so they
    travel. An asset does not: "Static_GoViralonSocialWithoutShowingYourFace" is
    a creative, and on the tab that compares reminder sequences it matches no
    column at all — the tab drew "Nothing to plot" while the chip still named a
    creative. Carried within a tab, dropped when leaving it.
  */
  if (f?.asset && (from === undefined || from === view)) q.set("asset", f.asset);
  // Carried on every link so switching tabs keeps you in the graph you were
  // reading, instead of dropping you back into the table each time.
  if (o && o.mode !== DEFAULT_OPTS.mode) q.set("mode", o.mode);
  if (o && o.objective !== DEFAULT_OPTS.objective) q.set("objective", o.objective);
  /*
    Against THIS TAB'S default, not the global one.
    A URL leaves out whatever the page would have chosen anyway, which keeps it
    short — but the variant tab opens on show rate rather than cost per
    attendance, so comparing against the global default dropped `vs=cpAtt` from
    that tab's own link and the page then read the omission as show rate.
    Clicking "Cost per attendance" there lit up "Show rate".
  */
  if (o?.reportingPreview && isReportingPreviewClient(client) && isReportingPreviewView(view)) {
    q.set("reporting", "preview");
    if (o.previewVs) q.set("vs", o.previewVs);
    if (view === "analysis") {
      if (o.analysisRound) q.set("analysisRound", o.analysisRound);
      if (o.analysisMetric) q.set("analysisMetric", o.analysisMetric);
    }
  } else if (o && o.vs !== defaultVsFor(view)) q.set("vs", o.vs);
  if (view === "round" && o?.roundMetric) q.set("roundMetric", o.roundMetric);
  return `/?${q}`;
};

/**
 * Views that exist regardless of the client's journey.
 *
 * "week" and "round" are both here even though a given product only offers one
 * of them: this list is about which URLs are legal, not which are in the
 * sidebar. Cadence decides the sidebar — see `cadencesFor` in data.ts — and a
 * URL for the wrong spine is redirected to the right one rather than 404'd.
 */
export const FIXED_VIEWS = ["import", "unmatched", "rules", "integrations", "intelligence", "month", "report", "investigate", "builder", "week", "round", "source", "roundsource", "analysis"];

/** Which tabs are wired to real Supabase data today. Everything else says so. */
export const WIRED = new Set([
  "month", "report", "investigate", "builder", "week", "round", "source", "roundsource",
  // "lp" joined this the moment it got a dimension to compare — it was the one
  // stage tab with compare_dimension NULL, and the screen said so.
  "targeting", "ads", "lp", "class", "preview", "middle",
  // "forms" reads v_form_answer_split and has since the answers landed. Left
  // out of this set it drew its real tables and then a "Not wired yet" notice
  // underneath them, which is the app calling its own working screen broken.
  "analysis", "import", "unmatched", "acqos", "rules", "integrations", "intelligence", "forms",
]);

export function TopBar({
  clients, current, imports, filter, opts, email = null, staff = true,
}: {
  clients: Client[];
  current: Client;
  imports: ImportStatus[];
  filter: FilterKey;
  opts: ReportingViewOpts;
  /** Signed-in address, or null when login is not being enforced. */
  email?: string | null;
  /** Refresh drops every cache and rebuilds the campaign lookup. That is an
      operator's action, and for a client it is a button that can only 403.
      Defaults true so nothing changes while login is switched off. */
  staff?: boolean;
}) {
  const stale = imports.filter((i) => i.is_stale);
  /**
   * A source that has NEVER been imported has no batch, so it has no last-import
   * date, so it can't be stale — and the header used to read "All sources
   * current" while Sales said "never" on the tab below it. Absence was passing
   * as freshness. Missing is a louder problem than stale, so it's said first.
   */
  const missing = (Object.keys(SOURCES) as SourceKey[]).filter(
    // An optional source that was never imported is not a gap. No round has to
    // have a Clarity export, and a permanent fifth warning beside four real
    // ones is how people learn to stop reading all five.
    (k) => !SOURCES[k].optional && !imports.some((i) => i.source === k),
  );
  const coverage = imports
    .map((i) => i.coverage_end)
    .filter(Boolean)
    .sort() as string[];
  const span = coverage.length
    // rendered on the server, so the zone is named rather than inherited — see
    // the note on `when` in DataPanes
    ? new Date(coverage[coverage.length - 1]).toLocaleDateString("en-SG", {
        month: "short", year: "numeric", timeZone: "Asia/Singapore",
      })
    : "—";

  return (
    <div className="top">
      <div className="brand">
        <b>Funnel OS</b>
        <span>{current.client_name ?? current.client_id}</span>
      </div>

      {/* Client switcher — driven entirely by client_journey_config */}
      <div className="seg" role="group" aria-label="Client">
        {clients.map((c) => (
          <Link
            key={c.client_id}
            // switching client always lands on By round, which drills nothing,
            // so the asset is dropped by naming a different origin
            href={href(c.client_id, "round", filter, opts, "")}
            aria-pressed={c.client_id === current.client_id}
          >
            {c.client_name ?? c.client_id}
          </Link>
        ))}
      </div>

      <span className="meta">{current.client_note}</span>
      <div className="spacer" />

      {/* Staleness is surfaced in the header and propagates to every view below */}
      {missing.length || stale.length ? (
        <>
          {missing.map((k) => (
            <span className="meta fresh" key={k}>
              <span className="dot old" />
              {SOURCES[k].label} never imported
            </span>
          ))}
          {stale.map((s) => (
            <span className="meta fresh" key={s.source}>
              <span className="dot old" />
              {s.source[0].toUpperCase() + s.source.slice(1)}
              {s.days_behind ? ` ${s.days_behind}d` : ""} stale
            </span>
          ))}
        </>
      ) : (
        <span className="meta fresh">
          <span className="dot ok" />
          All sources current
        </span>
      )}
      <span className="meta">
        through {span} · <b>{current.currency ?? "SGD"}</b>
      </span>
      {staff ? <RefreshButton /> : null}
      <SignOut email={email} />
    </div>
  );
}

export function JourneyStrip({
  strip, client, view, filter, opts,
}: {
  strip: StripCard[];
  client: string;
  view: string;
  filter: FilterKey;
  opts: ReportingViewOpts;
}) {
  return (
    <section className="journey">
      <div className="journey-head">
        <h2>Customer journey</h2>
        <p>Each stage has a comparison view. Change the journey and the views change with it.</p>
      </div>
      <div className="stages">
        {strip.map((s) => {
          const { value, rate } = s;
          return (
            <Link
              className="stage"
              key={s.stage_slug}
              // a strip card jumps to another stage, so it is leaving this tab
              href={href(client, stageComparisonView(s.stage_slug), filter, opts, view)}
              aria-current={view === stageComparisonView(s.stage_slug)}
            >
              <span className="sname">{s.stage_name}</span>
              <span className="sval">{fmtCount(value)}</span>
              <span className="srate">
                {rate !== null && rate !== undefined
                  ? `${Number(rate).toFixed(1)}% ${s.stage_rate_label ?? ""}`.trim()
                  : (s.stage_rate_label ?? "")}
              </span>
              <span className="sarrow" />
            </Link>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Product · Channel · Country · Source · Period, above everything else in the nav.
 *
 * EVERY ROW IS MULTI-SELECT. Each button toggles its member in or out; the
 * pressed buttons are the selection; nothing pressed means everything, and
 * "All" is the button that clears. Still rendered as links rather than a form,
 * so a filtered screen has a real address: it survives a reload, a click to
 * another tab, and being pasted to someone else. No client-side state, nothing
 * to get out of step with the URL — each link simply carries the selection
 * with one member flipped.
 *
 * A dimension with only one option still renders, greyed. Hiding it would say
 * the client has no products; showing one says they have exactly one.
 */
function FilterBar({
  client, view, filter, products, channels, countries, sources, audiences, periods, opts,
  channelBlanked, countryBlanked, sourceBlanked,
}: {
  /** True only when choosing this channel actually blanked some rates. */
  channelBlanked: boolean;
  /** True only when choosing this country actually blanked some rates. */
  countryBlanked: boolean;
  /** True whenever a source other than Paid Ads is chosen — spend is never theirs. */
  sourceBlanked: boolean;
  client: string;
  view: string;
  filter: FilterKey;
  opts: ReportingViewOpts;
  products: Product[];
  channels: ChannelOption[];
  countries: CountryOption[];
  sources: SourceOption[];
  audiences: AudienceOption[];
  periods: { key: string; label: string; from: string | null; to: string | null }[];
}) {
  const row = (
    label: string,
    options: { key: string | null; label: string; sub?: string; dim?: boolean }[],
    active: string | null,
    build: (key: string | null) => FilterKey,
    long = false,
    /**
     * ONE ANSWER, NOT A SET.
     *
     * Every other row here is a set: product, country, audience and source are
     * comma-separated lists, and clicking a second one adds it. Credit is not.
     * A sale is credited to the round somebody entered in OR the round they
     * last attended; there is no reading in which it is both.
     *
     * Toggled like a set it produced `attribution=entry,entry_paid`, which
     * matches no model. That value reached fo_cut, resolved to nothing, and the
     * screen went on showing entry — a selector that moved while the numbers
     * did not, which is the one failure a credit selector must never have.
     *
     * Single rows replace rather than accumulate, and cannot be emptied: there
     * is always exactly one model in force, which is why Credit has no "All".
     */
    single = false,
  ) => (
    /* Long-named rows stack one per line. Audience and period carry names —
       Cold_CourseCreatorsKnowledgeBusinesses, 0526-02 (SG) · 13 May–19 May —
       and seven of those wrapped as chips is a wall of near-identical clipped
       text. Product, channel, country and credit stay chips; they are words. */
    <div className={`filter-row${long ? " long" : ""}`}>
      <span className="filter-label">{label}</span>
      <div className="filter-opts">
        {options.map((o) => {
          // "All" (key null) is pressed when the set is empty and clears it;
          // any other button is pressed when it is a member and toggles itself.
          // A single row holds one value, so it compares rather than tests
          // membership, and it replaces rather than toggling — clicking the
          // pressed one again leaves it pressed, because there is no "none".
          const pressed = single
            ? active === o.key
            : o.key === null ? listOf(active).length === 0 : has(active, o.key);
          const next = single
            ? o.key
            : o.key === null ? null : toggle(active, o.key);
          return (
            <Link
              key={o.key ?? "all"}
              href={href(client, view, build(next), opts)}
              className={`filter-opt${o.dim ? " dim" : ""}`}
              aria-pressed={pressed}
              /* A long label is clipped, so the full one has to live somewhere.
                 An ad set name can run to 38 characters — longer than the whole
                 sidebar — and the sub, where there is one, is the more useful
                 thing to read. */
              title={o.sub ? `${o.label} — ${o.sub}` : o.label}
            >
              {o.label}
            </Link>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="filters">
      {row(
        "Product",
        [
          { key: null, label: "All" },
          ...products.map((p) => ({
            key: p.product_id,
            label: p.product_name,
            sub: p.product_note ?? undefined,
            dim: p.round_count === 0,
          })),
        ],
        filter.product,
        (product) => ({ ...filter, product }),
      )}
      {row(
        "Channel",
        [
          { key: null, label: "All" },
          ...channels.map((c) => ({
            key: c.channel,
            label: c.channel,
            sub: c.note ?? undefined,
          })),
        ],
        filter.channel,
        (channel) => ({ ...filter, channel }),
      )}
      {row(
        "Country",
        [
          { key: null, label: "All" },
          ...countries.map((c) => ({
            key: c.country,
            label: c.country,
            sub: `${c.round_count} round${c.round_count === 1 ? "" : "s"}`,
          })),
        ],
        filter.country,
        (country) => ({ ...filter, country }),
      )}
      {/*
        Only rendered when the database offers buckets (0067 applied). A
        client whose events carry no source has nothing to choose between,
        and an empty "Source: All" row would claim otherwise.
      */}
      {sources.length
        ? row(
            "Source",
            [
              { key: null, label: "All" },
              ...sources.map((s) => ({
                key: s.bucket,
                label: s.bucket,
                // Sources are lead provenance. A source with no leads may still
                // have an explicit note, but attribution history is not a
                // separate source bucket.
                sub: s.leads > 0
                  ? `${fmtCount(s.leads)} lead${s.leads === 1 ? "" : "s"}${s.note ? ` · ${s.note}` : ""}`
                  : `${s.note ?? "no leads"}`,
              })),
            ],
            filter.source,
            (source) => ({ ...filter, source }),
          )
        : null}
      {audiences.length ? row(
        "Audience",
        [{ key: null, label: "All" }, ...audiences.map((a) => ({
          key: a.audience, label: a.audience,
          sub: `${fmtCount(a.leads)} lead${a.leads === 1 ? "" : "s"}`,
        }))],
        filter.audience,
        (audience) => ({ ...filter, audience }),
        true,
      ) : null}
      {row(
        "Credit",
        [
          { key: "entry", label: "Entry", sub: "first touch" },
          { key: "entry_paid", label: "Entry paid", sub: "first paid touch" },
          { key: "last_touch", label: "Last touch", sub: "latest touch before sale" },
          { key: "last_paid", label: "Last paid", sub: "latest paid touch before sale" },
          { key: "even_split", label: "Even split", sub: "sale value divided across prior rounds" },
        ],
        filter.attribution,
        (attribution) => ({ ...filter, attribution: (attribution ?? "entry") as FilterKey["attribution"] }),
        false,  // not a long row — the five labels are short
        true,   // but a single one: exactly one model is always in force
      )}
      {row(
        "Period",
        [
          { key: null, label: "All time" },
          // A period's identity is its own dates, so the selection reaches the
          // database as windows it can test directly, with no lookup.
          ...(opts.reportingPreview ? previewPeriodChoices(periods)
            : periods.filter((p) => p.from && p.to)
                .map((p) => ({ key: windowKey(p.from ?? "", p.to ?? ""), label: p.label }))),
        ],
        filter.periods,
        (periods) => ({ ...filter, periods }),
        true,
      )}
      {opts.reportingPreview && previewPeriodChoices(periods).some((option) => option.label.includes("rounds share this date")) ? (
        <p className="filter-note">A shared date selects all rounds anchored to it; this filter cannot isolate one of those rounds.</p>
      ) : null}
      {/*
        Said only while a channel is chosen, and the second half only when
        something actually went blank. The old version explained the blanking
        rule every time, including on an account where only one channel has ever
        run and nothing blanks — a paragraph of theory above a screen it did not
        apply to.
      */}
      {filter.channel ? (
        <p className="filter-note">
          Spend and delivery narrow to {joinOr(filter.channel)}. Leads, attendance and sales
          don&rsquo;t carry a platform, so they stay whole.
          {channelBlanked ? (
            <>
              {" "}
              <b>ROAS, CPA, CPL and Lead gen % are blank</b> because a channel that spent here
              is not selected — dividing all the revenue by part of the spend would credit it
              with the rest&rsquo;s results.
            </>
          ) : (
            <>
              {" "}
              Every channel that spent here is selected, so this filter took nothing away and
              every rate still stands.
            </>
          )}
        </p>
      ) : null}
      {filter.country ? (
        <p className="filter-note">
          Country is read per row, from the <code>DF_{filter.country}_</code> prefix its campaign
          carries, so a round that ran both countries is split rather than dropped. Spend and people
          named by no campaign — organic, and anyone who arrived without one — are counted under All
          and under neither country.
          {countryBlanked ? (
            <> <b>ROAS, CPA, CPL and Lead gen % are blank</b> because this country selection removed spend.</>
          ) : null}
        </p>
      ) : null}
      {filter.source ? (
        <p className="filter-note">
          Leads, attendance and sales narrow to people who came through {joinOr(filter.source)}.
          {sourceBlanked ? (
            <>
              {" "}
              <b>Spend, delivery and every rate on them are blank.</b> Spend stays only when
              Paid Ads is selected. Anything else in the selection was not
              bought by this money, and dividing its leads by paid spend is not a cost per lead.
            </>
          ) : (
            <>
              {" "}
              Spend stays whole — it is exactly the money that bought these people — so CPL, CPA and
              ROAS here are the paid figures.
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}

export function SideNav({
  stages, client, view, unmatchedCount, filter, products, channels, countries, sources, audiences, periods, cadences, opts,
  channelBlanked, countryBlanked, sourceBlanked, staff = true,
}: {
  stages: Stage[];
  client: string;
  view: string;
  unmatchedCount: number;
  filter: FilterKey;
  products: Product[];
  channels: ChannelOption[];
  countries: CountryOption[];
  sources: SourceOption[];
  audiences: AudienceOption[];
  periods: { key: string; label: string; from: string | null; to: string | null }[];
  /** Which of By week and By round this selection has something to put in. */
  cadences: Cadence[];
  opts: ReportingViewOpts;
  channelBlanked: boolean;
  countryBlanked: boolean;
  sourceBlanked: boolean;
  /**
   * Import writes, Unmatched shows other people's names and money, and AcqOS
   * is the parent system clients are explicitly not being given. Hidden from
   * anyone who is not staff — and refused on the direct URL too, in
   * app/page.tsx, because hiding a link is not access control.
   *
   * Defaults true so nothing changes while login is switched off.
   */
  staff?: boolean;
}) {
  const item = (slug: string, label: React.ReactNode) => (
    <Link key={slug} href={href(client, slug, filter, opts, view)} aria-current={view === slug ? "page" : undefined}>
      {label}
    </Link>
  );

  return (
    <nav className="nav">
      <FilterBar
        client={client}
        view={view}
        filter={filter}
        opts={opts}
        channelBlanked={channelBlanked}
        products={products}
        channels={channels}
        countries={countries}
        sources={sources}
        audiences={audiences}
        periods={periods}
        countryBlanked={countryBlanked}
        sourceBlanked={sourceBlanked}
      />

      {/*
        ONE HEADING, WHOEVER IS READING.
        Gating the three staff entries by wrapping them left the heading inside
        the wrapper and a second copy outside it for Form answers, so staff saw
        "Data" twice. The heading belongs to the group, not to the entries that
        happen to be visible: staff see four items under it, a client sees one.
      */}
      <div className="nav-group">Data</div>
      {staff ? (
        <>
          {item("import", "Import")}
          {item(
            "unmatched",
            <>
              Unmatched {unmatchedCount ? <span className="badge">{unmatchedCount}</span> : null}
            </>,
          )}
          {/*
            Under Data, not under its own heading: the wire is where a funnel comes
            from and where the readings go, which is the same question as where the
            four files come from. It is one more source, and the one nobody drops.
          */}
          {item("acqos", "AcqOS")}
          {/* Under Data because a rule is where a dimension comes from, which is
              the same question as where the four files come from. */}
          {item("rules", "Rules")}
          {item("integrations", "Integrations")}
        </>
      ) : null}
      {/* A reporting screen — what registrants said about themselves — so it
          stays for everyone. */}
      {item("forms", "Form answers")}

      <div className="nav-group">Overview</div>
      {item("month", "By month")}
      {/*
        One spine, chosen by what the selected product actually runs. Showing
        both to a client who only runs rounds put two identical tables in the
        sidebar; hiding week outright put a per-client fact in the source code.
        The product says which, so neither mistake is available here.
      */}
      {cadences.includes("week") ? item("week", "By week") : null}
      {cadences.includes("round") ? item("round", "By round") : null}
      {/*
        By source left the sidebar when source became a filter (0067): every
        tab can now be read paid-only, which is what the tab was for. The view
        still answers at ?view=source so an old link lands somewhere, and Round
        × source stays — the cross-tab is a different question.
      */}
      {item("roundsource", "Round × source")}

      {staff ? (
        <>
          <div className="nav-group">
            Integrated evidence <span className="derived">GU · GS · GT</span>
          </div>
          {item("intelligence", "Integrated intelligence")}
        </>
      ) : null}

      <div className="nav-group">Monthly report</div>
      {item("report", "1 · Monthly results")}
      {staff ? <>{item("investigate", "2 · Investigation")}{item("builder", "3 · Report builder")}</> : null}

      <div className="nav-group">
        Compare <span className="derived">one per journey stage</span>
      </div>
      {stages.map((s) => item(stageComparisonView(s.stage_slug), s.stage_name))}

      <div className="nav-group">Now</div>
      {item("analysis", "This round")}
    </nav>
  );
}

/**
 * Table / Graph, and what the graph is about.
 *
 * Sits in the pane head rather than the sidebar because it describes THIS tab,
 * not the whole account — and it is links, like everything else, so a graph of
 * cost per attendance by round is an address someone else can open.
 *
 * The objective picker only appears in graph mode. In the table every metric is
 * already on screen, so choosing one would change nothing and imply it did.
 */
export function PaneControls({
  client, view, filter, opts,
}: {
  client: string;
  view: string;
  filter: FilterKey;
  opts: ReportingViewOpts;
}) {
  /**
   * This round has no table/graph switch — it is neither — but it does have an
   * objective, and it is the same objective the graph uses. One choice, carried
   * in one URL parameter, meaning the same thing on both screens.
   */
  const objectiveOnly = view === "analysis";
  if (!GRAPHABLE.has(view) && !objectiveOnly) return null;
  if (objectiveOnly) {
    return (
      <div className="pane-controls">
        <div className="objective">
          <span className="filter-label">Objective</span>
          <div className="filter-opts">
            {OBJECTIVE_KEYS.map((k) => (
              <Link
                key={k}
                href={href(client, view, filter, { ...opts, objective: k })}
                className="filter-opt"
                aria-pressed={opts.objective === k}
                title={`The goal metric on this screen`}
              >
                {OBJECTIVES[k].label}
              </Link>
            ))}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="pane-controls">
      <div className="seg small" role="group" aria-label="View">
        <Link href={href(client, view, filter, { ...opts, mode: "table" })} aria-pressed={opts.mode === "table"}>
          Table
        </Link>
        <Link href={href(client, view, filter, { ...opts, mode: "graph" })} aria-pressed={opts.mode === "graph"}>
          Graph
        </Link>
      </div>

      {/*
        THE DRILLED-IN ASSET, WHERE THE EYE ALREADY IS.
        It was a link inside a notice at the top of the pane, which on the table
        view is above forty rows — so on any screen scrolled past the first
        few, the only way out of a drilled-in tab was the browser's back button.
        Reported three times as "there is no button".
        A chip beside the view switch instead: the one control that changes what
        the columns ARE sits next to the one that changes how they are drawn,
        and it carries its own dismiss.
      */}
      {filter.asset ? (
        <Link
          className="drill-chip"
          href={href(client, view, { ...filter, asset: null }, opts)}
          title={`Stop looking at ${filter.asset} on its own`}
        >
          <span>{filter.asset}</span>
          <b aria-hidden>×</b>
        </Link>
      ) : null}

      {/*
        One selection across eight, in two labelled rows.
        Was Objective (four) x Spend-vs (two), which put the same metric name in
        both rows at once. The rows group; they do not compose.
      */}
      {opts.mode === "graph" ? (
        <div className="vs">
          {(["amount", "efficiency"] as const).map((kind) => (
            <div className="vs-row" key={kind}>
              <span className="filter-label">{kind === "amount" ? "Spend vs" : "or efficiency"}</span>
              <div className="filter-opts">
                {VS_OPTIONS.filter((o) => o.kind === kind).map((o) => (
                  <Link
                    key={o.key}
                    href={href(client, view, filter, { ...opts, vs: o.key })}
                    className="filter-opt"
                    aria-pressed={opts.vs === o.key}
                    title={`Plot ad spend against ${o.label}`}
                  >
                    {o.short}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function NotWired({ title, blurb, reason }: { title: string; blurb: string; reason: string }) {
  return (
    <>
      <div className="pane-head">
        <h1>{title}</h1>
        <p>{blurb}</p>
      </div>
      <div className="notice info">
        <span className="ico">?</span>
        <div>
          <b>Not wired yet.</b> {reason} The nav, the journey strip and the metric spine are the same
          engine as the wired views — this tab needs its cut defined, not new machinery.
        </div>
      </div>
    </>
  );
}
