import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { checkAudit, isIsoDate, parseAllowlist } from "../scripts/lib/audit-allowlist.js";
import {
  AUDIT_EXIT_FAILED,
  AUDIT_EXIT_PASSED,
  AUDIT_MAX_BUFFER_BYTES,
  type AuditRun,
  auditProd,
} from "../scripts/lib/audit-prod.js";

const TODAY = "2026-12-23";
const HIGH_A = "GHSA-aaaa-aaaa-aaaa";
const HIGH_B = "GHSA-bbbb-bbbb-bbbb";
const CRITICAL = "GHSA-cccc-cccc-cccc";
const MODERATE = "GHSA-mmmm-mmmm-mmmm";

type Finding = { id: string; pkg: string; severity: string };

/** A report in the shape of `npm audit --json` (v2): advisories under the package they are in. */
function report(findings: Finding[], links: Record<string, string[]> = {}) {
  const vulnerabilities: Record<string, { via: unknown[] }> = {};
  for (const f of findings) {
    const via = vulnerabilities[f.pkg]?.via ?? [];
    via.push({
      source: 1,
      name: f.pkg,
      title: `${f.pkg} issue`,
      url: `https://github.com/advisories/${f.id}`,
      severity: f.severity,
      range: "<9",
    });
    vulnerabilities[f.pkg] = { via };
  }
  for (const [pkg, dependsOn] of Object.entries(links)) vulnerabilities[pkg] = { via: dependsOn };
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { total: 0 } } };
}

function allowlist(...entries: Array<Partial<{ id: string; package: string; expires: string }>>) {
  return {
    advisories: entries.map((e) => ({
      id: e.id ?? HIGH_A,
      package: e.package ?? "domutils",
      reason: "known, not reachable",
      expires: e.expires ?? "2027-03-31",
    })),
  };
}

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id).sort();

describe("checkAudit", () => {
  test("only allowlisted highs → nothing blocks", () => {
    const verdict = checkAudit(
      report([
        { id: HIGH_A, pkg: "domutils", severity: "high" },
        { id: HIGH_B, pkg: "domutils", severity: "high" },
      ]),
      allowlist({ id: HIGH_A }, { id: HIGH_B }),
      TODAY,
    );
    assert.deepEqual(verdict, { blocking: [], expired: [], unused: [] });
  });

  test("an unlisted high and an unlisted critical block; moderate and low do not", () => {
    const verdict = checkAudit(
      report([
        { id: HIGH_A, pkg: "a", severity: "high" },
        { id: CRITICAL, pkg: "b", severity: "critical" },
        { id: MODERATE, pkg: "c", severity: "moderate" },
        { id: "GHSA-llll-llll-llll", pkg: "d", severity: "low" },
        { id: "GHSA-iiii-iiii-iiii", pkg: "e", severity: "info" },
      ]),
      allowlist(),
      TODAY,
    );
    assert.deepEqual(ids(verdict.blocking), [HIGH_A, CRITICAL].sort());
  });

  test("an allowlisted critical does not block", () => {
    const verdict = checkAudit(
      report([{ id: CRITICAL, pkg: "domutils", severity: "critical" }]),
      allowlist({ id: CRITICAL }),
      TODAY,
    );
    assert.deepEqual(verdict.blocking, []);
  });

  test("the same id in another package blocks: the pair must match", () => {
    const verdict = checkAudit(
      report([{ id: HIGH_A, pkg: "other", severity: "high" }]),
      allowlist({ id: HIGH_A, package: "domutils" }),
      TODAY,
    );
    assert.deepEqual(ids(verdict.blocking), [HIGH_A]);
    assert.deepEqual(ids(verdict.unused), [HIGH_A]);
  });

  test("an expired entry is reported and its advisory blocks; on its own date it is valid", () => {
    const findings = report([{ id: HIGH_A, pkg: "domutils", severity: "high" }]);
    const expired = checkAudit(findings, allowlist({ expires: "2026-12-22" }), TODAY);
    assert.deepEqual(ids(expired.expired), [HIGH_A]);
    assert.deepEqual(ids(expired.blocking), [HIGH_A]);
    const onTheDay = checkAudit(findings, allowlist({ expires: TODAY }), TODAY);
    assert.deepEqual(onTheDay, { blocking: [], expired: [], unused: [] });
  });

  test("an entry npm no longer reports is unused, also with an empty report", () => {
    const fixed = checkAudit(report([]), allowlist({ id: HIGH_A }), TODAY);
    assert.deepEqual(ids(fixed.unused), [HIGH_A]);
    assert.deepEqual(fixed.blocking, []);
  });

  test("dependents (via strings) add nothing; one advisory under two dependents counts once", () => {
    const twice = report([{ id: HIGH_A, pkg: "domutils", severity: "high" }], {
      cheerio: ["domutils", "htmlparser2"],
      "css-select": ["domutils"],
    });
    const domutils = twice.vulnerabilities.domutils;
    assert.ok(domutils);
    domutils.via.push({ ...(domutils.via[0] as object) });
    const verdict = checkAudit(twice, allowlist({}), TODAY);
    assert.equal(verdict.blocking.length, 0);
    const blocking = checkAudit(twice, { advisories: [] }, TODAY).blocking;
    assert.equal(blocking.length, 1);
  });

  const broken: Array<[string, unknown]> = [
    ["an npm error answer", { error: { code: "ENOAUDIT", summary: "no registry" } }],
    ["no metadata", { vulnerabilities: {} }],
    ["metadata without counts", { vulnerabilities: {}, metadata: {} }],
    [
      "via that is not a list",
      { vulnerabilities: { a: { via: "b" } }, metadata: { vulnerabilities: {} } },
    ],
    [
      "an advisory without a url",
      {
        vulnerabilities: { a: { via: [{ name: "a", severity: "high" }] } },
        metadata: { vulnerabilities: {} },
      },
    ],
    [
      "an advisory with an unknown severity",
      {
        vulnerabilities: {
          a: { via: [{ name: "a", severity: "severe", url: `https://x/${HIGH_A}` }] },
        },
        metadata: { vulnerabilities: {} },
      },
    ],
  ];
  for (const [name, bad] of broken) {
    test(`a report with ${name} throws`, () => {
      assert.throws(() => checkAudit(bad, allowlist(), TODAY));
    });
  }

  test("a today that is not a date throws", () => {
    assert.throws(() => checkAudit(report([]), allowlist(), "23.12.2026"));
  });
});

describe("parseAllowlist", () => {
  const entry = { id: HIGH_A, package: "domutils", reason: "r", expires: "2027-03-31" };
  const bad: Array<[string, unknown]> = [
    ["not an object", []],
    ["no advisories list", { entries: [] }],
    ["an extra top-level key", { advisories: [], note: "x" }],
    ["a duplicate id", { advisories: [entry, { ...entry, package: "other" }] }],
    ["a malformed id", { advisories: [{ ...entry, id: "CVE-2026-1" }] }],
    ["an empty reason", { advisories: [{ ...entry, reason: " " }] }],
    ["an unknown key", { advisories: [{ ...entry, until: "x" }] }],
    ["a missing key", { advisories: [{ id: HIGH_A, package: "domutils", reason: "r" }] }],
    ["a date that does not exist", { advisories: [{ ...entry, expires: "2027-02-30" }] }],
    ["a date in another format", { advisories: [{ ...entry, expires: "31.03.2027" }] }],
  ];
  for (const [name, value] of bad) {
    test(`${name} throws`, () => {
      assert.throws(() => parseAllowlist(value));
    });
  }

  test("isIsoDate takes real dates only", () => {
    assert.ok(isIsoDate("2028-02-29"));
    assert.ok(!isIsoDate("2027-02-29"));
    assert.ok(!isIsoDate("2027-13-01"));
  });

  test("the repository's audit-allowlist.json passes and has an expiry on each entry", () => {
    const text = readFileSync(new URL("../audit-allowlist.json", import.meta.url), "utf8");
    const entries = parseAllowlist(JSON.parse(text));
    assert.ok(entries.length > 0);
    assert.ok(entries.every((e) => isIsoDate(e.expires)));
  });
});

describe("auditProd (npm run audit:prod)", () => {
  const ok = JSON.stringify(report([{ id: HIGH_A, pkg: "domutils", severity: "high" }]));

  function gate(run: AuditRun, allowlistText = JSON.stringify(allowlist({}))) {
    const out: string[] = [];
    const err: string[] = [];
    const code = auditProd({
      run: () => run,
      allowlistText,
      today: TODAY,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  }

  test("npm exits 1 with a valid report: judged by the allowlist, passes", () => {
    const { code, out } = gate({ status: 1, signal: null, stdout: ok });
    assert.equal(code, AUDIT_EXIT_PASSED);
    assert.match(out.join("\n"), /no high or critical/);
  });

  test("a blocking advisory fails and names its id on stderr", () => {
    const { code, err } = gate(
      { status: 1, signal: null, stdout: ok },
      JSON.stringify({ advisories: [] }),
    );
    assert.equal(code, AUDIT_EXIT_FAILED);
    assert.ok(err.some((line) => line.includes(HIGH_A)));
  });

  test("expired and unused entries fail with what to do", () => {
    const expired = gate(
      { status: 1, signal: null, stdout: ok },
      JSON.stringify(allowlist({ expires: "2026-01-01" })),
    );
    assert.equal(expired.code, AUDIT_EXIT_FAILED);
    assert.ok(expired.err.some((line) => line.startsWith("expired on 2026-01-01")));
    const unused = gate({ status: 0, signal: null, stdout: JSON.stringify(report([])) });
    assert.equal(unused.code, AUDIT_EXIT_FAILED);
    assert.ok(unused.err.some((line) => line.startsWith("no longer reported")));
  });

  const unfinished: Array<[string, AuditRun]> = [
    [
      "a spawn error",
      { status: null, signal: null, stdout: "", error: new Error("spawn npm ENOENT") },
    ],
    [
      "an output over the buffer",
      { status: null, signal: "SIGTERM", stdout: "", error: new Error("spawnSync npm ENOBUFS") },
    ],
    ["a signal (timeout)", { status: null, signal: "SIGTERM", stdout: "" }],
    ["no status", { status: null, signal: null, stdout: ok }],
    ["output that is not JSON", { status: 1, signal: null, stdout: "npm ERR! network" }],
    ["an npm error as JSON", { status: 1, signal: null, stdout: '{"error":{"code":"ENOAUDIT"}}' }],
  ];
  for (const [name, run] of unfinished) {
    test(`${name} fails the gate`, () => {
      const { code, err } = gate(run);
      assert.equal(code, AUDIT_EXIT_FAILED);
      assert.equal(err.length, 1);
    });
  }

  test("an allowlist that is not JSON fails the gate", () => {
    assert.equal(
      gate({ status: 1, signal: null, stdout: ok }, "{ advisories: ").code,
      AUDIT_EXIT_FAILED,
    );
  });

  test("the buffer is large enough for a big report (the default 1 MB is not)", () => {
    assert.ok(AUDIT_MAX_BUFFER_BYTES >= 64 * 1024 * 1024);
  });
});
