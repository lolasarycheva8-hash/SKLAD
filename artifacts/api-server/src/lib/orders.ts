import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import {
  db,
  orderItemsTable,
  shipmentItemsTable,
  shipmentsTable,
  productsTable,
  orderPaymentsTable,
  ordersTable,
  deliveriesTable,
  deliveryPhotosTable,
  orderSummariesTable,
  orderSummaryMembersTable,
} from "@workspace/db";
import { describeOrderLifecycle, getOrderBilling } from "./order-billing";

type DbOrTx = typeof db | PgTransaction<any, any, any>;

export async function getPaidAmount(orderId: string, dbOrTx: DbOrTx = db): Promise<number> {
  const [row] = await dbOrTx
    .select({ total: sql<string>`coalesce(sum(${orderPaymentsTable.amount}), 0)` })
    .from(orderPaymentsTable)
    .where(eq(orderPaymentsTable.orderId, orderId));

  return Number(row?.total ?? 0);
}

export async function recalculateOrderIsPaid(
  orderId: string,
  totalAmount: number,
  dbOrTx: DbOrTx = db,
): Promise<{ paidAmount: number; isPaid: boolean }> {
  if (dbOrTx === db) {
    return db.transaction((tx) => recalculateOrderIsPaid(orderId, totalAmount, tx));
  }
  const [current] = await dbOrTx.select().from(ordersTable)
    .where(eq(ordersTable.id, orderId)).for("update");
  const paidAmount = await getPaidAmount(orderId, dbOrTx);
  const summary = await getOrderBilling(orderId, dbOrTx);
  const isPaid = summary ? !!summary.paidAt :
    !!current?.isPaid || (paidAmount >= totalAmount && totalAmount > 0);

  await dbOrTx.update(ordersTable).set({ isPaid }).where(eq(ordersTable.id, orderId));

  return { paidAmount, isPaid };
}

export async function getShippedQuantityMap(
  orderId: string,
  dbOrTx: DbOrTx = db,
  excludeShipmentId?: string,
): Promise<Map<string, number>> {
  const conditions = [eq(shipmentsTable.orderId, orderId), eq(shipmentsTable.isDeleted, false)];
  if (excludeShipmentId) {
    conditions.push(sql`${shipmentsTable.id} != ${excludeShipmentId}`);
  }

  const rows = await dbOrTx
    .select({
      productId: shipmentItemsTable.productId,
      total: sql<string>`sum(${shipmentItemsTable.quantity})`,
    })
    .from(shipmentItemsTable)
    .innerJoin(shipmentsTable, eq(shipmentItemsTable.shipmentId, shipmentsTable.id))
    .where(and(...conditions))
    .groupBy(shipmentItemsTable.productId);

  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(row.productId, Number(row.total));
  }
  return map;
}

type OrderSource = {
  id: string;
  clientId: string;
  siteId: string | null;
  siteName: string | null;
  siteAddress: string | null;
  isPaid: boolean;
  note: string | null;
  sourceChat: string | null;
  sourceAuthor: string | null;
  sourceMessageAt: Date | null;
  sourceMessageId: string | null;
  sourceText: string | null;
  createdAt: Date;
  plannedMonth: string | null;
  fulfillmentDeliveryId?: string | null;
};

export async function toOrderDto(order: OrderSource, clientName: string) {
  const [dto] = await toOrderDtos([{ order, clientName }]);
  return dto!;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(key(row));
    if (list) list.push(row);
    else map.set(key(row), [row]);
  }
  return map;
}

// Lists load everything related in a fixed number of queries: per-order loading
// issued about seven queries per order and exhausted the connection pool.
export async function toOrderDtos(sources: { order: OrderSource; clientName: string }[]) {
  if (!sources.length) return [];
  const ids = sources.map(({ order }) => order.id);
  const fulfillmentIds = sources.flatMap(({ order }) => order.fulfillmentDeliveryId ?? []);

  const [itemRows, shippedRows, shipmentRows, paymentRows, summaryRows, deliveryRows] = await Promise.all([
    db
      .select({ item: orderItemsTable, productName: productsTable.name })
      .from(orderItemsTable)
      .innerJoin(productsTable, eq(orderItemsTable.productId, productsTable.id))
      .where(inArray(orderItemsTable.orderId, ids)),
    db
      .select({
        orderId: shipmentsTable.orderId,
        productId: shipmentItemsTable.productId,
        total: sql<string>`sum(${shipmentItemsTable.quantity})`,
      })
      .from(shipmentItemsTable)
      .innerJoin(shipmentsTable, eq(shipmentItemsTable.shipmentId, shipmentsTable.id))
      .where(and(inArray(shipmentsTable.orderId, ids), eq(shipmentsTable.isDeleted, false)))
      .groupBy(shipmentsTable.orderId, shipmentItemsTable.productId),
    db
      .select({ orderId: shipmentsTable.orderId })
      .from(shipmentsTable)
      .where(and(inArray(shipmentsTable.orderId, ids), eq(shipmentsTable.isDeleted, false))),
    db
      .select({
        orderId: orderPaymentsTable.orderId,
        total: sql<string>`sum(${orderPaymentsTable.amount})`,
      })
      .from(orderPaymentsTable)
      .where(inArray(orderPaymentsTable.orderId, ids))
      .groupBy(orderPaymentsTable.orderId),
    db
      .select({ orderId: orderSummaryMembersTable.orderId, summary: orderSummariesTable })
      .from(orderSummaryMembersTable)
      .innerJoin(orderSummariesTable, eq(orderSummariesTable.id, orderSummaryMembersTable.summaryId))
      .where(inArray(orderSummaryMembersTable.orderId, ids)),
    db
      .select()
      .from(deliveriesTable)
      .where(or(
        inArray(deliveriesTable.orderId, ids),
        fulfillmentIds.length ? inArray(deliveriesTable.id, fulfillmentIds) : undefined,
      )),
  ]);
  const photoRows = deliveryRows.length
    ? await db
        .selectDistinct({ deliveryId: deliveryPhotosTable.deliveryId })
        .from(deliveryPhotosTable)
        .where(and(
          inArray(deliveryPhotosTable.deliveryId, deliveryRows.map((row) => row.id)),
          isNull(deliveryPhotosTable.deletionPendingAt),
        ))
    : [];

  const itemsByOrder = groupBy(itemRows, (row) => row.item.orderId);
  const shippedByOrder = new Map(shippedRows.map((row) => [`${row.orderId}:${row.productId}`, Number(row.total)]));
  const shippedOrders = new Set(shipmentRows.map((row) => row.orderId));
  const paidByOrder = new Map(paymentRows.map((row) => [row.orderId, Number(row.total)]));
  const summaryByOrder = new Map(summaryRows.map((row) => [row.orderId, row.summary]));
  const deliveryById = new Map(deliveryRows.map((row) => [row.id, row]));
  const deliveryByOrder = new Map(
    deliveryRows.flatMap((row) => (row.orderId ? [[row.orderId, row] as const] : [])),
  );
  const withPhoto = new Set(photoRows.map((row) => row.deliveryId));

  return sources.map(({ order, clientName }) => {
    const items = (itemsByOrder.get(order.id) ?? []).map((row) => {
      const quantity = Number(row.item.quantity);
      const shippedQuantity = shippedByOrder.get(`${order.id}:${row.item.productId}`) ?? 0;
      return {
        id: row.item.id,
        productId: row.item.productId,
        productName: row.productName,
        quantity,
        price: Number(row.item.price),
        shippedQuantity,
        remainingQuantity: quantity - shippedQuantity,
      };
    });

    const totalAmount = items.reduce((sum, item) => sum + item.quantity * item.price, 0);
    const paidAmount = paidByOrder.get(order.id) ?? 0;
    const overpaidAmount = Math.max(0, paidAmount - totalAmount);
    const reverse = deliveryByOrder.get(order.id);
    const found = reverse ?? (order.fulfillmentDeliveryId
      ? deliveryById.get(order.fulfillmentDeliveryId) : undefined);
    const lifecycle = describeOrderLifecycle(order, {
      summary: summaryByOrder.get(order.id) ?? null,
      delivery: found,
      deliveryFromAdditionalOrder: !!reverse,
      activePhoto: !!found && withPhoto.has(found.id),
      shipped: shippedOrders.has(order.id),
    });
  const delivery = lifecycle.delivery;
  const deliveryStatus = !delivery
    ? null
    : delivery.archivedAt || delivery.deletionPendingAt
      ? ("archived" as const)
      : delivery.additionalOrderStatus === "pending_confirmation"
        ? ("pending_confirmation" as const)
        : delivery.additionalOrderStatus === "rejected"
          ? ("rejected" as const)
          : !delivery.plannedDate
            ? ("undated" as const)
            : delivery.actApprovedAt
              ? ("closed" as const)
              : delivery.actualDate
                ? ("done" as const)
                : ("planned" as const);

  return {
    id: order.id,
    status: lifecycle.status,
    orderNumber: lifecycle.orderNumber,
    summaryId: lifecycle.summaryId,
    fulfillmentDeliveryId: lifecycle.fulfillmentDeliveryId,
    clientId: order.clientId,
    clientName,
    siteId: order.siteId,
    siteName: order.siteName,
    siteAddress: order.siteAddress,
    isPaid: lifecycle.status === "paid",
    paidAmount,
    overpaidAmount,
    note: order.note,
    source:
      order.sourceChat ||
      order.sourceAuthor ||
      order.sourceMessageAt ||
      order.sourceMessageId ||
      order.sourceText
        ? {
            chat: order.sourceChat,
            author: order.sourceAuthor,
            messageAt: order.sourceMessageAt,
            messageId: order.sourceMessageId,
            text: order.sourceText,
          }
        : null,
    plannedMonth: delivery
      ? (delivery.plannedDate ? delivery.plannedDate.slice(0, 7) : delivery.scheduleMonth)
      : order.plannedMonth,
    monthFromDelivery: !!delivery,
    deliveryFromAdditionalOrder: lifecycle.deliveryFromAdditionalOrder,
    additionalDeliveryParentId: order.sourceMessageId
      ? delivery?.parentDeliveryId ?? null
      : null,
    deliveryStatus,
    items,
    totalAmount,
    createdAt: order.createdAt,
  };
  });
}
