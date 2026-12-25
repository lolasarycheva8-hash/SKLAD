import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";

import {
  appUsersTable,
  auditLogTable,
  botApiRequestsTable,
  botApiKeysTable,
  clientsTable,
  db,
  deliveriesTable,
  deliveryTypesTable,
  orderItemsTable,
  ordersTable,
  productsTable,
  pool,
  sitesTable,
} from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import express from "express";

import botRouter from "../routes/bot.ts";
import deliveriesRouter from "../routes/deliveries.ts";
import ordersRouter from "../routes/orders.ts";
import { auditLog } from "../middlewares/auditLog.ts";
import { generateBotApiKey, normalizePhone } from "./bot-api.ts";
import { todayLocalISO } from "./deliveries.ts";
import type { AuthenticatedAppUser } from "./user-roles.ts";

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.log = {
    error() {},
    info() {},
    warn() {},
  } as unknown as typeof req.log;
  next();
});
app.use(botRouter);
app.use((req, _res, next) => {
  req.appUser = logistician;
  next();
});
app.use(auditLog);
app.use(deliveriesRouter);
app.use(ordersRouter);
const server = app.listen(0);
let baseUrl = "";

function randomPhoneDigits(): string {
  return `79${String(randomInt(0, 1_000_000_000)).padStart(9, "0")}`;
}

function testUser(
  role: AuthenticatedAppUser["role"],
  options: { editableSections?: string[]; phone?: string | null } = {},
) {
  const now = new Date();
  return {
    id: randomUUID(),
    clerkUserId: `test-${randomUUID()}`,
    email: `bot-test-${randomUUID()}@example.test`,
    name: `Бот-тест ${role}`,
    phone: options.phone ?? null,
    role,
    editableSections: options.editableSections ?? [],
    isDriver: role === "driver",
    assignedSiteIds: null,
    createdAt: now,
    updatedAt: now,
  };
}

const phoneA = randomPhoneDigits();
const phoneB = randomPhoneDigits();
// Stored in a human format; the API must match other spellings of it.
const driverA = testUser("driver", {
  phone: `+7 (${phoneA.slice(1, 4)}) ${phoneA.slice(4, 7)}-${phoneA.slice(7, 9)}-${phoneA.slice(9)}`,
});
const driverB = testUser("driver", { phone: phoneB });
const logistician = testUser("logistician", { editableSections: ["deliveries"] });
const readonlyLogistician = testUser("logistician");
const storeCode = `T-${randomUUID().slice(0, 8)}`;
const clientName = `Клиент бота ${randomUUID()}`;
let clientId = "";
let siteId = "";
let deliveryId = "";
let undatedDeliveryId = "";
let productId = "";
let productName = "";
let key = "";
let revokedKey = "";
let forbiddenKey = "";
let scopedKey = "";
let nearestDeliveryId = "";
let nearestDeliveryDate = "";
let alternateDeliveryId = "";
let alternateDeliveryDate = "";
const today = todayLocalISO();

async function call(
  method: string,
  path: string,
  options: { body?: unknown; key?: string | null } = {},
) {
  const headers: Record<string, string> = {};
  const useKey = options.key === undefined ? key : options.key;
  if (useKey) headers.authorization = `Bearer ${useKey}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}/bot/v1${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function callWeb(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

before(async () => {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Integration tests must not run against production");
  }
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await db
    .insert(appUsersTable)
    .values([driverA, driverB, logistician, readonlyLogistician]);
  const [client] = await db
    .insert(clientsTable)
    .values({ name: clientName })
    .returning({ id: clientsTable.id });
  clientId = client.id;
  const [site] = await db
    .insert(sitesTable)
    .values({
      name: `Объект бота ${randomUUID()}`,
      address: "Адрес бота",
      branch: "Куст бота",
      client: clientName,
      clientId,
      manager: "Менеджер",
      director: "Руководитель",
      project: "Проект",
      storeCode,
      driverUserId: driverA.id,
    })
    .returning({ id: sitesTable.id });
  siteId = site.id;
  productName = `Товар бота ${randomUUID()}`;
  const [product] = await db
    .insert(productsTable)
    .values({
      name: productName,
      sku: `bot-${randomUUID()}`,
      unit: "шт",
      price: "42.50",
    })
    .returning({ id: productsTable.id });
  productId = product.id;
  await db
    .insert(deliveryTypesTable)
    .values({ name: "доп.заказ" })
    .onConflictDoNothing();
  const [delivery] = await db
    .insert(deliveriesTable)
    .values({
      siteId,
      driverUserId: driverA.id,
      plannedDate: today,
      scheduleMonth: today.slice(0, 7),
    })
    .returning({ id: deliveriesTable.id });
  deliveryId = delivery.id;

  const active = generateBotApiKey();
  const revoked = generateBotApiKey();
  const forbidden = generateBotApiKey();
  const scoped = generateBotApiKey();
  key = active.key;
  revokedKey = revoked.key;
  forbiddenKey = forbidden.key;
  scopedKey = scoped.key;
  await db.insert(botApiKeysTable).values([
    { name: "Тест", keyHash: active.keyHash, keyPrefix: active.keyPrefix, actingUserId: logistician.id },
    { name: "Отозван", keyHash: revoked.keyHash, keyPrefix: revoked.keyPrefix, actingUserId: logistician.id, revokedAt: new Date() },
    { name: "Без прав", keyHash: forbidden.keyHash, keyPrefix: forbidden.keyPrefix, actingUserId: readonlyLogistician.id },
    {
      name: "Бот развоза",
      keyHash: scoped.keyHash,
      keyPrefix: scoped.keyPrefix,
      scopes: [
        "sites:read",
        "products:read",
        "deliveries:read",
        "orders:read",
        "additional_orders:create",
        "deliveries:comment",
      ],
      actingUserId: logistician.id,
    },
  ]);
});

after(async () => {
  const userIds = [driverA.id, driverB.id, logistician.id, readonlyLogistician.id];
  await db.delete(auditLogTable).where(inArray(auditLogTable.userId, userIds));
  await db
    .delete(botApiRequestsTable)
    .where(
      inArray(
        botApiRequestsTable.botKeyId,
        db
          .select({ id: botApiKeysTable.id })
          .from(botApiKeysTable)
          .where(inArray(botApiKeysTable.actingUserId, userIds)),
      ),
    );
  await db.delete(botApiKeysTable).where(inArray(botApiKeysTable.actingUserId, userIds));
  if (siteId) {
    await db.delete(deliveriesTable).where(eq(deliveriesTable.siteId, siteId));
    await db.delete(ordersTable).where(eq(ordersTable.siteId, siteId));
    await db.delete(sitesTable).where(eq(sitesTable.id, siteId));
  }
  if (clientId) await db.delete(clientsTable).where(eq(clientsTable.id, clientId));
  if (productId) await db.delete(productsTable).where(eq(productsTable.id, productId));
  await db.delete(appUsersTable).where(inArray(appUsersTable.id, userIds));
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await pool.end();
});

test("телефон нормализуется в формат 7XXXXXXXXXX", () => {
  assert.equal(normalizePhone("+7 (900) 123-45-67"), "79001234567");
  assert.equal(normalizePhone("8 900 123 45 67"), "79001234567");
  assert.equal(normalizePhone("9001234567"), "79001234567");
  assert.equal(normalizePhone("123"), null);
  assert.equal(normalizePhone(""), null);
});

test("без ключа, с отозванным ключом и ключом без прав доступ запрещён", async () => {
  assert.equal((await call("GET", "/me", { key: null })).status, 401);
  assert.equal((await call("GET", "/me", { key: revokedKey })).status, 401);
  assert.equal((await call("GET", "/me", { key: "lexi_bot_wrong" })).status, 401);
  const forbidden = await call("GET", "/me", { key: forbiddenKey });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "BOT_KEY_USER_FORBIDDEN");
  const ok = await call("GET", "/me");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.actingUser.id, logistician.id);
});

test("ограниченный ключ читает справочники, но не может отмечать факт или менять водителя", async () => {
  const sites = await call("GET", "/sites", { key: scopedKey });
  assert.equal(sites.status, 200);
  const products = await call("GET", "/products", { key: scopedKey });
  assert.equal(products.status, 200);
  const deliveries = await call("GET", `/deliveries?date=${today}`, { key: scopedKey });
  assert.equal(deliveries.status, 200);

  const done = await call("POST", `/deliveries/${deliveryId}/done`, {
    key: scopedKey,
    body: { phone: phoneA, messageId: `blocked-done-${randomUUID()}` },
  });
  assert.equal(done.status, 403);
  assert.equal(done.body.code, "BOT_SCOPE_FORBIDDEN");
  const reassign = await call("POST", `/deliveries/${deliveryId}/reassign`, {
    key: scopedKey,
    body: { toPhone: phoneB },
  });
  assert.equal(reassign.status, 403);
  assert.equal(reassign.body.code, "BOT_SCOPE_FORBIDDEN");
  const act = await call("POST", `/deliveries/${deliveryId}/act-upload-url`, {
    key: scopedKey,
    body: { phone: phoneA, fileName: "act.jpg", size: 100, contentType: "image/jpeg" },
  });
  assert.equal(act.status, 403);
  assert.equal(act.body.code, "BOT_SCOPE_FORBIDDEN");
  const deleteProduct = await call("DELETE", `/products/${productId}`, {
    key: scopedKey,
  });
  assert.equal(deleteProduct.status, 404);
});

test("доставки водителя на дату находятся по телефону в любом формате", async () => {
  const spelled = `8 ${phoneA.slice(1, 4)} ${phoneA.slice(4)}`;
  const result = await call(
    "GET",
    `/driver/deliveries?phone=${encodeURIComponent(spelled)}&date=${today}`,
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.driver.id, driverA.id);
  assert.deepEqual(result.body.deliveries.map((d: any) => d.id), [deliveryId]);
  assert.equal(result.body.deliveries[0].storeCode, storeCode);
  assert.equal(result.body.deliveries[0].branch, "Куст бота");

  const unknown = await call("GET", `/driver/deliveries?phone=${randomPhoneDigits()}`);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "DRIVER_NOT_FOUND");
});

test("справочники отдают объекты и товары для сверки чата", async () => {
  const sites = await call("GET", `/sites?search=${encodeURIComponent(storeCode)}`);
  assert.equal(sites.status, 200);
  assert.ok(sites.body.some((site: any) => site.id === siteId && site.storeCode === storeCode));
  const sitesByName = await call("GET", `/sites?search=${encodeURIComponent("Объект бота")}`);
  assert.ok(sitesByName.body.some((site: any) => site.id === siteId));

  const products = await call("GET", `/products?search=${encodeURIComponent(productName)}`);
  assert.equal(products.status, 200);
  assert.deepEqual(
    products.body.find((product: any) => product.id === productId),
    { id: productId, sku: products.body.find((product: any) => product.id === productId).sku, name: productName, unit: "шт" },
  );
});

test("суточная сводка включает все машины и считает план и факт", async () => {
  const [otherSite] = await db
    .insert(sitesTable)
    .values({
      name: `Второй объект бота ${randomUUID()}`,
      address: "Адрес второго объекта",
      branch: "Куст бота",
      client: clientName,
      clientId,
      manager: "Менеджер",
      director: "Руководитель",
      project: "Проект",
      storeCode: `T-${randomUUID().slice(0, 8)}`,
      driverUserId: driverB.id,
    })
    .returning({ id: sitesTable.id });
  const [otherDelivery] = await db
    .insert(deliveriesTable)
    .values({
      siteId: otherSite.id,
      driverUserId: driverB.id,
      plannedDate: today,
      scheduleMonth: today.slice(0, 7),
    })
    .returning({ id: deliveriesTable.id });
  try {
    const result = await call("GET", `/deliveries?date=${today}`);
    assert.equal(result.status, 200);
    assert.ok(result.body.planned >= 2);
    assert.ok(result.body.deliveries.some((delivery: any) => delivery.id === deliveryId));
    assert.ok(result.body.deliveries.some((delivery: any) => delivery.id === otherDelivery.id));
    assert.ok(result.body.byDriver.some((driver: any) => driver.driverUserId === driverA.id));
    assert.ok(result.body.byDriver.some((driver: any) => driver.driverUserId === driverB.id));
  } finally {
    await db.delete(deliveriesTable).where(eq(deliveriesTable.id, otherDelivery.id));
    await db.delete(sitesTable).where(eq(sitesTable.id, otherSite.id));
  }
});

test("доставка находится по коду магазина", async () => {
  const result = await call(
    "GET",
    `/deliveries/search?storeCode=${encodeURIComponent(storeCode)}&date=${today}`,
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map((d: any) => d.id), [deliveryId]);
  const missing = await call("GET", "/deliveries/search?storeCode=nope-404");
  assert.equal(missing.status, 404);
});

test("доставка отмечается без акта, сохраняет фактическую дату и принимает повтор", async () => {
  const messageId = `max-${randomUUID()}`;
  const noPhoto = await call("POST", `/deliveries/${deliveryId}/done`, {
    body: { phone: phoneA, messageId, actualDate: today },
  });
  assert.equal(noPhoto.status, 200, JSON.stringify(noPhoto.body));
  assert.equal(noPhoto.body.delivery.actualDate, today);
  assert.equal(noPhoto.body.delivery.actStatus, "pending");
  assert.equal(noPhoto.body.delivery.workflowStatus, "done");

  const retry = await call("POST", `/deliveries/${deliveryId}/done`, {
    body: { phone: phoneA, messageId, actualDate: today },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.alreadyDone, true);
  const conflictingRetry = await call("POST", `/deliveries/${deliveryId}/done`, {
    body: { phone: phoneA, messageId, actualDate: "2026-01-01" },
  });
  assert.equal(conflictingRetry.status, 409);

  const fakePhoto = await call("POST", `/deliveries/${deliveryId}/done`, {
    body: {
      phone: phoneA,
      messageId,
      objectPath: "/objects/uploads/does-not-exist",
      actualDate: today,
    },
  });
  assert.equal(fakePhoto.status, 400);
  const foreign = await call("POST", `/deliveries/${deliveryId}/done`, {
    body: {
      phone: phoneB,
      messageId: `max-foreign-${randomUUID()}`,
      objectPath: "/objects/uploads/does-not-exist",
      actualDate: today,
    },
  });
  assert.equal(foreign.status, 403);
  const [row] = await db
    .select({ actualDate: deliveriesTable.actualDate })
    .from(deliveriesTable)
    .where(eq(deliveriesTable.id, deliveryId));
  assert.equal(row.actualDate, today);
});

test("офлайн-отметка принимает переданную фактическую дату из прошлого месяца", async () => {
  const parsedToday = new Date(`${today}T00:00:00.000Z`);
  const monthStart = new Date(Date.UTC(
    parsedToday.getUTCFullYear(),
    parsedToday.getUTCMonth() - 1,
    1,
  )).toISOString().slice(0, 10);
  const monthEnd = new Date(Date.UTC(
    parsedToday.getUTCFullYear(),
    parsedToday.getUTCMonth(),
    0,
  )).toISOString().slice(0, 10);
  const [offlineDelivery] = await db
    .insert(deliveriesTable)
    .values({
      siteId,
      driverUserId: driverA.id,
      plannedDate: monthStart,
      scheduleMonth: monthStart.slice(0, 7),
    })
    .returning({ id: deliveriesTable.id });
  const result = await call("POST", `/deliveries/${offlineDelivery.id}/done`, {
    body: {
      phone: phoneA,
      messageId: `max-offline-${randomUUID()}`,
      actualDate: monthEnd,
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.delivery.actualDate, monthEnd);
  assert.equal(result.body.delivery.actStatus, "pending");
});

test("допзаказ хранит позиции и текст, привязывается к доставке или остаётся без даты", async () => {
  const messageId = `max-order-${randomUUID()}`;
  const body = {
    storeCode,
    plannedDate: "2099-11-10",
    chatText: "Из чата: 2 коробки перчаток",
    messageId,
    items: [{ productId, quantity: 2 }],
  };
  const created = await call("POST", "/additional-orders", { body });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  undatedDeliveryId = created.body.delivery.id;
  assert.deepEqual(created.body.routedTo, { name: "Катя", role: "logistician" });
  assert.equal(created.body.delivery.plannedDate, null);
  assert.equal(created.body.deliveryDate, null);
  assert.equal(created.body.linkedDelivery, null);
  assert.equal(created.body.delivery.scheduleMonth, "2099-11");
  assert.equal(created.body.delivery.driverUserId, driverA.id);
  const [undatedOrder] = await db
    .select({ note: ordersTable.note })
    .from(ordersTable)
    .where(eq(ordersTable.id, created.body.delivery.orderId));
  assert.equal(undatedOrder.note, body.chatText);
  const undatedItems = await db
    .select()
    .from(orderItemsTable)
    .where(eq(orderItemsTable.orderId, created.body.delivery.orderId));
  assert.equal(undatedItems.length, 1);
  assert.equal(undatedItems[0].productId, productId);
  assert.equal(Number(undatedItems[0].quantity), 2);

  const retry = await call("POST", "/additional-orders", { body });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.alreadyCreated, true);
  assert.deepEqual(retry.body.routedTo, { name: "Катя", role: "logistician" });
  assert.equal(retry.body.delivery.id, created.body.delivery.id);
  const conflict = await call("POST", "/additional-orders", {
    body: { ...body, chatText: "Изменённый текст" },
  });
  assert.equal(conflict.status, 409);

  const nearestDate = new Date(`${today}T00:00:00.000Z`);
  nearestDate.setUTCDate(nearestDate.getUTCDate() + 1);
  nearestDeliveryDate = nearestDate.toISOString().slice(0, 10);
  const [nearestDelivery] = await db
    .insert(deliveriesTable)
    .values({
      siteId,
      driverUserId: driverA.id,
      plannedDate: nearestDeliveryDate,
      scheduleMonth: nearestDeliveryDate.slice(0, 7),
    })
    .returning({ id: deliveriesTable.id });
  nearestDeliveryId = nearestDelivery.id;
  const alternateDate = new Date(`${today.slice(0, 7)}-01T00:00:00.000Z`);
  alternateDate.setUTCMonth(alternateDate.getUTCMonth() + 1);
  alternateDate.setUTCDate(10);
  alternateDeliveryDate = alternateDate.toISOString().slice(0, 10);
  const [alternateDelivery] = await db
    .insert(deliveriesTable)
    .values({
      siteId,
      driverUserId: driverB.id,
      plannedDate: alternateDeliveryDate,
      scheduleMonth: alternateDeliveryDate.slice(0, 7),
    })
    .returning({ id: deliveriesTable.id });
  alternateDeliveryId = alternateDelivery.id;

  const concurrentBody = {
    ...body,
    messageId: `max-concurrent-${randomUUID()}`,
    plannedDate: "2099-11-11",
  };
  const concurrent = await Promise.all([
    call("POST", "/additional-orders", { body: concurrentBody }),
    call("POST", "/additional-orders", { body: concurrentBody }),
  ]);
  assert.deepEqual(
    concurrent.map((result) => result.status).sort(),
    [200, 201],
  );
  assert.equal(concurrent[0].body.delivery.id, concurrent[1].body.delivery.id);

  const linkedMessageId = `max-linked-${randomUUID()}`;
  const linkedBody = {
    storeCode,
    plannedDate: nearestDeliveryDate,
    chatText: "Срочно привезти две коробки",
    messageId: linkedMessageId,
    items: [{ productId, quantity: 1 }],
  };
  const linkedResults = await Promise.all([
    call("POST", "/additional-orders", { body: linkedBody }),
    call("POST", "/additional-orders", { body: linkedBody }),
  ]);
  const linked = linkedResults.find((result) => result.status === 201)!;
  const linkedRetry = linkedResults.find((result) => result.status === 200)!;
  assert.ok(linked);
  assert.ok(linkedRetry);
  assert.equal(linkedRetry.body.delivery.id, linked.body.delivery.id);
  assert.equal(linked.body.routedTo, null);
  assert.equal(linked.body.linkedDelivery.id, nearestDeliveryId);
  assert.equal(linked.body.deliveryDate, nearestDeliveryDate);
  assert.equal(linked.body.delivery.plannedDate, nearestDeliveryDate);

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(deliveriesTable)
    .where(and(eq(deliveriesTable.siteId, siteId)));
  assert.equal(count, 7);

  const [audit] = await db
    .select()
    .from(auditLogTable)
    .where(eq(auditLogTable.entityId, created.body.delivery.id));
  assert.equal(audit.userId, logistician.id);
  assert.equal(audit.userName, "Бот «Тест»");
});

test("лента изменений показывает создание заказа и отметку выполнения", async () => {
  const since = new Date(Date.now() - 60_000).toISOString();
  const assignedDate = "2099-11-12";
  await db
    .update(deliveriesTable)
    .set({ plannedDate: assignedDate })
    .where(eq(deliveriesTable.id, undatedDeliveryId));
  await db.insert(auditLogTable).values({
    userId: logistician.id,
    userEmail: logistician.email,
    userName: logistician.name,
    method: "PATCH",
    entity: "deliveries",
    entityId: undatedDeliveryId,
    path: `/api/deliveries/${undatedDeliveryId}`,
    statusCode: 200,
    meta: { requestBody: { plannedDate: assignedDate } },
  });
  const result = await call("GET", `/deliveries/changes?since=${encodeURIComponent(since)}`);
  assert.equal(result.status, 200);
  assert.ok(result.body.changes.some((change: any) => change.action === "additional_order"));
  assert.ok(
    result.body.changes.some(
      (change: any) =>
        change.delivery.id === deliveryId && change.action === "done_without_act",
    ),
  );
  assert.ok(
    result.body.changes.some(
      (change: any) =>
        change.delivery.id === undatedDeliveryId &&
        change.delivery.plannedDate === assignedDate,
    ),
  );
});

test("бот получает доставки объекта за месяц, пишет источник заказа и комментарий", async () => {
  const month = nearestDeliveryDate.slice(0, 7);
  const monthly = await call(
    "GET",
    `/site-deliveries?siteId=${siteId}&month=${month}`,
    { key: scopedKey },
  );
  assert.equal(monthly.status, 200);
  assert.equal(monthly.body.site.id, siteId);
  assert.ok(monthly.body.deliveries.some((delivery: any) => delivery.id === nearestDeliveryId));

  const sourceMessageId = `max-source-${randomUUID()}`;
  const sourceAt = new Date(Date.now() - 60_000).toISOString();
  const explicitNullMessageId = `max-null-date-${randomUUID()}`;
  const explicitNullBody = {
    storeCode,
    plannedDate: null,
    scheduleMonth: month,
    chatText: "Оставить доп без даты",
    sourceChat: "Развоз · тест",
    sourceAuthor: "Ирина",
    sourceMessageAt: sourceAt,
    messageId: explicitNullMessageId,
    needsConfirmation: false,
    confirmReason: null,
    items: [{ productId, quantity: 1 }],
  };
  const explicitNull = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: explicitNullBody,
  });
  assert.equal(explicitNull.status, 201, JSON.stringify(explicitNull.body));
  assert.equal(explicitNull.body.delivery.plannedDate, null);
  assert.equal(explicitNull.body.linkedDelivery, null);
  const omittedDateRetry = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: { ...explicitNullBody, plannedDate: undefined },
  });
  assert.equal(omittedDateRetry.status, 409);

  const missingSource = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: {
      storeCode,
      scheduleMonth: month,
      chatText: "Нужны две канистры реагента",
      messageId: `max-no-source-${randomUUID()}`,
      items: [{ productId, quantity: 2 }],
    },
  });
  assert.equal(missingSource.status, 400);
  assert.equal(missingSource.body.code, "SOURCE_REQUIRED");
  const created = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: {
      storeCode,
      scheduleMonth: month,
      chatText: "Нужны две канистры реагента",
      sourceChat: "Развоз · тест",
      sourceAuthor: "Ирина",
      sourceMessageAt: sourceAt,
      messageId: sourceMessageId,
      needsConfirmation: false,
      confirmReason: null,
      items: [{ productId, quantity: 2 }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.linkedDelivery.id, nearestDeliveryId);
  assert.equal(created.body.deliveryDate, nearestDeliveryDate);
  assert.equal(created.body.delivery.additionalOrderStatus, "pending_confirmation");
  assert.match(created.body.delivery.confirmReason, /уже есть/);
  assert.deepEqual(created.body.routedTo, { name: "Катя", role: "logistician" });
  const driverRouteBeforeReview = await call(
    "GET",
    `/driver/deliveries?phone=${encodeURIComponent(phoneA)}&date=${nearestDeliveryDate}`,
    { key: scopedKey },
  );
  assert.equal(
    driverRouteBeforeReview.body.deliveries.some(
      (delivery: any) => delivery.id === created.body.delivery.id,
    ),
    false,
  );

  const confirmWithoutDelivery = await callWeb(
    "PATCH",
    `/deliveries/${created.body.delivery.id}/additional-order-review`,
    { decision: "confirm" },
  );
  assert.equal(confirmWithoutDelivery.status, 400);
  const confirmed = await callWeb(
    "PATCH",
    `/deliveries/${created.body.delivery.id}/additional-order-review`,
    { decision: "confirm", targetDeliveryId: alternateDeliveryId },
  );
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.additionalOrderStatus, "confirmed");
  assert.equal(confirmed.body.parentDeliveryId, alternateDeliveryId);
  assert.equal(String(confirmed.body.plannedDate).slice(0, 10), alternateDeliveryDate);
  assert.equal(confirmed.body.driverUserId, driverB.id);
  const driverRouteAfterReview = await call(
    "GET",
    `/driver/deliveries?phone=${encodeURIComponent(phoneB)}&date=${alternateDeliveryDate}`,
    { key: scopedKey },
  );
  assert.equal(
    driverRouteAfterReview.body.deliveries.some(
      (delivery: any) => delivery.id === created.body.delivery.id,
    ),
    true,
  );

  const rejectedMessageId = `max-rejected-${randomUUID()}`;
  const rejectedOrder = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: {
      storeCode,
      plannedDate: nearestDeliveryDate,
      scheduleMonth: month,
      chatText: "Ещё один товар для подтверждения",
      sourceChat: "Развоз · тест",
      sourceAuthor: "Ирина",
      sourceMessageAt: sourceAt,
      messageId: rejectedMessageId,
      needsConfirmation: false,
      confirmReason: null,
      items: [{ productId, quantity: 1 }],
    },
  });
  assert.equal(rejectedOrder.status, 201, JSON.stringify(rejectedOrder.body));
  assert.equal(rejectedOrder.body.delivery.additionalOrderStatus, "pending_confirmation");
  const rejectedWithoutReason = await callWeb(
    "PATCH",
    `/deliveries/${rejectedOrder.body.delivery.id}/additional-order-review`,
    { decision: "reject", rejectReason: "   " },
  );
  assert.equal(rejectedWithoutReason.status, 400, JSON.stringify(rejectedWithoutReason.body));
  const rejected = await callWeb(
    "PATCH",
    `/deliveries/${rejectedOrder.body.delivery.id}/additional-order-review`,
    { decision: "reject", rejectReason: "Товар уже привезли в основной доставке" },
  );
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.additionalOrderStatus, "rejected");
  assert.equal(rejected.body.rejectReason, "Товар уже привезли в основной доставке");
  const driverRouteAfterRejection = await call(
    "GET",
    `/driver/deliveries?phone=${encodeURIComponent(phoneA)}&date=${nearestDeliveryDate}`,
    { key: scopedKey },
  );
  assert.equal(
    driverRouteAfterRejection.body.deliveries.some(
      (delivery: any) => delivery.id === rejectedOrder.body.delivery.id,
    ),
    false,
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  const reviewChanges = await call(
    "GET",
    `/deliveries/changes?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`,
    { key: scopedKey },
  );
  assert.ok(
    reviewChanges.body.changes.some(
      (change: any) =>
        change.delivery.id === created.body.delivery.id &&
        change.action === "additional_order_confirmed",
    ),
  );
  assert.ok(
    reviewChanges.body.changes.some(
      (change: any) =>
        change.delivery.id === rejectedOrder.body.delivery.id &&
        change.action === "additional_order_rejected" &&
        change.delivery.rejectReason === "Товар уже привезли в основной доставке",
    ),
  );
  assert.ok(
    reviewChanges.body.changes.some(
      (change: any) =>
        change.delivery.id === created.body.delivery.id &&
        change.action === "additional_order_confirmed" &&
        change.delivery.plannedDate === alternateDeliveryDate &&
        change.linkedDelivery?.id === alternateDeliveryId &&
        change.delivery.rejectReason === null,
    ),
  );
  const [order] = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.id, created.body.delivery.orderId));
  assert.equal(order.sourceChat, "Развоз · тест");
  assert.equal(order.sourceAuthor, "Ирина");
  assert.equal(order.sourceMessageId, sourceMessageId);
  assert.equal(order.sourceText, "Нужны две канистры реагента");
  assert.equal(order.sourceMessageAt?.toISOString(), sourceAt);
  const reassignedOrder = await callWeb("PATCH", `/orders/${order.id}`, {
    additionalDeliveryParentId: nearestDeliveryId,
  });
  assert.equal(reassignedOrder.status, 200, JSON.stringify(reassignedOrder.body));
  assert.equal(reassignedOrder.body.additionalDeliveryParentId, nearestDeliveryId);
  const [reassignedDelivery] = await db
    .select()
    .from(deliveriesTable)
    .where(eq(deliveriesTable.orderId, order.id));
  assert.equal(reassignedDelivery.parentDeliveryId, nearestDeliveryId);
  assert.equal(reassignedDelivery.plannedDate, nearestDeliveryDate);
  assert.equal(reassignedDelivery.driverUserId, driverA.id);

  const retry = await call("POST", "/additional-orders", {
    key: scopedKey,
    body: {
      storeCode,
      scheduleMonth: month,
      chatText: "Нужны две канистры реагента",
      sourceChat: "Развоз · тест",
      sourceAuthor: "Ирина",
      sourceMessageAt: sourceAt,
      messageId: sourceMessageId,
      needsConfirmation: false,
      confirmReason: null,
      items: [{ productId, quantity: 2 }],
    },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.delivery.id, created.body.delivery.id);
  assert.equal(retry.body.alreadyCreated, true);

  const orders = await call(
    "GET",
    `/orders/search?storeCode=${encodeURIComponent(storeCode)}&month=${month}`,
    { key: scopedKey },
  );
  assert.equal(orders.status, 200);
  assert.ok(orders.body.some((item: any) =>
    item.id === order.id &&
    item.source?.chat === "Развоз · тест" &&
    item.source?.author === "Ирина" &&
    item.source?.messageId === sourceMessageId,
  ));

  const messageId = `max-comment-${randomUUID()}`;
  const comment = await call("POST", `/deliveries/${deliveryId}/comment`, {
    key: scopedKey,
    body: { comment: "Клиент подтвердил допзаказ", messageId },
  });
  assert.equal(comment.status, 200, JSON.stringify(comment.body));
  assert.match(comment.body.delivery.logisticianNote, /Клиент подтвердил допзаказ/);
  const commentRetry = await call("POST", `/deliveries/${deliveryId}/comment`, {
    key: scopedKey,
    body: { comment: "Клиент подтвердил допзаказ", messageId },
  });
  assert.equal(commentRetry.status, 200);
  assert.equal(commentRetry.body.alreadyAdded, true);
});

test("доставка переводится на другого водителя", async () => {
  const foreign = await call("POST", `/deliveries/${deliveryId}/reassign`, {
    body: { toPhone: phoneA, phone: phoneB },
  });
  assert.equal(foreign.status, 403);

  const moved = await call("POST", `/deliveries/${deliveryId}/reassign`, {
    body: { toPhone: phoneB, phone: phoneA },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.delivery.driverUserId, driverB.id);

  const again = await call("POST", `/deliveries/${deliveryId}/reassign`, {
    body: { toPhone: phoneB },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyAssigned, true);
});

test("неизвестный метод бота не уходит в основной API", async () => {
  const result = await call("GET", "/unknown");
  assert.equal(result.status, 404);
});
