---
name: Slow-import signal outbox
description: Delivery guarantee for the repeated-slow-import log signal and how to keep it.
---

The repeated-slow-import signal is queued in an outbox in the same SQL statement that commits the threshold occurrence, and is removed only after an acknowledged write of the signal line. Delivery is at-least-once with a stable `signalId`, not exactly-once.

**Why:** a crash between COMMIT and the log write previously lost the signal while the counter stayed saved. The regular Pino logger buffers asynchronously (worker transport in development), so returning from `logger.error()` does not mean the output left the process; acknowledging the outbox row on that basis can still lose the signal.

**How to apply:** never log the aggregator's return value directly (double-send) and never delete an outbox row after a fire-and-forget logger call — use the synchronous, error-reporting signal writer. Keep one signal per transaction with SKIP LOCKED so a failure mid-batch cannot resend already-delivered signals.
