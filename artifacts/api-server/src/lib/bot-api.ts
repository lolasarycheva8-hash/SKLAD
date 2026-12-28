import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response, Router } from "express";

import type { AuthenticatedAppUser } from "./user-roles.ts";

export const BOT_KEY_PREFIX = "lexi_bot_";

export const BOT_API_SCOPES = [
  "sites:read",
  "products:read",
  "deliveries:read",
  "orders:read",
  "additional_orders:create",
  "deliveries:comment",
  "deliveries:complete",
  "deliveries:act",
  "deliveries:reassign",
] as const;

export type BotApiScope = (typeof BOT_API_SCOPES)[number];

export const DEFAULT_BOT_API_SCOPES: BotApiScope[] = [
  "sites:read",
  "products:read",
  "deliveries:read",
  "orders:read",
  "additional_orders:create",
  "deliveries:comment",
];

/** Generates a new secret bot key and the values stored in the database. */
export function generateBotApiKey(): {
  key: string;
  keyHash: string;
  keyPrefix: string;
} {
  const key = `${BOT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { key, keyHash: hashBotApiKey(key), keyPrefix: key.slice(0, 14) };
}

export function hashBotApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function botKeyHashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Extracts the key from `Authorization: Bearer <key>` or `X-Api-Key`. */
export function readBotKeyFromRequest(req: Request): string | null {
  const header = req.get("authorization");
  if (header) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (match?.[1]?.startsWith(BOT_KEY_PREFIX)) return match[1];
  }
  const apiKey = req.get("x-api-key")?.trim();
  if (apiKey?.startsWith(BOT_KEY_PREFIX)) return apiKey;
  return null;
}

/**
 * Normalizes a phone number to digits in the Russian 7XXXXXXXXXX form so that
 * "+7 (900) 123-45-67", "8 900 123 45 67" and "9001234567" match each other.
 * Returns null when the value does not contain a plausible phone number.
 */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!value) return null;
  let digits = value.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) {
    digits = `7${digits.slice(1)}`;
  } else if (digits.length === 10) {
    digits = `7${digits}`;
  }
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

export type InternalRouteResult = { status: number; body: unknown };

/**
 * Runs one request through an existing API router in-process, as the given
 * user, and captures the JSON result instead of sending it. This lets the bot
 * API reuse the exact validation, locking and authorization of the web API.
 * Only suitable for routes that answer with res.status().json()/send().
 */
export function invokeInternalRoute(
  router: Router,
  parentReq: Request,
  parentRes: Response,
  options: {
    method: "GET" | "POST" | "PATCH";
    url: string;
    body?: unknown;
    appUser: AuthenticatedAppUser;
  },
): Promise<InternalRouteResult> {
  return new Promise((resolve, reject) => {
    const req = Object.create(parentReq) as Request;
    const res = Object.create(parentRes) as Response;
    let status = 200;
    let settled = false;
    const finish = (body: unknown) => {
      if (settled) return;
      settled = true;
      resolve({ status, body });
    };

    Object.assign(req, {
      method: options.method,
      url: options.url,
      originalUrl: `/api${options.url}`,
      baseUrl: "",
      body: options.body ?? {},
      params: {},
      appUser: options.appUser,
      authActor: undefined,
    });
    Object.assign(res, {
      status(code: number) {
        status = code;
        return res;
      },
      sendStatus(code: number) {
        status = code;
        finish(undefined);
        return res;
      },
      json(body: unknown) {
        finish(body);
        return res;
      },
      send(body: unknown) {
        finish(body);
        return res;
      },
      end() {
        finish(undefined);
        return res;
      },
      set() {
        return res;
      },
      header() {
        return res;
      },
      setHeader() {
        return res;
      },
    });

    try {
      router(req, res, (error?: unknown) => {
        if (settled) return;
        if (error) {
          settled = true;
          reject(error);
          return;
        }
        status = 404;
        finish({ error: "Метод не найден" });
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
  });
}

export function errorMessageFrom(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const value = (body as { error: unknown }).error;
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}
