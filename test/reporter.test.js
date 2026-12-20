import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPORTER, classifyRejection, formatDuration, report, templateHeadline } from "../src/agents/reporter.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const issue = (n, extra = {}) => ({ key: `K${n}`, rule: "javascript:S1481", severity: "MINOR", message: `msg ${n}`, file: `lib/f${n}.js`, line: n, ...extra });

const EVENTS = [
  { ts: "2026-12-20T01:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { runId: "r1", startedAt: "2026-12-20T01:00:00.000Z" } },
  { ts: "2026-12-20T01:10:00.000Z", level: "warn", agent: "fixer", message: "RATE_LIMITED", data: { key: "K1" } },
  { ts: "2026-12-20T02:30:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K1", prNumber: 5 } },
  ...["K2", "K3", "K4", "K5"].map((key, i) => ({ ts: `2026-12-20T02:4${i}:00.000Z`, level: "warn", agent: "fixer", message: "rejected", data: { key, reason: "x" } })),
  { ts: "2026-12-20T03:00:00.000Z", level: "warn", agent: "night-shift", message: "RESUMING after crash: K3", data: { runId: "r2" } },
  { ts: "2026-12-20T03:00:01.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { runId: "r2", continuingShift: true } },
  { ts: "2026-12-20T03:30:00.000Z", level: "warn", agent: "gatekeeper", message: "NEEDS_HUMAN: quality gate timed out; PR left open", data: { key: "K5", prNumber: 9 } },
  { ts: "2026-12-20T08:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT END", data: { runId: "r2" } }
];

function fixture() {
  const dir = tempDir();
  const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
  for (let n = 1; n <= 6; n += 1) store.addIssue(issue(n));
  store.update("K1", { status: "merged", prNumber: 5, summary: "Removed the unused <var> | x" });
  store.update("K2", { status: "rejected", reason: "tests failed (exit 1): boom" });
  store.update("K3", { status: "rejected", reason: "empty diff: tirion changed nothing" });
  store.update("K4", { status: "rejected", prNumber: 8, reason: "quality gate ERROR: new_coverage" });
  store.update("K5", { status: "rejected", prNumber: 9, reason: "gate timeout" });
  store.update("K6", { status: "skipped", reason: "no tests cover lib/f6.js" });
  const runs = join(dir, "runs");
  mkdirSync(runs);
  writeFileSync(join(runs, "night-2026-12-20.jsonl"), `${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n{torn line`);
  writeFileSync(join(dir, "state", "shift.json"), JSON.stringify({ runId: "r2", startedAt: "2026-12-20T01:00:00.000Z" }));
  const config = { targetGithubRepo: "team/express", omegaBackend: "claude-code" };
  return { dir, store, config, runs };
}

describe("reporter", () => {
  it("describes its role", () => {
    assert.ok(REPORTER.role.length > 0);
  });

  it("classifies rejection reasons", () => {
    assert.equal(classifyRejection("tests failed (exit 1)"), "tests failed");
    assert.equal(classifyRejection("quality gate ERROR: x"), "gate failed");
    assert.equal(classifyRejection("gate timeout"), "timeout");
    assert.equal(classifyRejection("empty diff: nothing"), "empty diff");
    assert.equal(classifyRejection("weird"), "other");
    assert.equal(classifyRejection(undefined), "other");
  });

  it("formats durations", () => {
    assert.equal(formatDuration(7 * 3600_000 + 5 * 60_000), "7h 05m");
  });

  it("writes the Markdown and HTML reports with numbers from the state and the log", async () => {
    const { store, config, runs } = fixture();
    const result = await report({ config, store, logDir: runs, writeHeadline: async () => "Omega says: a fine night" });
    assert.equal(result.date, "2026-12-20");
    assert.deepEqual(result.summary.numbers, { shiftLength: "7h 00m", issuesSeen: 6, merged: 1, mergedBefore: 0, rejected: 4, skipped: 1, rateLimitWaits: 1, restarts: 1, resumes: 1 });
    const md = readFileSync(join(runs, "morning-report-2026-12-20.md"), "utf8");
    assert.match(md, /Omega says: a fine night/);
    assert.match(md, /\[#5\]\(https:\/\/github\.com\/team\/express\/pull\/5\)/);
    assert.match(md, /Removed the unused <var> \\\| x/);
    for (const kind of ["tests failed", "empty diff", "gate failed", "timeout"]) assert.match(md, new RegExp(`\\*\\*${kind}\\*\\*`));
    assert.match(md, /PR #9.*quality gate timed out/);
    assert.match(md, /Refused .*no tests cover lib\/f6\.js/);
    assert.match(md, /### 2026-12-20T02:00Z/);
    assert.match(md, /02:30 merged K1 \(PR #5\)/);
  });

  it("writes one self-contained, escaped, phone-friendly HTML page", async () => {
    const { store, config, runs } = fixture();
    const result = await report({ config, store, logDir: runs, writeHeadline: async () => "<b>hi</b>" });
    const html = readFileSync(result.htmlFile, "utf8");
    assert.match(html, /name="viewport"/);
    assert.match(html, /<style>/);
    assert.doesNotMatch(html, /<link |<script|src=|@import/);
    assert.match(html, /&lt;b&gt;hi&lt;\/b&gt;/);
    assert.match(html, /unused &lt;var&gt;/);
    assert.match(html, /<a href="https:\/\/github\.com\/team\/express\/pull\/5">/);
  });

  it("falls back to the template headline when the model fails or times out", async () => {
    const { dir, store, config, runs } = fixture();
    const logger = createLogger({ dir: join(dir, "logs"), agent: "reporter", now: steppingClock() });
    const failed = await report({ config, store, logger, logDir: runs, writeHeadline: async () => { throw new Error("no model"); } });
    assert.equal(failed.headline, templateHeadline(failed.summary.numbers));
    assert.match(failed.headline, /1 merged, 4 rejected, 1 skipped out of 6/);
    assert.match(readFileSync(join(dir, "logs", "night-2026-12-20.log"), "utf8"), /headline model failed/);
    const slow = await report({ config, store, logDir: runs, headlineTimeoutMs: 10, writeHeadline: () => new Promise(() => {}) });
    assert.equal(slow.headline, templateHeadline(slow.summary.numbers));
  });

  it("counts only this shift's merges and rejections", async () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
    for (let n = 1; n <= 6; n += 1) {
      store.addIssue(issue(n));
      store.update(`K${n}`, { status: "merged", prNumber: 10 + n });
    }
    store.update("K6", { status: "rejected", reason: "gate timeout" });
    const runs = join(dir, "runs");
    mkdirSync(runs);
    const events = [
      { ts: "2026-12-19T22:00:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K1", prNumber: 11 } },
      { ts: "2026-12-19T23:00:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K2", prNumber: 12 } },
      { ts: "2026-12-20T01:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { startedAt: "2026-12-20T01:00:00.000Z" } },
      ...[3, 4, 5].map((n) => ({ ts: `2026-12-20T02:0${n}:00.000Z`, level: "info", agent: "gatekeeper", message: "merged", data: { key: `K${n}`, prNumber: 10 + n } }))
    ];
    for (const day of ["2026-12-19", "2026-12-20"]) {
      const lines = events.filter((e) => e.ts.startsWith(day)).map((e) => JSON.stringify(e));
      writeFileSync(join(runs, `night-${day}.jsonl`), `${lines.join("\n")}\n`);
    }
    writeFileSync(join(dir, "state", "shift.json"), JSON.stringify({ startedAt: "2026-12-20T01:00:00.000Z" }));
    const result = await report({ config: { targetGithubRepo: "t/r" }, store, logDir: runs, writeHeadline: async () => "h" });
    assert.equal(result.summary.numbers.merged, 3);
    assert.equal(result.summary.numbers.mergedBefore, 2);
    assert.equal(result.summary.numbers.rejected, 0);
    assert.equal(result.summary.numbers.issuesSeen, 6);
    assert.deepEqual(result.summary.merged.map((m) => m.key), ["K3", "K4", "K5"]);
    const md = readFileSync(result.markdownFile, "utf8");
    assert.match(md, /Already merged before this shift: 2/);
    assert.doesNotMatch(md, /pull\/11\)/);
    assert.match(readFileSync(result.htmlFile, "utf8"), /Already merged before this shift: 2/);
  });

  it("reports an empty night without failing", async () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "state", "progress.json") });
    const result = await report({ config: {}, store, logDir: join(dir, "runs"), writeHeadline: async () => "quiet" });
    assert.ok(existsSync(result.markdownFile));
    assert.match(readFileSync(result.markdownFile, "utf8"), /Nothing merged tonight/);
  });
});
