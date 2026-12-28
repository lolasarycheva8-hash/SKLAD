import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import {
  db, pool, appUsersTable, clientsTable, sitesTable, deliveriesTable,
  deliveryScheduleImportsTable, ordersTable,
} from "@workspace/db";
import deliveriesRouter from "../routes/deliveries";
import { recordScheduleImport } from "./delivery-schedule-import";

test("shared monthly import: access, retry, concurrency, persistence and admin override", async (t) => {
  assert.notEqual(process.env.NODE_ENV, "production");
  const months = ["9781-01", "9781-02", "9781-03", "9781-04"];
  assert.equal((await db.select().from(deliveryScheduleImportsTable)
    .where(inArray(deliveryScheduleImportsTable.month, months))).length, 0, "fixture months must be unused");
  const users = await db.insert(appUsersTable).values(
    ["logistician", "logistician", "admin", "driver", "logistician"].map((role, i) => ({
      clerkUserId: `schedule-test-${randomUUID()}`,
      email: `${randomUUID()}@example.test`, name: `Schedule test ${i}`,
      role: role as "logistician" | "admin" | "driver",
      editableSections: i === 4 ? [] : ["deliveries"],
    })),
  ).returning();
  const [client] = await db.insert(clientsTable).values({ name: `Schedule test ${randomUUID()}` }).returning();
  t.after(async () => {
    const sites = await db.select({ id: sitesTable.id }).from(sitesTable).where(eq(sitesTable.clientId, client.id));
    if (sites.length) await db.delete(deliveriesTable).where(inArray(deliveriesTable.siteId, sites.map((s) => s.id)));
    await db.delete(ordersTable).where(eq(ordersTable.clientId, client.id));
    await db.delete(sitesTable).where(eq(sitesTable.clientId, client.id));
    await db.delete(clientsTable).where(eq(clientsTable.id, client.id));
    await db.delete(appUsersTable).where(inArray(appUsersTable.id, users.map((u) => u.id)));
    await db.delete(deliveryScheduleImportsTable).where(inArray(deliveryScheduleImportsTable.month, months));
    await pool.end();
  });
  const [site] = await db.insert(sitesTable).values({
    name: `Schedule test ${randomUUID()}`, clientId: client.id, client: client.name,
    address: "Test address", branch: "Test branch", manager: "", director: "", project: "",
    driverUserId: users[3].id,
  }).returning();
  const [order] = await db.insert(ordersTable).values({ clientId: client.id, siteId: site.id }).returning();
  const [additional] = await db.insert(deliveriesTable).values({
    siteId: site.id, driverUserId: users[3].id, plannedDate: "9781-01-01",
    scheduleMonth: months[0], orderId: order.id,
  }).returning();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.appUser = users[Number(req.headers["x-test-user"] ?? 0)] as typeof req.appUser;
    next();
  });
  app.use("/api", deliveriesRouter);
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: "test server failure" });
  });
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/deliveries`;
  const item = (month: string, day = "01") => ({
    siteId: site.id, driverUserId: users[3].id, scheduleMonth: month,
    plannedDate: `${month}-${day}`,
  });
  const post = (items: unknown[], user = 0, path = "/bulk", extra = {}) => fetch(`${url}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-test-user": String(user) },
    body: JSON.stringify({ items, ...extra }),
  });
  const status = async (month: string, user = 0) => {
    const response = await fetch(`${url}/schedule-import-status?month=${month}`, { headers: { "x-test-user": String(user) } });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ canImport: boolean; imported: boolean }>;
  };
  try {
    assert.equal((await post([item(months[0])], 3)).status, 403);
    assert.equal((await post([item(months[0])], 4)).status, 403);
    assert.equal((await post([item(months[0])], 0, "/bulk/replace", { month: months[0] })).status, 403);
    assert.equal((await post([item(months[0]), item(months[1])])).status, 400);
    assert.equal((await post([{ ...item(months[0]), driverUserId: randomUUID() }])).status, 400);
    assert.equal((await status(months[0])).canImport, true);
    // Two distinct rows/users race: one whole request wins, one is rejected.
    const concurrent = await Promise.all([post([item(months[0])], 0), post([item(months[0], "02")], 1)]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await status(months[0], 1)).canImport, false);
    assert.equal((await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, additional.id))).length, 1);
    assert.equal((await post([item(months[0], "03")], 2)).status, 201);
    assert.equal((await status(months[0], 2)).canImport, true);
    assert.equal((await post([item(months[1])], 1)).status, 201);
    await db.delete(deliveriesTable).where(eq(deliveriesTable.siteId, site.id));
    assert.equal((await post([item(months[0])], 1)).status, 409);
    // A transaction that fails after claiming the month cannot spend the limit.
    await assert.rejects(db.transaction(async (tx) => {
      await recordScheduleImport(tx, months[2], false);
      throw new Error("forced rollback");
    }), /forced rollback/);
    assert.equal((await status(months[2])).canImport, true);
    assert.equal((await post([item(months[2])])).status, 201);
    assert.equal((await post([item(months[3])], 2, "/bulk/replace", { month: months[3] })).status, 201);
    assert.equal((await post([item(months[3], "02")], 0)).status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
