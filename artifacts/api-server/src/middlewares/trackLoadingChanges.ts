import type { NextFunction, Request, Response } from "express";
import { syncSentSheets } from "../lib/loading-sheets";

/**
 * После любого успешного изменения (график, заказ, набор, бот) дописывает историю
 * отправленных листов загрузки. Листы пишут свою историю сами.
 */
export function trackLoadingChanges(req: Request, res: Response, next: NextFunction): void {
  const reading = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
  if (!reading && !req.path.toLowerCase().startsWith("/loading-sheets")) {
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      const user = req.appUser;
      syncSentSheets(user?.name || user?.email || "Бот")
        .catch((error) => req.log?.error({ err: error }, "Failed to update loading sheet history"));
    });
  }
  next();
}
