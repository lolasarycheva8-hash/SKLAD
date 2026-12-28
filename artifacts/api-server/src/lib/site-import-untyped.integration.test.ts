import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import express from "express";
import { clientsTable, db, deliveryTypesTable, pool, sitesTable, tradeNamesTable } from "@workspace/db";
import sitesRouter from "../routes/sites";

test("импорт: отклоняются только строки без типа поставки, остальные загружаются", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  const tag = randomUUID();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.appUser = { id: randomUUID(), role: "admin", editableSections: [] } as unknown as NonNullable<typeof req.appUser>;
    req.log = { info() {}, warn() {}, error() {} } as unknown as typeof req.log;
    next();
  });
  app.use(sitesRouter);
  const server = app.listen(0);
  const [client] = await db.insert(clientsTable).values({ name: `Импорт ${tag}` }).returning();
  const [type] = await db.insert(deliveryTypesTable).values({ name: `Тип ${tag}` }).returning();
  const [trade] = await db.insert(tradeNamesTable).values({ name: `Название ${tag}` }).returning();
  const row = (name: string, deliveryType: string) => ({
    name: `${name} ${tag}`, address: "Адрес", branch: "Куст", customer: trade.name, clientId: client.id,
    manager: "М", director: "Д", project: "П", deliveryType,
  });
  const post = (items: unknown[]) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/sites/bulk`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items }),
  });
  const names = async () => (await db.select().from(sitesTable).where(eq(sitesTable.clientId, client.id))).map((s) => s.name);
  try {
    const mixed = await post([row("Без типа", ""), row("С типом", type.name)]);
    assert.equal(mixed.status, 201);
    assert.deepEqual(((await mixed.json()) as Array<{ name: string }>).map((s) => s.name), [`С типом ${tag}`]);
    assert.deepEqual(await names(), [`С типом ${tag}`]);
    const none = await post([row("Без типа", "")]);
    assert.equal(none.status, 400);
    assert.match(((await none.json()) as { error: string }).error, new RegExp(`Без типа ${tag}.*Тип поставки`));
  } finally {
    server.close();
    await db.delete(sitesTable).where(eq(sitesTable.clientId, client.id));
    await db.delete(clientsTable).where(eq(clientsTable.id, client.id));
    await db.delete(deliveryTypesTable).where(eq(deliveryTypesTable.id, type.id));
    await db.delete(tradeNamesTable).where(eq(tradeNamesTable.id, trade.id));
    await pool.end();
  }
});
