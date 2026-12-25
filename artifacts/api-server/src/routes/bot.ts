import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { and, asc, eq, inArray, isNull, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod/v4";
import { createHash } from "node:crypto";
import {
  db,
  appUsersTable,
  auditLogTable,
  botApiKeysTable,
  botApiRequestsTable,
  clientsTable,
  deliveriesTable,
  deliveryTypesTable,
  orderItemsTable,
  ordersTable,
  productsTable,
  sitesTable,
} from "@workspace/db";

import deliveriesRouter from "./deliveries";
import storageRouter from "./storage";
import {
  errorMessageFrom,
  hashBotApiKey,
  invokeInternalRoute,
  normalizePhone,
  readBotKeyFromRequest,
  BOT_API_SCOPES,
  type BotApiScope,
} from "../lib/bot-api";
import { canEditDeliveries, isDateInPlannedMonth } from "../lib/delivery-acts";
import {
  computeStatus,
  currentMonth,
  deliveryDtoEnrichmentMap,
  photosCountMap,
  todayLocalISO,
} from "../lib/deliveries";
import { isRealIsoDate } from "../lib/delivery-act-download";
import { isDriverUser, normalizeAppUser, type AuthenticatedAppUser } from "../lib/user-roles";

/**
 * Service API for external bots (MAX driver bot). Mounted before Clerk auth;
 * every request must carry a bot key issued by an administrator. Writes are
 * delegated in-process to the regular web API routes so that business rules,
 * locks and permission checks stay in one place.
 */

type BotContext = {
  keyId: string;
  keyName: string;
  scopes: string[];
  legacyScopes: boolean;
  actingUser: AuthenticatedAppUser;
};

const LEGACY_BOT_API_SCOPES = [...BOT_API_SCOPES];

declare global {
  namespace Express {
    interface Request {
      bot?: BotContext;
    }
  }
}

const router: IRouter = Router();
const PREFIX = "/bot/v1";
const LAST_USED_REFRESH_MS = 60_000;

function sendError(
  res: Response,
  status: number,
  error: string,
  code?: string,
): void {
  res.status(status).json(code ? { error, code } : { error });
}

async function authenticateBot(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const key = readBotKeyFromRequest(req);
  if (!key) {
    sendError(res, 401, "Нужен ключ доступа бота", "BOT_KEY_REQUIRED");
    return;
  }
  const [row] = await db
    .select({ key: botApiKeysTable, user: appUsersTable })
    .from(botApiKeysTable)
    .innerJoin(appUsersTable, eq(botApiKeysTable.actingUserId, appUsersTable.id))
    .where(eq(botApiKeysTable.keyHash, hashBotApiKey(key)))
    .limit(1);
  if (!row || row.key.revokedAt) {
    sendError(res, 401, "Ключ доступа недействителен или отозван", "BOT_KEY_INVALID");
    return;
  }
  const actingUser = normalizeAppUser(row.user);
  if (!canEditDeliveries(actingUser)) {
    sendError(
      res,
      403,
      "Сотрудник, к которому привязан ключ, больше не может изменять график доставок",
      "BOT_KEY_USER_FORBIDDEN",
    );
    return;
  }
  if (
    !row.key.lastUsedAt ||
    Date.now() - row.key.lastUsedAt.getTime() > LAST_USED_REFRESH_MS
  ) {
    void db
      .update(botApiKeysTable)
      .set({ lastUsedAt: new Date() })
      .where(eq(botApiKeysTable.id, row.key.id))
      .catch((err) => req.log?.warn({ err }, "Failed to update bot key usage"));
  }
  req.bot = {
    keyId: row.key.id,
    keyName: row.key.name,
    scopes: row.key.scopes.length ? row.key.scopes : LEGACY_BOT_API_SCOPES,
    legacyScopes: row.key.scopes.length === 0,
    actingUser,
  };
  next();
}

function requireBotScope(
  req: Request,
  res: Response,
  scope: BotApiScope,
): boolean {
  if (req.bot?.scopes.includes(scope)) return true;
  sendError(res, 403, "У ключа бота нет этого разрешения", "BOT_SCOPE_FORBIDDEN");
  return false;
}

router.use(PREFIX, (req, res, next) => {
  authenticateBot(req, res, next).catch(next);
});

async function findDriverByPhone(
  phone: unknown,
): Promise<
  | { ok: true; driver: AuthenticatedAppUser }
  | { ok: false; status: number; error: string; code: string }
> {
  const normalized = typeof phone === "string" ? normalizePhone(phone) : null;
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      error: "Укажите телефон водителя",
      code: "PHONE_REQUIRED",
    };
  }
  const candidates = await db
    .select()
    .from(appUsersTable)
    .where(isNotNull(appUsersTable.phone));
  const matches = candidates
    .map(normalizeAppUser)
    .filter(
      (user) => isDriverUser(user) && normalizePhone(user.phone) === normalized,
    );
  if (matches.length === 0) {
    return {
      ok: false,
      status: 404,
      error: "Водитель с таким телефоном не найден в ЛексиТД",
      code: "DRIVER_NOT_FOUND",
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: "Этот телефон указан у нескольких водителей; исправьте данные в разделе «Пользователи»",
      code: "DRIVER_PHONE_AMBIGUOUS",
    };
  }
  return { ok: true, driver: matches[0]! };
}

async function loadBotDeliveries(
  where: SQL | undefined,
  options: { excludeUnconfirmedAdditionalOrders?: boolean } = {},
) {
  const rows = await db
    .select({
      delivery: deliveriesTable,
      site: {
        id: sitesTable.id,
        name: sitesTable.name,
        address: sitesTable.address,
        branch: sitesTable.branch,
        storeCode: sitesTable.storeCode,
        deliveryType: sitesTable.deliveryType,
      },
      driverName: appUsersTable.name,
      driverEmail: appUsersTable.email,
      driverPhone: appUsersTable.phone,
      orderNote: ordersTable.note,
    })
    .from(deliveriesTable)
    .innerJoin(sitesTable, eq(deliveriesTable.siteId, sitesTable.id))
    .leftJoin(appUsersTable, eq(deliveriesTable.driverUserId, appUsersTable.id))
    .leftJoin(ordersTable, eq(deliveriesTable.orderId, ordersTable.id))
    .where(where)
    .orderBy(sql`${deliveriesTable.plannedDate} asc nulls last`, asc(sitesTable.name));
  const counts = await photosCountMap(rows.map((row) => row.delivery.id));
  const enrichment = await deliveryDtoEnrichmentMap(
    rows.map((row) => row.delivery.id),
    options,
  );
  return rows.map(({ delivery, site, driverName, driverEmail, driverPhone, orderNote }) => {
    const { status } = computeStatus(delivery.plannedDate, delivery.actualDate);
    const workflowStatus = delivery.actApprovedAt
      ? "closed"
      : delivery.actualDate
        ? "done"
        : "planned";
    return {
      id: delivery.id,
      orderId: delivery.orderId,
      parentDeliveryId: delivery.parentDeliveryId,
      chatText: orderNote,
      storeCode: site.storeCode,
      siteId: site.id,
      siteName: site.name,
      address: site.address,
      branch: site.branch,
      plannedDate: delivery.plannedDate,
      scheduleMonth: delivery.scheduleMonth,
      actualDate: delivery.actualDate,
      deliveryType: delivery.deliveryType ?? site.deliveryType,
      additionalOrderStatus: delivery.additionalOrderStatus ?? null,
      confirmReason: delivery.confirmReason ?? null,
      rejectReason: delivery.rejectReason ?? null,
      driverUserId: delivery.driverUserId,
      driverName: delivery.driverUserId ? driverName || driverEmail || null : null,
      driverPhone: delivery.driverUserId ? driverPhone : null,
      status,
      workflowStatus,
      actsCount: counts.get(delivery.id) ?? 0,
      items: enrichment.get(delivery.id)?.additionalOrderItems ?? [],
      actStatus:
        counts.get(delivery.id)
          ? delivery.actApprovedAt
            ? "approved"
            : "received"
          : delivery.actualDate
            ? "pending"
            : "not_uploaded",
      isAdditional: delivery.parentDeliveryId !== null || delivery.orderId !== null,
      logisticianNote: delivery.logisticianNote,
      driverNote: delivery.note,
    };
  });
}

async function loadBotDelivery(id: string) {
  const [delivery] = await loadBotDeliveries(
    and(eq(deliveriesTable.id, id), isNull(deliveriesTable.archivedAt)),
  );
  return delivery ?? null;
}

async function recordBotAudit(
  req: Request,
  entityId: string | null,
  statusCode: number,
  meta: Record<string, unknown>,
): Promise<void> {
  const bot = req.bot!;
  try {
    await db.insert(auditLogTable).values({
      userId: bot.actingUser.id,
      userEmail: bot.actingUser.email,
      userName: `Бот «${bot.keyName}»`,
      method: req.method,
      entity: "bot",
      entityId,
      path: req.originalUrl.split("?")[0] ?? req.originalUrl,
      statusCode,
      meta: { botKeyId: bot.keyId, ...meta },
    });
  } catch (err) {
    req.log?.error({ err }, "Failed to write bot audit entry");
  }
}

const dateSchema = z
  .string()
  .refine(isRealIsoDate, "Дата должна быть в формате ГГГГ-ММ-ДД");
const dateTimeSchema = z.string().datetime({ offset: true });
const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Месяц должен быть в формате ГГГГ-ММ");
const uuidSchema = z.string().uuid();

function stableMessageUuid(keyId: string, operation: string, messageId: string): string {
  const bytes = createHash("sha256")
    .update(`${keyId}\0${operation}\0${messageId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function hashBotPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function findBotRequest(
  keyId: string,
  operation: string,
  messageId: string,
) {
  return db
    .select()
    .from(botApiRequestsTable)
    .where(
      and(
        eq(botApiRequestsTable.botKeyId, keyId),
        eq(botApiRequestsTable.operation, operation),
        eq(botApiRequestsTable.messageId, messageId),
      ),
    )
    .limit(1)
    .then(([row]) => row);
}

function validationError(res: Response, error: z.ZodError): void {
  sendError(
    res,
    400,
    error.issues.map((issue) => issue.message).join("; "),
    "VALIDATION_ERROR",
  );
}

function deliveryIdFrom(req: Request, res: Response): string | null {
  const parsed = uuidSchema.safeParse(req.params.id);
  if (!parsed.success) {
    sendError(res, 400, "Некорректный идентификатор доставки", "VALIDATION_ERROR");
    return null;
  }
  return parsed.data;
}

// --- Reference -----------------------------------------------------------

router.get(`${PREFIX}/me`, (req, res) => {
  const bot = req.bot!;
  res.json({
    keyName: bot.keyName,
    actingUser: {
      id: bot.actingUser.id,
      name: bot.actingUser.name ?? bot.actingUser.email,
    },
    today: todayLocalISO(),
  });
});

router.get(`${PREFIX}/delivery-types`, async (_req, res) => {
  if (!requireBotScope(_req, res, "additional_orders:create")) return;
  const rows = await db
    .select({ name: deliveryTypesTable.name })
    .from(deliveryTypesTable)
    .orderBy(asc(deliveryTypesTable.name));
  res.json(rows.map((row) => row.name));
});

// Read-only catalogs used to reconcile entities extracted from chat.
router.get(`${PREFIX}/sites`, async (req, res) => {
  if (!requireBotScope(req, res, "sites:read")) return;
  const query = z.object({ search: z.string().trim().max(200).optional() }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const search = query.data.search;
  const rows = await db
    .select({
      id: sitesTable.id,
      storeCode: sitesTable.storeCode,
      name: sitesTable.name,
      address: sitesTable.address,
      branch: sitesTable.branch,
      client: sitesTable.client,
    })
    .from(sitesTable)
    .where(
      search
        ? sql`(${sitesTable.storeCode} ilike ${`%${search}%`} or ${sitesTable.name} ilike ${`%${search}%`} or ${sitesTable.address} ilike ${`%${search}%`})`
        : undefined,
    )
    .orderBy(asc(sitesTable.name))
    .limit(1000);
  res.json(rows);
});

router.get(`${PREFIX}/site-deliveries`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:read")) return;
  const query = z.object({
    siteId: uuidSchema,
    month: monthSchema,
  }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const [site] = await db
    .select({
      id: sitesTable.id,
      storeCode: sitesTable.storeCode,
      name: sitesTable.name,
    })
    .from(sitesTable)
    .where(eq(sitesTable.id, query.data.siteId))
    .limit(1);
  if (!site) return sendError(res, 404, "Объект не найден", "SITE_NOT_FOUND");
  const deliveries = await loadBotDeliveries(
    and(
      eq(deliveriesTable.siteId, site.id),
      sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM')) = ${query.data.month}`,
      isNull(deliveriesTable.archivedAt),
    ),
  );
  res.json({ site, month: query.data.month, deliveries });
});

router.get(`${PREFIX}/products`, async (req, res) => {
  if (!requireBotScope(req, res, "products:read")) return;
  const query = z.object({ search: z.string().trim().max(200).optional() }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const search = query.data.search;
  const rows = await db
    .select({
      id: productsTable.id,
      sku: productsTable.sku,
      name: productsTable.name,
      unit: productsTable.unit,
    })
    .from(productsTable)
    .where(
      search
        ? sql`(${productsTable.sku} ilike ${`%${search}%`} or ${productsTable.name} ilike ${`%${search}%`})`
        : undefined,
    )
    .orderBy(asc(productsTable.name))
    .limit(1000);
  res.json(rows);
});

// --- 1. Driver deliveries for a date --------------------------------------

const driverDeliveriesQuery = z.object({
  phone: z.string().min(1, "Укажите телефон водителя"),
  date: dateSchema.optional(),
});

router.get(`${PREFIX}/driver/deliveries`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:read")) return;
  const query = driverDeliveriesQuery.safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const driver = await findDriverByPhone(query.data.phone);
  if (!driver.ok) return sendError(res, driver.status, driver.error, driver.code);
  const date = query.data.date ?? todayLocalISO();
  res.json({
    date,
    driver: { id: driver.driver.id, name: driver.driver.name ?? driver.driver.email },
    deliveries: await loadBotDeliveries(
      and(
        eq(deliveriesTable.driverUserId, driver.driver.id),
        eq(deliveriesTable.plannedDate, date),
        isNull(deliveriesTable.archivedAt),
        or(
          isNull(deliveriesTable.additionalOrderStatus),
          eq(deliveriesTable.additionalOrderStatus, "confirmed"),
        ),
      ),
      { excludeUnconfirmedAdditionalOrders: true },
    ),
  });
});

// Daily fleet summary, including all drivers and undelivered stops.
router.get(`${PREFIX}/deliveries`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:read")) return;
  const query = z.object({ date: dateSchema }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const rows = await db
    .select({ delivery: deliveriesTable, site: sitesTable, driver: appUsersTable })
    .from(deliveriesTable)
    .innerJoin(sitesTable, eq(deliveriesTable.siteId, sitesTable.id))
    .leftJoin(appUsersTable, eq(deliveriesTable.driverUserId, appUsersTable.id))
    .where(
      and(
        eq(deliveriesTable.plannedDate, query.data.date),
        isNull(deliveriesTable.archivedAt),
        or(
          isNull(deliveriesTable.additionalOrderStatus),
          eq(deliveriesTable.additionalOrderStatus, "confirmed"),
        ),
      ),
    )
    .orderBy(asc(sitesTable.name));
  const deliveries = await loadBotDeliveries(
    and(
      eq(deliveriesTable.plannedDate, query.data.date),
      isNull(deliveriesTable.archivedAt),
      or(
        isNull(deliveriesTable.additionalOrderStatus),
        eq(deliveriesTable.additionalOrderStatus, "confirmed"),
      ),
    ),
    { excludeUnconfirmedAdditionalOrders: true },
  );
  const byDriver = new Map<
    string,
    { driverUserId: string | null; driverName: string; planned: number; done: number }
  >();
  for (const row of rows) {
    const id = row.delivery.driverUserId;
    const name = row.driver?.name || row.driver?.email || "Не назначен";
    const key = id ?? "__unassigned__";
    const summary = byDriver.get(key) ?? {
      driverUserId: id,
      driverName: name,
      planned: 0,
      done: 0,
    };
    summary.planned += 1;
    if (row.delivery.actualDate) summary.done += 1;
    byDriver.set(key, summary);
  }
  res.json({
    date: query.data.date,
    planned: deliveries.length,
    done: deliveries.filter((delivery) => delivery.actualDate !== null).length,
    byDriver: [...byDriver.values()].sort((a, b) =>
      a.driverName.localeCompare(b.driverName, "ru"),
    ),
    deliveries,
  });
});

// --- 2. Find deliveries by store code ---------------------------------------

const searchQuery = z.object({
  storeCode: z.string().trim().min(1, "Укажите код магазина"),
  date: dateSchema.optional(),
  month: monthSchema.optional(),
  phone: z.string().optional(),
});

router.get(`${PREFIX}/deliveries/search`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:read")) return;
  const query = searchQuery.safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const [site] = await db
    .select({ id: sitesTable.id })
    .from(sitesTable)
    .where(eq(sitesTable.storeCode, query.data.storeCode));
  if (!site) {
    return sendError(res, 404, "Магазин с таким кодом не найден", "STORE_NOT_FOUND");
  }
  const conditions: SQL[] = [
    eq(deliveriesTable.siteId, site.id),
    isNull(deliveriesTable.archivedAt),
  ];
  if (query.data.date) {
    conditions.push(eq(deliveriesTable.plannedDate, query.data.date));
  } else {
    const month = query.data.month ?? currentMonth();
    conditions.push(
      sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM')) = ${month}`,
    );
  }
  if (query.data.phone) {
    const driver = await findDriverByPhone(query.data.phone);
    if (!driver.ok) return sendError(res, driver.status, driver.error, driver.code);
    conditions.push(eq(deliveriesTable.driverUserId, driver.driver.id));
    conditions.push(
      or(
        isNull(deliveriesTable.additionalOrderStatus),
        eq(deliveriesTable.additionalOrderStatus, "confirmed"),
      )!,
    );
  }
  res.json(
    await loadBotDeliveries(and(...conditions), {
      excludeUnconfirmedAdditionalOrders: Boolean(query.data.phone),
    }),
  );
});

router.get(`${PREFIX}/orders/search`, async (req, res) => {
  if (!requireBotScope(req, res, "orders:read")) return;
  const query = z.object({
    siteId: uuidSchema.optional(),
    storeCode: z.string().trim().min(1).max(100).optional(),
    month: monthSchema.optional(),
  }).refine((value) => Boolean(value.siteId || value.storeCode), {
    message: "Укажите siteId или storeCode",
  }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const siteFilter = query.data.siteId
    ? eq(sitesTable.id, query.data.siteId)
    : eq(sitesTable.storeCode, query.data.storeCode!);
  const [site] = await db
    .select({
      id: sitesTable.id,
      storeCode: sitesTable.storeCode,
      name: sitesTable.name,
    })
    .from(sitesTable)
    .where(siteFilter)
    .limit(1);
  if (!site) return sendError(res, 404, "Объект не найден", "SITE_NOT_FOUND");
  const conditions: SQL[] = [eq(ordersTable.siteId, site.id)];
  if (query.data.month) {
    conditions.push(
      sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM'), ${ordersTable.plannedMonth}) = ${query.data.month}`,
    );
  }
  const rows = await db
    .select({
      order: ordersTable,
      delivery: deliveriesTable,
      productId: orderItemsTable.productId,
      productName: productsTable.name,
      quantity: orderItemsTable.quantity,
      price: orderItemsTable.price,
    })
    .from(ordersTable)
    .leftJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .leftJoin(orderItemsTable, eq(orderItemsTable.orderId, ordersTable.id))
    .leftJoin(productsTable, eq(productsTable.id, orderItemsTable.productId))
    .where(and(...conditions))
    .orderBy(sql`${ordersTable.createdAt} desc`, asc(ordersTable.id));
  const grouped = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    let order = grouped.get(row.order.id);
    if (!order) {
      order = {
        id: row.order.id,
        siteId: site.id,
        siteName: site.name,
        createdAt: row.order.createdAt,
        note: row.order.note,
        source: {
          chat: row.order.sourceChat,
          author: row.order.sourceAuthor,
          messageAt: row.order.sourceMessageAt,
          messageId: row.order.sourceMessageId,
          text: row.order.sourceText,
        },
        delivery: row.delivery
          ? {
              id: row.delivery.id,
              plannedDate: row.delivery.plannedDate,
              actualDate: row.delivery.actualDate,
              driverUserId: row.delivery.driverUserId,
              additionalOrderStatus: row.delivery.additionalOrderStatus ?? null,
              confirmReason: row.delivery.confirmReason ?? null,
              rejectReason: row.delivery.rejectReason ?? null,
            }
          : null,
        items: [],
      };
      grouped.set(row.order.id, order);
    }
    if (row.productId) {
      (order.items as unknown[]).push({
        productId: row.productId,
        productName: row.productName,
        quantity: Number(row.quantity),
        price: Number(row.price),
      });
    }
  }
  res.json([...grouped.values()]);
});

// --- 3. Act upload and completion ------------------------------------------

const uploadUrlBody = z.object({
  phone: z.string().min(1, "Укажите телефон водителя"),
  fileName: z.string().trim().min(1, "Укажите имя файла"),
  size: z.number().int().positive("Укажите размер файла в байтах"),
  contentType: z.string().trim().min(1, "Укажите тип файла"),
});

router.post(`${PREFIX}/deliveries/:id/act-upload-url`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:act")) return;
  const deliveryId = deliveryIdFrom(req, res);
  if (!deliveryId) return;
  const body = uploadUrlBody.safeParse(req.body);
  if (!body.success) return validationError(res, body.error);
  const driver = await findDriverByPhone(body.data.phone);
  if (!driver.ok) return sendError(res, driver.status, driver.error, driver.code);
  const delivery = await loadBotDelivery(deliveryId);
  if (!delivery) return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
  if (delivery.driverUserId !== driver.driver.id) {
    return sendError(res, 403, "Это доставка другого водителя", "NOT_DRIVER_DELIVERY");
  }
  if (
    delivery.additionalOrderStatus === "pending_confirmation" ||
    delivery.additionalOrderStatus === "rejected"
  ) {
    return sendError(
      res,
      409,
      "Дополнительный заказ нельзя включить в маршрут до подтверждения логистом",
      "ADDITIONAL_ORDER_NOT_CONFIRMED",
    );
  }

  const result = await invokeInternalRoute(storageRouter, req, res, {
    method: "POST",
    url: "/storage/uploads/request-url",
    appUser: driver.driver,
    body: {
      deliveryId,
      name: body.data.fileName,
      size: body.data.size,
      contentType: body.data.contentType,
    },
  });
  if (result.status !== 200) {
    return sendError(
      res,
      result.status,
      errorMessageFrom(result.body, "Не удалось получить ссылку для загрузки"),
    );
  }
  const { uploadURL, objectPath } = result.body as {
    uploadURL: string;
    objectPath: string;
  };
  res.json({ uploadUrl: uploadURL, objectPath, method: "PUT" });
});

const deliveryCommentBody = z.object({
  comment: z.string().trim().min(1).max(4000),
  messageId: z.string().trim().min(1).max(255).optional(),
});

router.post(`${PREFIX}/deliveries/:id/comment`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:comment")) return;
  const deliveryId = deliveryIdFrom(req, res);
  if (!deliveryId) return;
  const body = deliveryCommentBody.safeParse(req.body);
  if (!body.success) return validationError(res, body.error);
  const payloadHash = hashBotPayload({ deliveryId, comment: body.data.comment });
  const messageId = body.data.messageId;
  if (messageId) {
    const previous = await findBotRequest(req.bot!.keyId, "delivery_comment", messageId);
    if (previous) {
      if (previous.payloadHash !== payloadHash) {
        return sendError(res, 409, "ID сообщения уже использован для другого комментария", "MESSAGE_ID_CONFLICT");
      }
      const delivery = await loadBotDelivery(deliveryId);
      if (!delivery) return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
      return res.json({ delivery, alreadyAdded: true });
    }
  }
  const result = await db.transaction(async (tx) => {
    const [delivery] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for("update")
      .limit(1);
    if (!delivery || delivery.archivedAt) return { kind: "not-found" as const };
    if (delivery.deletionPendingAt) return { kind: "unavailable" as const };
    if (messageId) {
      const [known] = await tx
        .select()
        .from(botApiRequestsTable)
        .where(
          and(
            eq(botApiRequestsTable.botKeyId, req.bot!.keyId),
            eq(botApiRequestsTable.operation, "delivery_comment"),
            eq(botApiRequestsTable.messageId, messageId),
          ),
        )
        .limit(1);
      if (known) {
        return known.payloadHash === payloadHash
          ? { kind: "retry" as const }
          : { kind: "conflict" as const };
      }
    }
    const stamp = new Date().toISOString();
    const line = `[Бот развоза · ${stamp}] ${body.data.comment}`;
    const logisticianNote = delivery.logisticianNote
      ? `${delivery.logisticianNote}\n${line}`
      : line;
    await tx
      .update(deliveriesTable)
      .set({ logisticianNote })
      .where(eq(deliveriesTable.id, deliveryId));
    if (messageId) {
      await tx.insert(botApiRequestsTable).values({
        botKeyId: req.bot!.keyId,
        operation: "delivery_comment",
        messageId,
        payloadHash,
        resourceId: deliveryId,
      });
    }
    return { kind: "created" as const };
  });
  if (result.kind === "not-found") {
    return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
  }
  if (result.kind === "unavailable") {
    return sendError(res, 409, "Доставка готовится к удалению", "DELIVERY_UNAVAILABLE");
  }
  if (result.kind === "conflict") {
    return sendError(res, 409, "ID сообщения уже использован для другого комментария", "MESSAGE_ID_CONFLICT");
  }
  if (result.kind === "created") {
    await recordBotAudit(req, deliveryId, 200, {
      action: "comment",
      messageId: messageId ?? null,
    });
  }
  const delivery = await loadBotDelivery(deliveryId);
  if (!delivery) return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
  res.json({ delivery, alreadyAdded: result.kind === "retry" });
});

const doneBody = z.object({
  phone: z.string().min(1, "Укажите телефон водителя"),
  messageId: z.string().trim().min(1).max(255).optional(),
  requestId: z.string().trim().min(1).max(255).optional(),
  objectPath: z.string().trim().min(1).optional(),
  fileName: z.string().trim().min(1).max(200).optional(),
  actualDate: dateSchema.optional(),
}).refine((body) => body.messageId || body.requestId, {
  message: "Укажите ID сообщения MAX для защиты от повтора",
});

router.post(`${PREFIX}/deliveries/:id/done`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:complete")) return;
  const deliveryId = deliveryIdFrom(req, res);
  if (!deliveryId) return;
  const body = doneBody.safeParse(req.body);
  if (!body.success) return validationError(res, body.error);
  const messageId = body.data.messageId ?? body.data.requestId!;
  const operation = body.data.objectPath ? "done_with_act" : "done";
  const driver = await findDriverByPhone(body.data.phone);
  if (!driver.ok) return sendError(res, driver.status, driver.error, driver.code);
  const payload = {
    deliveryId,
    actualDate: body.data.actualDate ?? null,
    objectPath: body.data.objectPath ?? null,
  };
  const payloadHash = hashBotPayload(payload);
  const previousRequest = await findBotRequest(req.bot!.keyId, operation, messageId);
  if (previousRequest) {
    if (previousRequest.payloadHash !== payloadHash) {
      return sendError(res, 409, "ID сообщения уже использован для другого запроса", "MESSAGE_ID_CONFLICT");
    }
    const previousDelivery = await loadBotDelivery(deliveryId);
    if (!previousDelivery) {
      return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
    }
    if (previousDelivery.driverUserId !== driver.driver.id) {
      return sendError(res, 403, "Это доставка другого водителя", "NOT_DRIVER_DELIVERY");
    }
    return res.json({ delivery: previousDelivery, alreadyDone: true });
  }

  const before = await loadBotDelivery(deliveryId);
  if (!before) return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
  if (before.driverUserId !== driver.driver.id) {
    return sendError(res, 403, "Это доставка другого водителя", "NOT_DRIVER_DELIVERY");
  }
  if (
    before.additionalOrderStatus === "pending_confirmation" ||
    before.additionalOrderStatus === "rejected"
  ) {
    return sendError(
      res,
      409,
      "Дополнительный заказ ещё не подтверждён логистом",
      "ADDITIONAL_ORDER_NOT_CONFIRMED",
    );
  }
  if (!before.plannedDate) {
    return sendError(res, 409, "Сначала назначьте плановую дату доставки", "DELIVERY_UNDATED");
  }
  const actualDate = body.data.actualDate ?? before.actualDate ?? todayLocalISO();
  if (
    actualDate > todayLocalISO() ||
    !isDateInPlannedMonth(before.plannedDate, actualDate, before.scheduleMonth)
  ) {
    return sendError(
      res,
      400,
      "Фактическая дата должна быть не позже сегодняшнего дня и входить в месяц плана",
      "INVALID_ACTUAL_DATE",
    );
  }

  if (body.data.objectPath) {
    const result = await invokeInternalRoute(deliveriesRouter, req, res, {
      method: "POST",
      url: `/deliveries/${deliveryId}/photos`,
      appUser: driver.driver,
      body: {
        objectPath: body.data.objectPath,
        fileName: body.data.fileName ?? "Акт доставки",
        mimeType: "application/octet-stream",
        confirmedActualDate: actualDate,
      },
    });
    const isRetry =
      result.status === 409 &&
      errorMessageFrom(result.body, "") === "Этот файл уже прикреплён" &&
      before.actualDate !== null;
    if (result.status !== 201 && !isRetry) {
      return sendError(
        res,
        result.status,
        errorMessageFrom(result.body, "Не удалось прикрепить акт"),
      );
    }
    await db
      .insert(botApiRequestsTable)
      .values({
        botKeyId: req.bot!.keyId,
        operation: "done_with_act",
        messageId,
        payloadHash,
        resourceId: deliveryId,
      })
      .onConflictDoNothing();
    if (!isRetry) {
      await recordBotAudit(req, deliveryId, 200, {
        action: "done_with_act",
        messageId,
        driverUserId: driver.driver.id,
        actualDate,
        objectPath: body.data.objectPath,
      });
    }
    return res.json({ delivery: await loadBotDelivery(deliveryId), alreadyDone: isRetry });
  }

  const outcome = await db.transaction(async (tx) => {
    const [known] = await tx
      .select()
      .from(botApiRequestsTable)
      .where(
        and(
          eq(botApiRequestsTable.botKeyId, req.bot!.keyId),
          eq(botApiRequestsTable.operation, "done"),
          eq(botApiRequestsTable.messageId, messageId),
        ),
      )
      .limit(1);
    if (known) {
      return known.payloadHash === payloadHash
        ? { kind: "retry" as const }
        : { kind: "message-conflict" as const };
    }
    const [updated] = await tx
      .update(deliveriesTable)
      .set({ actualDate, actApprovedAt: null, actApprovedBy: null })
      .where(
        and(
          eq(deliveriesTable.id, deliveryId),
          eq(deliveriesTable.driverUserId, driver.driver.id),
          isNull(deliveriesTable.archivedAt),
          isNull(deliveriesTable.actualDate),
          isNull(deliveriesTable.deletionPendingAt),
          isNull(deliveriesTable.actApprovedAt),
        ),
      )
      .returning({ id: deliveriesTable.id });
    if (!updated) return { kind: "already-completed" as const };
    await tx.insert(botApiRequestsTable).values({
      botKeyId: req.bot!.keyId,
      operation: "done",
      messageId,
      payloadHash,
      resourceId: deliveryId,
    });
    return { kind: "updated" as const };
  });
  if (outcome.kind === "message-conflict") {
    return sendError(res, 409, "ID сообщения уже использован для другого запроса", "MESSAGE_ID_CONFLICT");
  }
  if (outcome.kind === "already-completed") {
    return sendError(res, 409, "Доставка уже отмечена выполненной; используйте новый ID сообщения", "DELIVERY_ALREADY_DONE");
  }
  if (outcome.kind === "updated") {
    await recordBotAudit(req, deliveryId, 200, {
      action: "done_without_act",
      messageId,
      driverUserId: driver.driver.id,
      actualDate,
      actStatus: "pending",
    });
  }
  return res.json({ delivery: await loadBotDelivery(deliveryId), alreadyDone: outcome.kind === "retry" });
});

// --- 4. Additional order on a site ------------------------------------------

function nextCalendarMonth(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year!, monthNumber!, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
}

function daysBeforeIsoDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - days);
  return value.toISOString().slice(0, 10);
}

const additionalOrderBody = z.object({
  storeCode: z.string().trim().min(1).optional(),
  siteId: uuidSchema.optional(),
  siteName: z.string().trim().min(1).max(200).optional(),
  plannedDate: dateSchema.nullable().optional(),
  scheduleMonth: monthSchema.optional(),
  deliveryType: z.string().trim().min(1).optional(),
  driverPhone: z.string().optional(),
  chatText: z.string().max(4000).optional(),
  comment: z.string().max(4000).optional(),
  needsConfirmation: z.boolean().optional(),
  confirmReason: z.string().trim().min(1).max(1000).nullable().optional(),
  sourceChat: z.string().trim().min(1).max(255).optional(),
  sourceAuthor: z.string().trim().min(1).max(255).optional(),
  sourceMessageAt: dateTimeSchema.optional(),
  items: z.array(
    z.object({
      productId: uuidSchema,
      quantity: z.number().positive().max(9_999_999_999.99)
        .refine((quantity) => Number.isInteger(quantity * 100), "Количество допускает не более двух знаков после запятой"),
    }),
  ).min(1).max(100),
  messageId: z.string().trim().min(1).max(255).optional(),
  requestId: z.string().trim().min(1).max(200).optional(),
}).refine(
  (body) => Boolean(body.storeCode || body.siteId || body.siteName),
  { message: "Укажите код магазина, siteId или точное название магазина" },
).refine(
  (body) => Boolean(body.messageId || body.requestId),
  { message: "Укажите ID сообщения MAX для защиты от повтора" },
).refine(
  (body) => body.chatText !== undefined || body.comment !== undefined,
  { message: "Передайте исходный текст сообщения из чата" },
).refine(
  (body) => new Set(body.items.map((item) => item.productId)).size === body.items.length,
  { message: "Один товар нельзя передавать в нескольких строках" },
).refine(
  (body) => body.needsConfirmation !== true || Boolean(body.confirmReason),
  { message: "Укажите причину подтверждения допзаказа" },
).refine(
  (body) => body.needsConfirmation === true || body.confirmReason == null,
  { message: "Причина допустима только для заказа на подтверждении" },
);

router.post(`${PREFIX}/additional-orders`, async (req, res) => {
  if (!requireBotScope(req, res, "additional_orders:create")) return;
  const body = additionalOrderBody.safeParse(req.body);
  if (!body.success) return validationError(res, body.error);
  const bot = req.bot!;
  if (
    !bot.legacyScopes &&
    (
      !body.data.chatText ||
      !body.data.sourceChat ||
      !body.data.sourceAuthor ||
      !body.data.sourceMessageAt ||
      body.data.needsConfirmation === undefined ||
      body.data.confirmReason === undefined
    )
  ) {
    return sendError(
      res,
      400,
      "Передайте источник чата и поля needsConfirmation и confirmReason",
      "SOURCE_REQUIRED",
    );
  }
  const messageId = body.data.messageId ?? body.data.requestId!;
  const chatText = body.data.chatText ?? body.data.comment ?? "";
  const requestPayload = {
    storeCode: body.data.storeCode ?? null,
    siteId: body.data.siteId ?? null,
    siteName: body.data.siteName ?? null,
    plannedDateProvided: body.data.plannedDate !== undefined,
    plannedDate: body.data.plannedDate ?? null,
    scheduleMonth: body.data.scheduleMonth ?? null,
    deliveryType: body.data.deliveryType ?? "доп.заказ",
    driverPhone: body.data.driverPhone ?? null,
    chatText,
    sourceChat: body.data.sourceChat ?? null,
    sourceAuthor: body.data.sourceAuthor ?? null,
    sourceMessageAt: body.data.sourceMessageAt ?? null,
    needsConfirmation: body.data.needsConfirmation ?? false,
    confirmReason: body.data.confirmReason ?? null,
    items: [...body.data.items].sort((a, b) => a.productId.localeCompare(b.productId)),
  };
  const payloadHash = hashBotPayload(requestPayload);
  const previousRequest = await findBotRequest(bot.keyId, "additional_order", messageId);
  if (previousRequest) {
    if (previousRequest.payloadHash !== payloadHash) {
      return sendError(res, 409, "ID сообщения уже использован для другого заказа", "MESSAGE_ID_CONFLICT");
    }
    if (!previousRequest.resourceId) {
      return sendError(res, 409, "Заказ с этим ID сообщения ещё обрабатывается", "REQUEST_IN_PROGRESS");
    }
    const previousDelivery = await loadBotDelivery(previousRequest.resourceId);
    return res.status(200).json({
      delivery: previousDelivery,
      linkedDelivery: previousRequest.relatedResourceId
        ? await loadBotDelivery(previousRequest.relatedResourceId)
        : null,
      deliveryDate: previousDelivery?.plannedDate ?? null,
      routedTo:
        !previousRequest.relatedResourceId ||
        previousDelivery?.additionalOrderStatus === "pending_confirmation"
          ? { name: "Катя", role: "logistician" }
          : null,
      alreadyCreated: true,
    });
  }

  const siteFilters: SQL[] = [];
  if (body.data.siteId) siteFilters.push(eq(sitesTable.id, body.data.siteId));
  if (body.data.storeCode) siteFilters.push(eq(sitesTable.storeCode, body.data.storeCode));
  if (body.data.siteName) siteFilters.push(eq(sitesTable.name, body.data.siteName));
  const candidateSites = await db
    .select({
      id: sitesTable.id,
      name: sitesTable.name,
      address: sitesTable.address,
      clientId: sitesTable.clientId,
      driverUserId: sitesTable.driverUserId,
      storeCode: sitesTable.storeCode,
      closedFrom: sitesTable.closedFrom,
    })
    .from(sitesTable)
    .where(and(...siteFilters))
    .limit(2);
  if (candidateSites.length === 0) {
    return sendError(res, 404, "Магазин с таким кодом или названием не найден", "STORE_NOT_FOUND");
  }
  if (candidateSites.length > 1) {
    return sendError(res, 409, "По указанным данным найдено несколько магазинов", "STORE_AMBIGUOUS");
  }
  const site = candidateSites[0]!;
  if (site.closedFrom) {
    return sendError(res, 409, "Объект закрыт для новых заказов", "SITE_CLOSED");
  }

  let requestedDriverId = site.driverUserId;
  if (body.data.driverPhone) {
    const driver = await findDriverByPhone(body.data.driverPhone);
    if (!driver.ok) return sendError(res, driver.status, driver.error, driver.code);
    requestedDriverId = driver.driver.id;
  }
  const scheduleMonth =
    body.data.scheduleMonth ??
    body.data.plannedDate?.slice(0, 7) ??
    currentMonth();
  if (body.data.scheduleMonth && body.data.plannedDate &&
      body.data.plannedDate.slice(0, 7) !== body.data.scheduleMonth) {
    return sendError(res, 400, "Дата должна относиться к указанному месяцу", "INVALID_SCHEDULE_MONTH");
  }
  const primaryConditions = [
    eq(deliveriesTable.siteId, site.id),
    isNull(deliveriesTable.parentDeliveryId),
    isNull(deliveriesTable.orderId),
    isNull(deliveriesTable.archivedAt),
    isNull(deliveriesTable.deletionPendingAt),
    isNull(deliveriesTable.actualDate),
  ];
  if (body.data.plannedDate) {
    primaryConditions.push(eq(deliveriesTable.plannedDate, body.data.plannedDate));
  } else if (body.data.plannedDate === undefined) {
    primaryConditions.push(sql`${deliveriesTable.plannedDate} >= ${todayLocalISO()}`);
    primaryConditions.push(
      sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM')) = ${scheduleMonth}`,
    );
  } else {
    primaryConditions.push(isNull(deliveriesTable.plannedDate));
  }
  const [primaryDelivery] = await db
    .select({
      id: deliveriesTable.id,
      plannedDate: deliveriesTable.plannedDate,
      orderId: deliveriesTable.orderId,
    })
    .from(deliveriesTable)
    .where(and(...primaryConditions))
    .orderBy(asc(deliveriesTable.plannedDate))
    .limit(1);
  const typeName = body.data.deliveryType ?? "доп.заказ";
  const [deliveryType] = await db
    .select({ name: deliveryTypesTable.name })
    .from(deliveryTypesTable)
    .where(sql`lower(${deliveryTypesTable.name}) = lower(${typeName})`)
    .limit(1);
  if (!deliveryType) {
    return sendError(res, 400, `Тип поставки «${typeName}» отсутствует в справочнике`, "DELIVERY_TYPE_NOT_FOUND");
  }

  const [client] = await db
    .select({ id: clientsTable.id })
    .from(clientsTable)
    .where(eq(clientsTable.id, site.clientId));
  if (!client) return sendError(res, 404, "Юридическое лицо магазина не найдено", "CLIENT_NOT_FOUND");

  const productRows = await db
    .select({ id: productsTable.id, name: productsTable.name, price: productsTable.price })
    .from(productsTable)
    .where(inArray(productsTable.id, body.data.items.map((item) => item.productId)));
  if (productRows.length !== body.data.items.length) {
    return sendError(res, 404, "Один или несколько товаров не найдены", "PRODUCT_NOT_FOUND");
  }
  const prices = new Map(productRows.map((product) => [product.id, product.price]));
  const productNames = new Map(productRows.map((product) => [product.id, product.name]));
  const requestedProductIds = body.data.items.map((item) => item.productId);
  const reasons = new Set<string>();
  if (body.data.needsConfirmation && body.data.confirmReason) {
    reasons.add(body.data.confirmReason);
  }

  const currentScheduleMonth = currentMonth();
  const requestedMonth = body.data.plannedDate?.slice(0, 7) ?? scheduleMonth;
  if (requestedMonth === nextCalendarMonth(currentScheduleMonth)) {
    const [currentDelivery] = await db
      .select({ id: deliveriesTable.id })
      .from(deliveriesTable)
      .where(and(
        eq(deliveriesTable.siteId, site.id),
        isNull(deliveriesTable.parentDeliveryId),
        isNull(deliveriesTable.orderId),
        isNull(deliveriesTable.archivedAt),
        sql`${deliveriesTable.plannedDate} is not null`,
        sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM')) = ${currentScheduleMonth}`,
      ))
      .limit(1);
    if (!currentDelivery) {
      reasons.add("В этом месяце нет плановой доставки, а допзаказ уходит на следующий месяц.");
    }
  }

  const existingOrderItems = await db
    .select({ productId: orderItemsTable.productId })
    .from(orderItemsTable)
    .innerJoin(ordersTable, eq(orderItemsTable.orderId, ordersTable.id))
    .leftJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .where(and(
      eq(ordersTable.siteId, site.id),
      inArray(orderItemsTable.productId, requestedProductIds),
      sql`coalesce(${deliveriesTable.scheduleMonth}, to_char(${deliveriesTable.plannedDate}, 'YYYY-MM'), ${ordersTable.plannedMonth}) = ${scheduleMonth}`,
      or(
        isNull(deliveriesTable.additionalOrderStatus),
        ne(deliveriesTable.additionalOrderStatus, "rejected"),
      ),
    ));
  const existingProductIds = new Set(existingOrderItems.map((item) => item.productId));
  const alreadyOrderedIds = requestedProductIds.filter((id) => existingProductIds.has(id));
  if (alreadyOrderedIds.length > 0) {
    const names = alreadyOrderedIds.map((id) => productNames.get(id) ?? "товар");
    reasons.add(`В заказе этого объекта на ${scheduleMonth} уже есть: ${names.join(", ")}.`);
  }

  const today = todayLocalISO();
  const recentAdditionalItems = await db
    .select({ productId: orderItemsTable.productId })
    .from(deliveriesTable)
    .innerJoin(ordersTable, eq(deliveriesTable.orderId, ordersTable.id))
    .innerJoin(orderItemsTable, eq(orderItemsTable.orderId, ordersTable.id))
    .where(and(
      eq(deliveriesTable.siteId, site.id),
      sql`${deliveriesTable.actualDate} >= ${daysBeforeIsoDate(today, 60)}`,
      sql`${deliveriesTable.actualDate} <= ${today}`,
      inArray(orderItemsTable.productId, requestedProductIds),
      or(
        isNotNull(deliveriesTable.parentDeliveryId),
        isNotNull(ordersTable.sourceMessageId),
      ),
      or(
        isNull(deliveriesTable.additionalOrderStatus),
        ne(deliveriesTable.additionalOrderStatus, "rejected"),
      ),
      isNull(deliveriesTable.archivedAt),
    ));
  const recentProductIds = new Set(recentAdditionalItems.map((item) => item.productId));
  const recentlyDeliveredIds = requestedProductIds.filter((id) => recentProductIds.has(id));
  if (recentlyDeliveredIds.length > 0) {
    const names = recentlyDeliveredIds.map((id) => productNames.get(id) ?? "товар");
    reasons.add(`Этот объект уже получал как допзаказ за последние 60 дней: ${names.join(", ")}.`);
  }

  const needsConfirmation = reasons.size > 0;
  const confirmReason = needsConfirmation ? [...reasons].join("\n") : null;
  const additionalOrderStatus = needsConfirmation ? "pending_confirmation" as const : null;
  const requestId = stableMessageUuid(bot.keyId, "additional_order", messageId);

  if (primaryDelivery) {
    const result = await invokeInternalRoute(deliveriesRouter, req, res, {
      method: "POST",
      url: `/deliveries/${primaryDelivery.id}/additional-order`,
      appUser: bot.actingUser,
      body: {
        requestId,
        deliveryType: deliveryType.name,
        note: chatText,
        sourceChat: body.data.sourceChat ?? null,
        sourceAuthor: body.data.sourceAuthor ?? null,
        sourceMessageAt: body.data.sourceMessageAt
          ? new Date(body.data.sourceMessageAt)
          : null,
        sourceMessageId: messageId,
        sourceText: chatText,
        needsConfirmation,
        confirmReason,
        items: body.data.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          price: Number(prices.get(item.productId)),
        })),
      },
    });
    if (result.status !== 201 && result.status !== 200) {
      return sendError(
        res,
        result.status,
        errorMessageFrom(result.body, "Не удалось создать доп.заказ"),
      );
    }
    const childId = (result.body as { deliveryId?: string }).deliveryId;
    if (!childId) return sendError(res, 500, "Не удалось получить созданную доставку");
    await db.insert(botApiRequestsTable).values({
      botKeyId: bot.keyId,
      operation: "additional_order",
      messageId,
      payloadHash,
      resourceId: childId,
      relatedResourceId: primaryDelivery.id,
    }).onConflictDoNothing();
    if (result.status === 201) {
      await recordBotAudit(req, childId, 201, {
        action: "additional_order",
        messageId,
        linkedDeliveryId: primaryDelivery.id,
        needsConfirmation,
        confirmReason,
        storeCode: site.storeCode,
        productIds: body.data.items.map((item) => item.productId),
        itemCount: body.data.items.length,
      });
    }
    return res.status(result.status).json({
      delivery: await loadBotDelivery(childId),
      linkedDelivery: await loadBotDelivery(primaryDelivery.id),
      deliveryDate: primaryDelivery.plannedDate,
      routedTo: needsConfirmation
        ? { name: "Катя", role: "logistician" }
        : null,
      alreadyCreated: result.status === 200,
    });
  }

  // No primary delivery exists on the requested date: create an undated order
  // and its own undated delivery atomically, retaining the requested schedule
  // month so logistics can assign a date later.
  const standalone = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${bot.keyId}:additional_order:${messageId}`}, 0))`,
    );
    const [known] = await tx
      .select()
      .from(botApiRequestsTable)
      .where(
        and(
          eq(botApiRequestsTable.botKeyId, bot.keyId),
          eq(botApiRequestsTable.operation, "additional_order"),
          eq(botApiRequestsTable.messageId, messageId),
        ),
      )
      .limit(1);
    if (known) {
      return known.payloadHash === payloadHash
        ? { kind: "retry" as const, deliveryId: known.resourceId! }
        : { kind: "message-conflict" as const };
    }
    const [lockedClient] = await tx
      .select({ id: clientsTable.id })
      .from(clientsTable)
      .where(eq(clientsTable.id, site.clientId))
      .for("update")
      .limit(1);
    if (!lockedClient) return { kind: "client-missing" as const };
    const [lockedSite] = await tx
      .select()
      .from(sitesTable)
      .where(eq(sitesTable.id, site.id))
      .for("update")
      .limit(1);
    if (!lockedSite || lockedSite.closedFrom) return { kind: "site-missing" as const };
    const [existingDelivery] = await tx
      .select({ id: deliveriesTable.id, orderId: deliveriesTable.orderId })
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, requestId))
      .limit(1);
    if (existingDelivery) {
      return { kind: "request-conflict" as const };
    }
    const [order] = await tx
      .insert(ordersTable)
      .values({
        clientId: lockedClient.id,
        siteId: lockedSite.id,
        siteName: lockedSite.name,
        siteAddress: lockedSite.address,
        note: chatText || null,
        sourceChat: body.data.sourceChat ?? null,
        sourceAuthor: body.data.sourceAuthor ?? null,
        sourceMessageAt: body.data.sourceMessageAt
          ? new Date(body.data.sourceMessageAt)
          : null,
        sourceMessageId: messageId,
        sourceText: chatText,
        plannedMonth: scheduleMonth,
      })
      .returning({ id: ordersTable.id });
    await tx.insert(orderItemsTable).values(
      body.data.items.map((item) => ({
        orderId: order.id,
        productId: item.productId,
        quantity: String(item.quantity),
        price: String(prices.get(item.productId)),
      })),
    );
    const [delivery] = await tx
      .insert(deliveriesTable)
      .values({
        id: requestId,
        siteId: lockedSite.id,
        orderId: order.id,
        driverUserId: requestedDriverId,
        plannedDate: null,
        scheduleMonth,
        deliveryType: deliveryType.name,
        additionalOrderStatus,
        confirmReason,
      })
      .returning({ id: deliveriesTable.id });
    await tx.insert(botApiRequestsTable).values({
      botKeyId: bot.keyId,
      operation: "additional_order",
      messageId,
      payloadHash,
      resourceId: delivery.id,
    });
    return { kind: "created" as const, deliveryId: delivery.id };
  });
  if (standalone.kind === "message-conflict") {
    return sendError(res, 409, "ID сообщения уже использован для другого заказа", "MESSAGE_ID_CONFLICT");
  }
  if (standalone.kind === "client-missing") {
    return sendError(res, 404, "Юридическое лицо магазина не найдено", "CLIENT_NOT_FOUND");
  }
  if (standalone.kind === "site-missing") {
    return sendError(res, 409, "Магазин был закрыт или удалён во время создания заказа", "SITE_CHANGED");
  }
  if (standalone.kind === "request-conflict") {
    return sendError(res, 409, "ID сообщения уже использован для другого заказа", "MESSAGE_ID_CONFLICT");
  }
  if (standalone.kind === "created") {
    await recordBotAudit(req, standalone.deliveryId, 201, {
      action: "additional_order",
      messageId,
      storeCode: site.storeCode,
      productIds: body.data.items.map((item) => item.productId),
      itemCount: body.data.items.length,
      plannedDate: null,
      scheduleMonth,
      needsConfirmation,
      confirmReason,
    });
  }
  const createdDelivery = await loadBotDelivery(standalone.deliveryId);
  return res.status(standalone.kind === "retry" ? 200 : 201).json({
    delivery: createdDelivery,
    linkedDelivery: null,
    deliveryDate: null,
    routedTo: { name: "Катя", role: "logistician" },
    alreadyCreated: standalone.kind === "retry",
  });
});

// --- 5. Reassign a delivery to another driver ------------------------------

const reassignBody = z.object({
  toPhone: z.string().min(1, "Укажите телефон нового водителя"),
  phone: z.string().optional(),
});

router.post(`${PREFIX}/deliveries/:id/reassign`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:reassign")) return;
  const deliveryId = deliveryIdFrom(req, res);
  if (!deliveryId) return;
  const body = reassignBody.safeParse(req.body);
  if (!body.success) return validationError(res, body.error);
  const target = await findDriverByPhone(body.data.toPhone);
  if (!target.ok) return sendError(res, target.status, target.error, target.code);

  const before = await loadBotDelivery(deliveryId);
  if (!before) return sendError(res, 404, "Доставка не найдена", "DELIVERY_NOT_FOUND");
  if (body.data.phone) {
    const requester = await findDriverByPhone(body.data.phone);
    if (!requester.ok) {
      return sendError(res, requester.status, requester.error, requester.code);
    }
    if (before.driverUserId !== requester.driver.id) {
      return sendError(res, 403, "Это доставка другого водителя", "NOT_DRIVER_DELIVERY");
    }
  }
  if (before.driverUserId === target.driver.id) {
    res.json({ delivery: before, alreadyAssigned: true });
    return;
  }

  const result = await invokeInternalRoute(deliveriesRouter, req, res, {
    method: "PATCH",
    url: `/deliveries/${deliveryId}`,
    appUser: req.bot!.actingUser,
    body: { driverUserId: target.driver.id },
  });
  if (result.status !== 200) {
    return sendError(
      res,
      result.status,
      errorMessageFrom(result.body, "Не удалось перевести доставку"),
    );
  }
  await recordBotAudit(req, deliveryId, 200, {
    action: "reassign",
    fromDriverUserId: before.driverUserId,
    toDriverUserId: target.driver.id,
  });
  res.json({ delivery: await loadBotDelivery(deliveryId), alreadyAssigned: false });
});

router.get(`${PREFIX}/deliveries/changes`, async (req, res) => {
  if (!requireBotScope(req, res, "deliveries:read")) return;
  const query = z.object({
    since: dateTimeSchema,
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }).safeParse(req.query);
  if (!query.success) return validationError(res, query.error);
  const since = new Date(query.data.since);
  const auditRows = await db
    .select()
    .from(auditLogTable)
    .where(
      and(
        sql`${auditLogTable.createdAt} >= ${since}`,
        inArray(auditLogTable.entity, ["deliveries", "bot"]),
      ),
    )
    .orderBy(asc(auditLogTable.createdAt), asc(auditLogTable.id))
    .limit(query.data.limit ?? 200);
  const changes: Record<string, unknown>[] = [];
  for (const row of auditRows) {
    const meta =
      row.meta && typeof row.meta === "object"
        ? (row.meta as Record<string, unknown>)
        : {};
    const requestBody =
      meta.requestBody && typeof meta.requestBody === "object"
        ? (meta.requestBody as Record<string, unknown>)
        : meta;
    const botAction = typeof meta.action === "string" ? meta.action : null;
    const reviewAction =
      row.method === "PATCH" &&
      row.path.includes("/additional-order-review") &&
      (requestBody.decision === "confirm" || requestBody.decision === "reject")
        ? requestBody.decision === "confirm"
          ? "additional_order_confirmed"
          : "additional_order_rejected"
        : null;
    const relevant =
      reviewAction !== null ||
      botAction === "additional_order" ||
      botAction === "reassign" ||
      botAction === "done_without_act" ||
      botAction === "done_with_act" ||
      (row.entity === "deliveries" &&
        (row.method === "POST" ||
          "plannedDate" in requestBody ||
          "driverUserId" in requestBody));
    if (!relevant || !row.entityId) continue;
    const delivery = await loadBotDelivery(row.entityId);
    if (!delivery) continue;
    const linkedId =
      typeof meta.linkedDeliveryId === "string"
        ? meta.linkedDeliveryId
        : reviewAction === "additional_order_confirmed" && delivery.parentDeliveryId
          ? delivery.parentDeliveryId
          : null;
    changes.push({
      eventId: row.id,
      changedAt: row.createdAt.toISOString(),
      action:
        reviewAction ??
        botAction ??
        (row.method === "POST" ? "created" : "updated"),
      delivery,
      linkedDelivery: linkedId ? await loadBotDelivery(linkedId) : null,
    });
  }
  res.json({
    changes,
    nextSince: changes.at(-1)?.changedAt ?? query.data.since,
    hasMore: auditRows.length === (query.data.limit ?? 200),
  });
});

// Unknown bot paths must not fall through to the Clerk-protected API.
router.use(PREFIX, (_req, res) => {
  sendError(res, 404, "Метод не найден", "NOT_FOUND");
});

export default router;
