export const BULK_SITE_IMPORT_SLOW_CLEANUP_INTERVAL_MS = 60_000;

// Run once at startup, then even when no imports arrive. Multiple API instances
// may safely delete expired rows; do not let a slow run accumulate timer jobs.
export function startBulkSiteImportSlowWindowCleanup(options: {
  cleanup: () => Promise<void>;
  onError: (error: unknown) => void;
  intervalMs?: number;
}): () => void {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await options.cleanup();
    } catch (error) {
      options.onError(error);
    } finally {
      running = false;
    }
  }
  void tick();
  const timer = setInterval(
    () => void tick(),
    options.intervalMs ?? BULK_SITE_IMPORT_SLOW_CLEANUP_INTERVAL_MS,
  );
  timer.unref();
  return () => clearInterval(timer);
}
export const BULK_SITE_IMPORT_SLOW_SIGNAL_REDELIVERY_INTERVAL_MS = 15_000;

// Signals queued in the outbox but not yet logged (for example after a crash
// between COMMIT and the log write) are resent at startup and then
// periodically. Concurrent instances are safe: the dispatcher skips signals
// locked by another instance.
export function startBulkSiteImportSlowSignalRedelivery(options: {
  dispatch: () => Promise<unknown>;
  onError: (error: unknown) => void;
  intervalMs?: number;
}): () => void {
  return startBulkSiteImportSlowWindowCleanup({
    cleanup: async () => {
      await options.dispatch();
    },
    onError: options.onError,
    intervalMs:
      options.intervalMs ?? BULK_SITE_IMPORT_SLOW_SIGNAL_REDELIVERY_INTERVAL_MS,
  });
}
