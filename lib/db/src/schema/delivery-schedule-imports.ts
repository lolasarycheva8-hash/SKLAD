import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Not tied to delivery/user lifecycle: deleting rows or users must not restore
// the shared permission to import this month.
export const deliveryScheduleImportsTable = pgTable("delivery_schedule_imports", {
  month: text("month").primaryKey(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
});
export const insertDeliveryScheduleImportSchema = createInsertSchema(deliveryScheduleImportsTable);
export type InsertDeliveryScheduleImport = z.infer<typeof insertDeliveryScheduleImportSchema>;
export type DeliveryScheduleImport = typeof deliveryScheduleImportsTable.$inferSelect;
