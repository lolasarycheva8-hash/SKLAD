import {
  check,
  doublePrecision,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// Durable queue for repeated-slow-import signals. A row is inserted in the
// same statement that commits the third occurrence of a window and is deleted
// only after the signal has been written to the log. The id is sent with the
// signal so that a redelivery after a crash can be deduplicated downstream.
// Only aggregate metrics are persisted; never retain imported rows or identities.
export const bulkSiteImportSlowSignalOutboxTable = pgTable(
  "bulk_site_import_slow_signal_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    phase: text("phase").notNull(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
    occurrenceCount: integer("occurrence_count").notNull(),
    windowMs: integer("window_ms").notNull(),
    maximumRowCount: integer("maximum_row_count").notNull(),
    maximumDurationMs: doublePrecision("maximum_duration_ms").notNull(),
    maximumThresholdMs: doublePrecision("maximum_threshold_ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("bulk_site_import_slow_signal_outbox_window_unique").on(
      table.phase,
      table.windowStartedAt,
    ),
    check(
      "bulk_site_import_slow_signal_outbox_phase_check",
      sql`${table.phase} IN ('validation', 'write')`,
    ),
  ],
);
