/**
 * The night shift entry point: `npm start` (or `node src/index.js`).
 *
 * Stub for now: it loads and validates the configuration, opens the progress store, re-queues any
 * issue a crashed run left mid-fix, and logs where the night stands. The scout -> fixer ->
 * gatekeeper -> reporter loop is wired in step 05.
 */
import { pathToFileURL } from "node:url";
import { loadConfig } from "./lib/config.js";
import { createLogger } from "./lib/log.js";
import { StateStore } from "./lib/state.js";

/** Runs the (stub) night shift and returns the issue counts per status. */
export function nightShift({ config, store, logger }) {
  logger.info("night shift starting", {
    targetGithubRepo: config.targetGithubRepo,
    targetBaseBranch: config.targetBaseBranch,
    omegaBackend: config.omegaBackend,
    maxFixesPerNight: config.maxFixesPerNight,
    runHours: config.runHours
  });
  const requeued = store.requeueInFlight();
  if (requeued.length > 0) logger.warn("re-queued issues left in flight by an earlier run", { requeued });
  const counts = store.counts();
  logger.info("agents are not wired yet; nothing to do tonight", { counts });
  return counts;
}

/** Builds the real config, store and logger and runs the night shift. */
export function main() {
  const config = loadConfig();
  const logger = createLogger({ agent: "night-shift", secrets: [config.sonar.token] });
  return nightShift({ config, store: new StateStore(), logger });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
