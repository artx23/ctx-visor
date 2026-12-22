import type {
  LocalSessionManager,
  SessionScanOptions,
} from '../src/daemon/session-reader/local-session-manager.js';
import type { LocalSessionSummary } from '../src/shared/ipc-protocol.js';

/** Runs a whole scan at once. The daemon spreads the same steps over many event loop turns. */
export function scanToEnd(
  manager: LocalSessionManager,
  options: SessionScanOptions,
): LocalSessionSummary[] {
  const steps = manager.scanSteps(options);
  while (!steps.next().done) {
    // Keep going.
  }
  return manager.listSummaries();
}
