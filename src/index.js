/**
 * The night shift entry point: `npm start` / `npm run night` (or `node src/index.js`).
 *
 * An Omega-style crash-safe workflow (cookbook 39) run as a nightly scheduled agent (cookbook 41):
 * Scout -> Fixer -> Gatekeeper, one issue at a time, until MAX_FIXES_PER_NIGHT issues are merged
 * or RUN_HOURS have passed, then the Reporter. Every step is checkpointed in the progress store
 * (state/progress.json), so a restart after a crash resumes the unfinished issue at its step and
 * never redoes a finished one. The shift itself (run id, start time) is kept in state/shift.json.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { report } from "./agents/reporter.js";
import { fix } from "./agents/fixer.js";
import { guard } from "./agents/gatekeeper.js";
import { scout } from "./agents/scout.js";
import { loadConfig } from "./lib/config.js";
import { createLogger } from "./lib/log.js";
import { StateStore, writeJsonAtomic } from "./lib/state.js";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const SCOUT_EVERY_MS = 2 * HOUR_MS;
export const HEARTBEAT_EVERY_MS = 10 * MINUTE_MS;
export const EMPTY_QUEUE_WAIT_MS = 20 * MINUTE_MS;
export const RATE_LIMIT_WAIT_MS = 30 * MINUTE_MS;
export const RETRY_WAIT_MS = 5 * MINUTE_MS;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const UNFINISHED_STATUSES = Object.freeze(["fixing", "testing", "pr_open", "gate_wait"]);

/** Thrown by a sleep when SIGINT/SIGTERM arrives: the shift stops cleanly and exits 0. */
export class ShiftPaused extends Error {
  constructor() {
    super("shift paused");
    this.name = "ShiftPaused";
  }
}

/** A sleep that ends early, by rejecting with ShiftPaused, when `signal` aborts. */
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ShiftPaused());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ShiftPaused());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Settings that are safe to log: everything but the SonarQube token. */
export function describeSettings(config) {
  return {
    targetGithubRepo: config.targetGithubRepo,
    targetBaseBranch: config.targetBaseBranch,
    sonarHost: config.sonar?.host,
    sonarProjectKey: config.sonar?.projectKey,
    sonarOrg: config.sonar?.org,
    omegaBackend: config.omegaBackend,
    maxFixesPerNight: config.maxFixesPerNight,
    runHours: config.runHours,
    tirionTimeoutSeconds: config.tirionTimeoutSeconds
  };
}

/** Issues a crashed or paused run left unfinished. */
export function unfinishedIssues(store) {
  return store.list({ status: UNFINISHED_STATUSES });
}

function readShift(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** True when the next issue to work on is already past the fixer: tests passed, or a PR is open. */
function hasGateWork(store) {
  return store.list({ status: ["gate_wait", "pr_open", "testing"] }).some((issue) => issue.status !== "testing" || issue.step === "tests_passed");
}

/**
 * Runs one night shift and resolves to `{ status: "ended" | "paused", runId, counts, merged }`.
 * `agents`, `now`, `sleep`, `runId` and `signal` can be replaced (tests do); errors marked
 * `fatal: true` are not handled and propagate, as a killed process would.
 */
export async function nightShift({
  config,
  store,
  logger,
  agents = { scout, fix, guard, report },
  now = () => new Date(),
  signal,
  sleep = (ms) => abortableSleep(ms, signal),
  runId = `run-${randomUUID().slice(0, 8)}`,
  shiftFile = join(dirname(store.file), "shift.json")
}) {
  const log = logger;
  const nowMs = () => now().getTime();
  const previous = readShift(shiftFile);
  const unfinished = unfinishedIssues(store);
  const continuing = previous && !previous.endedAt;
  const startedAt = continuing ? previous.startedAt : now().toISOString();
  const startMs = Date.parse(startedAt);
  const deadline = startMs + config.runHours * HOUR_MS;
  const saveShift = (extra = {}) => writeJsonAtomic(shiftFile, { runId, startedAt, ...extra });

  const counts = () => store.counts();
  const mergedTonight = () => store.list({ status: "merged" }).filter((issue) => Date.parse(issue.timestamps?.mergedAt ?? 0) >= startMs).length;
  const summary = () => ({ merged: mergedTonight(), rejected: counts().rejected, queued: counts().queued });

  let lastBeat = nowMs();
  const heartbeat = (what, force = false) => {
    if (!force && nowMs() - lastBeat < HEARTBEAT_EVERY_MS) return;
    lastBeat = nowMs();
    log.info("HEARTBEAT", { runId, ...summary(), what });
  };

  /** Sleeps up to `ms` (never past the deadline), with a HEARTBEAT every 10 minutes. */
  const wait = async (ms, what) => {
    let left = Math.max(0, Math.min(ms, deadline - nowMs()));
    while (left > 0) {
      const chunk = Math.min(left, HEARTBEAT_EVERY_MS);
      await sleep(chunk);
      left -= chunk;
      heartbeat(what, true);
    }
  };
  const gateSleep = async (ms) => {
    await sleep(ms);
    heartbeat("waiting for the quality gate");
  };

  saveShift();
  log.info("SHIFT START", { runId, startedAt, continuingShift: Boolean(continuing), ...describeSettings(config) });
  if (unfinished.length > 0) {
    const named = unfinished.map((issue) => `${issue.key} (${issue.status}, step ${issue.step ?? "-"}${issue.prNumber ? `, PR #${issue.prNumber}` : ""})`);
    log.warn(`RESUMING after crash: ${named.join("; ")}`, {
      runId,
      issues: unfinished.map((issue) => ({ key: issue.key, status: issue.status, resumeFromStep: issue.step, prNumber: issue.prNumber, branch: issue.branch }))
    });
  }

  let lastScout = null;
  let scoutNow = true;
  const runScout = async () => {
    scoutNow = false;
    lastScout = nowMs();
    try {
      const found = await agents.scout({ config, store, logger });
      log.info("scout finished", { runId, queued: found?.queued?.length ?? 0, ...summary() });
    } catch (error) {
      if (error.fatal || error instanceof ShiftPaused) throw error;
      log.warn("scout failed; will look again later", { runId, error: error.message });
    }
  };

  let errors = 0;
  /** After repeated failures, rejects whatever the shift was working on so it cannot loop forever. */
  const handleError = async (error, stage) => {
    if (error.fatal || error instanceof ShiftPaused) throw error;
    errors += 1;
    log.error(`${stage} failed`, { runId, error: error.message, consecutive: errors });
    if (errors >= MAX_CONSECUTIVE_ERRORS) {
      const stuck = unfinishedIssues(store)[0] ?? store.list({ status: "queued" })[0];
      if (stuck) {
        store.update(stuck.key, { status: "rejected", step: null, reason: `${stage} failed ${errors} times: ${error.message}` });
        log.warn("rejected after repeated failures", { runId, key: stuck.key });
      }
      errors = 0;
    }
    await wait(RETRY_WAIT_MS, "recovering from an error");
  };

  const finished = () => mergedTonight() >= config.maxFixesPerNight || nowMs() >= deadline;

  try {
    while (!finished()) {
      if (signal?.aborted) throw new ShiftPaused();
      if (scoutNow || nowMs() - lastScout >= SCOUT_EVERY_MS) await runScout();

      let proceed = hasGateWork(store);
      if (!proceed) {
        let result;
        try {
          result = await agents.fix({ config, store, logger });
          errors = 0;
        } catch (error) {
          await handleError(error, "fixer");
          continue;
        }
        if (result.outcome === "idle") {
          log.info("queue is empty; sleeping 20 minutes, then Scout looks again", { runId, ...summary() });
          await wait(EMPTY_QUEUE_WAIT_MS, "queue empty");
          scoutNow = true;
          continue;
        }
        if (result.outcome === "rate_limited") {
          const waitMs = result.waitMs ?? RATE_LIMIT_WAIT_MS;
          log.warn("Fixer hit a rate limit; sleeping 30 minutes", { runId, key: result.key, waitMinutes: waitMs / MINUTE_MS });
          await wait(waitMs, "rate limited");
          continue;
        }
        if (result.outcome === "retry_later") {
          log.warn("Fixer lost its provider connection; sleeping 5 minutes", { runId, key: result.key });
          await wait(RETRY_WAIT_MS, "provider connection lost");
          continue;
        }
        proceed = result.outcome === "ready";
      }
      if (!proceed) continue;

      try {
        const result = await agents.guard({ config, store, logger, sleep: gateSleep });
        errors = 0;
        log.info("gatekeeper finished", { runId, key: result.key, outcome: result.outcome, prNumber: result.prNumber, ...summary() });
      } catch (error) {
        await handleError(error, "gatekeeper");
      }
    }
  } catch (error) {
    if (!(error instanceof ShiftPaused)) throw error;
    saveShift({ pausedAt: now().toISOString() });
    log.warn("SHIFT PAUSED", { runId, ...summary(), counts: counts() });
    return { status: "paused", runId, counts: counts(), merged: mergedTonight() };
  }

  try {
    await agents.report({ config, store, logger });
  } catch (error) {
    log.warn("reporter failed", { runId, error: error.message });
  }
  saveShift({ endedAt: now().toISOString() });
  log.info("SHIFT END", { runId, ...summary(), counts: counts(), reason: mergedTonight() >= config.maxFixesPerNight ? "max fixes merged" : "run hours elapsed" });
  return { status: "ended", runId, counts: counts(), merged: mergedTonight() };
}

/** Builds the real config, store and logger, wires SIGINT/SIGTERM to a clean pause and runs the shift. */
export async function main() {
  const config = loadConfig();
  const logger = createLogger({ agent: "night-shift", secrets: [config.sonar.token] });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await nightShift({ config, store: new StateStore(), logger, signal: controller.signal });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => {
      process.exitCode = 0;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}
