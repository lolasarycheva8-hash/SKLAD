import { sql } from "drizzle-orm";
import {
  check, date, index, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { appUsersTable } from "./app-users";
import { clientsTable } from "./clients";
import { deliveriesTable } from "./deliveries";
import { productsTable } from "./products";
import { sitesTable } from "./sites";

const createdBy = () => uuid("created_by").references(() => appUsersTable.id, { onDelete: "set null" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// История цены карточки. Пока строк нет, действует цена карточки с начала учёта.
export const productPricesTable = pgTable("product_prices", {
  id: uuid("id").primaryKey().defaultRandom(),
  productId: uuid("product_id").notNull().references(() => productsTable.id, { onDelete: "cascade" }),
  price: numeric("price", { precision: 12, scale: 2 }).notNull(),
  validFrom: date("valid_from", { mode: "string" }).notNull(),
  createdBy: createdBy(),
  createdAt: createdAt(),
}, (table) => [uniqueIndex("product_prices_product_date_uq").on(table.productId, table.validFrom)]);

export const productSetsTable = pgTable("product_sets", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  deliveryType: text("delivery_type").notNull(),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("product_sets_active_name_uq").on(table.name).where(sql`${table.archivedAt} is null`),
  check("product_sets_delivery_type_ck", sql`${table.deliveryType} in ('коробочка', 'открывашка')`),
]);

export const productSetVersionsTable = pgTable("product_set_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  setId: uuid("set_id").notNull().references(() => productSetsTable.id, { onDelete: "cascade" }),
  validFrom: date("valid_from", { mode: "string" }).notNull(),
  createdBy: createdBy(),
  createdAt: createdAt(),
}, (table) => [uniqueIndex("product_set_versions_date_uq").on(table.setId, table.validFrom)]);

export const productSetItemsTable = pgTable("product_set_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  versionId: uuid("version_id").notNull().references(() => productSetVersionsTable.id, { onDelete: "cascade" }),
  productId: uuid("product_id").notNull().references(() => productsTable.id, { onDelete: "restrict" }),
  quantity: numeric("quantity", { precision: 12, scale: 2 }).notNull(),
}, (table) => [uniqueIndex("product_set_items_product_uq").on(table.versionId, table.productId)]);

// Назначение клиенту или объекту. setId = null снимает назначение с этой даты.
export const productSetAssignmentsTable = pgTable("product_set_assignments", {
  id: uuid("id").primaryKey().defaultRandom(),
  deliveryType: text("delivery_type").notNull(),
  clientId: uuid("client_id").references(() => clientsTable.id, { onDelete: "cascade" }),
  siteId: uuid("site_id").references(() => sitesTable.id, { onDelete: "cascade" }),
  setId: uuid("set_id").references(() => productSetsTable.id, { onDelete: "restrict" }),
  validFrom: date("valid_from", { mode: "string" }).notNull(),
  createdBy: createdBy(),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("product_set_assignments_client_uq").on(table.clientId, table.deliveryType, table.validFrom)
    .where(sql`${table.clientId} is not null`),
  uniqueIndex("product_set_assignments_site_uq").on(table.siteId, table.deliveryType, table.validFrom)
    .where(sql`${table.siteId} is not null`),
  check("product_set_assignments_target_ck", sql`num_nonnulls(${table.clientId}, ${table.siteId}) = 1`),
]);

// Правка состава одной доставки: другой набор и/или свои количества.
export const deliverySetOverridesTable = pgTable("delivery_set_overrides", {
  deliveryId: uuid("delivery_id").primaryKey().references(() => deliveriesTable.id, { onDelete: "cascade" }),
  setId: uuid("set_id").references(() => productSetsTable.id, { onDelete: "restrict" }),
  items: jsonb("items").$type<{ productId: string; quantity: number }[]>(),
  updatedBy: uuid("updated_by").references(() => appUsersTable.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("delivery_set_overrides_set_idx").on(table.setId)]);
