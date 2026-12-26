import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  auditLogTable, clientsTable, db, deliveriesTable, ordersTable, pool, sitesTable,
} from "@workspace/db";
import { archiveBadYearDeliveries } from "./archive-bad-year-deliveries";

test("архивирует только подходящую строку, сохраняет копию заказа и не повторяется", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  const tag = randomUUID();
  const [client] = await db.insert(clientsTable).values({ name: `Год ${tag}` }).returning();
  const [site] = await db.insert(sitesTable).values({
    name: `Год объект ${tag}`, address: "Test", branch: "Test", client: client.name,
    clientId: client.id, manager: "Test", director: "Test", project: "Test",
  }).returning();
  const orders = await db.insert(ordersTable).values([
    { clientId: client.id, siteId: site.id },
    { clientId: client.id, siteId: site.id, isPaid: true },
  ]).returning();
  const deliveries = await db.insert(deliveriesTable).values(orders.map((order) => ({
    siteId: site.id, orderId: order.id, plannedDate: "0026-12-01", scheduleMonth: "0026-12",
  }))).returning();
  const targets = deliveries.map((delivery) => ({ deliveryId: delivery.id, orderId: delivery.orderId! }));
  try {
    assert.equal(await archiveBadYearDeliveries(pool, targets), 1);
    assert.equal(await archiveBadYearDeliveries(pool, targets), 0);
    const rows = await db.select().from(deliveriesTable).where(eq(deliveriesTable.siteId, site.id));
    const fixed = rows.find((row) => row.id === targets[0].deliveryId)!;
    assert.ok(fixed.archivedAt);
    assert.equal(fixed.orderId, null);
    const paid = rows.find((row) => row.id === targets[1].deliveryId)!;
    assert.equal(paid.archivedAt, null);
    assert.equal(paid.orderId, targets[1].orderId);
    const left = await db.select().from(ordersTable).where(eq(ordersTable.siteId, site.id));
    assert.deepEqual(left.map((order) => order.id), [targets[1].orderId]);
    const audit = await db.select().from(auditLogTable).where(eq(auditLogTable.entityId, targets[0].orderId));
    assert.equal(audit.length, 1);
  } finally {
    await db.delete(auditLogTable).where(inArray(auditLogTable.entityId, orders.map((order) => order.id)));
    await db.delete(deliveriesTable).where(eq(deliveriesTable.siteId, site.id));
    await db.delete(ordersTable).where(eq(ordersTable.siteId, site.id));
    await db.delete(sitesTable).where(eq(sitesTable.id, site.id));
    await db.delete(clientsTable).where(eq(clientsTable.id, client.id));
    await pool.end();
  }
});
