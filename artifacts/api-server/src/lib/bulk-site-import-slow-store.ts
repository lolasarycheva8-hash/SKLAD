import {
  bulkSiteImportSlowSignalOutboxTable,
  bulkSiteImportSlowWindowsTable,
  db,
} from "@workspace/db";
import { sql } from "drizzle-orm";
import {
  BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
  BULK_SITE_IMPORT_SLOW_SIGNAL_OCCURRENCE_COUNT,
  type BulkSiteImportRepeatedSlowSignalFields,
  type BulkSiteImportSlowWarningFields,
} from "./bulk-site-import-log";
import {
  type BulkSiteImportSlowSignalWriter,
  writeBulkSiteImportSlowSignal,
} from "./bulk-site-import-slow-signal-writer";

type Database = Pick<typeof db, "execute">;
type TransactionalDatabase = {
  transaction<T>(callback: (transaction: Database) => Promise<T>): Promise<T>;
};

export const BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE =
  "Bulk site import phase repeatedly exceeded slow threshold";


export function createBulkSiteImportSlowWarningAggregator(database: Database = db) {
  return async (
    warning: BulkSiteImportSlowWarningFields,
  ): Promise<BulkSiteImportRepeatedSlowSignalFields | null> => {
    // A single statement upserts the shared phase row (locking it, including on
    // first insertion) and, for the writer that reaches the threshold, queues
    // the signal in the outbox. Both commit together, so a crash right after
    // COMMIT cannot persist the third occurrence without its pending signal.
    // All expiry comparisons use the same database time, not an API instance clock.
    const result = await database.execute<{
      occurrenceCount: number;
      maximumRowCount: number;
      maximumDurationMs: number;
      maximumThresholdMs: number;
      signalId: string | null;
    }>(sql`
      WITH updated_window AS (
        INSERT INTO ${bulkSiteImportSlowWindowsTable} AS current_window
          (phase, started_at, expires_at, occurrence_count,
           maximum_row_count, maximum_duration_ms, maximum_threshold_ms)
        VALUES (
          ${warning.phase}, statement_timestamp(),
          statement_timestamp() + ${BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS} * interval '1 millisecond',
          1, ${warning.rowCount}, ${warning.durationMs}, ${warning.thresholdMs}
        )
        ON CONFLICT (phase) DO UPDATE SET
          started_at = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN EXCLUDED.started_at ELSE current_window.started_at END,
          expires_at = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN EXCLUDED.expires_at ELSE current_window.expires_at END,
          occurrence_count = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN 1 ELSE current_window.occurrence_count + 1 END,
          maximum_row_count = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN EXCLUDED.maximum_row_count
            ELSE GREATEST(current_window.maximum_row_count, EXCLUDED.maximum_row_count) END,
          maximum_duration_ms = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN EXCLUDED.maximum_duration_ms
            ELSE GREATEST(current_window.maximum_duration_ms, EXCLUDED.maximum_duration_ms) END,
          maximum_threshold_ms = CASE WHEN current_window.expires_at <= EXCLUDED.started_at
            THEN EXCLUDED.maximum_threshold_ms
            ELSE GREATEST(current_window.maximum_threshold_ms, EXCLUDED.maximum_threshold_ms) END
        RETURNING phase, started_at, occurrence_count, maximum_row_count,
          maximum_duration_ms, maximum_threshold_ms
      ),
      queued_signal AS (
        INSERT INTO ${bulkSiteImportSlowSignalOutboxTable}
          (phase, window_started_at, occurrence_count, window_ms,
           maximum_row_count, maximum_duration_ms, maximum_threshold_ms)
        SELECT phase, started_at, occurrence_count,
          ${BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS},
          maximum_row_count, maximum_duration_ms, maximum_threshold_ms
        FROM updated_window
        WHERE occurrence_count = ${BULK_SITE_IMPORT_SLOW_SIGNAL_OCCURRENCE_COUNT}
        -- At most one signal per window, even if a counter were ever replayed.
        ON CONFLICT (phase, window_started_at) DO NOTHING
        RETURNING id
      )
      SELECT updated_window.occurrence_count AS "occurrenceCount",
        updated_window.maximum_row_count AS "maximumRowCount",
        updated_window.maximum_duration_ms AS "maximumDurationMs",
        updated_window.maximum_threshold_ms AS "maximumThresholdMs",
        queued_signal.id AS "signalId"
      FROM updated_window LEFT JOIN queued_signal ON true
    `);
    const window = result.rows[0];
    // Only the writer that increments to the threshold queues the signal.
    // Persisting subsequent counts also prevents another signal after restart.
    // The returned value describes the queued signal; it is logged only by the
    // outbox dispatcher, never directly, so it cannot be emitted twice.
    if (window.signalId === null) {
      return null;
    }
    return {
      signalId: window.signalId,
      phase: warning.phase,
      occurrenceCount: window.occurrenceCount,
      windowMs: BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
      maximumRowCount: window.maximumRowCount,
      maximumDurationMs: window.maximumDurationMs,
      maximumThresholdMs: window.maximumThresholdMs,
    };
  };
}

export function createBulkSiteImportSlowSignalDispatcher(
  database: TransactionalDatabase = db,
) {
  // At-least-once delivery: each signal is locked, written and deleted in one
  // transaction, and the DELETE runs only after the writer confirms the output
  // was accepted. A write error rolls back and keeps the signal queued. SKIP
  // LOCKED lets several API instances drain the queue without writing the same
  // pending signal concurrently. A crash after the write but before COMMIT
  // redelivers the signal with the same signalId for downstream deduplication.
  return async (
    write: BulkSiteImportSlowSignalWriter = writeBulkSiteImportSlowSignal,
    maximumSignals = 100,
  ): Promise<number> => {
    let delivered = 0;
    while (delivered < maximumSignals) {
      const sent = await database.transaction(async (transaction) => {
        const result = await transaction.execute<{
          signalId: string;
          phase: BulkSiteImportRepeatedSlowSignalFields["phase"];
          occurrenceCount: number;
          windowMs: number;
          maximumRowCount: number;
          maximumDurationMs: number;
          maximumThresholdMs: number;
        }>(sql`
          SELECT id AS "signalId", phase,
            occurrence_count AS "occurrenceCount",
            window_ms AS "windowMs",
            maximum_row_count AS "maximumRowCount",
            maximum_duration_ms AS "maximumDurationMs",
            maximum_threshold_ms AS "maximumThresholdMs"
          FROM ${bulkSiteImportSlowSignalOutboxTable}
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `);
        const pending = result.rows[0];
        if (!pending) return false;
        await write(
          {
            signalId: pending.signalId,
            phase: pending.phase,
            occurrenceCount: pending.occurrenceCount,
            windowMs: pending.windowMs,
            maximumRowCount: pending.maximumRowCount,
            maximumDurationMs: pending.maximumDurationMs,
            maximumThresholdMs: pending.maximumThresholdMs,
          },
          BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE,
        );
        await transaction.execute(sql`
          DELETE FROM ${bulkSiteImportSlowSignalOutboxTable}
          WHERE id = ${pending.signalId}
        `);
        return true;
      });
      if (!sent) break;
      delivered += 1;
    }
    return delivered;
  };
}

export async function cleanupExpiredBulkSiteImportSlowWindows(
  database: Database = db,
): Promise<void> {
  // PostgreSQL rechecks this predicate after a concurrent upsert releases its lock.
  await database.execute(sql`
    DELETE FROM ${bulkSiteImportSlowWindowsTable}
    WHERE expires_at <= statement_timestamp()
  `);
}

export const recordBulkSiteImportSlowWarning =
  createBulkSiteImportSlowWarningAggregator();

export const dispatchBulkSiteImportSlowSignals =
  createBulkSiteImportSlowSignalDispatcher();

export type BulkSiteImportSlowWarningLogger = {
  error(fields: { phase: BulkSiteImportRepeatedSlowSignalFields["phase"] }, message: string): void;
};

// Request-path handling of one slow warning. Recording commits the counter and,
// at the threshold, the queued signal; only then is delivery attempted. If the
// process stops between the two, the signal stays queued for redelivery.
export async function recordBulkSiteImportSlowWarningAndDeliverSignal(
  warning: BulkSiteImportSlowWarningFields,
  log: BulkSiteImportSlowWarningLogger,
  dependencies: {
    record: (
      warning: BulkSiteImportSlowWarningFields,
    ) => Promise<BulkSiteImportRepeatedSlowSignalFields | null>;
    dispatch: () => Promise<unknown>;
  } = {
    record: recordBulkSiteImportSlowWarning,
    dispatch: () => dispatchBulkSiteImportSlowSignals(),
  },
): Promise<void> {
  let signal: BulkSiteImportRepeatedSlowSignalFields | null;
  try {
    signal = await dependencies.record(warning);
  } catch {
    // Diagnostic persistence must not replace an import's result/error.
    // Do not log SQL errors: their bindings may contain sensitive values.
    log.error(
      { phase: warning.phase },
      "Failed to persist bulk site import slow warning",
    );
    return;
  }
  if (!signal) return;
  try {
    await dependencies.dispatch();
  } catch {
    log.error(
      { phase: warning.phase },
      "Failed to deliver bulk site import slow signal; it remains queued",
    );
  }
}
