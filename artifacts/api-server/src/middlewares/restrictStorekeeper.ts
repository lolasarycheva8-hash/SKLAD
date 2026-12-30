import type { NextFunction, Request, Response } from "express";

/**
 * Кладовщику доступны только листы загрузки. Список разрешённого, а не запрещённого:
 * новый раздел по умолчанию остаётся для него закрытым.
 */
export function restrictStorekeeper(req: Request, res: Response, next: NextFunction): void {
  if (req.appUser?.role !== "storekeeper") {
    next();
    return;
  }
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  const allowed =
    path === "/loading-sheets" || path.startsWith("/loading-sheets/") ||
    (req.method === "GET" && path === "/users/me") ||
    path === "/users/impersonation/return-url";
  if (allowed) {
    next();
    return;
  }
  res.status(403).json({ error: "Кладовщику доступны только листы загрузки" });
}
