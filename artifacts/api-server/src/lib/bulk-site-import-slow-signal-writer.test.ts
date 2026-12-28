import assert from "node:assert/strict";
import { test } from "node:test";

import { createBulkSiteImportSlowSignalWriter } from "./bulk-site-import-slow-signal-writer.ts";

const fields = {
  signalId: "4b0f3d4e-2f43-4d1c-9a51-1c7f3b2e9d10",
  phase: "write" as const,
  occurrenceCount: 3,
  windowMs: 900_000,
  maximumRowCount: 30,
  maximumDurationMs: 6_000,
  maximumThresholdMs: 2_600,
};
const message = "Bulk site import phase repeatedly exceeded slow threshold";

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

test("resolves only after partial and backpressured writes accept the whole line", async () => {
  const accepted: Buffer[] = [];
  let calls = 0;
  const write = createBulkSiteImportSlowSignalWriter({
    fd: 7,
    write: (fd, buffer) => {
      assert.equal(fd, 7);
      calls += 1;
      if (calls === 2) throw errno("EAGAIN");
      const chunk = Buffer.from(buffer.subarray(0, 16));
      accepted.push(chunk);
      return chunk.length;
    },
  });

  await write(fields, message);

  const line = Buffer.concat(accepted).toString("utf8");
  assert.ok(line.endsWith("\n"));
  const record = JSON.parse(line);
  assert.equal(record.level, 50);
  assert.equal(record.msg, message);
  assert.equal(record.signalId, fields.signalId);
  assert.equal(record.maximumRowCount, 30);
  assert.ok(calls > 3);
});

test("rejects on output errors so the signal stays queued", async () => {
  const write = createBulkSiteImportSlowSignalWriter({
    write: () => {
      throw errno("EPIPE");
    },
  });
  await assert.rejects(write(fields, message), { code: "EPIPE" });
});

test("rejects when backpressure outlasts the maximum wait", async () => {
  let clock = 0;
  const write = createBulkSiteImportSlowSignalWriter({
    write: () => {
      clock += 100;
      throw errno("EAGAIN");
    },
    maximumWaitMs: 250,
    now: () => clock,
  });
  await assert.rejects(write(fields, message), { code: "EAGAIN" });
});
