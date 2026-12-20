/**
 * Scout: asks SonarQube for the target repo's open issues, keeps the ones small and safe enough to
 * fix one at a time (by rule and severity), and queues them in the progress store.
 *
 * Stub for now; implemented in step 02.
 */
export const SCOUT = Object.freeze({ name: "scout", role: "Find SonarQube issues that are safe to fix and queue them." });

/** Will take `{ config, store, logger }` and resolve to `{ queued }`. */
export async function scout() {
  throw new Error(`${SCOUT.name} is not implemented yet`);
}
