import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { appUsersTable } from "./app-users";

// Service keys for external bots (e.g. the MAX driver bot). Only a SHA-256
// hash of the secret is stored; the plain key is shown once on creation.
// A key acts with the permissions of actingUserId for logistics actions and
// on behalf of a driver (resolved by phone) for driver actions.
export const botApiKeysTable = pgTable(
  "bot_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    // Existing keys keep their pre-scope behavior when this is empty. Every
    // newly issued key is assigned an explicit least-privilege scope set.
    scopes: text("scopes").array().notNull().default([]),
    actingUserId: uuid("acting_user_id")
      .notNull()
      .references(() => appUsersTable.id, { onDelete: "restrict" }),
    createdBy: uuid("created_by").references(() => appUsersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("bot_api_keys_acting_user_idx").on(table.actingUserId)],
);

export type BotApiKey = typeof botApiKeysTable.$inferSelect;
