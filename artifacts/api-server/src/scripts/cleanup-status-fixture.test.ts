import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Execute the actual fixture without launching the smoke script's browsers or
// creating users. Its database boundary is simulated below.
const source = ts.createSourceFile(
  "role-release-smoke.ts",
  readFileSync(new URL("./role-release-smoke.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const fixture = source.statements.find(
  (node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === "withAutomaticCleanupStatusFixture",
);
assert.ok(fixture);
const javascript = ts.transpileModule(fixture.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

for (const fails of [false, true]) {
  test(`status fixture ignores a busy cleanup lock and restores status (${fails ? "failure" : "success"})`, async () => {
    const events: string[] = [];
    const original = { status: "success" };
    const failure = new Error("browser assertion failed");
    const client = {
      async query(query: string, parameters?: unknown[]) {
        if (query.includes("pg_advisory_")) {
          // The background cleanup owns its run lock throughout this test.
          assert.equal(parameters?.[0], "uploads:status", "must not wait for the busy run lock");
          assert.equal(parameters?.[1], 19);
          events.push(query.includes("pg_advisory_unlock") ? "unlock" : "lock");
        }
        return { rows: [] };
      },
      release(destroy: boolean) {
        events.push(`release:${destroy}`);
      },
    };
    const context = vm.createContext({
      pool: { connect: async () => client },
      withTimeout: (promise: Promise<unknown>) => promise,
      DELIVERY_UPLOAD_LOCK_NAMESPACE: "uploads",
      DELIVERY_UPLOAD_LOCK_SEED: 19,
      DELIVERY_UPLOAD_CLEANUP_LOCK_NAME: "busy-run",
      DELIVERY_UPLOAD_CLEANUP_STATUS_LOCK_NAME: "status",
      readAutomaticCleanupStatus: async () => {
        events.push("snapshot");
        return original;
      },
      writeAutomaticCleanupStatus: async () => { events.push("write"); },
      restoreAutomaticCleanupStatus: async (_client: unknown, snapshot: unknown) => {
        assert.equal(snapshot, original);
        events.push("restore");
      },
    });
    vm.runInContext(javascript, context);
    const run = context.withAutomaticCleanupStatusFixture(async (write: (value: unknown) => Promise<void>) => {
      await write({ status: "failed" });
      if (fails) throw failure;
    });
    if (fails) await assert.rejects(run, (error) => error === failure);
    else await run;
    assert.deepEqual(events, [
      "lock", "snapshot", "write", "restore", "unlock", `release:${fails}`,
    ]);
  });
}
