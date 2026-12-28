import type { NextFunction, Request, Response } from "express";
import { isDriverUser, isLogisticianRole } from "../lib/user-roles.ts";

export function requireInvoiceAccess(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const user = req.appUser;
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (user.role === "admin") {
    next();
    return;
  }
  if (isLogisticianRole(user.role) && !isDriverUser(user)) {
    next();
    return;
  }
  res
    .status(403)
    .json({ error: "Раздел доступен логисту, руководителю и администратору" });
}
