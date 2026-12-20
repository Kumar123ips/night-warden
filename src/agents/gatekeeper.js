/**
 * Gatekeeper: waits for the SonarQube quality gate and CI on a fixer's pull request, then merges it
 * when everything is green or rejects it with a reason.
 *
 * Stub for now; implemented in step 04.
 */
export const GATEKEEPER = Object.freeze({ name: "gatekeeper", role: "Merge a fix only when the quality gate and the tests pass." });

/** Will take `{ config, store, logger, issue }` and resolve to the issue after the gate decision. */
export async function guard() {
  throw new Error(`${GATEKEEPER.name} is not implemented yet`);
}
