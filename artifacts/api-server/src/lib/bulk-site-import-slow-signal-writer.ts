import { writeSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import type { BulkSiteImportRepeatedSlowSignalFields } from "./bulk-site-import-log";

// Pino level number for "error", so the line matches regular log records.
const ERROR_LEVEL = 50;
const BACKPRESSURE_RETRY_MS = 10;
const DEFAULT_MAXIMUM_WAIT_MS = 5_000;

export type BulkSiteImportSlowSignalWriter = (
  fields: BulkSiteImportRepeatedSlowSignalFields,
  message: string,
) => Promise<void>;

type WriteSync = (fd: number, buffer: Uint8Array) => number;

// The regular Pino logger buffers output asynchronously (and through a worker
// transport in development), so returning from logger.error() does not mean
// the line left the process. The outbox may delete a signal only after this
// writer resolves: every byte has been accepted by the operating system via a
// synchronous write. Any write error rejects, keeping the signal queued.
export function createBulkSiteImportSlowSignalWriter(
  options: {
    fd?: number;
    write?: WriteSync;
    maximumWaitMs?: number;
    now?: () => number;
  } = {},
): BulkSiteImportSlowSignalWriter {
  const fd = options.fd ?? 1;
  const write = options.write ?? writeSync;
  const maximumWaitMs = options.maximumWaitMs ?? DEFAULT_MAXIMUM_WAIT_MS;
  const now = options.now ?? Date.now;
  return async (fields, message) => {
    const line = `${JSON.stringify({
      level: ERROR_LEVEL,
      time: now(),
      pid: process.pid,
      hostname: hostname(),
      ...fields,
      msg: message,
    })}\n`;
    let pending: Uint8Array = Buffer.from(line, "utf8");
    const deadline = now() + maximumWaitMs;
    while (pending.length > 0) {
      try {
        const written = write(fd, pending);
        pending = pending.subarray(written);
      } catch (error) {
        // A non-blocking pipe that is full: wait for the reader, bounded so a
        // stuck destination does not hold the outbox row lock indefinitely.
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || now() >= deadline) {
          throw error;
        }
        await delay(BACKPRESSURE_RETRY_MS);
      }
    }
  };
}

export const writeBulkSiteImportSlowSignal =
  createBulkSiteImportSlowSignalWriter();
