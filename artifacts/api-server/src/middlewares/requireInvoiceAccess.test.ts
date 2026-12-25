import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { requireInvoiceAccess } from "./requireInvoiceAccess.ts";

function invoke(appUser: Request["appUser"]) {
  let nextCalled = false;
  let statusCode: number | undefined;
  let responseBody: unknown;
  const response = {
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(body: unknown) {
      responseBody = body;
      return response;
    },
  } as unknown as Response;
  requireInvoiceAccess(
    { appUser } as Request,
    response,
    (() => {
      nextCalled = true;
    }) as NextFunction,
  );
  return { nextCalled, statusCode, responseBody };
}

function user(
  role: "admin" | "driver" | "logistician" | "manager",
  isDriver = false,
) {
  return { role, isDriver } as Request["appUser"];
}

test("only administrators and non-field logistics roles can access invoices", () => {
  assert.equal(invoke(user("admin", true)).nextCalled, true);
  assert.equal(invoke(user("logistician")).nextCalled, true);
  assert.equal(invoke(user("manager")).nextCalled, true);

  const driverRole = invoke(user("driver"));
  const driverFlag = invoke(user("manager", true));
  assert.equal(driverRole.statusCode, 403);
  assert.equal(driverFlag.statusCode, 403);

  const unauthenticated = invoke(undefined);
  assert.equal(unauthenticated.statusCode, 401);
});
