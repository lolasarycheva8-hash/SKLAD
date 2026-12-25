import {
  boolean,
  date,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const invoicePayersTable = pgTable("invoice_payers", {
  id: uuid("id").primaryKey().defaultRandom(),
  legalName: text("legal_name").notNull().unique(),
  inn: text("inn"),
  deliveryBilledSeparately: boolean("delivery_billed_separately").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const invoiceSettingsTable = pgTable("invoice_settings", {
  id: text("id").primaryKey().default("default"),
  accountingSince: date("accounting_since", { mode: "string" })
    .notNull()
    .default("2026-12-01"),
  vatRate: numeric("vat_rate", { precision: 5, scale: 2 }).notNull().default("22"),
  pricesIncludeVat: boolean("prices_include_vat").notNull().default(true),
  deliveryPricePerPoint: numeric("delivery_price_per_point", {
    precision: 12,
    scale: 2,
  })
    .notNull()
    .default("1000"),
  payerDefaultsSeededAt: timestamp("payer_defaults_seeded_at", {
    withTimezone: true,
  }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertInvoicePayerSchema = createInsertSchema(invoicePayersTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertInvoicePayer = z.infer<typeof insertInvoicePayerSchema>;
export type InvoicePayer = typeof invoicePayersTable.$inferSelect;
export type InvoiceSettings = typeof invoiceSettingsTable.$inferSelect;
