import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { FIXER, fix } from "../src/agents/fixer.js";
import { GATEKEEPER, guard } from "../src/agents/gatekeeper.js";
import { REPORTER, report } from "../src/agents/reporter.js";
import { SCOUT, scout } from "../src/agents/scout.js";
import { nightShift } from "../src/index.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));
const CONFIG = { targetGithubRepo: "team-graveyard/express", targetBaseBranch: "master", omegaBackend: "claude-code", maxFixesPerNight: 20, runHours: 7 };

describe("agent stubs", () => {
  const agents = [
    [SCOUT, scout],
    [FIXER, fix],
    [GATEKEEPER, guard],
    [REPORTER, report]
  ];
  for (const [agent, run] of agents) {
    it(`${agent.name} describes its role and is not implemented yet`, async () => {
      assert.ok(agent.role.length > 0);
      await assert.rejects(run(), new RegExp(`${agent.name} is not implemented yet`));
    });
  }
});

describe("nightShift", () => {
  it("re-queues interrupted issues, logs the night and returns the counts", () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "progress.json"), now: steppingClock() });
    store.addIssue({ key: "AX-1", rule: "r" });
    store.update("AX-1", { status: "fixing" });
    const logger = createLogger({ dir, agent: "night-shift", now: steppingClock() });
    const counts = nightShift({ config: CONFIG, store, logger });
    assert.equal(counts.queued, 1);
    assert.equal(counts.fixing, 0);
    const log = readFileSync(join(dir, "night-2026-12-20.log"), "utf8");
    assert.match(log, /INFO {2}\[night-shift\] night shift starting/);
    assert.match(log, /WARN {2}\[night-shift\] re-queued .*"AX-1"/);
  });

  it("logs no re-queue warning when nothing was in flight", () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "progress.json") });
    const logger = createLogger({ dir, now: steppingClock() });
    nightShift({ config: CONFIG, store, logger });
    assert.doesNotMatch(readFileSync(join(dir, "night-2026-12-20.log"), "utf8"), /WARN/);
  });
});

describe("entry point", () => {
  it("exits 1 with the config problems and without the token when the config is invalid", () => {
    const cwd = tempDir();
    const run = spawnSync(process.execPath, [ENTRY], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, SONAR_TOKEN: "do-not-print-me", RUN_HOURS: "x" } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /TARGET_REPO_DIR is required/);
    assert.equal(run.stderr.includes("do-not-print-me"), false);
  });

  it("runs the stub night shift with a valid config", () => {
    const cwd = tempDir();
    const env = {
      PATH: process.env.PATH,
      TARGET_REPO_DIR: cwd,
      TARGET_GITHUB_REPO: "team-graveyard/express",
      TARGET_BASE_BRANCH: "master",
      SONAR_TOKEN: "do-not-log-me",
      SONAR_PROJECT_KEY: "k",
      SONAR_ORG: "o"
    };
    const run = spawnSync(process.execPath, [ENTRY], { cwd, encoding: "utf8", env });
    assert.equal(run.status, 0, run.stderr);
    const day = new Date().toISOString().slice(0, 10);
    const log = readFileSync(join(cwd, "runs", `night-${day}.jsonl`), "utf8");
    assert.match(log, /night shift starting/);
    assert.equal(log.includes("do-not-log-me"), false);
  });
});
