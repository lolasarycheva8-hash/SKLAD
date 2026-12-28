import { sql } from "drizzle-orm";
import { deliveryScheduleImportsTable } from "@workspace/db";

export const SCHEDULE_ALREADY_IMPORTED =
  "График за этот месяц уже загружен. Повторную загрузку может выполнить только администратор.";

export class ScheduleImportConflict extends Error {
  constructor() {
    super(SCHEDULE_ALREADY_IMPORTED);
  }
}

type Transaction = Parameters<Parameters<typeof import("@workspace/db").db.transaction>[0]>[0];

export async function lockScheduleImportMonths(tx: Transaction, months: string[]) {
  for (const month of [...new Set(months)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`delivery-schedule-import:${month}`}, 0))`);
  }
}

// Insert only inside the same transaction that adds schedule rows. A failed
// import rolls this back; a month marker survives subsequent row deletion.
export async function recordScheduleImport(tx: Transaction, month: string, admin: boolean) {
  const claimed = await tx.insert(deliveryScheduleImportsTable)
    .values({ month }).onConflictDoNothing().returning();
  if (!admin && claimed.length === 0) throw new ScheduleImportConflict();
}
