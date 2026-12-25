import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { botApiKeysTable } from "./bot-api-keys";

/**
 * Idempotency ledger for externally-triggered bot mutations. Message IDs are
 * scoped to a key and operation so one MAX message can safely be retried.
 */
export const botApiRequestsTable = pgTable(
  "bot_api_requests",
  {
    botKeyId: uuid("bot_key_id")
      .notNull()
      .references(() => botApiKeysTable.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    messageId: text("message_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    resourceId: uuid("resource_id"),
    relatedResourceId: uuid("related_resource_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "bot_api_requests_pk",
      columns: [table.botKeyId, table.operation, table.messageId],
    }),
    index("bot_api_requests_resource_idx").on(table.resourceId),
  ],
);

export type BotApiRequest = typeof botApiRequestsTable.$inferSelect;
