/**
 * Gatekeeper: the Omega agent role where SonarQube decides every merge.
 *
 * For an issue whose tests passed (status testing, step tests_passed) it commits the fix, pushes
 * the branch to our fork, opens a pull request against the fork (never upstream), polls the
 * SonarQube quality gate for that pull request and merges only when the gate is OK.
 *
 * Progress is saved before each slow step, so after a restart an issue in pr_open or gate_wait
 * continues with the same pull request (`gh pr list --head <branch>` is checked too) and never
 * opens a second one.
 *
 * The command runner (`{ code, stdout, stderr }`, never rejects), `fetch` and `sleep` are injectable.
 */
import { runCommand } from "./fixer.js";

export const GATEKEEPER = Object.freeze({ name: "gatekeeper", role: "Merge a fix only when the quality gate and the tests pass." });

export const POLL_INTERVAL_MS = 2 * 60 * 1000;
export const GATE_TIMEOUT_MS = 30 * 60 * 1000;
export const FORBIDDEN_REPO_PREFIX = "expressjs/";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tail(text, length = 300) {
  const value = String(text ?? "").trim();
  return value.length > length ? value.slice(-length) : value;
}

/** Throws unless `repo` is a fork we may open pull requests on. */
export function assertSafeRepo(repo) {
  if (typeof repo !== "string" || repo === "") throw new Error(`${GATEKEEPER.name} needs targetGithubRepo`);
  if (repo.toLowerCase().startsWith(FORBIDDEN_REPO_PREFIX)) {
    throw new Error(`${GATEKEEPER.name} refuses to run: ${repo} is the upstream repo, pull requests go to our fork only`);
  }
}

export function commitMessage(issue) {
  return `fix(sonar): ${issue.rule} in ${issue.file} [night-warden]`;
}

export function prBody(issue, testResult = "npm test passed") {
  return [
    "## SonarQube issue",
    `- rule: ${issue.rule}`,
    `- severity: ${issue.severity ?? "(unknown)"}`,
    `- message: ${issue.message ?? "(none)"}`,
    `- file: ${issue.file}${issue.line ? `:${issue.line}` : ""}`,
    `- key: ${issue.key}`,
    "",
    "## Tirion's summary",
    issue.summary || "(no summary)",
    "",
    "## Test result",
    testResult,
    "",
    "_Opened by night-warden. Merged only if the SonarQube quality gate is OK._"
  ].join("\n");
}

export function parsePrNumber(text) {
  const match = /\/pull\/(\d+)/.exec(String(text ?? ""));
  return match ? Number(match[1]) : null;
}

/** The issue to guard: the given key, else one with an open PR, else the first one ready. */
export function pickIssue(store, key) {
  if (key) return store.get(key) ?? null;
  const open = store.list({ status: ["gate_wait", "pr_open"] })[0];
  return open ?? store.list({ status: "testing" }).find((issue) => issue.step === "tests_passed") ?? null;
}

/** Fetches the quality gate of a pull request: `{ status, conditions }`; throws on HTTP/network errors. */
export async function fetchGate({ sonar, prNumber, fetch: fetchImpl = globalThis.fetch }) {
  const params = new URLSearchParams({ projectKey: sonar.projectKey, pullRequest: String(prNumber) });
  const response = await fetchImpl(`${sonar.host}/api/qualitygates/project_status?${params}`, {
    headers: { Authorization: `Bearer ${sonar.token}`, Accept: "application/json" }
  });
  if (!response.ok) throw new Error(`SonarQube answered HTTP ${response.status}`);
  const body = await response.json();
  return { status: body?.projectStatus?.status ?? "NONE", conditions: body?.projectStatus?.conditions ?? [] };
}

export function describeConditions(conditions) {
  const failing = conditions.filter((c) => c.status === "ERROR");
  if (failing.length === 0) return "no failing condition reported";
  return failing.map((c) => `${c.metricKey}: actual ${c.actualValue ?? "?"} ${c.comparator ?? ""} threshold ${c.errorThreshold ?? "?"}`.replace(/\s+/g, " ").trim()).join("; ");
}

/**
 * Takes the next issue (or `issueKey`) through commit, PR, gate and merge. Resolves to
 * `{ outcome, key, issue, prNumber?, reason? }`, outcome one of idle, merged, rejected, timeout.
 */
export async function guard({
  config, store, logger, issueKey, run = runCommand, fetch: fetchImpl = globalThis.fetch, sleep = defaultSleep,
  pollIntervalMs = POLL_INTERVAL_MS, timeoutMs = GATE_TIMEOUT_MS
} = {}) {
  if (!config || !store || !logger) throw new Error(`${GATEKEEPER.name} needs config, store and logger`);
  const repo = config.targetGithubRepo;
  assertSafeRepo(repo);
  const log = logger.child ? logger.child(GATEKEEPER.name) : logger;
  const picked = pickIssue(store, issueKey);
  if (!picked) {
    log.info("no issue ready for the gate");
    return { outcome: "idle", key: null, issue: null };
  }
  const key = picked.key;
  const cwd = config.targetRepoDir;
  const base = config.targetBaseBranch;
  const done = (outcome, extra = {}) => ({ outcome, key, issue: store.get(key), ...extra });
  const git = (...args) => run("git", args, { cwd });
  const gh = (...args) => run("gh", args, { cwd });
  const must = async (result, what) => {
    if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${tail(result.stderr || result.stdout)}`);
    return result;
  };

  let issue = picked;
  const resuming = issue.status === "pr_open" || issue.status === "gate_wait";
  if (!resuming && !(issue.status === "testing" && issue.step === "tests_passed")) {
    throw new Error(`Issue ${key} is not ready for the gate (status ${issue.status}, step ${issue.step})`);
  }
  if (!issue.branch) throw new Error(`Issue ${key} has no branch`);
  const branch = issue.branch;

  // Steps 1-2: commit, push and open the PR, unless a PR already exists.
  if (!resuming) {
    const listed = await must(await gh("pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number"), "gh pr list");
    let existing = null;
    try {
      existing = JSON.parse(listed.stdout || "[]")[0]?.number ?? null;
    } catch {
      throw new Error(`gh pr list returned unreadable output: ${tail(listed.stdout)}`);
    }
    if (existing) {
      log.info("PR already exists for the branch; reusing it", { key, branch, prNumber: existing });
      issue = store.update(key, { prNumber: existing, status: "pr_open" });
    } else {
      const status = await must(await git("status", "--porcelain"), "git status");
      if (status.stdout.trim() !== "") {
        await must(await git("add", "-A"), "git add");
        await must(await git("commit", "-m", commitMessage(issue)), "git commit");
        log.info("committed", { key, message: commitMessage(issue) });
      }
      await must(await git("push", "-u", "origin", branch), "git push");
      log.info("pushed", { key, branch });
      const created = await must(
        await gh("pr", "create", "--repo", repo, "--base", base, "--head", branch, "--title", commitMessage(issue), "--body", prBody(issue)),
        "gh pr create"
      );
      const number = parsePrNumber(created.stdout) ?? parsePrNumber(created.stderr);
      if (!number) throw new Error(`Could not read the PR number from gh: ${tail(created.stdout)}`);
      issue = store.update(key, { prNumber: number, status: "pr_open" });
      log.info("PR opened", { key, prNumber: number });
    }
  } else if (!issue.prNumber) {
    const listed = await gh("pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number");
    const found = listed.code === 0 ? (JSON.parse(listed.stdout || "[]")[0]?.number ?? null) : null;
    if (!found) throw new Error(`Issue ${key} is ${issue.status} but has no PR number and none was found for ${branch}`);
    issue = store.update(key, { prNumber: found });
  }

  const prNumber = issue.prNumber;
  const reject = (reason) => {
    store.update(key, { status: "rejected", reason });
    log.warn("rejected", { key, prNumber, reason });
  };

  // Step 3: wait for the quality gate.
  if (issue.status !== "gate_wait") issue = store.update(key, { status: "gate_wait" });
  let waited = 0;
  let gate = null;
  for (let poll = 1; ; poll += 1) {
    try {
      gate = await fetchGate({ sonar: config.sonar, prNumber, fetch: fetchImpl });
      log.info("gate poll", { key, prNumber, poll, gate: gate.status });
    } catch (error) {
      gate = null;
      log.warn("gate poll failed", { key, prNumber, poll, error: error.message });
    }
    if (gate && (gate.status === "OK" || gate.status === "ERROR")) break;
    if (waited + pollIntervalMs > timeoutMs) {
      reject("gate timeout");
      log.warn("NEEDS_HUMAN: quality gate timed out; PR left open", { key, prNumber, waitedMinutes: waited / 60_000 });
      return done("timeout", { prNumber, reason: "gate timeout" });
    }
    await sleep(pollIntervalMs);
    waited += pollIntervalMs;
  }

  // Step 5: gate ERROR closes the PR.
  if (gate.status === "ERROR") {
    const failing = describeConditions(gate.conditions);
    const reason = `quality gate ERROR: ${failing}`;
    await gh("pr", "comment", String(prNumber), "--repo", repo, "--body", `SonarQube quality gate failed, closing.\n\nFailing conditions: ${failing}`);
    await gh("pr", "close", String(prNumber), "--repo", repo);
    reject(reason);
    return done("rejected", { prNumber, reason });
  }

  // Step 4: gate OK and tests passed (the PR only exists after tests_passed) -> merge.
  const merged = await gh("pr", "merge", String(prNumber), "--repo", repo, "--squash", "--delete-branch");
  if (merged.code !== 0) {
    const reason = `gh pr merge failed (exit ${merged.code}): ${tail(merged.stderr || merged.stdout)}`;
    log.warn("NEEDS_HUMAN: merge failed; PR left open", { key, prNumber, reason });
    reject(reason);
    return done("rejected", { prNumber, reason });
  }
  store.update(key, { status: "merged", reason: null });
  log.info("merged", { key, prNumber });
  return done("merged", { prNumber });
}
