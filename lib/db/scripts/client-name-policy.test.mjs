import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { clientsTable, normalizeClientNameWhitespace } from "../src/schema/clients.ts";
import { clientNamePolicyError } from "../src/client-name-policy.ts";
import { resolveImportClient } from "../../../artifacts/warehouse/src/lib/client-import.ts";

// Independent expectations: changing the implementation list must not silently
// change the tested policy. Exercise every code point, not just range edges.
export const forbiddenRanges = [
  [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x180e, 0x180e],
  [0x200e, 0x200f], [0x202a, 0x202e], [0x2061, 0x2064],
  [0x2066, 0x206f], [0xfe00, 0xfe0f], [0xe0100, 0xe01ef],
];
const allowed = [
  "Клиент Ёж", "Cafe\u0301", "العربية", "עברית", "कंपनी",
  "क्", "公司", "😀", "x×y", "A\u180bB", "A\u180cB",
  "A\u180dB", "A\u180fB", "A\u0350B", "A\u202fB",
];

test("bounded name policy preserves meaningful Unicode and existing canonicalization", () => {
  for (const name of allowed) {
    assert.equal(clientNamePolicyError(name), null);
    assert.equal(normalizeClientNameWhitespace(name), name.replace("\u202f", " "));
    assert.equal(resolveImportClient([{ id: "1", name }], name).id, "1");
  }
  assert.equal(normalizeClientNameWhitespace("A\u200b\u200c\u200d\u2060B"), "AB");
});

test("SQL CHECK and Excel reject every selected code point without erasing it", async () => {
  assert.notEqual(process.env.NODE_ENV, "production");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    // Use the actual Drizzle CHECK definition, with the same table name in the
    // session-private temp schema. No public data or constraints are changed.
    const check = getTableConfig(clientsTable).checks.find(
      (entry) => entry.name === "clients_name_no_hidden_controls",
    );
    assert.ok(check);
    const expression = new PgDialect().sqlToQuery(check.value);
    assert.deepEqual(expression.params, []);
    await client.query(`CREATE TEMP TABLE clients (name text NOT NULL,
      CONSTRAINT clients_name_no_hidden_controls CHECK (${expression.sql})) ON COMMIT DROP`);
    for (const [start, end] of forbiddenRanges) {
      for (let code = start; code <= end; code++) {
        const name = `A${String.fromCodePoint(code)}B`;
        const label = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
        assert.ok(clientNamePolicyError(name)?.includes(label), label);
        assert.equal(normalizeClientNameWhitespace(name), name, label);
        assert.throws(() => resolveImportClient([{ id: "1", name: "AB" }], name),
          (error) => error.message === clientNamePolicyError(name), label);
        for (const query of [
          ["INSERT INTO clients(name) VALUES ($1)", [name]],
          ["UPDATE clients SET name=$1", [name]],
        ]) {
          await client.query("SAVEPOINT invalid_name");
          // Ensure UPDATE actually checks a row.
          if (query[0].startsWith("UPDATE")) await client.query("INSERT INTO clients VALUES ('valid')");
          await assert.rejects(client.query(...query),
            (error) => error.code === "23514" && error.constraint === check.name, label);
          await client.query("ROLLBACK TO SAVEPOINT invalid_name");
          await client.query("RELEASE SAVEPOINT invalid_name");
        }
      }
    }
    for (const name of allowed) await client.query("INSERT INTO clients VALUES ($1)", [name]);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});
