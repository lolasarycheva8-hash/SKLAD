import { eq } from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import { db, deliveriesTable } from "@workspace/db";
import { currentMonth } from "./deliveries";
import { nextCalendarMonth } from "./calendar-month";

type DbOrTx = typeof db | PgTransaction<any, any, any>;

export async function lockAssignableAdditionalOrderDelivery(
  connection: DbOrTx,
  deliveryId: string,
  siteId: string,
) {
  const [delivery] = await connection
    .select()
    .from(deliveriesTable)
    .where(eq(deliveriesTable.id, deliveryId))
    .for("update")
    .limit(1);
  if (
    !delivery ||
    delivery.siteId !== siteId ||
    delivery.parentDeliveryId ||
    delivery.orderId ||
    delivery.archivedAt ||
    delivery.deletionPendingAt ||
    delivery.actualDate ||
    !delivery.plannedDate
  ) {
    return null;
  }

  const deliveryMonth = delivery.plannedDate.slice(0, 7);
  const month = currentMonth();
  if (
    deliveryMonth !== month &&
    deliveryMonth !== nextCalendarMonth(month)
  ) {
    return null;
  }
  return delivery;
}
