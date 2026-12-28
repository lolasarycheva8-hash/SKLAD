import assert from "node:assert/strict";
import { test } from "node:test";
import type { Delivery } from "@workspace/api-client-react";
import { assignablePrimaryDeliveries } from "./additional-delivery-selection.ts";

function delivery(overrides: Partial<Delivery>): Delivery {
  return {
    id: "delivery",
    siteId: "site",
    siteName: "Магазин",
    siteAddress: "Адрес",
    driverUserId: null,
    driver: "Водитель",
    plannedDate: "2026-12-01",
    scheduleMonth: "2026-12",
    actualDate: null,
    actApprovedAt: null,
    actApprovedBy: null,
    workflowStatus: "planned",
    note: null,
    logisticianNote: null,
    status: "overdue",
    lagDays: 1,
    rescheduledFromDate: null,
    rescheduledBy: null,
    rescheduledAt: null,
    additionalOrderStatus: null,
    confirmReason: null,
    photosCount: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    archivedByName: null,
    ...overrides,
  };
}

test("additional order assignment includes overdue unfinished deliveries from both months only", () => {
  const candidates = assignablePrimaryDeliveries(
    [
      delivery({ id: "overdue", plannedDate: "2026-12-01" }),
      delivery({ id: "next-month", plannedDate: "2027-01-10", scheduleMonth: "2027-01" }),
      delivery({ id: "done", actualDate: "2026-12-05" }),
      delivery({ id: "other-site", siteId: "other" }),
      delivery({ id: "child", parentDeliveryId: "parent" }),
      delivery({ id: "extra-order", orderId: "order" }),
      delivery({ id: "archived", archivedAt: "2026-12-05T00:00:00.000Z" }),
      delivery({ id: "undated", plannedDate: null }),
      delivery({ id: "outside", plannedDate: "2027-02-10", scheduleMonth: "2027-02" }),
    ],
    "site",
    ["2026-12", "2027-01"],
  );

  assert.deepEqual(candidates.map((item) => item.id), ["overdue", "next-month"]);
});
