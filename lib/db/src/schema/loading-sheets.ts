import { date, index, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export type LoadingMark = { checked: boolean; actual: number | null; note: string; quantity: number };

/** Лист загрузки: один на водителя и день. Состав считается из доставок, здесь только решения людей. */
export const loadingSheetsTable = pgTable("loading_sheets", {
  id: uuid("id").primaryKey().defaultRandom(),
  loadDate: date("load_date", { mode: "string" }).notNull(),
  driverKey: text("driver_key").notNull(),
  driverName: text("driver_name").notNull(),
  status: text("status", { enum: ["draft", "sent", "issued"] }).notNull().default("draft"),
  stopOrder: jsonb("stop_order").$type<string[]>().notNull().default([]),
  removedStopIds: jsonb("removed_stop_ids").$type<string[]>().notNull().default([]),
  quantities: jsonb("quantities").$type<Record<string, number>>().notNull().default({}),
  marks: jsonb("marks").$type<Record<string, LoadingMark>>().notNull().default({}),
  // Что склад получил при отправке: с ним сравниваем, чтобы подсветить изменения.
  baseline: jsonb("baseline").$type<unknown>(),
  // Окончательный вид листа в момент выдачи водителю.
  issued: jsonb("issued").$type<unknown>(),
  // Кому из магазинов не довезли (выбирает логист).
  allocations: jsonb("allocations")
    .$type<Record<string, {
      shortage: number; stores: { deliveryId: string; quantity: number }[];
      // Излишек сверх графика: кому из магазинов и сколько в запас.
      surplus?: { amount: number; stores: { deliveryId: string; quantity: number }[]; spare: number };
    }>>()
    .notNull().default({}),
  // Состав, уже записанный в историю: с ним сравниваются следующие изменения.
  seen: jsonb("seen").$type<unknown>(),
  comment: text("comment").notNull().default(""),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  issuedAt: timestamp("issued_at", { withTimezone: true }),
  issuedByName: text("issued_by_name"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique("loading_sheets_date_driver_uq").on(table.loadDate, table.driverKey)]);

export const loadingSheetPhotosTable = pgTable("loading_sheet_photos", {
  id: uuid("id").primaryKey().defaultRandom(),
  sheetId: uuid("sheet_id").notNull().references(() => loadingSheetsTable.id, { onDelete: "cascade" }),
  objectPath: text("object_path").notNull().unique("loading_sheet_photos_path_uq"),
  uploadedByName: text("uploaded_by_name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("loading_sheet_photos_sheet_idx").on(table.sheetId)]);

export const loadingSheetEventsTable = pgTable("loading_sheet_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  sheetId: uuid("sheet_id").notNull().references(() => loadingSheetsTable.id, { onDelete: "cascade" }),
  userName: text("user_name").notNull(),
  action: text("action").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("loading_sheet_events_sheet_idx").on(table.sheetId)]);
