import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { asc, eq, inArray } from "drizzle-orm";
import {
  appUsersTable, clientsTable, db, deliveriesTable, deliveryPhotosTable, orderItemsTable, orderPaymentsTable,
  ordersTable, orderSummariesTable, orderSummaryMembersTable, pool, productsTable,
  shipmentItemsTable, shipmentsTable, sitesTable,
} from "@workspace/db";
import { toOrderDtos } from "./orders";

test("список заказов: оплата, отгрузки, акт и число запросов", async () => {
  if (process.env.NODE_ENV === "production") throw new Error("Never run against production");
  const tag = randomUUID();
  const [user] = await db.select({ id: appUsersTable.id }).from(appUsersTable).limit(1);
  const [client] = await db.insert(clientsTable).values({ name: `Список ${tag}` }).returning();
  const [product] = await db.insert(productsTable).values({ name: `Товар ${tag}`, sku: tag, unit: "шт", price: "10" }).returning();
  const [site] = await db.insert(sitesTable).values({
    name: `Объект ${tag}`, address: "А", branch: "К", customer: "", client: client.name, clientId: client.id,
    manager: "М", director: "Д", project: "П", deliveryType: "коробочка",
  }).returning();
  const orders = await db.insert(ordersTable).values([0, 1, 2].map(() => ({ clientId: client.id, siteId: site.id }))).returning();
  const [plain, shipped, delivered] = orders;
  try {
    await db.insert(orderItemsTable).values(orders.map((o) => ({ orderId: o.id, productId: product.id, quantity: "5", price: "10" })));
    await db.insert(orderPaymentsTable).values([{ orderId: shipped.id, amount: "20" }, { orderId: shipped.id, amount: "45" }]);
    const shipments = await db.insert(shipmentsTable).values([
      { orderId: shipped.id, siteId: site.id, shipmentDate: "2026-12-01" },
      { orderId: shipped.id, siteId: site.id, shipmentDate: "2026-12-02", isDeleted: true },
    ]).returning();
    await db.insert(shipmentItemsTable).values(shipments.map((s) => ({ shipmentId: s.id, productId: product.id, quantity: "2", price: "10" })));
    const [delivery] = await db.insert(deliveriesTable).values({
      siteId: site.id, orderId: delivered.id, plannedDate: "2026-12-05", scheduleMonth: "2026-12", actualDate: "2026-12-05",
    }).returning();
    await db.insert(deliveryPhotosTable).values({ deliveryId: delivery.id, objectPath: `/objects/test/${tag}`, fileName: "a.jpg", uploadedBy: user!.id });

    const [billed, linked] = await db.insert(ordersTable).values([0, 1].map(() => ({ clientId: client.id, siteId: site.id }))).returning();
    orders.push(billed!, linked!);
    const [primary] = await db.insert(deliveriesTable).values({ siteId: site.id, plannedDate: "2026-12-07", scheduleMonth: "2026-12" }).returning();
    await db.update(ordersTable).set({ fulfillmentDeliveryId: primary!.id }).where(eq(ordersTable.id, linked!.id));
    const [summary] = await db.insert(orderSummariesTable).values({
      requestId: randomUUID(), clientId: client.id, clientName: client.name, periodFrom: "2026-12", periodTo: "2026-12", totalAmount: "0",
    }).returning();
    await db.insert(orderSummaryMembersTable).values({ summaryId: summary!.id, orderId: billed!.id, orderNumber: "x" });
    let queries = 0;
    const original = pool.query.bind(pool);
    (pool as { query: unknown }).query = (...args: unknown[]) => { queries += 1; return (original as (...a: unknown[]) => unknown)(...args); };
    const rows = await db.select().from(ordersTable).where(eq(ordersTable.clientId, client.id)).orderBy(asc(ordersTable.id));
    queries = 0;
    const dtos = new Map((await toOrderDtos(rows.map((order) => ({ order, clientName: client.name })))).map((d) => [d.id, d]));
    (pool as { query: unknown }).query = original;

    assert.equal(queries, 7);
    assert.equal(dtos.get(billed!.id)!.status, "awaiting_payment");
    assert.equal(dtos.get(linked!.id)!.fulfillmentDeliveryId, primary!.id);
    assert.equal(dtos.get(linked!.id)!.plannedMonth, "2026-12");
    assert.equal(dtos.get(plain.id)!.status, "draft");
    assert.equal(dtos.get(plain.id)!.paidAmount, 0);
    assert.equal(dtos.get(shipped.id)!.status, "shipped");
    assert.equal(dtos.get(shipped.id)!.paidAmount, 65);
    assert.equal(dtos.get(shipped.id)!.overpaidAmount, 15);
    assert.equal(dtos.get(shipped.id)!.items[0]!.shippedQuantity, 2);
    assert.equal(dtos.get(shipped.id)!.items[0]!.remainingQuantity, 3);
    assert.equal(dtos.get(delivered.id)!.status, "delivered");
    assert.equal(dtos.get(delivered.id)!.deliveryStatus, "done");
  } finally {
    const ids = orders.map((o) => o.id);
    await db.delete(orderSummaryMembersTable).where(inArray(orderSummaryMembersTable.orderId, ids));
    await db.delete(orderSummariesTable).where(eq(orderSummariesTable.clientId, client.id));
    await db.update(ordersTable).set({ fulfillmentDeliveryId: null }).where(inArray(ordersTable.id, ids));
    await db.delete(deliveriesTable).where(eq(deliveriesTable.siteId, site.id));
    const shipmentIds = (await db.select({ id: shipmentsTable.id }).from(shipmentsTable).where(inArray(shipmentsTable.orderId, ids))).map((r) => r.id);
    if (shipmentIds.length) await db.delete(shipmentItemsTable).where(inArray(shipmentItemsTable.shipmentId, shipmentIds));
    await db.delete(shipmentsTable).where(inArray(shipmentsTable.orderId, ids));
    await db.delete(orderPaymentsTable).where(inArray(orderPaymentsTable.orderId, ids));
    await db.delete(orderItemsTable).where(inArray(orderItemsTable.orderId, ids));
    await db.delete(ordersTable).where(inArray(ordersTable.id, ids));
    await db.delete(sitesTable).where(eq(sitesTable.id, site.id));
    await db.delete(productsTable).where(eq(productsTable.id, product.id));
    await db.delete(clientsTable).where(eq(clientsTable.id, client.id));
    await pool.end();
  }
});
