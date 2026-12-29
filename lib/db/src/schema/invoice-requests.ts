import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { appUsersTable } from "./app-users";
import { deliveriesTable } from "./deliveries";
import { invoicePayersTable } from "./invoice-payers";
import { productsTable } from "./products";
import { sitesTable } from "./sites";

export const invoiceRequestsTable = pgTable(
  "invoice_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    payerId: uuid("payer_id")
      .notNull()
      .references(() => invoicePayersTable.id, { onDelete: "restrict" }),
    payerName: text("payer_name").notNull(),
    payerInn: text("payer_inn"),
    periodLabel: text("period_label").notNull(),
    periodStart: date("period_start", { mode: "string" }).notNull(),
    periodEnd: date("period_end", { mode: "string" }).notNull(),
    invoiceDate: date("invoice_date", { mode: "string" }).notNull(),
    branch: text("branch"),
    deliveryTypes: jsonb("delivery_types").$type<string[]>().notNull().default([]),
    comment: text("comment").notNull().default(""),
    status: text("status", { enum: ["draft", "sent", "cancelled"] })
      .notNull()
      .default("draft"),
    deliveryPointCount: integer("delivery_point_count").notNull().default(0),
    subtotal: numeric("subtotal", { precision: 14, scale: 2 }).notNull().default("0"),
    vatAmount: numeric("vat_amount", { precision: 14, scale: 2 }).notNull().default("0"),
    total: numeric("total", { precision: 14, scale: 2 }).notNull().default("0"),
    createdBy: uuid("created_by").references(() => appUsersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("invoice_requests_payer_period_idx").on(
      table.payerId,
      table.periodStart,
      table.periodEnd,
    ),
    index("invoice_requests_status_idx").on(table.status),
  ],
);

export const invoiceRequestLinesTable = pgTable(
  "invoice_request_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceRequestId: uuid("invoice_request_id")
      .notNull()
      .references(() => invoiceRequestsTable.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => productsTable.id, {
      onDelete: "set null",
    }),
    lineType: text("line_type", { enum: ["product", "delivery", "manual"] })
      .notNull()
      .default("product"),
    name: text("name").notNull(),
    unit: text("unit").notNull(),
    quantity: numeric("quantity", { precision: 14, scale: 4 }).notNull(),
    unitPrice: numeric("unit_price", { precision: 14, scale: 4 }).notNull(),
    lineTotal: numeric("line_total", { precision: 14, scale: 2 }).notNull(),
    vatAmount: numeric("vat_amount", { precision: 14, scale: 2 }).notNull(),
    purchasePrice: numeric("purchase_price", { precision: 14, scale: 4 })
      .notNull()
      .default("0"),
    sourceOrderPrices: jsonb("source_order_prices")
      .$type<string[]>()
      .notNull()
      .default([]),
    originalQuantity: numeric("original_quantity", { precision: 14, scale: 4 }),
    originalUnitPrice: numeric("original_unit_price", {
      precision: 14,
      scale: 4,
    }),
    adjustmentReason: text("adjustment_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("invoice_request_lines_request_idx").on(table.invoiceRequestId)],
);

export const invoiceRequestDeliveriesTable = pgTable(
  "invoice_request_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceRequestId: uuid("invoice_request_id")
      .notNull()
      .references(() => invoiceRequestsTable.id, { onDelete: "cascade" }),
    deliveryId: uuid("delivery_id")
      .notNull()
      .references(() => deliveriesTable.id, { onDelete: "restrict" }),
    siteId: uuid("site_id")
      .notNull()
      .references(() => sitesTable.id, { onDelete: "restrict" }),
    siteName: text("site_name").notNull(),
    siteAddress: text("site_address").notNull(),
    clientName: text("client_name").notNull(),
    branch: text("branch").notNull(),
    driver: text("driver").notNull(),
    actualDate: date("actual_date", { mode: "string" }).notNull(),
    deliveryType: text("delivery_type").notNull(),
    actStatus: text("act_status", { enum: ["none", "pending", "approved"] })
      .notNull()
      .default("none"),
    // Что именно держит строка: товар этой доставки и/или услугу доставки за точку.
    goods: boolean("goods").notNull().default(true),
    service: boolean("service").notNull().default(false),
    // Что взято из доставки в счёт: товар, количество, цена, источник.
    composition: jsonb("composition").$type<{
      productId: string; name: string; quantity: number; unitPrice: number; source: "set" | "order";
    }[]>(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("invoice_request_deliveries_active_goods_uq")
      .on(table.deliveryId)
      .where(sql`${table.releasedAt} is null and ${table.goods}`),
    uniqueIndex("invoice_request_deliveries_active_service_uq")
      .on(table.siteId, table.actualDate)
      .where(sql`${table.releasedAt} is null and ${table.service}`),
    index("invoice_request_deliveries_request_idx").on(table.invoiceRequestId),
  ],
);

export const insertInvoiceRequestSchema = createInsertSchema(invoiceRequestsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertInvoiceRequest = z.infer<typeof insertInvoiceRequestSchema>;
export type InvoiceRequest = typeof invoiceRequestsTable.$inferSelect;
export type InvoiceRequestLine = typeof invoiceRequestLinesTable.$inferSelect;
export type InvoiceRequestDelivery = typeof invoiceRequestDeliveriesTable.$inferSelect;
