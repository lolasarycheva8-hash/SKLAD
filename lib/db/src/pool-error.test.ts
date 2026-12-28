import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { reportIdlePoolError } from "./pool-error.ts";

test("pool errors emit only a fixed event, never pg connection details", () => {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => { calls.push(args); };
  try {
    const pool = new EventEmitter();
    pool.on("error", reportIdlePoolError);
    const privateValue = "synthetic-private-connection-value";
    const error = Object.assign(new Error(privateValue), {
      code: privateValue,
      stack: privateValue,
      cause: new Error(privateValue),
      client: {
        connectionParameters: { password: privateValue, host: privateValue },
      },
      toJSON() { throw new Error("must not serialize pg errors"); },
    });
    assert.doesNotThrow(() => pool.emit("error", error, error.client));
    assert.deepEqual(calls, [[
      "Unexpected idle Postgres client error",
      { event: "postgres_idle_client_error" },
    ]]);
    assert.equal(JSON.stringify(calls).includes(privateValue), false);
    assert.doesNotThrow(() => pool.emit("error", error, error.client));
    assert.equal(pool.listenerCount("error"), 1);
    assert.equal(calls.length, 2);
  } finally {
    console.error = original;
  }
});

test("a failed log sink does not throw from the pool error listener", () => {
  const original = console.error;
  console.error = () => { throw new Error("synthetic log sink failure"); };
  try {
    const pool = new EventEmitter();
    pool.on("error", reportIdlePoolError);
    assert.doesNotThrow(() => pool.emit("error", new Error("connection lost")));
  } finally {
    console.error = original;
  }
});
