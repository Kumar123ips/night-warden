/**
 * Reporter: at the end of the night, turns the progress store and the run log into a morning
 * report of what was fixed, merged, rejected and skipped.
 *
 * Stub for now; implemented in step 06.
 */
export const REPORTER = Object.freeze({ name: "reporter", role: "Write the morning report of the night's work." });

/** Will take `{ config, store, logger }` and resolve to the report text. */
export async function report() {
  throw new Error(`${REPORTER.name} is not implemented yet`);
}
