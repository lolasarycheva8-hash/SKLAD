import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  appUsersTable, clientsTable, db, deliveriesTable, deliveryPhotosTable, deliverySetOverridesTable,
  loadingSheetEventsTable, loadingSheetPhotosTable, loadingSheetsTable, orderItemsTable, ordersTable,
  productsTable, sitesTable, type LoadingMark,
} from "@workspace/db";
import { isSetType, loadCompositions } from "./product-sets";
import { isAdditionalOrderType, isNoGoodsServiceType } from "./invoice-math";

type Database = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
export type LoadingActor = { name: string; logistician: boolean };

export class LoadingSheetError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

type Extra = { productId: string; name: string; unit: string; quantity: number };
type Content = { name: string; unit: string; quantity: number };
// contents — товары на одну коробочку, без цен.
type Box = { key: string; name: string; detail: string; contents: Content[] };
type PlanStop = {
  deliveryId: string; siteName: string; clientName: string; branch: string; type: string;
  problem: string; boxes: Box[]; extras: Extra[];
};
type DriverPlan = { driverName: string; stops: PlanStop[] };
type Line = {
  key: string; kind: "box" | "item"; name: string; unit: string; detail: string;
  quantity: number; computed: number; contents: Content[];
};
type StopView = Omit<PlanStop, "boxes" | "extras"> & {
  boxes: string[]; extras: { name: string; unit: string; quantity: number }[];
};
type Snapshot = { lines: Line[]; stops: StopView[] };
type IssuedSnapshot = {
  lines: (Line & { actual: number | null; note: string })[];
  stops: StopView[];
};
type SheetRow = typeof loadingSheetsTable.$inferSelect;

const capitalize = (value: string) => value.charAt(0).toLocaleUpperCase("ru") + value.slice(1);
const byText = (a: string, b: string) => a.localeCompare(b, "ru", { numeric: true });

/** Что везти на дату, по водителям. Считается из графика, наборов и заказов; ничего не пишет. */
export async function buildLoadingPlan(date: string, database: Database = db) {
  const rows = await database
    .select({
      id: deliveriesTable.id,
      siteId: sitesTable.id,
      siteName: sitesTable.name,
      branch: sitesTable.branch,
      clientId: sitesTable.clientId,
      clientName: clientsTable.name,
      siteClient: sitesTable.client,
      deliveryType: deliveriesTable.deliveryType,
      siteDeliveryType: sitesTable.deliveryType,
      orderId: deliveriesTable.orderId,
      driverUserId: deliveriesTable.driverUserId,
      driverName: appUsersTable.name,
      driverEmail: appUsersTable.email,
      legacyDriver: deliveriesTable.legacyDriver,
    })
    .from(deliveriesTable)
    .innerJoin(sitesTable, eq(deliveriesTable.siteId, sitesTable.id))
    .leftJoin(clientsTable, eq(sitesTable.clientId, clientsTable.id))
    .leftJoin(appUsersTable, eq(deliveriesTable.driverUserId, appUsersTable.id))
    .where(and(
      eq(deliveriesTable.plannedDate, date),
      isNull(deliveriesTable.archivedAt),
      isNull(deliveriesTable.deletionPendingAt),
      or(
        isNull(deliveriesTable.additionalOrderStatus),
        eq(deliveriesTable.additionalOrderStatus, "confirmed"),
      ),
    ));

  const typeOf = (row: (typeof rows)[number]) =>
    ((row.deliveryType ?? "").trim() || row.siteDeliveryType.trim()).toLocaleLowerCase("ru");
  const ids = rows.map((row) => row.id);
  const compositions = await loadCompositions(
    rows.filter((row) => isSetType(typeOf(row))).map((row) => ({
      id: row.id, siteId: row.siteId, clientId: row.clientId ?? row.siteId,
      deliveryType: typeOf(row), actualDate: date,
    })),
    database,
  );
  const customIds = new Set(
    ids.length
      ? (await database.select().from(deliverySetOverridesTable)
          .where(inArray(deliverySetOverridesTable.deliveryId, ids)))
          .filter((row) => row.items)
          .map((row) => row.deliveryId)
      : [],
  );
  // Заказ, привязанный к доставке, но без собственной доставки, едет вместе с ней.
  const attached = ids.length
    ? await database
        .select({ id: ordersTable.id, deliveryId: ordersTable.fulfillmentDeliveryId })
        .from(ordersTable)
        .where(and(
          inArray(ordersTable.fulfillmentDeliveryId, ids),
          sql`not exists (select 1 from deliveries d where d.order_id = ${ordersTable.id})`,
        ))
    : [];
  const ordersByDelivery = new Map<string, string[]>();
  for (const row of rows) if (row.orderId) ordersByDelivery.set(row.id, [row.orderId]);
  for (const order of attached) {
    ordersByDelivery.set(order.deliveryId!, [...(ordersByDelivery.get(order.deliveryId!) ?? []), order.id]);
  }
  const orderIds = [...new Set([...ordersByDelivery.values()].flat())];
  const items = orderIds.length
    ? await database
        .select({
          orderId: orderItemsTable.orderId, productId: productsTable.id,
          name: productsTable.name, unit: productsTable.unit, quantity: orderItemsTable.quantity,
        })
        .from(orderItemsTable)
        .innerJoin(productsTable, eq(orderItemsTable.productId, productsTable.id))
        .where(inArray(orderItemsTable.orderId, orderIds))
    : [];
  const setProductIds = [...new Set([...compositions.values()].flatMap((c) => c.items.map((i) => i.productId)))];
  const setProducts = new Map(
    setProductIds.length
      ? (await database.select({ id: productsTable.id, name: productsTable.name, unit: productsTable.unit })
          .from(productsTable).where(inArray(productsTable.id, setProductIds)))
          .map((row) => [row.id, row])
      : [],
  );

  const drivers = new Map<string, DriverPlan>();
  const unassigned: string[] = [];
  for (const row of rows) {
    const legacy = row.legacyDriver.trim();
    const driverKey = row.driverUserId ?? (legacy ? `name:${legacy}` : "");
    if (!driverKey) {
      unassigned.push(row.siteName);
      continue;
    }
    const type = typeOf(row);
    const extras: Extra[] = (ordersByDelivery.get(row.id) ?? [])
      .flatMap((orderId) => items.filter((item) => item.orderId === orderId))
      .map((item) => ({
        productId: item.productId, name: item.name, unit: item.unit, quantity: Number(item.quantity),
      }));
    const boxes: Box[] = [];
    let problem = "";
    if (!type) problem = "состав не задан";
    else if (isSetType(type)) {
      const composition = compositions.get(row.id);
      const content = composition?.items.filter((item) => item.quantity > 0) ?? [];
      if (!composition || !content.length) problem = "состав не задан";
      else {
        const custom = customIds.has(row.id);
        const setName = composition.setName;
        const base = !setName
          ? `${capitalize(type)} (особый состав)`
          : setName.toLocaleLowerCase("ru").startsWith(type) ? setName : `${capitalize(type)} ${setName}`;
        const signature = content.map((item) => `${item.productId}:${item.quantity}`).sort().join(",");
        const contents = content.map((item) => ({
          name: setProducts.get(item.productId)?.name ?? "товар",
          unit: setProducts.get(item.productId)?.unit ?? "шт",
          quantity: item.quantity,
        })).sort((a, b) => byText(a.name, b.name));
        boxes.push({
          contents,
          key: custom ? `box:${composition.setId}:${signature}` : `box:${composition.setId}`,
          name: custom && setName ? `${base} (изменён состав)` : base,
          detail: custom
            ? contents.map((item) => `${item.name} × ${item.quantity}`).join("; ")
            : "",
        });
      }
    } else if (isAdditionalOrderType(type) && !isNoGoodsServiceType(type) && !extras.length) {
      problem = "состав не задан";
    }
    const plan = drivers.get(driverKey) ?? {
      driverName: row.driverName || row.driverEmail || legacy,
      stops: [],
    };
    plan.stops.push({
      deliveryId: row.id, siteName: row.siteName, clientName: row.clientName ?? row.siteClient,
      branch: row.branch, type, problem, boxes, extras,
    });
    drivers.set(driverKey, plan);
  }
  return { drivers, unassigned: unassigned.sort(byText) };
}

function orderStops(stops: PlanStop[], order: string[]) {
  const position = new Map(order.map((id, index) => [id, index]));
  return [...stops].sort((a, b) =>
    (position.get(a.deliveryId) ?? Number.MAX_SAFE_INTEGER) - (position.get(b.deliveryId) ?? Number.MAX_SAFE_INTEGER) ||
    byText(a.branch, b.branch) || byText(a.siteName, b.siteName));
}

const stopView = (stop: PlanStop): StopView => ({
  ...stop,
  boxes: stop.boxes.map((box) => box.name),
  extras: stop.extras.map(({ name, unit, quantity }) => ({ name, unit, quantity })),
});

function currentContent(stops: PlanStop[], sheet: SheetRow | undefined) {
  const removed = new Set(sheet?.removedStopIds ?? []);
  const active = stops.filter((stop) => !removed.has(stop.deliveryId));
  const lines = new Map<string, Line>();
  const add = (
    key: string, kind: Line["kind"], name: string, unit: string, detail: string, quantity: number,
    contents: Content[] = [],
  ) => {
    const line = lines.get(key) ?? { key, kind, name, unit, detail, contents, quantity: 0, computed: 0 };
    line.computed = Math.round((line.computed + quantity) * 100) / 100;
    lines.set(key, line);
  };
  for (const stop of active) {
    for (const box of stop.boxes) add(box.key, "box", box.name, "шт", box.detail, 1, box.contents);
    for (const extra of stop.extras) add(`item:${extra.productId}`, "item", extra.name, extra.unit, "", extra.quantity);
  }
  const result = [...lines.values()].map((line) => ({
    ...line, quantity: sheet?.quantities[line.key] ?? line.computed,
  }));
  result.sort((a, b) =>
    a.kind.localeCompare(b.kind) || b.quantity - a.quantity || byText(a.name, b.name));
  return { lines: result, stops: active.map(stopView) };
}

function lineView(
  line: Line, mark: LoadingMark | undefined,
  change: "none" | "new" | "changed" | "removed" = "none", previous: number | null = null,
) {
  // Отметка действует, только пока количество не изменилось.
  const valid = mark && mark.quantity === line.quantity ? mark : undefined;
  return {
    ...line, contents: line.contents ?? [], checked: valid?.checked ?? false, actual: valid?.actual ?? null, note: valid?.note ?? "",
    change, previous,
  };
}

function sheetContent(stops: PlanStop[], sheet: SheetRow | undefined, actor: LoadingActor) {
  if (sheet?.status === "issued") {
    const issued = sheet.issued as IssuedSnapshot;
    return {
      lines: issued.lines.map((line) => ({ ...line, contents: line.contents ?? [], checked: true, change: "none" as const, previous: null })),
      stops: issued.stops.map((stop) => ({ ...stop, removed: false, change: "none" as const })),
    };
  }
  const current = currentContent(stops, sheet);
  const baseline = sheet?.status === "sent" ? (sheet.baseline as Snapshot) : null;
  const before = new Map(baseline?.lines.map((line) => [line.key, line]));
  const lines = current.lines.map((line) => {
    const old = before.get(line.key);
    const recounted = !!old && old.quantity !== line.quantity;
    const refilled = !!old && JSON.stringify(old.contents ?? []) !== JSON.stringify(line.contents);
    const change = !baseline ? "none" : !old ? "new" : recounted || refilled ? "changed" : "none";
    return lineView(line, sheet?.marks[line.key], change, recounted ? old!.quantity : null);
  });
  const present = new Set(current.lines.map((line) => line.key));
  for (const old of baseline?.lines ?? []) {
    if (!present.has(old.key)) {
      lines.push(lineView({ ...old, quantity: 0, computed: 0 }, undefined, "removed", old.quantity));
    }
  }
  const beforeStops = new Map(baseline?.stops.map((stop) => [stop.deliveryId, stop]));
  const signature = (stop: StopView) => JSON.stringify([
    stop.siteName, stop.type, stop.problem, stop.boxes,
    stop.extras.map((extra) => [extra.name, extra.quantity]),
  ]);
  const removed = new Set(sheet?.removedStopIds ?? []);
  type MarkedStop = StopView & { removed: boolean; change: "none" | "new" | "changed" | "removed" };
  const stopViews = stops.flatMap((stop): MarkedStop[] => {
    const view = stopView(stop);
    const old = beforeStops.get(stop.deliveryId);
    if (removed.has(stop.deliveryId)) {
      // Склад видит убранный магазин, только если уже получал его.
      if (!actor.logistician && !old) return [];
      return [{ ...view, removed: true, change: old ? "removed" as const : "none" as const }];
    }
    const change = !baseline ? "none" as const
      : !old ? "new" as const
        : signature(old) !== signature(view) ? "changed" as const : "none" as const;
    return [{ ...view, removed: false, change }];
  });
  const planned = new Set(stops.map((stop) => stop.deliveryId));
  for (const old of baseline?.stops ?? []) {
    if (!planned.has(old.deliveryId)) stopViews.push({ ...old, removed: true, change: "removed" });
  }
  return { lines, stops: stopViews };
}

async function toSheetDto(
  date: string, driverKey: string, plan: DriverPlan | undefined, sheet: SheetRow | undefined,
  actor: LoadingActor, database: Database,
) {
  const [photos, history] = sheet
    ? [
        await database.select().from(loadingSheetPhotosTable)
          .where(eq(loadingSheetPhotosTable.sheetId, sheet.id)).orderBy(asc(loadingSheetPhotosTable.createdAt)),
        await database.select().from(loadingSheetEventsTable)
          .where(eq(loadingSheetEventsTable.sheetId, sheet.id)).orderBy(asc(loadingSheetEventsTable.createdAt)),
      ]
    : [[], []];
  const content = sheetContent(orderStops(plan?.stops ?? [], sheet?.stopOrder ?? []), sheet, actor);
  return {
    id: sheet?.id ?? null,
    date,
    driverKey,
    driverName: plan?.driverName ?? sheet!.driverName,
    status: sheet?.status ?? ("draft" as const),
    comment: sheet?.comment ?? "",
    sentAt: sheet?.sentAt?.toISOString() ?? null,
    issuedAt: sheet?.issuedAt?.toISOString() ?? null,
    issuedByName: sheet?.issuedByName ?? null,
    lines: content.lines,
    stops: content.stops,
    photos: photos.map((photo) => ({
      id: photo.id, uploadedByName: photo.uploadedByName, createdAt: photo.createdAt.toISOString(),
    })),
    history: history.map((event) => ({
      createdAt: event.createdAt.toISOString(), userName: event.userName, action: event.action,
    })),
  };
}

export async function listLoadingSheets(date: string, actor: LoadingActor) {
  const plan = await buildLoadingPlan(date);
  const saved = await db.select().from(loadingSheetsTable).where(eq(loadingSheetsTable.loadDate, date));
  const byDriver = new Map(saved.map((sheet) => [sheet.driverKey, sheet]));
  const keys = [...new Set([...plan.drivers.keys(), ...byDriver.keys()])].filter((key) => {
    const sheet = byDriver.get(key);
    // Склад не видит черновики; логисту пустой черновик без доставок не нужен.
    if (!actor.logistician) return !!sheet && sheet.status !== "draft";
    return plan.drivers.has(key) || sheet!.status !== "draft";
  });
  const sheets = await Promise.all(keys.map((key) =>
    toSheetDto(date, key, plan.drivers.get(key), byDriver.get(key), actor, db)));
  sheets.sort((a, b) => byText(a.driverName, b.driverName));
  return { date, sheets, unassigned: actor.logistician ? plan.unassigned : [] };
}

async function findSheet(id: string, actor: LoadingActor, database: Database, lock = false) {
  const query = database.select().from(loadingSheetsTable).where(eq(loadingSheetsTable.id, id));
  const [sheet] = await (lock ? query.for("update") : query);
  if (!sheet || (!actor.logistician && sheet.status === "draft")) {
    throw new LoadingSheetError("Лист загрузки не найден", 404);
  }
  return sheet;
}

export async function getLoadingSheet(id: string, actor: LoadingActor, database: Database = db) {
  const sheet = await findSheet(id, actor, database);
  const plan = await buildLoadingPlan(sheet.loadDate, database);
  return toSheetDto(sheet.loadDate, sheet.driverKey, plan.drivers.get(sheet.driverKey), sheet, actor, database);
}

async function record(database: Database, sheetId: string, actor: LoadingActor, action: string) {
  await database.insert(loadingSheetEventsTable).values({ sheetId, userName: actor.name, action });
}

async function save(database: Database, id: string, patch: Partial<SheetRow>) {
  await database.update(loadingSheetsTable).set(patch).where(eq(loadingSheetsTable.id, id));
}

/** Строка листа появляется при первом действии логиста; дальше меняется под блокировкой. */
async function openDraft(
  database: Database, date: string, driverKey: string, actor: LoadingActor,
) {
  const plan = await buildLoadingPlan(date, database);
  const driver = plan.drivers.get(driverKey);
  if (driver) {
    await database.insert(loadingSheetsTable)
      .values({ loadDate: date, driverKey, driverName: driver.driverName })
      .onConflictDoNothing();
  }
  const [row] = await database.select().from(loadingSheetsTable)
    .where(and(eq(loadingSheetsTable.loadDate, date), eq(loadingSheetsTable.driverKey, driverKey)))
    .for("update");
  if (!row) throw new LoadingSheetError("У этого водителя нет доставок на выбранную дату", 404);
  return { sheet: row, stops: orderStops(driver?.stops ?? [], row.stopOrder), actor };
}

export async function updateLoadingPlan(
  input: {
    date: string; driverKey: string; stopOrder?: string[]; removedStopIds?: string[];
    quantityKey?: string; quantity?: number | null;
  },
  actor: LoadingActor,
) {
  return db.transaction(async (tx) => {
    const { sheet, stops } = await openDraft(tx, input.date, input.driverKey, actor);
    if (sheet.status === "issued") throw new LoadingSheetError("Лист уже выдан водителю");
    const names = new Map(stops.map((stop) => [stop.deliveryId, stop.siteName]));
    const patch: Partial<SheetRow> = {};
    if (input.stopOrder) {
      patch.stopOrder = input.stopOrder;
      if (sheet.status === "sent") await record(tx, sheet.id, actor, "Изменён порядок магазинов");
    }
    if (input.removedStopIds) {
      patch.removedStopIds = input.removedStopIds;
      for (const id of input.removedStopIds.filter((id) => !sheet.removedStopIds.includes(id))) {
        await record(tx, sheet.id, actor, `Убран магазин: ${names.get(id) ?? "неизвестный"}`);
      }
      for (const id of sheet.removedStopIds.filter((id) => !input.removedStopIds!.includes(id))) {
        await record(tx, sheet.id, actor, `Возвращён магазин: ${names.get(id) ?? "неизвестный"}`);
      }
    }
    if (input.quantityKey !== undefined && input.quantity !== undefined) {
      const line = currentContent(stops, { ...sheet, ...patch }).lines
        .find((item) => item.key === input.quantityKey);
      if (!line) throw new LoadingSheetError("Строки уже нет в листе, обновите страницу");
      const quantities = { ...sheet.quantities };
      if (input.quantity === null || input.quantity === line.computed) delete quantities[line.key];
      else quantities[line.key] = input.quantity;
      patch.quantities = quantities;
      await record(tx, sheet.id, actor,
        `Количество «${line.name}»: ${line.quantity} → ${quantities[line.key] ?? line.computed}`);
    }
    if (Object.keys(patch).length) await save(tx, sheet.id, patch);
    return getLoadingSheet(sheet.id, actor, tx);
  });
}

export async function sendLoadingSheet(date: string, driverKey: string, actor: LoadingActor) {
  return db.transaction(async (tx) => {
    const { sheet, stops } = await openDraft(tx, date, driverKey, actor);
    if (sheet.status !== "draft") throw new LoadingSheetError("Лист уже отправлен складу");
    const content = currentContent(stops, sheet);
    if (!content.stops.length) throw new LoadingSheetError("В листе нет ни одного магазина");
    await save(tx, sheet.id, { status: "sent", sentAt: new Date(), baseline: content });
    await record(tx, sheet.id, actor, "Лист отправлен складу");
    return getLoadingSheet(sheet.id, actor, tx);
  });
}

async function withSheet(
  id: string, actor: LoadingActor,
  change: (tx: Database, sheet: SheetRow, stops: () => Promise<PlanStop[]>) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    const sheet = await findSheet(id, actor, tx, true);
    await change(tx, sheet, async () => {
      const plan = await buildLoadingPlan(sheet.loadDate, tx);
      return orderStops(plan.drivers.get(sheet.driverKey)?.stops ?? [], sheet.stopOrder);
    });
    return getLoadingSheet(id, actor, tx);
  });
}

function requireSent(sheet: SheetRow) {
  if (sheet.status === "issued") throw new LoadingSheetError("Лист уже выдан водителю, изменить может только логист");
  if (sheet.status !== "sent") throw new LoadingSheetError("Лист ещё не отправлен складу");
}

export function markLoadingLine(
  id: string,
  input: { key: string; quantity: number; checked: boolean; actual: number | null; note: string },
  actor: LoadingActor,
) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    requireSent(sheet);
    const line = currentContent(await stops(), sheet).lines.find((item) => item.key === input.key);
    if (!line || line.quantity !== input.quantity) {
      throw new LoadingSheetError("Лист изменился, проверьте строку ещё раз");
    }
    if (input.actual !== null && input.actual > line.quantity) {
      throw new LoadingSheetError("Факт не может быть больше нужного количества", 400);
    }
    const marks = { ...sheet.marks };
    const actual = input.actual === line.quantity ? null : input.actual;
    if (!input.checked) delete marks[line.key];
    else marks[line.key] = { checked: true, actual, note: input.note.trim(), quantity: line.quantity };
    await save(tx, id, { marks });
    if (input.checked && actual !== null) {
      await record(tx, id, actor, `Не хватает «${line.name}»: ${actual} из ${line.quantity}`);
    }
  });
}

export function commentLoadingSheet(id: string, comment: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet) => {
    if (sheet.status === "issued" && !actor.logistician) requireSent(sheet);
    await save(tx, id, { comment: comment.trim() });
    await record(tx, id, actor, "Изменён комментарий");
  });
}

export async function assertPhotoAllowed(id: string, actor: LoadingActor) {
  const sheet = await findSheet(id, actor, db);
  if (!actor.logistician) requireSent(sheet);
}

export function addLoadingPhoto(id: string, objectPath: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet) => {
    if (!actor.logistician) requireSent(sheet);
    // Чужой файл (например акт доставки) нельзя зарегистрировать как фото загрузки.
    const [act] = await tx.select({ id: deliveryPhotosTable.id }).from(deliveryPhotosTable)
      .where(eq(deliveryPhotosTable.objectPath, objectPath));
    if (act) throw new LoadingSheetError("Файл уже используется", 400);
    const inserted = await tx.insert(loadingSheetPhotosTable)
      .values({ sheetId: id, objectPath, uploadedByName: actor.name })
      .onConflictDoNothing().returning();
    if (!inserted.length) throw new LoadingSheetError("Файл уже используется", 400);
    await record(tx, id, actor, "Добавлено фото загрузки");
  });
}

export function deleteLoadingPhoto(id: string, photoId: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet) => {
    // После выдачи фото остаются как подтверждение.
    if (sheet.status === "issued") throw new LoadingSheetError("Лист выдан, фото удалить нельзя");
    const removed = await tx.delete(loadingSheetPhotosTable)
      .where(and(eq(loadingSheetPhotosTable.id, photoId), eq(loadingSheetPhotosTable.sheetId, id)))
      .returning();
    if (removed.length) await record(tx, id, actor, "Удалено фото загрузки");
  });
}

export function issueLoadingSheet(id: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    requireSent(sheet);
    const [photo] = await tx.select({ id: loadingSheetPhotosTable.id }).from(loadingSheetPhotosTable)
      .where(eq(loadingSheetPhotosTable.sheetId, id)).limit(1);
    if (!photo) throw new LoadingSheetError("Приложите хотя бы одно фото загрузки");
    const content = currentContent(await stops(), sheet);
    const lines = content.lines.filter((line) => line.quantity > 0)
      .map((line) => lineView(line, sheet.marks[line.key]));
    const unmarked = lines.filter((line) => !line.checked).length;
    if (unmarked) throw new LoadingSheetError(`Отметьте все строки, осталось: ${unmarked}`);
    const issued: IssuedSnapshot = {
      lines: lines.map(({ checked: _checked, change: _change, previous: _previous, ...line }) => line),
      stops: content.stops,
    };
    await save(tx, id, { status: "issued", issued, issuedAt: new Date(), issuedByName: actor.name });
    await record(tx, id, actor, "Выдано водителю");
  });
}

export function updateIssuedLine(
  id: string, input: { key: string; actual: number; note: string }, actor: LoadingActor,
) {
  return withSheet(id, actor, async (tx, sheet) => {
    if (sheet.status !== "issued") throw new LoadingSheetError("Лист ещё не выдан");
    const issued = sheet.issued as IssuedSnapshot;
    const line = issued.lines.find((item) => item.key === input.key);
    if (!line) throw new LoadingSheetError("Строка не найдена", 404);
    const before = line.actual ?? line.quantity;
    line.actual = input.actual === line.quantity ? null : input.actual;
    line.note = input.note.trim();
    await save(tx, id, { issued });
    await record(tx, id, actor, `После выдачи «${line.name}»: ${before} → ${input.actual}`);
  });
}

export async function findLoadingPhoto(id: string, photoId: string, actor: LoadingActor) {
  await findSheet(id, actor, db);
  const [photo] = await db.select().from(loadingSheetPhotosTable)
    .where(and(eq(loadingSheetPhotosTable.id, photoId), eq(loadingSheetPhotosTable.sheetId, id)));
  return photo;
}
