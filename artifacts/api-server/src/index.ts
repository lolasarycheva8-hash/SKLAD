import { pool } from "@workspace/db";

import app from "./app";
import { backfillLegacyReviewAuthorNames } from "./lib/backfill-legacy-review-author-names";
import { archiveBadYearDeliveries } from "./lib/archive-bad-year-deliveries";
import { backfillAutumnOrderDeliveries } from "./lib/backfill-autumn-order-deliveries";
import { logger } from "./lib/logger";
import { applyPriceUpdate, seedPriceHistory } from "./lib/price-list-2026-12";
import { startProductionDeliveryUploadCleanupScheduler } from "./lib/delivery-upload-cleanup-runtime";
import {
  startBulkSiteImportSlowSignalRedelivery,
  startBulkSiteImportSlowWindowCleanup,
} from "./lib/bulk-site-import-slow-cleanup";
import {
  cleanupExpiredBulkSiteImportSlowWindows,
  dispatchBulkSiteImportSlowSignals,
} from "./lib/bulk-site-import-slow-store";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function main() {
  const autumnDeliveryCount = await backfillAutumnOrderDeliveries(pool);
  if (autumnDeliveryCount > 0) {
    logger.info({ count: autumnDeliveryCount }, "Backfilled approved autumn orders as undated deliveries");
  }
  const badYearCount = await archiveBadYearDeliveries(pool);
  if (badYearCount > 0) {
    logger.info({ count: badYearCount }, "Archived approved deliveries with a wrong year");
  }
  const backfilledLegacyReviewAuthorCount =
    await backfillLegacyReviewAuthorNames(pool);
  if (backfilledLegacyReviewAuthorCount > 0) {
    logger.info(
      { count: backfilledLegacyReviewAuthorCount },
      "Backfilled legacy review author names",
    );
  }

  const prices = await applyPriceUpdate();
  if (prices) {
    logger.info({ updated: prices.items.length, skipped: prices.skipped }, "Applied the 2026-12-01 price list");
  }

  const seededPrices = await seedPriceHistory();
  if (seededPrices > 0) {
    logger.info({ count: seededPrices }, "Started price history from the 2026-12-01 price list");
  }

  app.listen(port, (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }

    logger.info({ port }, "Server listening");
    startProductionDeliveryUploadCleanupScheduler();
    startBulkSiteImportSlowWindowCleanup({
      cleanup: cleanupExpiredBulkSiteImportSlowWindows,
      onError: () => logger.error("Failed to clean up bulk site import slow windows"),
    });
    startBulkSiteImportSlowSignalRedelivery({
      dispatch: () => dispatchBulkSiteImportSlowSignals(),
      // Do not log SQL errors: their bindings may contain sensitive values.
      onError: () => logger.error("Failed to deliver queued bulk site import slow signals"),
    });
  });
}

void main().catch((err) => {
  logger.error({ err }, "Failed to prepare the database before startup");
  process.exit(1);
});
