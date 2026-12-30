import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

const BACKEND_ROOT = join(import.meta.dirname, "..");
const DASHBOARD_FILE = join(BACKEND_ROOT, "observability", "grafana-dashboard.json");
const README_FILE = join(BACKEND_ROOT, "README.md");
const README_SECTION = "### Dashboard";

const DS_INPUT = "DS_PROMETHEUS";
const DS_UID = `\${${DS_INPUT}}`;
const PANEL_COUNT = 9;
const JOB_VARIABLE = "job";
const JOB_MATCHER = `$${JOB_VARIABLE}`;
const PATH_LABEL = "path";
/** Metrics are pushed every 60 s: a rate needs a window of several pushes. */
const RATE_MIN_INTERVAL = "5m";
const RATE_WINDOW = "[$__rate_interval]";
const TABLE_PANELS = [7, 8];
const TABLE_ROWS = 10;
const MEMORY_PANELS = [4, 9];
/** 400 MiB, the memory this service is kept under. */
const MIB = 1024 * 1024;
const MEMORY_LIMIT_BYTES = 400 * MIB;
/** 300 MiB: time to look before the limit. */
const MEMORY_WARN_BYTES = 300 * MIB;
const PERCENT = 100;
const ERROR_SHARE_PANEL = 2;
/** 1 % of requests failing is worth a look, 5 % is an incident. */
const ERROR_SHARE_WARN = 0.01;
const ERROR_SHARE_RED = 0.05;
const P95_PANEL = 3;
/** p95 over half a second is slow for an API answering in tens of ms; over one second is an incident. */
const P95_ORANGE_MS = 500;
const P95_RED_MS = 1000;
const RSS_PANEL = 4;

const REQUESTS = "http_requests_total";
// The app's `http_request_duration_ms` histogram as Grafana Cloud names it (unit suffix added)
const DURATION_BUCKETS = "http_request_duration_ms_milliseconds_bucket";
const MEMORY = "memory_usage_bytes";
/** Series with a `path` label: every selector on them leaves health checks and the scrape out. */
const HTTP_SERIES = new Set([REQUESTS, DURATION_BUCKETS]);
const ALLOWED_SERIES = new Set([...HTTP_SERIES, MEMORY]);
const UNWATCHED_PATHS = ["/health", "/health/db", "/api/health", "/metrics"];

/** A Grafana Cloud host or stack, an access token, an email or an IP address. */
const FORBIDDEN_TEXT = /grafana\.net|grafanacloud|glc_|glsa_|@|\b\d{1,3}(?:\.\d{1,3}){3}\b/;
// One of our series names not followed by `{`: a selector without any matcher
const BARE_SERIES = /\b(?:http|memory)_[a-z0-9_]*\b(?!\{)/;
// `name{matchers}`: one series selector of a PromQL expression
const SELECTOR = /([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}/g;
// `label op "value"` inside a selector
const MATCHER = /([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"/g;

type Datasource = { type?: string; uid?: string };
type Target = {
  refId: string;
  expr: string;
  datasource?: Datasource;
  instant?: boolean;
  format?: string;
};
type Transformation = {
  id: string;
  options: {
    sort?: { field: string; desc?: boolean }[];
    limitField?: number;
    renameByName?: Record<string, string>;
  };
};
type Step = { color: string; value: number | null };
type Panel = {
  id: number;
  type: string;
  title: string;
  datasource?: Datasource;
  targets?: Target[];
  interval?: string;
  transformations?: Transformation[];
  fieldConfig?: { defaults: { thresholds?: { steps: Step[] } } };
};
type Variable = { name: string; type: string; datasource?: Datasource };
type Dashboard = {
  id: number | null;
  uid?: string;
  title?: string;
  __inputs?: { name: string }[];
  panels: Panel[];
  templating?: { list: Variable[] };
};
type Matcher = { label: string; op: string; value: string };

async function readDashboard(): Promise<Dashboard> {
  const parsed = JSON.parse(await readFile(DASHBOARD_FILE, "utf8"));
  assert.ok(Array.isArray(parsed?.panels), "the dashboard has a panels array");
  for (const p of parsed.panels) {
    assert.equal(typeof p?.id, "number", "every panel has a numeric id");
    for (const t of p.targets ?? []) {
      assert.equal(typeof t?.expr, "string", `panel ${p.id}: every target has a string expr`);
    }
  }
  return parsed;
}

function matchersOf(body: string): Matcher[] {
  return [...body.matchAll(MATCHER)].map(([, label = "", op = "", value = ""]) => ({
    label,
    op,
    value,
  }));
}

function selectorProblems(where: string, expr: string): string[] {
  const bare = BARE_SERIES.exec(expr);
  if (bare) return [`${where}: ${bare[0]} without matchers`];
  const selectors = [...expr.matchAll(SELECTOR)];
  if (selectors.length === 0) return [`${where}: no series selector`];
  return selectors.flatMap(([, name = "", body = ""]) => {
    const problems: string[] = [];
    if (!ALLOWED_SERIES.has(name)) problems.push(`${where}: unknown series ${name}`);
    const matchers = matchersOf(body);
    const job = matchers.some((m) => m.label === "job" && m.op === "=~" && m.value === JOB_MATCHER);
    if (!job) problems.push(`${where}: ${name} without job=~"${JOB_MATCHER}"`);
    if (HTTP_SERIES.has(name)) {
      const paths = matchers.filter((m) => m.label === PATH_LABEL);
      const excluded = paths.length === 1 && paths[0]?.op === "!~" ? paths[0].value.split("|") : [];
      // Exactly these paths: an extra alternative such as `.*` would hide all traffic
      const exact =
        excluded.length === UNWATCHED_PATHS.length &&
        UNWATCHED_PATHS.every((path) => excluded.includes(path));
      if (!exact) {
        problems.push(`${where}: ${name} does not leave out ${UNWATCHED_PATHS.join(", ")}`);
      }
    }
    return problems;
  });
}

/** Every `datasource` object anywhere in the model, with where it was found. */
function datasourcesOf(node: unknown, where = "$"): { where: string; ds: Datasource }[] {
  if (Array.isArray(node)) return node.flatMap((item, i) => datasourcesOf(item, `${where}[${i}]`));
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const path = `${where}.${key}`;
    if (key === "datasource" && value !== null && typeof value === "object") {
      return [{ where: path, ds: value }, ...datasourcesOf(value, path)];
    }
    return datasourcesOf(value, path);
  });
}

/** Everything wrong with a dashboard model; empty when it is fit to commit. */
function problemsOf(dashboard: Dashboard): string[] {
  const problems: string[] = [];
  if (dashboard.id !== null) problems.push("id is not null");
  if (!dashboard.uid) problems.push("no uid");
  if (!dashboard.title) problems.push("no title");
  if (!dashboard.__inputs?.some((input) => input.name === DS_INPUT)) {
    problems.push(`no ${DS_INPUT} input`);
  }
  if (dashboard.panels.length !== PANEL_COUNT) {
    problems.push(`${dashboard.panels.length} panels, expected ${PANEL_COUNT}`);
  }
  const ids = dashboard.panels.map((panel) => panel.id);
  if (new Set(ids).size !== ids.length) problems.push("panel ids repeat");
  for (const panel of dashboard.panels) {
    const where = `panel ${panel.id}`;
    if (!panel.title) problems.push(`${where}: no title`);
    if (panel.datasource?.uid !== DS_UID) problems.push(`${where}: no panel datasource`);
    const targets = panel.targets ?? [];
    if (targets.length === 0) problems.push(`${where}: no targets`);
    for (const target of targets) {
      problems.push(...selectorProblems(`${where}/${target.refId}`, target.expr));
    }
  }
  for (const { where, ds } of datasourcesOf(dashboard)) {
    if (ds.uid !== DS_UID) problems.push(`${where}: datasource ${ds.uid ?? "(none)"}`);
  }
  const job = dashboard.templating?.list.find((variable) => variable.name === JOB_VARIABLE);
  if (job?.type !== "query" || job.datasource?.uid !== DS_UID) {
    problems.push(`no query variable ${JOB_VARIABLE} on ${DS_UID}`);
  }
  if (FORBIDDEN_TEXT.test(JSON.stringify(dashboard))) problems.push("host, token, email or IP");
  return problems;
}

/** The README's Dashboard section, up to the next `## ` heading. */
async function readmeDashboardSection(): Promise<string> {
  const readme = await readFile(README_FILE, "utf8");
  const start = readme.indexOf(README_SECTION);
  assert.ok(start >= 0, README_SECTION);
  const end = readme.indexOf("\n## ", start);
  return readme.slice(start, end < 0 ? undefined : end);
}

/** A copy of the dashboard with one change, for the negative cases. */
async function mutated(change: (dashboard: Dashboard) => void): Promise<Dashboard> {
  const dashboard = await readDashboard();
  change(dashboard);
  return dashboard;
}

function panel(dashboard: Dashboard, id: number): Panel {
  const found = dashboard.panels.find((p) => p.id === id);
  assert.ok(found, `panel ${id}`);
  return found;
}

function firstTarget(dashboard: Dashboard, id: number): Target {
  const target = panel(dashboard, id).targets?.[0];
  assert.ok(target, `panel ${id} target`);
  return target;
}

const HEALTH_FILTER = `${PATH_LABEL}!~"${UNWATCHED_PATHS.join("|")}"`;

/** `series{job, health filter, extra}` as every HTTP panel writes it. */
const http = (series: string, extra = "") =>
  `${series}{job=~"${JOB_MATCHER}", ${HEALTH_FILTER}${extra}}`;
const quantile = (q: number, by: string, window: string) =>
  `histogram_quantile(${q}, sum by (${by})(rate(${http(DURATION_BUCKETS)}${window}))) >= 0`;
const allRequestsRate = `sum(rate(${http(REQUESTS)}${RATE_WINDOW}))`;
/**
 * The exact query of every panel. Aggregation, window, quantile, the 5xx matcher,
 * `or vector(0)` and the NaN / zero-traffic guards (`>= 0`, `> 0`) all change numbers,
 * so a change here must be deliberate.
 */
const EXPECTED_QUERIES: Record<number, string[]> = {
  1: [allRequestsRate],
  2: [
    `(sum(rate(${http(REQUESTS, `, status_code=~"5.."`)}${RATE_WINDOW})) or vector(0)) / (${allRequestsRate} > 0)`,
  ],
  3: [quantile(0.95, "le", RATE_WINDOW)],
  4: [`max(${MEMORY}{job=~"${JOB_MATCHER}", type="rss"})`],
  5: [`sum by (status_code)(rate(${http(REQUESTS)}${RATE_WINDOW}))`],
  6: [0.5, 0.95, 0.99].map((q) => quantile(q, "le", RATE_WINDOW)),
  7: [`round(sum by (method, path)(increase(${http(REQUESTS)}[$__range]))) > 0`],
  8: [quantile(0.95, "le, path", "[$__range]")],
  9: [`max by (type)(${MEMORY}{job=~"${JOB_MATCHER}"})`],
};

describe("Grafana dashboard (observability/grafana-dashboard.json)", () => {
  test("the committed file has no problems", async () => {
    assert.deepEqual(problemsOf(await readDashboard()), []);
  });

  test("every panel title is listed in the README's Dashboard section", async () => {
    const section = await readmeDashboardSection();
    for (const { title } of (await readDashboard()).panels) {
      assert.ok(section.includes(`**${title}**`), `README lists **${title}**`);
    }
  });

  test("every panel runs exactly its expected query", async () => {
    const dashboard = await readDashboard();
    for (const p of dashboard.panels) {
      assert.deepEqual(
        (p.targets ?? []).map((t) => t.expr),
        EXPECTED_QUERIES[p.id],
        `panel ${p.id}`,
      );
    }
  });

  test("rate panels use the minimum interval that covers several pushes", async () => {
    const dashboard = await readDashboard();
    const ratePanels = dashboard.panels.filter((p) =>
      (p.targets ?? []).some((t) => t.expr.includes(RATE_WINDOW)),
    );
    assert.ok(ratePanels.length > 0, "some panel uses the rate window");
    for (const p of ratePanels) assert.equal(p.interval, RATE_MIN_INTERVAL, `panel ${p.id}`);
  });

  test("tables are instant queries, sorted by value desc and cut to 10 rows", async () => {
    const dashboard = await readDashboard();
    for (const id of TABLE_PANELS) {
      const table = panel(dashboard, id);
      for (const target of table.targets ?? []) {
        assert.equal(target.instant, true, `panel ${id} instant`);
        assert.equal(target.format, "table", `panel ${id} format`);
      }
      const ids = (table.transformations ?? []).map((t) => t.id);
      assert.deepEqual(ids, ["organize", "sortBy", "limit"], `panel ${id} transformations`);
      const [organize, sortBy, limit] = table.transformations ?? [];
      // The sort names the column as organize renamed it; a mismatch sorts nothing
      assert.equal(
        sortBy?.options.sort?.[0]?.field,
        organize?.options.renameByName?.Value,
        `panel ${id} sorts the renamed value column`,
      );
      assert.deepEqual(
        sortBy?.options.sort?.map((s) => s.desc),
        [true],
        `panel ${id} sorted desc`,
      );
      assert.equal(limit?.options.limitField, TABLE_ROWS, `panel ${id} limit`);
    }
  });

  test("the slowest-routes table drops routes without requests (NaN)", async () => {
    assert.match(firstTarget(await readDashboard(), 8).expr, /\) >= 0$/);
  });

  test("memory panels turn red at the 400 MiB limit", async () => {
    const dashboard = await readDashboard();
    for (const id of MEMORY_PANELS) {
      const steps = panel(dashboard, id).fieldConfig?.defaults.thresholds?.steps ?? [];
      assert.deepEqual(steps.at(-1), { color: "red", value: MEMORY_LIMIT_BYTES }, `panel ${id}`);
    }
  });

  test("every stat panel sets its own thresholds, so Grafana's default red at 80 never applies", async () => {
    const dashboard = await readDashboard();
    for (const p of dashboard.panels.filter((x) => x.type === "stat")) {
      const base = p.fieldConfig?.defaults.thresholds?.steps[0];
      assert.equal(base?.value, null, `panel ${p.id} has no base step`);
      assert.notEqual(base?.color, "red", `panel ${p.id} is red at any value`);
    }
  });

  test("stat colours match the README: 5xx 1 % / 5 %, p95 500 / 1000 ms, RSS 300 / 400 MiB", async () => {
    const section = (await readmeDashboardSection()).replace(/\s+/g, " ");
    const pct = (share: number) => Math.round(share * PERCENT);
    const documented =
      `p95 latency turns orange at ${P95_ORANGE_MS} ms and red at ${P95_RED_MS} ms, ` +
      `RSS at ${MEMORY_WARN_BYTES / MIB} MiB and ${MEMORY_LIMIT_BYTES / MIB} MiB, ` +
      `5xx share at ${pct(ERROR_SHARE_WARN)} % and ${pct(ERROR_SHARE_RED)} %`;
    assert.ok(section.includes(documented), `README Dashboard section says: ${documented}`);
    const dashboard = await readDashboard();
    const expected: [number, number, number][] = [
      [ERROR_SHARE_PANEL, ERROR_SHARE_WARN, ERROR_SHARE_RED],
      [P95_PANEL, P95_ORANGE_MS, P95_RED_MS],
      [RSS_PANEL, MEMORY_WARN_BYTES, MEMORY_LIMIT_BYTES],
    ];
    for (const [id, orange, red] of expected) {
      assert.deepEqual(
        panel(dashboard, id).fieldConfig?.defaults.thresholds?.steps,
        [
          { color: "green", value: null },
          { color: "orange", value: orange },
          { color: "red", value: red },
        ],
        `panel ${id}`,
      );
    }
  });

  describe("guards catch a broken dashboard", () => {
    const cases: [string, (d: Dashboard) => void, RegExp][] = [
      [
        "an unknown series",
        (d) => {
          const t = firstTarget(d, 1);
          t.expr = t.expr.replace(REQUESTS, "http_server_request_duration_seconds_bucket");
        },
        /unknown series/,
      ],
      [
        "a selector without job",
        (d) => {
          const t = firstTarget(d, 4);
          t.expr = t.expr.replace(`job=~"${JOB_MATCHER}", `, "");
        },
        /without job/,
      ],
      [
        "a ratio with the health filter on one side only",
        (d) => {
          const t = firstTarget(d, 2);
          const at = t.expr.lastIndexOf(HEALTH_FILTER);
          t.expr = `${t.expr.slice(0, at)}${t.expr.slice(at + HEALTH_FILTER.length)}`;
        },
        /does not leave out/,
      ],
      [
        "=~ instead of !~ on the path",
        (d) => {
          const t = firstTarget(d, 7);
          t.expr = t.expr.replace(`${PATH_LABEL}!~`, `${PATH_LABEL}=~`);
        },
        /does not leave out/,
      ],
      [
        "an extra path alternative that hides all traffic",
        (d) => {
          const t = firstTarget(d, 1);
          t.expr = t.expr.replace("|/metrics", "|/metrics|.*");
        },
        /does not leave out/,
      ],
      [
        "a filter missing one path",
        (d) => {
          const t = firstTarget(d, 3);
          t.expr = t.expr.replace("|/metrics", "");
        },
        /does not leave out/,
      ],
      [
        "a series with no matchers on one side of a ratio",
        (d) => {
          const t = firstTarget(d, 2);
          t.expr = t.expr.replace(/http_requests_total\{[^}]*\}/, REQUESTS);
        },
        /without matchers/,
      ],
      [
        "the memory series with no matchers",
        (d) => {
          const t = firstTarget(d, 9);
          t.expr = t.expr.replace(/memory_usage_bytes\{[^}]*\}/, MEMORY);
        },
        /without matchers/,
      ],
      [
        "a panel without its datasource",
        (d) => {
          delete panel(d, 3).datasource;
        },
        /panel 3: no panel datasource/,
      ],
      [
        "a target with no selector",
        (d) => {
          firstTarget(d, 5).expr = "vector(1)";
        },
        /no series selector/,
      ],
      [
        "a fixed datasource uid on a target",
        (d) => {
          firstTarget(d, 6).datasource = { type: "prometheus", uid: "grafanaprom" };
        },
        /datasource grafanaprom/,
      ],
      [
        "a fixed datasource uid on the variable",
        (d) => {
          const job = d.templating?.list[0];
          assert.ok(job);
          job.datasource = { type: "prometheus", uid: "grafanaprom" };
        },
        /no query variable job/,
      ],
      [
        "no job variable",
        (d) => {
          d.templating = { list: [] };
        },
        /no query variable job/,
      ],
      [
        "a token in a description",
        (d) => {
          Object.assign(panel(d, 8), { description: "glc_x" });
        },
        /host, token, email or IP/,
      ],
      [
        "an IP address in a description",
        (d) => {
          Object.assign(panel(d, 8), { description: "from 10.0.0.1" });
        },
        /host, token, email or IP/,
      ],
      [
        "a fixed dashboard id",
        (d) => {
          d.id = 1;
        },
        /id is not null/,
      ],
      [
        "a missing panel",
        (d) => {
          d.panels.pop();
        },
        /8 panels/,
      ],
      [
        "a panel without targets",
        (d) => {
          panel(d, 9).targets = [];
        },
        /panel 9: no targets/,
      ],
      [
        "no datasource input",
        (d) => {
          d.__inputs = [];
        },
        /no DS_PROMETHEUS input/,
      ],
    ];
    for (const [name, change, expected] of cases) {
      test(name, async () => {
        const problems = problemsOf(await mutated(change));
        assert.ok(
          problems.some((problem) => expected.test(problem)),
          `${expected} in ${JSON.stringify(problems)}`,
        );
      });
    }
  });
});
