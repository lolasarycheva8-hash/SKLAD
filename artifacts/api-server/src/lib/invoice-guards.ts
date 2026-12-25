import { eq } from "drizzle-orm";
import { db, invoiceRequestDeliveriesTable } from "@workspace/db";

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export const invoiceNumber = (id: string) => id.slice(0, 8).toUpperCase();

// Строки заявок (в том числе отменённых) не дают удалить доставку и объект.
export async function findBlockingInvoice(
  executor: Executor,
  siteId?: string,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: invoiceRequestDeliveriesTable.invoiceRequestId })
    .from(invoiceRequestDeliveriesTable)
    .where(siteId ? eq(invoiceRequestDeliveriesTable.siteId, siteId) : undefined)
    .limit(1);
  return row ? invoiceNumber(row.id) : null;
}
