import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import {
  bulkSiteImportSlowSignalOutboxTable,
  bulkSiteImportSlowWindowsTable,
} from "@workspace/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig } from "drizzle-orm/pg-core";
import pg from "pg";

import {
  BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_FIELD_NAMES,
  BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
  type BulkSiteImportPhase,
  type BulkSiteImportSlowWarningFields,
} from "./bulk-site-import-log.ts";
import {
  BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE,
  cleanupExpiredBulkSiteImportSlowWindows,
  createBulkSiteImportSlowSignalDispatcher,
  createBulkSiteImportSlowWarningAggregator,
  recordBulkSiteImportSlowWarningAndDeliverSignal,
} from "./bulk-site-import-slow-store.ts";
import { createBulkSiteImportSlowSignalWriter } from "./bulk-site-import-slow-signal-writer.ts";

const { Pool } = pg;
// When set, this bundle runs as the child process that crashes right after the
// third occurrence commits, instead of registering tests.
const CRASH_CHILD_SCHEMA_ENV = "BULK_SLOW_CRASH_CHILD_SCHEMA";
const CRASH_CHILD_MODE_ENV = "BULK_SLOW_CRASH_CHILD_MODE";
type CrashChildMode = "after-commit" | "unacknowledged-output";
const crashChildSchema = process.env[CRASH_CHILD_SCHEMA_ENV];
const schemaName =
  crashChildSchema ?? `bulk_slow_test_${randomUUID().replaceAll("-", "")}`;
const tableConfig = getTableConfig(bulkSiteImportSlowWindowsTable);
const outboxConfig = getTableConfig(bulkSiteImportSlowSignalOutboxTable);
const quotedSchema = `"${schemaName}"`;
const quotedTable = `"${tableConfig.name}"`;
const quotedOutbox = `"${outboxConfig.name}"`;

let administrationPool: pg.Pool;
let testPool: pg.Pool;

function isolatedPool(max = 10): pg.Pool {
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    max,
    options: `-c search_path=${schemaName},public`,
  });
}

function database(pool: pg.Pool) {
  return drizzle(pool);
}

function warning(
  phase: BulkSiteImportPhase,
  rowCount: number,
  durationMs: number,
  thresholdMs: number,
): BulkSiteImportSlowWarningFields {
  return {
    phase,
    rowCount,
    durationMs,
    thresholdMs,
    minimumRowsPerSecond: phase === "validation" ? 200 : 50,
  };
}

async function rows(pool = testPool): Promise<Array<Record<string, unknown>>> {
  const result = await pool.query(
    `SELECT * FROM ${quotedTable} ORDER BY phase`,
  );
  return result.rows;
}

type LoggedSignal = { fields: Record<string, unknown>; message: string };

// Serves both as the request logger and as the acknowledged signal writer.
function captureLogger(onLog?: (entry: LoggedSignal) => void) {
  const entries: LoggedSignal[] = [];
  function record(fields: object, message: string) {
    const entry = { fields: { ...fields }, message };
    onLog?.(entry);
    entries.push(entry);
  }
  return {
    entries,
    error: record,
    write: async (fields: object, message: string) => record(fields, message),
  };
}

async function outboxRows(pool = testPool) {
  const result = await pool.query(
    `SELECT * FROM ${quotedOutbox} ORDER BY created_at, id`,
  );
  return result.rows;
}

async function insertPendingSignals(count: number): Promise<string[]> {
  const result = await testPool.query<{ id: string }>(
    `INSERT INTO ${quotedOutbox}
      (phase, window_started_at, occurrence_count, window_ms,
       maximum_row_count, maximum_duration_ms, maximum_threshold_ms)
     SELECT CASE WHEN n % 2 = 0 THEN 'write' ELSE 'validation' END,
       clock_timestamp() - n * interval '1 hour', 3, 900000, n, n * 10, n * 5
     FROM generate_series(1, $1::int) AS n
     RETURNING id`,
    [count],
  );
  return result.rows.map((row) => row.id);
}

async function runCrashChild(mode: CrashChildMode): Promise<void> {
  const pool = isolatedPool(1);
  if (mode === "after-commit") {
    // Mirrors one API instance handling the third slow import: the counter and
    // queued signal commit, then the process is killed before any output.
    await recordBulkSiteImportSlowWarningAndDeliverSignal(
      warning("write", 30, 6_000, 2_600),
      { error() {} },
      {
        record: createBulkSiteImportSlowWarningAggregator(database(pool)),
        dispatch: async () => {
          process.kill(process.pid, "SIGKILL");
          await new Promise(() => {});
        },
      },
    );
  } else {
    // The real writer under backpressure: the destination never accepts the
    // line (EAGAIN), so output is unacknowledged while the parent kills us.
    const write = createBulkSiteImportSlowSignalWriter({
      write: () => {
        throw Object.assign(new Error("destination full"), { code: "EAGAIN" });
      },
      maximumWaitMs: 60_000,
    });
    await createBulkSiteImportSlowSignalDispatcher(database(pool))(write);
  }
  throw new Error("crash child unexpectedly survived");
}

function runCrashChildProcess(
  mode: CrashChildMode,
  whileRunning?: (child: ChildProcess) => Promise<void>,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], {
      env: {
        ...process.env,
        [CRASH_CHILD_SCHEMA_ENV]: schemaName,
        [CRASH_CHILD_MODE_ENV]: mode,
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
    whileRunning?.(child).catch((error) => {
      child.kill("SIGKILL");
      reject(error);
    });
  });
}

async function waitUntilSignalIsLockedByAnotherInstance(id: string) {
  const deadline = Date.now() + 10_000;
  const client = await testPool.connect();
  try {
    for (;;) {
      await client.query("BEGIN");
      try {
        await client.query(
          `SELECT id FROM ${quotedOutbox} WHERE id = $1 FOR UPDATE NOWAIT`,
          [id],
        );
      } catch (error) {
        if ((error as { code?: string }).code === "55P03") return;
        throw error;
      } finally {
        await client.query("ROLLBACK");
      }
      if (Date.now() >= deadline) {
        throw new Error("child never claimed the queued signal");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    client.release();
  }
}

function registerTests(): void {
  before(async () => {
    assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required");
    administrationPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
    });
    await administrationPool.query(`CREATE SCHEMA ${quotedSchema}`);

    const columns = tableConfig.columns.map((column) => {
      const constraints = [
        column.notNull ? "NOT NULL" : "",
        column.primary ? "PRIMARY KEY" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `"${column.name}" ${column.getSQLType()} ${constraints}`.trim();
    });
    await administrationPool.query(
      `CREATE TABLE ${quotedSchema}.${quotedTable} (
        ${columns.join(",\n")},
        CHECK ("phase" IN ('validation', 'write'))
      )`,
    );
    const outboxColumns = [
      "id", "phase", "window_started_at", "occurrence_count", "window_ms",
      "maximum_row_count", "maximum_duration_ms", "maximum_threshold_ms",
      "created_at",
    ];
    // Guard the hand-written DDL below against drift from the Drizzle schema.
    assert.deepEqual(
      outboxConfig.columns.map((column) => column.name).sort(),
      [...outboxColumns].sort(),
    );
    await administrationPool.query(
      `CREATE TABLE ${quotedSchema}.${quotedOutbox} (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "phase" text NOT NULL CHECK ("phase" IN ('validation', 'write')),
        "window_started_at" timestamp with time zone NOT NULL,
        "occurrence_count" integer NOT NULL,
        "window_ms" integer NOT NULL,
        "maximum_row_count" integer NOT NULL,
        "maximum_duration_ms" double precision NOT NULL,
        "maximum_threshold_ms" double precision NOT NULL,
        "created_at" timestamp with time zone NOT NULL DEFAULT now(),
        UNIQUE ("phase", "window_started_at")
      )`,
    );
    testPool = isolatedPool();
  });

  beforeEach(async () => {
    await testPool.query(`TRUNCATE TABLE ${quotedTable}, ${quotedOutbox}`);
  });

  after(async () => {
    await testPool?.end();
    if (administrationPool) {
      await administrationPool.query(
        `DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`,
      );
      await administrationPool.end();
    }
  });

  test("parallel independent connections do not lose increments and emit exactly one signal", async () => {
    const aggregate = createBulkSiteImportSlowWarningAggregator(database(testPool));
    const calls = Array.from({ length: 24 }, (_, index) =>
      aggregate(warning("write", 100 + index, 5_000 + index, 4_000 + index)),
    );
    const signals = (await Promise.all(calls)).filter(
      (signal) => signal !== null,
    );

    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.occurrenceCount, 3);
    const [row] = await rows();
    assert.equal(row.occurrence_count, 24);
    // The counter and the queued signal commit in the same statement.
    const queued = await outboxRows();
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.id, signals[0]?.signalId);
  });

  test("a fresh store and pool retain two occurrences and emit the third", async () => {
    const firstPool = isolatedPool(2);
    const firstAggregate = createBulkSiteImportSlowWarningAggregator(
      database(firstPool),
    );
    assert.equal(await firstAggregate(warning("write", 10, 4_000, 2_200)), null);
    assert.equal(await firstAggregate(warning("write", 20, 5_000, 2_400)), null);
    await firstPool.end();

    const freshPool = isolatedPool(1);
    try {
      const freshAggregate = createBulkSiteImportSlowWarningAggregator(
        database(freshPool),
      );
      const signal = await freshAggregate(
        warning("write", 30, 6_000, 2_600),
      );
      assert.equal(signal?.occurrenceCount, 3);
      assert.equal(signal?.maximumRowCount, 30);
    } finally {
      await freshPool.end();
    }
  });

  test("phases have independent windows and preserve all maxima", async () => {
    const aggregate = createBulkSiteImportSlowWarningAggregator(database(testPool));

    assert.equal(
      await aggregate(warning("validation", 500, 8_000, 3_500)),
      null,
    );
    assert.equal(await aggregate(warning("write", 900, 7_000, 5_000)), null);
    assert.equal(
      await aggregate(warning("validation", 300, 12_000, 2_500)),
      null,
    );
    assert.equal(await aggregate(warning("write", 700, 15_000, 9_000)), null);

    const validationSignal = await aggregate(
      warning("validation", 400, 10_000, 4_500),
    );
    const writeSignal = await aggregate(
      warning("write", 800, 11_000, 7_000),
    );

    assert.match(validationSignal?.signalId ?? "", /^[0-9a-f-]{36}$/);
    assert.match(writeSignal?.signalId ?? "", /^[0-9a-f-]{36}$/);
    assert.deepEqual(validationSignal, {
      signalId: validationSignal?.signalId,
      phase: "validation",
      occurrenceCount: 3,
      windowMs: BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
      maximumRowCount: 500,
      maximumDurationMs: 12_000,
      maximumThresholdMs: 4_500,
    });
    assert.deepEqual(writeSignal, {
      signalId: writeSignal?.signalId,
      phase: "write",
      occurrenceCount: 3,
      windowMs: BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
      maximumRowCount: 900,
      maximumDurationMs: 15_000,
      maximumThresholdMs: 9_000,
    });
    assert.deepEqual(Object.keys(writeSignal ?? {}), [
      ...BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_FIELD_NAMES,
    ]);
    assert.equal((await rows()).length, 2);
  });

  test("an expiry exactly at the database boundary starts a new window", async () => {
    await testPool.query(
      `INSERT INTO ${quotedTable}
        (phase, started_at, expires_at, occurrence_count, maximum_row_count,
         maximum_duration_ms, maximum_threshold_ms)
       VALUES ('write', clock_timestamp() - interval '15 minutes',
               clock_timestamp(), 2, 999, 99999, 9999)`,
    );

    const aggregate = createBulkSiteImportSlowWarningAggregator(database(testPool));
    assert.equal(await aggregate(warning("write", 7, 3_001, 3_000)), null);

    const [row] = await rows();
    assert.equal(row.occurrence_count, 1);
    assert.equal(row.maximum_row_count, 7);
    assert.equal(row.maximum_duration_ms, 3_001);
    assert.equal(row.maximum_threshold_ms, 3_000);
    assert.ok((row.started_at as Date).getTime() > Date.now() - 10_000);
  });

  test("cleanup removes only expired windows from the isolated table", async () => {
    await testPool.query(
      `INSERT INTO ${quotedTable}
        (phase, started_at, expires_at, occurrence_count, maximum_row_count,
         maximum_duration_ms, maximum_threshold_ms)
       VALUES
        ('validation', clock_timestamp() - interval '16 minutes',
         clock_timestamp() - interval '1 minute', 2, 10, 20, 30),
        ('write', clock_timestamp(), clock_timestamp() + interval '15 minutes',
         2, 40, 50, 60)`,
    );

    await cleanupExpiredBulkSiteImportSlowWindows(database(testPool));

    const remaining = await rows();
    assert.deepEqual(
      remaining.map((row) => row.phase),
      ["write"],
    );
  });

  test("a crash right after the third occurrence commits does not lose the signal", async () => {
    const aggregate = createBulkSiteImportSlowWarningAggregator(database(testPool));
    assert.equal(await aggregate(warning("write", 10, 4_000, 2_200)), null);
    assert.equal(await aggregate(warning("write", 20, 5_000, 2_400)), null);

    // A separate process commits the third occurrence and is SIGKILLed at the
    // exact point where the request would start sending the signal.
    const exit = await runCrashChildProcess("after-commit");
    assert.equal(exit.signal, "SIGKILL");
    const [window] = await rows();
    assert.equal(window.occurrence_count, 3);
    const queued = await outboxRows();
    assert.equal(queued.length, 1);

    // A restarted instance with a fresh pool resends the queued signal once.
    const restartedPool = isolatedPool(1);
    try {
      const dispatch = createBulkSiteImportSlowSignalDispatcher(
        database(restartedPool),
      );
      const log = captureLogger();
      assert.equal(await dispatch(log.write), 1);
      assert.deepEqual(log.entries, [
        {
          fields: {
            signalId: queued[0]?.id,
            phase: "write",
            occurrenceCount: 3,
            windowMs: BULK_SITE_IMPORT_SLOW_AGGREGATION_WINDOW_MS,
            maximumRowCount: 30,
            maximumDurationMs: 6_000,
            maximumThresholdMs: 2_600,
          },
          message: BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE,
        },
      ]);
      assert.deepEqual(Object.keys(log.entries[0]?.fields ?? {}), [
        ...BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_FIELD_NAMES,
      ]);
      assert.equal(await dispatch(log.write), 0);
      assert.equal(log.entries.length, 1);
      assert.equal((await outboxRows()).length, 0);
    } finally {
      await restartedPool.end();
    }

    // Later occurrences in the same window do not queue another signal.
    assert.equal(await aggregate(warning("write", 40, 7_000, 2_800)), null);
    assert.equal((await outboxRows()).length, 0);
  });

  test("the request path delivers a queued signal immediately", async () => {
    const pool = database(testPool);
    const record = createBulkSiteImportSlowWarningAggregator(pool);
    const dispatch = createBulkSiteImportSlowSignalDispatcher(pool);
    const log = captureLogger();
    for (const durationMs of [4_000, 5_000, 6_000]) {
      await recordBulkSiteImportSlowWarningAndDeliverSignal(
        warning("validation", 10, durationMs, 2_000),
        log,
        { record, dispatch: () => dispatch(log.write) },
      );
    }
    assert.equal(log.entries.length, 1);
    assert.equal(log.entries[0]?.message, BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE);
    assert.equal(log.entries[0]?.fields.maximumDurationMs, 6_000);
    assert.equal((await outboxRows()).length, 0);
  });

  test("a failed send keeps the signal queued and redelivers it with the same id", async () => {
    const pool = database(testPool);
    const record = createBulkSiteImportSlowWarningAggregator(pool);
    const dispatch = createBulkSiteImportSlowSignalDispatcher(pool);
    // The writer reports an output failure, so the DELETE must roll back.
    const failingLog = captureLogger((entry) => {
      if (entry.message === BULK_SITE_IMPORT_REPEATED_SLOW_SIGNAL_MESSAGE) {
        throw new Error("simulated failure after the log write");
      }
    });
    for (const durationMs of [4_000, 5_000, 6_000]) {
      await recordBulkSiteImportSlowWarningAndDeliverSignal(
        warning("write", 10, durationMs, 2_000),
        failingLog,
        { record, dispatch: () => dispatch(failingLog.write) },
      );
    }
    assert.deepEqual(failingLog.entries.map((entry) => entry.message), [
      "Failed to deliver bulk site import slow signal; it remains queued",
    ]);
    const [queued] = await outboxRows();
    assert.ok(queued);

    const log = captureLogger();
    assert.equal(await dispatch(log.write), 1);
    assert.equal(log.entries[0]?.fields.signalId, queued.id);
    assert.equal((await outboxRows()).length, 0);
  });

  test("a crash while output is unacknowledged keeps the signal for redelivery", async () => {
    const [id] = await insertPendingSignals(1);
    const exit = await runCrashChildProcess(
      "unacknowledged-output",
      async (child) => {
        await waitUntilSignalIsLockedByAnotherInstance(id);
        // The child holds the claim and its write is still pending.
        child.kill("SIGKILL");
      },
    );
    assert.equal(exit.signal, "SIGKILL");

    const restartedPool = isolatedPool(1);
    try {
      const log = captureLogger();
      const dispatch = createBulkSiteImportSlowSignalDispatcher(
        database(restartedPool),
      );
      // The killed backend's lock may take a moment to be released.
      const deadline = Date.now() + 10_000;
      while ((await dispatch(log.write)) === 0) {
        assert.ok(Date.now() < deadline, "queued signal was never redelivered");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(log.entries.map((entry) => entry.fields.signalId), [id]);
      assert.equal((await outboxRows()).length, 0);
    } finally {
      await restartedPool.end();
    }
  });

  test("an instance skips a signal locked by another instance until it is released", async () => {
    const [lockedId, ...otherIds] = await insertPendingSignals(3);
    const otherInstance = await testPool.connect();
    const secondPool = isolatedPool(2);
    try {
      await otherInstance.query("BEGIN");
      await otherInstance.query(
        `SELECT id FROM ${quotedOutbox} WHERE id = $1 FOR UPDATE`,
        [lockedId],
      );

      const dispatch = createBulkSiteImportSlowSignalDispatcher(
        database(secondPool),
      );
      const log = captureLogger();
      assert.equal(await dispatch(log.write), 2);
      assert.deepEqual(
        log.entries.map((entry) => entry.fields.signalId).sort(),
        [...otherIds].sort(),
      );

      // The holder crashes without deleting: its lock is released, not lost.
      await otherInstance.query("ROLLBACK");
      assert.equal(await dispatch(log.write), 1);
      assert.equal(log.entries[2]?.fields.signalId, lockedId);
      assert.equal((await outboxRows()).length, 0);
    } finally {
      otherInstance.release();
      await secondPool.end();
    }
  });

  test("several instances drain the queue concurrently, each signal exactly once", async () => {
    const ids = await insertPendingSignals(40);
    const pools = [isolatedPool(1), isolatedPool(1), isolatedPool(1)];
    try {
      const logs = pools.map(() => captureLogger());
      const counts = await Promise.all(
        pools.map((pool, index) =>
          createBulkSiteImportSlowSignalDispatcher(database(pool))(logs[index].write),
        ),
      );
      assert.equal(counts.reduce((sum, count) => sum + count, 0), ids.length);
      const delivered = logs.flatMap((log) =>
        log.entries.map((entry) => entry.fields.signalId),
      );
      assert.deepEqual([...delivered].sort(), [...ids].sort());
      assert.equal((await outboxRows()).length, 0);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
}

if (crashChildSchema) {
  void runCrashChild(
    process.env[CRASH_CHILD_MODE_ENV] as CrashChildMode,
  ).catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  registerTests();
}
