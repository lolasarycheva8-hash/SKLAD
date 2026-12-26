import type { Pool } from "pg";

// One-time correction approved by the user on 2026-12-26: five additional
// orders entered with year 0026/0027. Explicit ids only, never a date rule.
export const BAD_YEAR_TARGETS = [
  { deliveryId: "1549f45f-fae7-4569-b14f-e565dc988c40", orderId: "99700801-5247-486a-bd69-d90b32e60ffb" },
  { deliveryId: "21496e57-bd38-4cf6-aef8-34fba9aeecbd", orderId: "1fecd218-7a00-4be1-be35-025cee80b70c" },
  { deliveryId: "b456d6f6-2d9f-494e-83dd-cea77f52db16", orderId: "cd1c6caa-d86a-49d6-a91e-2e7c90a8db6c" },
  { deliveryId: "c6545670-4d71-4d24-89f4-8946379267e5", orderId: "1671330b-5922-44a6-8556-98156d3c4918" },
  { deliveryId: "c2d588bf-d712-4059-9c6b-4f50da79b65f", orderId: "d7d02427-5ef2-47a2-975c-be9e59cfc9ee" },
];

// Anything that happened to the row since approval makes it ineligible.
const ELIGIBLE_SQL = `
  SELECT to_jsonb(o) AS "order", to_jsonb(d) AS delivery,
    (SELECT coalesce(jsonb_agg(to_jsonb(i)), '[]'::jsonb) FROM order_items i WHERE i.order_id = o.id) AS items
  FROM deliveries d
  JOIN orders o ON o.id = d.order_id
  WHERE d.id = $1 AND o.id = $2
    AND d.planned_date < DATE '2025-01-01'
    AND d.actual_date IS NULL AND d.act_approved_at IS NULL
    AND d.archived_at IS NULL AND d.deletion_pending_at IS NULL
    AND o.is_paid = false AND o.fulfillment_delivery_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM delivery_photos p WHERE p.delivery_id = d.id)
    AND NOT EXISTS (SELECT 1 FROM deliveries c WHERE c.parent_delivery_id = d.id)
    AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
    AND NOT EXISTS (SELECT 1 FROM order_payments p WHERE p.order_id = o.id)
    AND NOT EXISTS (SELECT 1 FROM order_summary_members m WHERE m.order_id = o.id)
    AND NOT EXISTS (SELECT 1 FROM invoice_request_deliveries r WHERE r.delivery_id = d.id)
  FOR UPDATE OF d, o
`;

/** Archives the listed deliveries and deletes their orders. Safe to re-run. */
export async function archiveBadYearDeliveries(
  pool: Pool,
  targets: ReadonlyArray<{ deliveryId: string; orderId: string }> = BAD_YEAR_TARGETS,
): Promise<number> {
  const client = await pool.connect();
  let archived = 0;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    for (const { deliveryId, orderId } of targets) {
      const { rows } = await client.query(ELIGIBLE_SQL, [deliveryId, orderId]);
      if (!rows[0]) continue;
      // Full snapshot so that a deleted order can be restored by hand.
      await client.query(
        `INSERT INTO audit_log (user_email, user_name, method, entity, entity_id, path, status_code, meta)
         VALUES ('system', 'Исправление неверного года', 'DELETE', 'orders', $1, $2, 200, $3)`,
        [orderId, `/system/bad-year-deliveries/${deliveryId}`, JSON.stringify(rows[0])],
      );
      await client.query(
        `UPDATE deliveries SET order_id = NULL, archived_at = now(), archived_by_name = 'Исправление неверного года' WHERE id = $1`,
        [deliveryId],
      );
      await client.query("DELETE FROM order_items WHERE order_id = $1", [orderId]);
      await client.query("DELETE FROM orders WHERE id = $1", [orderId]);
      archived += 1;
    }
    await client.query("COMMIT");
    return archived;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
