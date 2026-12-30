import { and, asc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import {
  appUsersTable, clientsTable, db, deliveriesTable, deliveryPhotosTable, deliverySetOverridesTable,
  loadingSheetEventsTable, loadingSheetPhotosTable, loadingSheetsTable, orderItemsTable, ordersTable,
  productsTable, sitesTable, type LoadingMark,
} from "@workspace/db";
import { isSetType, loadCompositions } from "./product-sets";
import { isAdditionalOrderType, isNoGoodsServiceType } from "./invoice-math";
import { todayLocalISO } from "./deliveries";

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
  // Магазины листа, которые ждут этот товар, и сколько ждёт каждый.
  stores: StoreQuantity[];
  // Распределение излишка сверх графика: кому из магазинов и сколько в запас.
  given: StoreQuantity[]; spare: number;
};
type StoreQuantity = { deliveryId: string; siteName: string; quantity: number };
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
const round = (value: number) => Math.round(value * 100) / 100;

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
    stop: PlanStop, contents: Content[] = [],
  ) => {
    const line = lines.get(key) ??
      { key, kind, name, unit, detail, contents, quantity: 0, computed: 0, stores: [] as StoreQuantity[], given: [] as StoreQuantity[], spare: 0 };
    line.computed = round(line.computed + quantity);
    const store = line.stores.find((item) => item.deliveryId === stop.deliveryId);
    if (store) store.quantity = round(store.quantity + quantity);
    else line.stores.push({ deliveryId: stop.deliveryId, siteName: stop.siteName, quantity });
    lines.set(key, line);
  };
  for (const stop of active) {
    for (const box of stop.boxes) add(box.key, "box", box.name, "шт", box.detail, 1, stop, box.contents);
    for (const extra of stop.extras) add(`item:${extra.productId}`, "item", extra.name, extra.unit, "", extra.quantity, stop);
  }
  const result = [...lines.values()].map((line) => applySurplus(
    { ...line, quantity: sheet?.quantities[line.key] ?? line.computed },
    sheet?.allocations[line.key]?.surplus, active,
  ));
  result.sort((a, b) =>
    a.kind.localeCompare(b.kind) || b.quantity - a.quantity || byText(a.name, b.name));
  return { lines: result, stops: active.map(stopView) };
}

type Surplus = NonNullable<Allocation["surplus"]>;

const sum = (items: { quantity: number }[]) => round(items.reduce((total, item) => total + item.quantity, 0));
const surplusOf = (line: { quantity: number; computed: number }) =>
  Math.max(0, round(line.quantity - line.computed));

/** Добавляет магазинам их долю излишка. Решение действует, пока излишек и магазины те же. */
function applySurplus(line: Line, saved: Surplus | undefined, stops: { deliveryId: string; siteName: string }[]): Line {
  const base = line.stores.flatMap((store) => {
    const extra = line.given?.find((item) => item.deliveryId === store.deliveryId)?.quantity ?? 0;
    const quantity = round(store.quantity - extra);
    return quantity > 0 ? [{ ...store, quantity }] : [];
  });
  const names = new Map(stops.map((stop) => [stop.deliveryId, stop.siteName]));
  const valid = saved && saved.amount === surplusOf(line) && saved.stores.every((item) => names.has(item.deliveryId));
  const given = valid
    ? saved.stores.map((item) => ({ ...item, siteName: names.get(item.deliveryId)! }))
    : [];
  const stores = base.map((store) => ({ ...store }));
  for (const item of given) {
    const store = stores.find((candidate) => candidate.deliveryId === item.deliveryId);
    if (store) store.quantity = round(store.quantity + item.quantity);
    else stores.push({ ...item });
  }
  return { ...line, stores, given, spare: valid ? saved.spare : 0 };
}

/** Сколько недополучили магазины: запас и излишек без магазина в это не входят. */
function missedByStores(line: { quantity: number; actual: number | null; stores: StoreQuantity[] }) {
  const need = Math.min(line.quantity, sum(line.stores));
  return Math.max(0, round(need - (line.actual ?? line.quantity)));
}

function outcome(
  line: { key: string; quantity: number; computed: number; actual: number | null; stores: StoreQuantity[]; spare: number },
  allocations: Record<string, Allocation>,
) {
  return {
    shortage: shortageStores(line, allocations),
    missed: missedByStores(line),
    unassigned: surplusOf(line) ? Math.max(0, round(line.quantity - sum(line.stores) - line.spare)) : 0,
  };
}

function lineView(
  line: Line, mark: LoadingMark | undefined,
  change: "none" | "new" | "changed" | "removed" = "none", previous: number | null = null,
) {
  // Отметка действует, только пока количество не изменилось.
  const valid = mark && mark.quantity === line.quantity ? mark : undefined;
  return {
    ...line, contents: line.contents ?? [], stores: line.stores ?? [], given: line.given ?? [], spare: line.spare ?? 0, checked: valid?.checked ?? false, actual: valid?.actual ?? null, note: valid?.note ?? "",
    change, previous,
  };
}

function sheetContent(stops: PlanStop[], sheet: SheetRow | undefined, actor: LoadingActor) {
  if (sheet?.status === "issued") {
    const issued = sheet.issued as IssuedSnapshot;
    return {
      lines: issued.lines.map((line) => ({ ...line, contents: line.contents ?? [], stores: line.stores ?? [], given: line.given ?? [], spare: line.spare ?? 0, checked: true, change: "none" as const, previous: null })),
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
      lines.push(lineView({ ...old, quantity: 0, computed: 0, given: [], spare: 0 }, undefined, "removed", old.quantity));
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

type Allocation = NonNullable<SheetRow["allocations"][string]>;

/** Кому не довезли: единственный магазин подставляется сам, иначе выбор логиста, пока он подходит. */
function shortageStores(
  line: { key: string; quantity: number; actual: number | null; stores: StoreQuantity[] },
  allocations: Record<string, Allocation>,
): StoreQuantity[] {
  const shortage = missedByStores(line);
  if (shortage <= 0) return [];
  if (line.stores.length === 1) return [{ ...line.stores[0]!, quantity: shortage }];
  const saved = allocations[line.key];
  if (!saved || saved.shortage !== shortage) return [];
  const chosen = saved.stores.flatMap((item) => {
    const store = line.stores.find((candidate) => candidate.deliveryId === item.deliveryId);
    return store ? [{ deliveryId: store.deliveryId, siteName: store.siteName, quantity: item.quantity }] : [];
  });
  return chosen.length === saved.stores.length ? chosen : [];
}

const storeLabel = (stores: StoreQuantity[]) =>
  stores.length === 1 ? stores[0]!.siteName : "магазин не указан";

function stopItems(stop: PlanStop) {
  const items = new Map<string, { name: string; quantity: number; box: boolean; contents: Content[] }>();
  for (const box of stop.boxes) items.set(box.key, { name: box.name, quantity: 1, box: true, contents: box.contents });
  for (const extra of stop.extras) {
    const key = `item:${extra.productId}`;
    items.set(key, {
      name: extra.name, box: false, contents: [],
      quantity: round((items.get(key)?.quantity ?? 0) + extra.quantity),
    });
  }
  return items;
}

/** Что изменилось в графике, заказах и наборах: по строке на магазин и товар. */
function describeChanges(before: PlanStop[], after: PlanStop[]): string[] {
  const events: string[] = [];
  const old = new Map(before.map((stop) => [stop.deliveryId, stop]));
  const now = new Map(after.map((stop) => [stop.deliveryId, stop]));
  for (const id of new Set([...old.keys(), ...now.keys()])) {
    const a = old.get(id);
    const b = now.get(id);
    const site = (b ?? a)!.siteName;
    const first = events.length;
    const was = a ? stopItems(a) : new Map<string, never>();
    const is = b ? stopItems(b) : new Map<string, never>();
    for (const key of new Set([...was.keys(), ...is.keys()])) {
      const x = was.get(key);
      const y = is.get(key);
      const item = (y ?? x)!;
      if ((x?.quantity ?? 0) !== (y?.quantity ?? 0)) {
        const source = !a || !b || item.box ? "Изменена доставка" : "Изменён заказ";
        events.push(`${source} · ${site}: ${item.name}, ${x?.quantity ?? 0} → ${y?.quantity ?? 0}`);
      } else if (x && y && item.box) {
        const names = new Set([...x.contents, ...y.contents].map((content) => content.name));
        for (const name of names) {
          const from = x.contents.find((content) => content.name === name)?.quantity ?? 0;
          const to = y.contents.find((content) => content.name === name)?.quantity ?? 0;
          if (from !== to) events.push(`Изменён набор · ${site}: ${item.name}, ${name}, ${from} → ${to}`);
        }
      }
    }
    if (events.length === first) {
      if (!a) events.push(`Изменена доставка · ${site}: магазин добавлен, состав не задан`);
      else if (!b) events.push(`Изменена доставка · ${site}: магазин убран из листа`);
      else if (a.type !== b.type) {
        events.push(`Изменена доставка · ${site}: тип «${a.type || "не указан"}» → «${b.type || "не указан"}»`);
      }
    }
  }
  return events;
}

/** Дописывает в историю отправленного листа всё, что изменилось с прошлой проверки. */
async function syncHistory(database: Database, sheet: SheetRow, userName: string): Promise<SheetRow> {
  if (sheet.status !== "sent" || !sheet.seen) return sheet;
  const plan = await buildLoadingPlan(sheet.loadDate, database);
  const current = orderStops(plan.drivers.get(sheet.driverKey)?.stops ?? [], sheet.stopOrder);
  const events = describeChanges(sheet.seen as PlanStop[], current);
  if (!events.length) return sheet;
  for (const action of events) {
    await database.insert(loadingSheetEventsTable)
      .values({ sheetId: sheet.id, userName, action, createdAt: new Date() });
  }
  await save(database, sheet.id, { seen: current });
  return { ...sheet, seen: current };
}

/** Вызывается после любого изменения в приложении, чтобы время и автор в истории были точными. */
export async function syncSentSheets(userName: string, date?: string) {
  const since = new Date(`${todayLocalISO()}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - 14);
  const sheets = await db.select({ id: loadingSheetsTable.id }).from(loadingSheetsTable).where(and(
    eq(loadingSheetsTable.status, "sent"),
    date ? eq(loadingSheetsTable.loadDate, date)
      : gte(loadingSheetsTable.loadDate, since.toISOString().slice(0, 10)),
  ));
  for (const { id } of sheets) {
    await db.transaction(async (tx) => {
      const [sheet] = await tx.select().from(loadingSheetsTable)
        .where(eq(loadingSheetsTable.id, id)).for("update");
      if (sheet) await syncHistory(tx, sheet, userName);
    });
  }
}

/** Фото, сделанное до отзыва листа: остаётся в истории и новую загрузку не подтверждает. */
const isPreviousPhoto = (sheet: SheetRow, photo: { createdAt: Date }) =>
  !!sheet.sentAt && (sheet.status === "draft" || photo.createdAt < sheet.sentAt);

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
    lines: content.lines.map((line) => ({ ...line, ...outcome(line, sheet?.allocations ?? {}) })),
    stops: content.stops,
    photos: photos.map((photo) => ({
      id: photo.id, uploadedByName: photo.uploadedByName, createdAt: photo.createdAt.toISOString(),
      previous: isPreviousPhoto(sheet!, photo),
    })),
    history: history.map((event) => ({
      createdAt: event.createdAt.toISOString(), userName: event.userName, action: event.action,
    })),
  };
}

export async function listLoadingSheets(date: string, actor: LoadingActor) {
  await syncSentSheets("автоматически", date);
  const plan = await buildLoadingPlan(date);
  const saved = await db.select().from(loadingSheetsTable).where(eq(loadingSheetsTable.loadDate, date));
  const byDriver = new Map(saved.map((sheet) => [sheet.driverKey, sheet]));
  const keys = [...new Set([...plan.drivers.keys(), ...byDriver.keys()])].filter((key) => {
    const sheet = byDriver.get(key);
    // Склад не видит черновики; логисту пустой черновик без доставок не нужен.
    if (!actor.logistician) return !!sheet && sheet.status !== "draft";
    return plan.drivers.has(key) || sheet!.status !== "draft" || !!sheet!.sentAt;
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
  let sheet = await findSheet(id, actor, database);
  // Вне транзакции записи (прямое открытие листа) сначала дописываем историю.
  if (database === db && sheet.status === "sent") {
    await syncSentSheets("автоматически", sheet.loadDate);
    sheet = await findSheet(id, actor, database);
  }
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
  const sheet = await syncHistory(database, row, "автоматически");
  return { sheet, stops: orderStops(driver?.stops ?? [], sheet.stopOrder) };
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
      const changed = [
        ...input.removedStopIds.filter((id) => !sheet.removedStopIds.includes(id)).map((id) => ({ id, removed: true })),
        ...sheet.removedStopIds.filter((id) => !input.removedStopIds!.includes(id)).map((id) => ({ id, removed: false })),
      ];
      for (const { id, removed } of changed) {
        const stop = stops.find((item) => item.deliveryId === id);
        const title = `${removed ? "Магазин убран" : "Магазин возвращён"} вручную · ${stop?.siteName ?? "неизвестный"}`;
        const items = stop ? [...stopItems(stop).values()] : [];
        if (!items.length) await record(tx, sheet.id, actor, title);
        for (const item of items) {
          const move = removed ? `${item.quantity} → 0` : `0 → ${item.quantity}`;
          await record(tx, sheet.id, actor, `${title}: ${item.name}, ${move}`);
        }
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
        `Количество изменено вручную · весь лист: ${line.name}, ${line.quantity} → ${quantities[line.key] ?? line.computed}`);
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
    // Пока отозванный лист был черновиком, график и заказы могли измениться.
    for (const action of sheet.seen ? describeChanges(sheet.seen as PlanStop[], stops) : []) {
      await record(tx, sheet.id, { ...actor, name: "автоматически" }, action);
    }
    await save(tx, sheet.id, { status: "sent", sentAt: new Date(), baseline: content, seen: stops });
    await record(tx, sheet.id, actor, sheet.sentAt ? "Лист отправлен складу повторно" : "Лист отправлен складу");
    return getLoadingSheet(sheet.id, actor, tx);
  });
}

async function withSheet(
  id: string, actor: LoadingActor,
  change: (tx: Database, sheet: SheetRow, stops: () => Promise<PlanStop[]>) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    const sheet = await syncHistory(tx, await findSheet(id, actor, tx, true), "автоматически");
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
    const before = lineView(line, sheet.marks[line.key]).actual;
    const after = input.checked ? actual : null;
    if (before !== after) {
      const where = `${storeLabel(line.stores)}: ${line.name}`;
      await record(tx, id, actor, after !== null
        ? `Отмечена нехватка · ${where}, нужно ${line.quantity}, есть ${before ?? line.quantity} → ${after}`
        : `Нехватка снята · ${where}, есть ${before} → ${line.quantity}`);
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
      .values({ sheetId: id, objectPath, uploadedByName: actor.name, createdAt: new Date() })
      .onConflictDoNothing().returning();
    if (!inserted.length) throw new LoadingSheetError("Файл уже используется", 400);
    await record(tx, id, actor, "Добавлено фото загрузки");
  });
}

export function deleteLoadingPhoto(id: string, photoId: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet) => {
    // После выдачи фото остаются как подтверждение.
    if (sheet.status === "issued") throw new LoadingSheetError("Лист выдан, фото удалить нельзя");
    const [photo] = await tx.select().from(loadingSheetPhotosTable)
      .where(and(eq(loadingSheetPhotosTable.id, photoId), eq(loadingSheetPhotosTable.sheetId, id)));
    if (photo && isPreviousPhoto(sheet, photo)) {
      throw new LoadingSheetError("Фото до отзыва остаётся в истории");
    }
    const removed = await tx.delete(loadingSheetPhotosTable)
      .where(and(eq(loadingSheetPhotosTable.id, photoId), eq(loadingSheetPhotosTable.sheetId, id)))
      .returning();
    if (removed.length) await record(tx, id, actor, "Удалено фото загрузки");
  });
}

export function issueLoadingSheet(id: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    requireSent(sheet);
    const photos = await tx.select().from(loadingSheetPhotosTable)
      .where(eq(loadingSheetPhotosTable.sheetId, id));
    if (!photos.some((photo) => !isPreviousPhoto(sheet, photo))) throw new LoadingSheetError("Приложите хотя бы одно фото загрузки");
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
    await record(tx, id, actor,
      `После выдачи изменено количество · ${storeLabel(line.stores ?? [])}: ${line.name}, ${before} → ${input.actual}`);
  });
}

export function setShortageStores(
  id: string, input: { key: string; stores: { deliveryId: string; quantity: number }[] }, actor: LoadingActor,
) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    if (sheet.status === "draft") throw new LoadingSheetError("Лист ещё не отправлен складу");
    const found = sheet.status === "issued"
      ? (sheet.issued as IssuedSnapshot).lines.find((item) => item.key === input.key)
      : currentContent(await stops(), sheet).lines.find((item) => item.key === input.key);
    if (!found) throw new LoadingSheetError("Строка не найдена", 404);
    const actual = sheet.status === "issued"
      ? (found as IssuedSnapshot["lines"][number]).actual
      : lineView(found, sheet.marks[found.key]).actual;
    const line = { key: found.key, quantity: found.quantity, stores: found.stores ?? [], actual };
    const shortage = missedByStores(line);
    if (shortage <= 0) throw new LoadingSheetError("По этой строке нехватки нет");
    for (const item of input.stores) {
      const store = line.stores.find((candidate) => candidate.deliveryId === item.deliveryId);
      if (!store) throw new LoadingSheetError("Этот магазин не ждал этот товар", 400);
      if (item.quantity > store.quantity) {
        throw new LoadingSheetError(`${store.siteName} ждал только ${store.quantity}`, 400);
      }
    }
    const unique = new Set(input.stores.map((item) => item.deliveryId)).size;
    const total = round(input.stores.reduce((sum, item) => sum + item.quantity, 0));
    if (unique !== input.stores.length || total !== shortage) {
      throw new LoadingSheetError(`Сумма по магазинам должна равняться нехватке: ${shortage}`, 400);
    }
    const describe = (stores: StoreQuantity[]) => stores.length
      ? stores.map((store) => `${store.siteName} — ${store.quantity}`).join(", ")
      : "не указано";
    const before = shortageStores(line, sheet.allocations);
    const allocations = {
      ...sheet.allocations,
      [line.key]: { ...sheet.allocations[line.key], shortage, stores: input.stores },
    };
    await save(tx, id, { allocations });
    await record(tx, id, actor,
      `Кому не хватило «${found.name}»: ${describe(before)} → ${describe(shortageStores(line, allocations))}`);
  });
}

export function setSurplusStores(
  id: string, input: { key: string; stores: { deliveryId: string; quantity: number }[]; spare: number },
  actor: LoadingActor,
) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    if (sheet.status === "draft") throw new LoadingSheetError("Лист ещё не отправлен складу");
    const issued = sheet.status === "issued" ? (sheet.issued as IssuedSnapshot) : null;
    const content = issued ?? currentContent(await stops(), sheet);
    const line = content.lines.find((item) => item.key === input.key);
    if (!line) throw new LoadingSheetError("Строка не найдена", 404);
    const amount = surplusOf(line);
    if (!amount) throw new LoadingSheetError("По этой строке излишка нет");
    const ids = new Set(input.stores.map((item) => item.deliveryId));
    if (ids.size !== input.stores.length ||
      input.stores.some((item) => !content.stops.some((stop) => stop.deliveryId === item.deliveryId))) {
      throw new LoadingSheetError("Такого магазина нет в листе", 400);
    }
    if (round(sum(input.stores) + input.spare) !== amount) {
      throw new LoadingSheetError(`Магазины и запас вместе должны давать излишек: ${amount}`, 400);
    }
    const surplus = { amount, stores: input.stores, spare: input.spare };
    const before = issued ? line : applySurplus(line, sheet.allocations[line.key]?.surplus, content.stops);
    const next = applySurplus(line, surplus, content.stops);
    const describe = (value: { given?: StoreQuantity[]; spare?: number }) => [
      ...(value.given ?? []).map((store) => `${store.siteName} — ${store.quantity}`),
      ...(value.spare ? [`запас — ${value.spare}`] : []),
    ].join(", ") || "без магазина";
    const allocations = {
      ...sheet.allocations,
      [line.key]: { ...(sheet.allocations[line.key] ?? { shortage: 0, stores: [] }), surplus },
    };
    const action = `Излишек «${line.name}» (${amount} ${line.unit}): ${describe(before)} → ${describe(next)}`;
    if (issued) Object.assign(line, next);
    await save(tx, id, { allocations, ...(issued ? { issued } : {}) });
    await record(tx, id, actor, action);
  });
}

export function recallLoadingSheet(id: string, reason: string, actor: LoadingActor) {
  return withSheet(id, actor, async (tx, sheet, stops) => {
    if (sheet.status === "issued") throw new LoadingSheetError("Лист уже выдан водителю, отозвать нельзя");
    if (sheet.status !== "sent") throw new LoadingSheetError("Лист не отправлен складу");
    if (!reason.trim()) throw new LoadingSheetError("Укажите причину", 400);
    const lines = currentContent(await stops(), sheet).lines.map((line) => lineView(line, sheet.marks[line.key]));
    const marked = lines.filter((line) => line.checked).map((line) =>
      `${line.name} — ${line.actual ?? line.quantity} из ${line.quantity}${line.note ? ` (${line.note})` : ""}`);
    await record(tx, id, actor, `Лист отозван со склада. Причина: ${reason.trim()}`);
    if (marked.length) await record(tx, id, actor, `Отметки до отзыва: ${marked.join("; ")}`);
    // Склад проверяет загрузку заново; решения логиста по излишку остаются.
    const allocations = Object.fromEntries(Object.entries(sheet.allocations)
      .map(([key, value]) => [key, { ...value, shortage: 0, stores: [] }]));
    await save(tx, id, { status: "draft", marks: {}, allocations });
  });
}

export async function findLoadingPhoto(id: string, photoId: string, actor: LoadingActor) {
  await findSheet(id, actor, db);
  const [photo] = await db.select().from(loadingSheetPhotosTable)
    .where(and(eq(loadingSheetPhotosTable.id, photoId), eq(loadingSheetPhotosTable.sheetId, id)));
  return photo;
}
