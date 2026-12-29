import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import {
  db, ordersTable, deliveriesTable, deliveryPhotosTable, shipmentsTable,
  orderSummaryMembersTable, orderSummariesTable,
} from "@workspace/db";
import { orderNumber, resolveOrderStatus } from "./order-lifecycle";

export type OrderDb = typeof db | PgTransaction<any, any, any>;
export const BILLED_ORDER_ERROR = "Нельзя изменять оплаченный заказ или заказ, включённый в сводный счёт";

// Additional-order reverse links have precedence, never infer a delivery
// from matching site/date and never populate deliveries.orderId for ordinary orders.
export const effectiveOrderMonth = sql<string | null>`case
  when exists (select 1 from deliveries d where d.order_id = ${ordersTable.id})
  then (select coalesce(substring(d.planned_date::text from 1 for 7), d.schedule_month)
    from deliveries d where d.order_id = ${ordersTable.id} limit 1)
  when ${ordersTable.fulfillmentDeliveryId} is not null
  then (select coalesce(substring(d.planned_date::text from 1 for 7), d.schedule_month)
    from deliveries d where d.id = ${ordersTable.fulfillmentDeliveryId} limit 1)
  else ${ordersTable.plannedMonth} end`;

export async function getOrderBilling(orderId: string, connection: OrderDb = db) {
  const [row] = await connection.select({ summary: orderSummariesTable })
    .from(orderSummaryMembersTable)
    .innerJoin(orderSummariesTable, eq(orderSummariesTable.id, orderSummaryMembersTable.summaryId))
    .where(eq(orderSummaryMembersTable.orderId, orderId));
  return row?.summary ?? null;
}

export async function isOrderFrozen(orderId: string, connection: OrderDb = db) {
  const [order] = await connection.select({ isPaid: ordersTable.isPaid })
    .from(ordersTable).where(eq(ordersTable.id, orderId));
  return !!order?.isPaid || !!await getOrderBilling(orderId, connection);
}

export async function getOrderLifecycle(
  order: { id: string; isPaid: boolean; fulfillmentDeliveryId?: string | null },
  connection: OrderDb = db,
) {
  const summary = await getOrderBilling(order.id, connection);
  const [reverse] = await connection.select().from(deliveriesTable)
    .where(eq(deliveriesTable.orderId, order.id)).limit(1);
  const delivery = reverse ?? (order.fulfillmentDeliveryId
    ? (await connection.select().from(deliveriesTable)
      .where(eq(deliveriesTable.id, order.fulfillmentDeliveryId)).limit(1))[0] : undefined);
  const [photo] = delivery ? await connection.select({ id: deliveryPhotosTable.id })
    .from(deliveryPhotosTable).where(and(
      eq(deliveryPhotosTable.deliveryId, delivery.id), isNull(deliveryPhotosTable.deletionPendingAt),
    )).limit(1) : [];
  const [shipment] = await connection.select({ id: shipmentsTable.id }).from(shipmentsTable)
    .where(and(eq(shipmentsTable.orderId, order.id), eq(shipmentsTable.isDeleted, false))).limit(1);
  return describeOrderLifecycle(order, {
    summary, delivery, deliveryFromAdditionalOrder: !!reverse,
    activePhoto: !!photo, shipped: !!shipment,
  });
}

// Pure part of the lifecycle, shared by the single-order and the list loaders.
export function describeOrderLifecycle<
  D extends { id: string; actualDate: string | null; archivedAt: Date | null; deletionPendingAt: Date | null },
  S extends { id: string; paidAt: Date | null },
>(
  order: { id: string; isPaid: boolean },
  related: {
    summary: S | null;
    delivery: D | undefined;
    deliveryFromAdditionalOrder: boolean;
    activePhoto: boolean;
    shipped: boolean;
  },
) {
  const { summary, delivery } = related;
  return {
    summaryId: summary?.id ?? null,
    fulfillmentDeliveryId: delivery?.id ?? null,
    deliveryFromAdditionalOrder: related.deliveryFromAdditionalOrder,
    orderNumber: orderNumber(order.id),
    status: resolveOrderStatus({
      isPaid: order.isPaid, summary,
      actualDate: delivery?.actualDate,
      activePhoto: related.activePhoto, activeDelivery: !!delivery && !delivery.archivedAt && !delivery.deletionPendingAt,
      shipped: related.shipped,
    }),
    delivery,
    summary,
  };
}

// Списки получают связанные данные за фиксированное число запросов.
export async function loadOrderLifecycles<
  O extends { id: string; isPaid: boolean; fulfillmentDeliveryId?: string | null },
>(orders: O[], connection: OrderDb = db) {
  const ids = orders.map((order) => order.id);
  const fulfillmentIds = orders.flatMap((order) => order.fulfillmentDeliveryId ?? []);
  if (!ids.length) return new Map<string, ReturnType<typeof describeOrderLifecycle<typeof deliveriesTable.$inferSelect, typeof orderSummariesTable.$inferSelect>>>();
  const [shipmentRows, summaryRows, deliveryRows] = await Promise.all([
    connection.select({ orderId: shipmentsTable.orderId }).from(shipmentsTable)
      .where(and(inArray(shipmentsTable.orderId, ids), eq(shipmentsTable.isDeleted, false))),
    connection.select({ orderId: orderSummaryMembersTable.orderId, summary: orderSummariesTable })
      .from(orderSummaryMembersTable)
      .innerJoin(orderSummariesTable, eq(orderSummariesTable.id, orderSummaryMembersTable.summaryId))
      .where(inArray(orderSummaryMembersTable.orderId, ids)),
    connection.select().from(deliveriesTable).where(or(
      inArray(deliveriesTable.orderId, ids),
      fulfillmentIds.length ? inArray(deliveriesTable.id, fulfillmentIds) : undefined,
    )),
  ]);
  const photoRows = deliveryRows.length
    ? await connection.selectDistinct({ deliveryId: deliveryPhotosTable.deliveryId }).from(deliveryPhotosTable)
        .where(and(
          inArray(deliveryPhotosTable.deliveryId, deliveryRows.map((row) => row.id)),
          isNull(deliveryPhotosTable.deletionPendingAt),
        ))
    : [];
  const shipped = new Set(shipmentRows.map((row) => row.orderId));
  const summaries = new Map(summaryRows.map((row) => [row.orderId, row.summary]));
  const byId = new Map(deliveryRows.map((row) => [row.id, row]));
  const byOrder = new Map(deliveryRows.flatMap((row) => (row.orderId ? [[row.orderId, row] as const] : [])));
  const withPhoto = new Set(photoRows.map((row) => row.deliveryId));
  return new Map(orders.map((order) => {
    const reverse = byOrder.get(order.id);
    const delivery = reverse ?? (order.fulfillmentDeliveryId ? byId.get(order.fulfillmentDeliveryId) : undefined);
    return [order.id, describeOrderLifecycle(order, {
      summary: summaries.get(order.id) ?? null,
      delivery,
      deliveryFromAdditionalOrder: !!reverse,
      activePhoto: !!delivery && withPhoto.has(delivery.id),
      shipped: shipped.has(order.id),
    })] as const;
  }));
}

export async function validFulfillmentDelivery(
  id: string | null, siteId: string | null, connection: OrderDb,
) {
  if (!id) return true;
  const [delivery] = await connection.select().from(deliveriesTable)
    .where(eq(deliveriesTable.id, id)).for("update").limit(1);
  return !!delivery && delivery.siteId === siteId && !delivery.parentDeliveryId &&
    !delivery.orderId && !delivery.archivedAt && !delivery.deletionPendingAt;
}

// Call after locking the delivery row. Summary creation holds the same row
// until memberships are committed, so this read cannot miss a racing bill.
export async function deliveryHasFrozenOrder(deliveryId: string, connection: OrderDb) {
  const [row] = await connection.select({ id: ordersTable.id }).from(ordersTable)
    .where(sql`(${ordersTable.fulfillmentDeliveryId} = ${deliveryId} or
      ${ordersTable.id} = (select d.order_id from deliveries d where d.id = ${deliveryId}))
      and (${ordersTable.isPaid} = true or exists
        (select 1 from order_summary_members m where m.order_id = ${ordersTable.id}))`).limit(1);
  return !!row;
}