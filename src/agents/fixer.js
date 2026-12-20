/**
 * Fixer: takes one queued issue, runs a coding agent's CLI as an Omega worker (cookbook recipe 52)
 * on a fresh branch of the target repo, runs the repo's tests, and opens a pull request.
 *
 * Stub for now; implemented in step 03.
 */
export const FIXER = Object.freeze({ name: "fixer", role: "Make one small, safe fix for one issue and open a pull request." });

/** Will take `{ config, store, logger, issue }` and resolve to the issue after the attempt. */
export async function fix() {
  throw new Error(`${FIXER.name} is not implemented yet`);
}
