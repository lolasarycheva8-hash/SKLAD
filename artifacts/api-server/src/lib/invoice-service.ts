import {
  and,
  count,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import {
  appUsersTable,
  clientsTable,
  db,
  deliveriesTable,
  deliveryPhotosTable,
  invoicePayersTable,
  invoiceRequestDeliveriesTable,
  invoiceRequestLinesTable,
  invoiceRequestsTable,
  invoiceSettingsTable,
  orderItemsTable,
  ordersTable,
  productsTable,
  sitesTable,
  normalizeClientNameWhitespace,
} from "@workspace/db";
import {
  amountToCents,
  centsToMoney,
  countDeliveryPoints,
  inclusiveVatCents,
  isAdditionalOrderType,
  isNoGoodsServiceType,
  moneyToCents,
} from "./invoice-math.ts";
import { isSetType, loadCompositions } from "./product-sets";
import { loadPriceHistory, priceOn } from "./product-prices";
import { invoiceNumber } from "./invoice-guards.ts";

type DbOrTx = typeof db | PgTransaction<any, any, any>;
type ActMode = "with_act" | "approved" | "all";

export function invoiceDateOnly(value: Date | string): string {
  if (typeof value === "string") return value;
  const year = value.getUTCFullYear();
  const month = String(value.getUTCMonth() + 1).padStart(2, "0");
  const day = String(value.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export class InvoiceServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const SEEDED_PAYER_NAMES = [
  "АЛЬТ ООО",
  "МИКА ООО",
  "БАСТИОН ООО",
  "ПРИМЕКС ООО",
  "ВИЗИТ ООО",
  "КЛИНИНГ МСК ООО",
  "ШАНС ООО",
  "АЛЬФА КЛИНИНГ ООО",
] as const;
const SEPARATE_DELIVERY_PAYERS: readonly string[] = ["МИКА ООО", "ПРИМЕКС ООО"];

function normalizeLegalName(value: string): string {
  return normalizeClientNameWhitespace(value)
    .toLocaleUpperCase("ru")
    .replace(/^(?:ООО|АО|ПАО|ИП)\s*/u, "")
    .replace(/\s*(?:ООО|АО|ПАО|ИП)$/u, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export async function ensureInvoiceSetup(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(invoiceSettingsTable)
      .values({ id: "default" })
      .onConflictDoNothing();
    const [settings] = await tx
      .select()
      .from(invoiceSettingsTable)
      .where(eq(invoiceSettingsTable.id, "default"))
      .for("update");
    if (!settings || settings.payerDefaultsSeededAt) return;

    await tx
      .insert(invoicePayersTable)
      .values(
        SEEDED_PAYER_NAMES.map((legalName) => ({
          legalName,
          deliveryBilledSeparately: SEPARATE_DELIVERY_PAYERS.includes(legalName),
        })),
      )
      .onConflictDoNothing();
    const payers = await tx.select().from(invoicePayersTable);
    const payerByName = new Map(
      payers.map((payer) => [normalizeLegalName(payer.legalName), payer.id]),
    );
    const clients = await tx
      .select({ id: clientsTable.id, name: clientsTable.name })
      .from(clientsTable)
      .where(isNull(clientsTable.defaultPayerId));

    for (const client of clients) {
      const payerId = payerByName.get(normalizeLegalName(client.name));
      if (!payerId) continue;
      await tx
        .update(clientsTable)
        .set({ defaultPayerId: payerId })
        .where(
          and(
            eq(clientsTable.id, client.id),
            isNull(clientsTable.defaultPayerId),
          ),
        );
    }

    await tx
      .update(invoiceSettingsTable)
      .set({ payerDefaultsSeededAt: new Date() })
      .where(eq(invoiceSettingsTable.id, "default"));
  });
}

export async function readInvoiceSettings(
  database: DbOrTx = db,
): Promise<{
  accountingSince: string;
  vatRate: number;
  pricesIncludeVat: boolean;
  deliveryPricePerPoint: number;
}> {
  const [row] = await database
    .select()
    .from(invoiceSettingsTable)
    .where(eq(invoiceSettingsTable.id, "default"));
  if (!row) throw new Error("Настройки счетов не инициализированы");
  return {
    accountingSince: row.accountingSince,
    vatRate: Number(row.vatRate),
    pricesIncludeVat: row.pricesIncludeVat,
    deliveryPricePerPoint: Number(row.deliveryPricePerPoint),
  };
}

export async function listInvoicePayers() {
  return db
    .select({
      id: invoicePayersTable.id,
      legalName: invoicePayersTable.legalName,
      inn: invoicePayersTable.inn,
      deliveryBilledSeparately: invoicePayersTable.deliveryBilledSeparately,
    })
    .from(invoicePayersTable)
    .orderBy(invoicePayersTable.legalName);
}

export async function updateInvoicePayer(
  id: string,
  patch: {
    legalName?: string;
    inn?: string | null;
    deliveryBilledSeparately?: boolean;
  },
) {
  const values: typeof patch = {};
  if (patch.deliveryBilledSeparately !== undefined) {
    values.deliveryBilledSeparately = patch.deliveryBilledSeparately;
  }
  if (patch.legalName !== undefined) {
    values.legalName = normalizeClientNameWhitespace(patch.legalName);
    if (!values.legalName) {
      throw new InvoiceServiceError("Укажите название плательщика", 400);
    }
  }
  if (patch.inn !== undefined) values.inn = patch.inn?.trim() || null;

  const [payer] = await db
    .update(invoicePayersTable)
    .set(values)
    .where(eq(invoicePayersTable.id, id))
    .returning({
      id: invoicePayersTable.id,
      legalName: invoicePayersTable.legalName,
      inn: invoicePayersTable.inn,
      deliveryBilledSeparately: invoicePayersTable.deliveryBilledSeparately,
    });
  if (!payer) throw new InvoiceServiceError("Плательщик не найден", 404);
  return payer;
}

export async function updateInvoiceSettings(patch: {
  accountingSince?: string;
  deliveryPricePerPoint?: number;
}) {
  const values: {
    accountingSince?: string;
    deliveryPricePerPoint?: string;
  } = {};
  if (patch.accountingSince !== undefined) {
    values.accountingSince = patch.accountingSince;
  }
  if (patch.deliveryPricePerPoint !== undefined) {
    values.deliveryPricePerPoint = patch.deliveryPricePerPoint.toFixed(2);
  }
  const [row] = await db
    .update(invoiceSettingsTable)
    .set(values)
    .where(eq(invoiceSettingsTable.id, "default"))
    .returning();
  if (!row) throw new Error("Настройки счетов не найдены");
  return {
    accountingSince: row.accountingSince,
    vatRate: Number(row.vatRate),
    pricesIncludeVat: row.pricesIncludeVat,
    deliveryPricePerPoint: Number(row.deliveryPricePerPoint),
  };
}

export async function listPayerAssignments(filters: {
  clientId?: string;
  branch?: string;
  search?: string;
}) {
  const [clients, payerRows] = await Promise.all([
    db
      .select({
        id: clientsTable.id,
        name: clientsTable.name,
        defaultPayerId: clientsTable.defaultPayerId,
      })
      .from(clientsTable)
      .orderBy(sql`lower(${clientsTable.name})`),
    db.select().from(invoicePayersTable),
  ]);
  const payerNames = new Map(payerRows.map((row) => [row.id, row.legalName]));
  const sites = await db
    .select({
      id: sitesTable.id,
      name: sitesTable.name,
      storeCode: sitesTable.storeCode,
      address: sitesTable.address,
      branch: sitesTable.branch,
      clientId: clientsTable.id,
      clientName: clientsTable.name,
      clientPayerId: clientsTable.defaultPayerId,
      payerId: sitesTable.payerId,
    })
    .from(sitesTable)
    .innerJoin(clientsTable, eq(sitesTable.clientId, clientsTable.id))
    .where(
      and(
        filters.clientId ? eq(sitesTable.clientId, filters.clientId) : undefined,
        filters.branch ? eq(sitesTable.branch, filters.branch) : undefined,
        filters.search
          ? or(
              ilike(sitesTable.name, `%${filters.search}%`),
              ilike(sitesTable.address, `%${filters.search}%`),
            )
          : undefined,
      ),
    )
    .orderBy(sql`lower(${sitesTable.name})`)
    .limit(10000);

  return {
    clients: clients.map((client) => ({
      id: client.id,
      name: client.name,
      defaultPayerId: client.defaultPayerId,
      defaultPayerName: client.defaultPayerId
        ? payerNames.get(client.defaultPayerId) ?? null
        : null,
    })),
    sites: sites.map((site) => {
      const effectivePayerId = site.payerId ?? site.clientPayerId;
      return {
        id: site.id,
        name: site.name,
        storeCode: site.storeCode,
        address: site.address,
        branch: site.branch,
        clientId: site.clientId,
        clientName: site.clientName,
        payerId: site.payerId,
        payerName: site.payerId ? payerNames.get(site.payerId) ?? null : null,
        effectivePayerId,
        effectivePayerName: effectivePayerId
          ? payerNames.get(effectivePayerId) ?? null
          : null,
      };
    }),
  };
}

export async function updatePayerAssignments(
  assignments: Array<{
    scope: "client" | "site";
    targetId: string;
    payerId?: string | null;
  }>,
): Promise<{ updated: number }> {
  const uniqueKeys = new Set<string>();
  for (const assignment of assignments) {
    const key = `${assignment.scope}:${assignment.targetId}`;
    if (uniqueKeys.has(key)) {
      throw new InvoiceServiceError("Объект указан в списке несколько раз", 400);
    }
    uniqueKeys.add(key);
  }

  await db.transaction(async (tx) => {
    const payerIds = [
      ...new Set(
        assignments
          .map((item) => item.payerId)
          .filter((value): value is string => !!value),
      ),
    ];
    if (payerIds.length) {
      const found = await tx
        .select({ id: invoicePayersTable.id })
        .from(invoicePayersTable)
        .where(inArray(invoicePayersTable.id, payerIds));
      if (found.length !== payerIds.length) {
        throw new InvoiceServiceError("Выбранный плательщик не найден", 400);
      }
    }

    for (const assignment of assignments) {
      if (assignment.scope === "client") {
        const [updated] = await tx
          .update(clientsTable)
          .set({ defaultPayerId: assignment.payerId ?? null })
          .where(eq(clientsTable.id, assignment.targetId))
          .returning({ id: clientsTable.id });
        if (!updated) {
          throw new InvoiceServiceError("Клиент не найден", 404);
        }
      } else {
        const [updated] = await tx
          .update(sitesTable)
          .set({ payerId: assignment.payerId ?? null })
          .where(eq(sitesTable.id, assignment.targetId))
          .returning({ id: sitesTable.id });
        if (!updated) {
          throw new InvoiceServiceError("Объект не найден", 404);
        }
      }
    }
  });
  return { updated: assignments.length };
}

type PreviewFilters = {
  dateFrom: string;
  dateTo: string;
  payerId?: string;
  branch?: string;
  deliveryTypes?: string[];
  actMode: ActMode;
};

type RawDelivery = {
  id: string;
  siteId: string;
  siteName: string;
  address: string;
  branch: string;
  clientId: string;
  clientName: string;
  clientPayerId: string | null;
  payerId: string | null;
  legacyDriver: string;
  driverName: string | null;
  actualDate: string | null;
  deliveryType: string | null;
  siteDeliveryType: string;
  orderId: string | null;
  additionalOrderStatus: string | null;
  actApprovedAt: Date | null;
};

export async function previewInvoiceDeliveries(
  filters: PreviewFilters,
  database: DbOrTx = db,
) {
  const settings = await readInvoiceSettings(database);
  if (filters.dateFrom > filters.dateTo) {
    throw new InvoiceServiceError("Дата начала периода позже даты окончания", 400);
  }
  const rows = await database
    .select({
      id: deliveriesTable.id,
      siteId: sitesTable.id,
      siteName: sitesTable.name,
      address: sitesTable.address,
      branch: sitesTable.branch,
      clientId: clientsTable.id,
      clientName: clientsTable.name,
      clientPayerId: clientsTable.defaultPayerId,
      payerId: sitesTable.payerId,
      legacyDriver: deliveriesTable.legacyDriver,
      driverName: appUsersTable.name,
      actualDate: deliveriesTable.actualDate,
      deliveryType: deliveriesTable.deliveryType,
      siteDeliveryType: sitesTable.deliveryType,
      orderId: deliveriesTable.orderId,
      additionalOrderStatus: deliveriesTable.additionalOrderStatus,
      actApprovedAt: deliveriesTable.actApprovedAt,
    })
    .from(deliveriesTable)
    .innerJoin(sitesTable, eq(deliveriesTable.siteId, sitesTable.id))
    .innerJoin(clientsTable, eq(sitesTable.clientId, clientsTable.id))
    .leftJoin(appUsersTable, eq(deliveriesTable.driverUserId, appUsersTable.id))
    .where(
      and(
        gte(deliveriesTable.actualDate, filters.dateFrom),
        lte(deliveriesTable.actualDate, filters.dateTo),
        gte(deliveriesTable.actualDate, settings.accountingSince),
        isNull(deliveriesTable.archivedAt),
        isNull(deliveriesTable.deletionPendingAt),
        filters.branch ? eq(sitesTable.branch, filters.branch) : undefined,
        filters.payerId
          ? or(
              eq(sitesTable.payerId, filters.payerId),
              and(
                isNull(sitesTable.payerId),
                eq(clientsTable.defaultPayerId, filters.payerId),
              ),
            )
          : undefined,
      ),
    );
  const rawRows = rows as RawDelivery[];
  const deliveryIds = rawRows.map((row) => row.id);
  const payerRows = await database
    .select({
      id: invoicePayersTable.id,
      legalName: invoicePayersTable.legalName,
      inn: invoicePayersTable.inn,
      deliveryBilledSeparately: invoicePayersTable.deliveryBilledSeparately,
    })
    .from(invoicePayersTable)
    .orderBy(invoicePayersTable.legalName);
  const payerById = new Map(payerRows.map((payer) => [payer.id, payer]));

  const siteIds = [...new Set(rawRows.map((row) => row.siteId))];
  const [photoCounts, reservedRows] =
    deliveryIds.length === 0
      ? [[], []]
      : await Promise.all([
          database
            .select({
              deliveryId: deliveryPhotosTable.deliveryId,
              count: count(),
            })
            .from(deliveryPhotosTable)
            .where(
              and(
                inArray(deliveryPhotosTable.deliveryId, deliveryIds),
                isNull(deliveryPhotosTable.deletionPendingAt),
              ),
            )
            .groupBy(deliveryPhotosTable.deliveryId),
          database
            .select({
              invoiceRequestId: invoiceRequestDeliveriesTable.invoiceRequestId,
              deliveryId: invoiceRequestDeliveriesTable.deliveryId,
              siteId: invoiceRequestDeliveriesTable.siteId,
              actualDate: invoiceRequestDeliveriesTable.actualDate,
              goods: invoiceRequestDeliveriesTable.goods,
              service: invoiceRequestDeliveriesTable.service,
            })
            .from(invoiceRequestDeliveriesTable)
            .where(
              and(
                or(
                  inArray(invoiceRequestDeliveriesTable.deliveryId, deliveryIds),
                  inArray(invoiceRequestDeliveriesTable.siteId, siteIds),
                ),
                isNull(invoiceRequestDeliveriesTable.releasedAt),
              ),
            ),
        ]);
  const photosByDelivery = new Map(
    photoCounts.map((row) => [row.deliveryId, Number(row.count)]),
  );
  // Товар занят по доставке, услуга — по точке (объект + дата факта).
  const goodsHolder = new Map(
    reservedRows
      .filter((row) => row.goods)
      .map((row) => [row.deliveryId, invoiceNumber(row.invoiceRequestId)]),
  );
  const serviceHolder = new Map(
    reservedRows
      .filter((row) => row.service)
      .map((row) => [
        `${row.siteId}:${row.actualDate}`,
        invoiceNumber(row.invoiceRequestId),
      ]),
  );

  const additionalRows = rawRows.filter((row) =>
    isAdditionalOrderType(
      (row.deliveryType ?? "").trim() || row.siteDeliveryType.trim(),
    ) &&
    !isNoGoodsServiceType(
      (row.deliveryType ?? "").trim() || row.siteDeliveryType.trim(),
    ),
  );
  const typeOf = (row: RawDelivery) => (row.deliveryType ?? "").trim() || row.siteDeliveryType.trim();
  const setRows = rawRows.filter((row) => isSetType(typeOf(row)) && row.actualDate);
  const compositions = await loadCompositions(
    setRows.map((row) => ({
      id: row.id, siteId: row.siteId, clientId: row.clientId,
      deliveryType: typeOf(row), actualDate: row.actualDate!,
    })),
    database,
  );
  // Заказ при коробочке идёт сверх набора: и свой заказ доставки, и привязанный к ней.
  const fulfillmentOrders = setRows.length
    ? await database
        .select({ id: ordersTable.id, deliveryId: ordersTable.fulfillmentDeliveryId })
        .from(ordersTable)
        .where(and(
          inArray(ordersTable.fulfillmentDeliveryId, setRows.map((row) => row.id)),
          sql`not exists (select 1 from deliveries d where d.order_id = ${ordersTable.id})`,
        ))
    : [];
  const ordersByDelivery = new Map<string, string[]>();
  for (const row of setRows) if (row.orderId) ordersByDelivery.set(row.id, [row.orderId]);
  for (const order of fulfillmentOrders) {
    ordersByDelivery.set(order.deliveryId!, [...(ordersByDelivery.get(order.deliveryId!) ?? []), order.id]);
  }
  const orderIds = [
    ...new Set([
      ...additionalRows.map((row) => row.orderId).filter((id): id is string => !!id),
      ...[...ordersByDelivery.values()].flat(),
    ]),
  ];
  const itemRows =
    orderIds.length === 0
      ? []
      : await database
          .select({
            orderId: orderItemsTable.orderId,
            productId: productsTable.id,
            name: productsTable.name,
            unit: productsTable.unit,
            quantity: orderItemsTable.quantity,
            orderPrice: orderItemsTable.price,
            cardPrice: productsTable.price,
            purchasePrice: productsTable.purchasePrice,
          })
          .from(orderItemsTable)
          .innerJoin(productsTable, eq(orderItemsTable.productId, productsTable.id))
          .where(inArray(orderItemsTable.orderId, orderIds));
  const itemsByOrder = new Map<string, typeof itemRows>();
  for (const item of itemRows) {
    const list = itemsByOrder.get(item.orderId) ?? [];
    list.push(item);
    itemsByOrder.set(item.orderId, list);
  }

  const setProductIds = [...new Set([...compositions.values()].flatMap((c) => c.items.map((i) => i.productId)))];
  const setProducts = setProductIds.length
    ? await database.select().from(productsTable).where(inArray(productsTable.id, setProductIds))
    : [];
  const productById = new Map(setProducts.map((product) => [product.id, product]));
  const priceHistory = await loadPriceHistory(
    [...new Set([...setProductIds, ...itemRows.map((item) => item.productId)])],
    database,
  );

  const normalizedTypeRows = rawRows.map((row) => {
    const deliveryType = (row.deliveryType ?? "").trim() || row.siteDeliveryType.trim();
    return { ...row, deliveryType };
  });
  const allRows = normalizedTypeRows.map((row) => {
    const actualDate = row.actualDate ?? "";
    const payerId = row.payerId ?? row.clientPayerId;
    const payer = payerId ? payerById.get(payerId) : undefined;
    const isAdditional = isAdditionalOrderType(row.deliveryType);
    const orderLines =
      isAdditional &&
      !isNoGoodsServiceType(row.deliveryType) &&
      row.orderId
        ? (itemsByOrder.get(row.orderId) ?? [])
        : [];
    const lineFor = (
      productId: string, name: string, unit: string, quantity: number,
      cardPrice: number, purchasePrice: number, orderPrices: number[], source: "set" | "order",
    ) => {
      const unitPrice = priceOn(priceHistory.get(productId), cardPrice, actualDate);
      return {
        productId, name, unit, quantity, unitPrice,
        lineTotal: Number(centsToMoney(amountToCents(quantity, unitPrice))),
        purchasePrice, belowCost: unitPrice < purchasePrice, orderPrices, source,
      };
    };
    const orderLine = (item: (typeof itemRows)[number]) => lineFor(
      item.productId, item.name, item.unit, Number(item.quantity),
      Number(item.cardPrice), Number(item.purchasePrice), [Number(item.orderPrice)], "order",
    );
    const boxed = isSetType(row.deliveryType);
    const composition = compositions.get(row.id);
    const setLines = (composition?.items ?? []).filter((item) => item.quantity > 0).flatMap((item) => {
      const product = productById.get(item.productId);
      return product
        ? [lineFor(product.id, product.name, product.unit, item.quantity, Number(product.price), Number(product.purchasePrice), [], "set")]
        : [];
    });
    const extraLines = boxed
      ? (ordersByDelivery.get(row.id) ?? []).flatMap((orderId) => itemsByOrder.get(orderId) ?? []).map(orderLine)
      : [];
    const inSet = new Set(setLines.map((line) => line.productId));
    const overlap = [...new Set(extraLines.filter((line) => inSet.has(line.productId)).map((line) => line.name))];
    const items = boxed ? [...setLines, ...extraLines] : orderLines.map(orderLine);
    let goodsBlockerReason: string | null = null;
    if (boxed) {
      if (!composition) goodsBlockerReason = "не назначен набор";
      else if (!items.length) goodsBlockerReason = "в наборе нет товаров";
      else if (items.some((item) => item.unitPrice <= 0)) goodsBlockerReason = "нет цены товара на дату факта";
    }
    let blockerReason: string | null = null;
    if (!row.deliveryType) blockerReason = "у объекта не указан тип";
    else if (!payerId) blockerReason = "не выбран плательщик";
    else if (isAdditional && !row.orderId) {
      blockerReason = "в допе нет позиций";
    } else if (isAdditional && orderLines.length === 0) {
      blockerReason = "в допе нет позиций";
    } else if (
      isAdditional &&
      items.some((item) => item.unitPrice <= 0)
    ) {
      blockerReason = "нет цены товара на дату факта";
    } else if (
      row.additionalOrderStatus === "pending_confirmation" ||
      row.additionalOrderStatus === "rejected"
    ) {
      blockerReason = "допзаказ не подтверждён логистом";
    }
    const actCount = photosByDelivery.get(row.id) ?? 0;
    const actStatus: "none" | "pending" | "approved" = row.actApprovedAt
      ? "approved"
      : actCount > 0
        ? "pending"
        : "none";
    if (
      !blockerReason &&
      ((filters.actMode === "with_act" && actStatus === "none") ||
        (filters.actMode === "approved" && actStatus !== "approved"))
    ) {
      blockerReason = actStatus === "none" ? "нет акта" : "акт не утверждён";
    }
    return {
      id: row.id,
      siteId: row.siteId,
      siteName: row.siteName,
      address: row.address,
      clientId: row.clientId,
      clientName: row.clientName,
      payerId: payer?.id ?? null,
      payerName: payer?.legalName ?? null,
      branch: row.branch,
      driver: row.driverName || row.legacyDriver || "",
      actualDate,
      deliveryType: row.deliveryType,
      actStatus,
      eligible: !blockerReason,
      blockerReason,
      additionalOrder: isAdditional,
      items,
      goodsAmount: goodsBlockerReason ? 0 : items.reduce((sum, item) => sum + item.lineTotal, 0),
      goodsBlockerReason,
      setName: composition?.setName ?? null,
      compositionChanged: composition?.overridden ?? false,
      overlap,
      pointKey: `${row.siteId}:${actualDate}`,
      goodsInvoice: goodsHolder.get(row.id) ?? null,
      serviceInvoice: serviceHolder.get(`${row.siteId}:${actualDate}`) ?? null,
      _itemsForTotals: isAdditional ? items : [],
    };
  });
  const freeServicePoints = new Set(
    allRows
      .filter((row) => row.eligible && !row.serviceInvoice)
      .map((row) => row.pointKey),
  ).size;
  const deliveries = allRows.filter(
    (row) =>
      !filters.deliveryTypes?.length ||
      filters.deliveryTypes.includes(row.deliveryType),
  );
  const amountByAdditionalOrder = deliveries
    .filter((row) => row.additionalOrder)
    .reduce(
      (sum, row) =>
        sum +
        row._itemsForTotals.reduce(
          (itemSum, item) =>
            itemSum + amountToCents(item.quantity, item.unitPrice),
          0,
        ),
      0,
    );
  const deliveryPoints = countDeliveryPoints(
    deliveries.map((row) => ({ siteId: row.siteId, actualDate: row.actualDate })),
  );
  const response = {
    settings,
    deliveries: deliveries.map(({ _itemsForTotals: _internal, ...row }) => row),
    payers: payerRows,
    branches: [...new Set(deliveries.map((row) => row.branch))].sort((a, b) =>
      a.localeCompare(b, "ru"),
    ),
    deliveryTypes: [
      ...new Set(allRows.map((row) => row.deliveryType).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b, "ru")),
    deliveryPoints,
    freeServicePoints,
    additionalOrderCount: deliveries.filter((row) => row.additionalOrder).length,
    additionalOrderAmount: Number(centsToMoney(amountByAdditionalOrder)),
  };
  return response;
}

function mapInvoiceLine(row: typeof invoiceRequestLinesTable.$inferSelect) {
  const unitPrice = Number(row.unitPrice);
  const purchasePrice = Number(row.purchasePrice);
  return {
    id: row.id,
    productId: row.productId,
    lineType: row.lineType,
    name: row.name,
    unit: row.unit,
    quantity: Number(row.quantity),
    unitPrice,
    lineTotal: Number(row.lineTotal),
    vatAmount: Number(row.vatAmount),
    purchasePrice,
    belowCost: row.lineType === "product" && unitPrice < purchasePrice,
    sourceOrderPrices: row.sourceOrderPrices.map(Number),
    originalQuantity:
      row.originalQuantity == null ? null : Number(row.originalQuantity),
    originalUnitPrice:
      row.originalUnitPrice == null ? null : Number(row.originalUnitPrice),
    adjustmentReason: row.adjustmentReason,
  };
}

export async function getInvoiceRequest(id: string, database: DbOrTx = db) {
  const [request] = await database
    .select()
    .from(invoiceRequestsTable)
    .where(eq(invoiceRequestsTable.id, id));
  if (!request) throw new InvoiceServiceError("Заявка не найдена", 404);
  const [lines, deliveries] = await Promise.all([
    database
      .select()
      .from(invoiceRequestLinesTable)
      .where(eq(invoiceRequestLinesTable.invoiceRequestId, id))
      .orderBy(invoiceRequestLinesTable.createdAt),
    database
      .select()
      .from(invoiceRequestDeliveriesTable)
      .where(eq(invoiceRequestDeliveriesTable.invoiceRequestId, id))
      .orderBy(invoiceRequestDeliveriesTable.actualDate),
  ]);
  return {
    id: request.id,
    payerId: request.payerId,
    payerName: request.payerName,
    payerInn: request.payerInn,
    periodLabel: request.periodLabel,
    periodStart: request.periodStart,
    periodEnd: request.periodEnd,
    invoiceDate: request.invoiceDate,
    branch: request.branch,
    deliveryTypes: request.deliveryTypes,
    comment: request.comment,
    status: request.status,
    deliveryPointCount: request.deliveryPointCount,
    subtotal: Number(request.subtotal),
    vatAmount: Number(request.vatAmount),
    total: Number(request.total),
    createdAt: request.createdAt.toISOString(),
    sentAt: request.sentAt?.toISOString() ?? null,
    cancelledAt: request.cancelledAt?.toISOString() ?? null,
    cancelReason: request.cancelReason,
    lines: lines.map(mapInvoiceLine),
    deliveries: deliveries.map((delivery) => ({
      deliveryId: delivery.deliveryId,
      siteId: delivery.siteId,
      siteName: delivery.siteName,
      siteAddress: delivery.siteAddress,
      clientName: delivery.clientName,
      branch: delivery.branch,
      driver: delivery.driver,
      actualDate: delivery.actualDate,
      deliveryType: delivery.deliveryType,
      actStatus: delivery.actStatus,
      goods: delivery.goods,
      service: delivery.service,
    })),
  };
}

function amountLine(quantity: number, unitPrice: number, vatRate: number) {
  const lineTotalCents = amountToCents(quantity, unitPrice);
  return {
    lineTotal: centsToMoney(lineTotalCents),
    vatAmount: centsToMoney(inclusiveVatCents(lineTotalCents, vatRate)),
  };
}

async function recalculateInvoiceRequest(
  tx: DbOrTx,
  id: string,
  deliveryPointCount: number,
): Promise<void> {
  const lines = await tx
    .select({
      quantity: invoiceRequestLinesTable.quantity,
      lineTotal: invoiceRequestLinesTable.lineTotal,
      vatAmount: invoiceRequestLinesTable.vatAmount,
    })
    .from(invoiceRequestLinesTable)
    .where(eq(invoiceRequestLinesTable.invoiceRequestId, id));
  const totalCents = lines.reduce(
    (sum, line) => sum + moneyToCents(line.lineTotal),
    0,
  );
  const vatCents = lines.reduce(
    (sum, line) => sum + moneyToCents(line.vatAmount),
    0,
  );
  await tx
    .update(invoiceRequestsTable)
    .set({
      subtotal: centsToMoney(totalCents),
      total: centsToMoney(totalCents),
      vatAmount: centsToMoney(vatCents),
      deliveryPointCount,
    })
    .where(eq(invoiceRequestsTable.id, id));
}

export async function createInvoiceRequest(
  input: {
    payerId: string;
    // Товар каких типов включить; пустой список — только услуга доставки.
    deliveryTypes: string[];
    withDelivery: boolean;
    // Ручной выбор строк ограничивает только товар.
    deliveryIds?: string[];
    periodLabel: string;
    periodStart: string;
    periodEnd: string;
    invoiceDate: string;
    branch?: string | null;
    comment: string;
    actMode: ActMode;
  },
  createdBy: string,
) {
  await ensureInvoiceSetup();
  if (input.periodStart > input.periodEnd) {
    throw new InvoiceServiceError("Дата начала периода позже даты окончания", 400);
  }
  if (!input.deliveryTypes.length && !input.withDelivery) {
    throw new InvoiceServiceError("Выберите типы поставки или доставку", 400);
  }
  const picked = input.deliveryTypes.length ? input.deliveryIds : undefined;
  if (picked && new Set(picked).size !== picked.length) {
    throw new InvoiceServiceError("Доставка указана несколько раз", 400);
  }
  return db.transaction(async (tx) => {
    await tx
      .select({ id: deliveriesTable.id })
      .from(deliveriesTable)
      .where(
        and(
          gte(deliveriesTable.actualDate, input.periodStart),
          lte(deliveriesTable.actualDate, input.periodEnd),
        ),
      )
      .for("update");
    const preview = await previewInvoiceDeliveries(
      {
        dateFrom: input.periodStart,
        dateTo: input.periodEnd,
        payerId: input.payerId,
        branch: input.branch ?? undefined,
        actMode: input.actMode,
      },
      tx,
    );
    const payer = preview.payers.find((candidate) => candidate.id === input.payerId);
    if (!payer) throw new InvoiceServiceError("Плательщик не найден", 400);
    const types = new Set(input.deliveryTypes);
    let goods = preview.deliveries.filter(
      (row) => types.has(row.deliveryType) && row.eligible && !row.goodsBlockerReason && !row.goodsInvoice,
    );
    if (picked) {
      const byId = new Map(preview.deliveries.map((row) => [row.id, row]));
      const selected = picked.map((id) => byId.get(id));
      if (selected.some((row) => !row || !types.has(row.deliveryType))) {
        throw new InvoiceServiceError(
          "Доставка не попадает в период или заданные фильтры",
          400,
        );
      }
      const blocked = selected.filter(
        (row) => !row!.eligible || row!.goodsBlockerReason || row!.goodsInvoice,
      );
      if (blocked.length) {
        throw new InvoiceServiceError(
          `Нельзя включить доставки: ${blocked.map((row) => `${row!.siteName}: ${row!.blockerReason ?? row!.goodsBlockerReason ?? `товар уже в заявке №${row!.goodsInvoice}`}`).join("; ")}`,
          409,
        );
      }
      goods = goods.filter((row) => picked.includes(row.id));
    }
    if (types.size && !goods.length) {
      throw new InvoiceServiceError(
        "Свободного товара выбранных типов за период нет",
        409,
      );
    }

    // Товар на 0 ₽ не резервируем: черновик занял бы доставки без суммы.
    const emptyTypes = [...types].filter((type) => {
      const rows = goods.filter((row) => row.deliveryType === type);
      return rows.length > 0 && rows.every((row) => row.goodsAmount <= 0);
    });
    if (emptyTypes.length) {
      throw new InvoiceServiceError(
        `Товар на 0 ₽: ${emptyTypes.map((type) => `«${type}»`).join(", ")}. Черновик не создан. Снимите эти типы; счёт только за доставку можно сформировать.`,
        409,
      );
    }

    // Одна услуга на точку: берём строку с товаром этой заявки, иначе любую подходящую.
    const serviceByPoint = new Map<string, (typeof goods)[number]>();
    if (input.withDelivery) {
      const source = types.size
        ? goods
        : preview.deliveries.filter((row) => row.eligible);
      for (const row of source) {
        if (!row.serviceInvoice && !serviceByPoint.has(row.pointKey)) {
          serviceByPoint.set(row.pointKey, row);
        }
      }
    }
    const goodsIds = new Set(goods.map((row) => row.id));
    const serviceIds = new Set([...serviceByPoint.values()].map((row) => row.id));
    const chosen = preview.deliveries.filter(
      (row) => goodsIds.has(row.id) || serviceIds.has(row.id),
    );
    const points = serviceByPoint.size;
    const settings = await readInvoiceSettings(tx);
    const hasDeliveryLine = points > 0 && settings.deliveryPricePerPoint > 0;
    if (!hasDeliveryLine && !goods.some((row) => row.items.length)) {
      throw new InvoiceServiceError(
        "В счёте не получится ни одной строки: у выбранных типов нет товара с ценой, а свободных точек доставки нет или доставка не выбрана",
        409,
      );
    }
    const [request] = await tx
      .insert(invoiceRequestsTable)
      .values({
        payerId: payer.id,
        payerName: payer.legalName,
        payerInn: payer.inn,
        periodLabel: input.periodLabel.trim(),
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        invoiceDate: input.invoiceDate,
        branch: input.branch ?? null,
        deliveryTypes: input.deliveryTypes,
        comment: input.comment.trim(),
        deliveryPointCount: points,
        createdBy,
      })
      .returning();

    const aggregate = new Map<
      string,
      {
        productId: string;
        name: string;
        unit: string;
        quantity: number;
        unitPrice: number;
        purchasePrice: number;
        orderPrices: Set<number>;
      }
    >();
    for (const delivery of goods) {
      for (const item of delivery.items) {
        const key = `${item.productId}:${item.unitPrice}`;
        const line = aggregate.get(key) ?? {
          productId: item.productId,
          name: item.name,
          unit: item.unit,
          quantity: 0,
          unitPrice: item.unitPrice,
          purchasePrice: 0,
          orderPrices: new Set<number>(),
        };
        line.quantity += item.quantity;
        line.purchasePrice = item.purchasePrice;
        for (const sourcePrice of item.orderPrices) line.orderPrices.add(sourcePrice);
        aggregate.set(key, line);
      }
    }

    const linesToInsert: (typeof invoiceRequestLinesTable.$inferInsert)[] = [
      ...aggregate.values(),
    ].map((line) => ({
      invoiceRequestId: request.id,
      productId: line.productId,
      lineType: "product" as const,
      name: line.name,
      unit: line.unit,
      quantity: line.quantity.toFixed(4),
      unitPrice: line.unitPrice.toFixed(4),
      ...amountLine(line.quantity, line.unitPrice, settings.vatRate),
      purchasePrice: line.purchasePrice.toFixed(4),
      sourceOrderPrices: [...line.orderPrices].sort((a, b) => a - b).map(String),
    }));
    if (hasDeliveryLine) {
      linesToInsert.push({
        invoiceRequestId: request.id,
        productId: null,
        lineType: "delivery" as const,
        name: "Доставка МС и оборудования",
        unit: "шт",
        quantity: points.toFixed(4),
        unitPrice: settings.deliveryPricePerPoint.toFixed(4),
        ...amountLine(points, settings.deliveryPricePerPoint, settings.vatRate),
        purchasePrice: "0.0000",
        sourceOrderPrices: [],
      });
    }
    if (linesToInsert.length) {
      await tx.insert(invoiceRequestLinesTable).values(linesToInsert);
    }
    await tx.insert(invoiceRequestDeliveriesTable).values(
      chosen.map((delivery) => ({
        invoiceRequestId: request.id,
        deliveryId: delivery.id,
        siteId: delivery.siteId,
        siteName: delivery.siteName,
        siteAddress: delivery.address,
        clientName: delivery.clientName,
        branch: delivery.branch,
        driver: delivery.driver,
        actualDate: delivery.actualDate,
        deliveryType: delivery.deliveryType,
        actStatus: delivery.actStatus,
        goods: goodsIds.has(delivery.id),
        composition: goodsIds.has(delivery.id)
          ? delivery.items.map(({ productId, name, quantity, unitPrice, source }) => ({ productId, name, quantity, unitPrice, source }))
          : null,
        service: serviceIds.has(delivery.id),
      })),
    );
    await recalculateInvoiceRequest(tx, request.id, points);
    return getInvoiceRequest(request.id, tx);
  });
}

export async function listInvoiceRequests(filters: {
  status?: "draft" | "sent" | "cancelled";
  payerId?: string;
}) {
  const rows = await db
    .select({ id: invoiceRequestsTable.id })
    .from(invoiceRequestsTable)
    .where(
      and(
        filters.status ? eq(invoiceRequestsTable.status, filters.status) : undefined,
        filters.payerId ? eq(invoiceRequestsTable.payerId, filters.payerId) : undefined,
      ),
    )
    .orderBy(sql`${invoiceRequestsTable.createdAt} desc`);
  return Promise.all(rows.map((row) => getInvoiceRequest(row.id)));
}

export async function updateInvoiceRequest(
  id: string,
  patch: {
    periodLabel?: string;
    invoiceDate?: string;
    comment?: string;
    lineUpdates?: Array<{
      id: string;
      quantity: number;
      unitPrice: number;
      reason: string;
    }>;
    addLines?: Array<{
      name: string;
      unit: string;
      quantity: number;
      unitPrice: number;
      reason: string;
    }>;
  },
  isAdmin: boolean,
) {
  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(invoiceRequestsTable)
      .where(eq(invoiceRequestsTable.id, id))
      .for("update");
    if (!request) throw new InvoiceServiceError("Заявка не найдена", 404);
    if (request.status === "cancelled") {
      throw new InvoiceServiceError("Отменённую заявку нельзя менять", 409);
    }
    if (request.status === "sent" && !isAdmin) {
      throw new InvoiceServiceError(
        "После отправки заявку может исправить только администратор",
        403,
      );
    }
    if (
      patch.periodLabel !== undefined ||
      patch.invoiceDate !== undefined ||
      patch.comment !== undefined
    ) {
      await tx
        .update(invoiceRequestsTable)
        .set({
          ...(patch.periodLabel === undefined
            ? {}
            : { periodLabel: patch.periodLabel.trim() }),
          ...(patch.invoiceDate === undefined
            ? {}
            : { invoiceDate: patch.invoiceDate }),
          ...(patch.comment === undefined ? {} : { comment: patch.comment.trim() }),
        })
        .where(eq(invoiceRequestsTable.id, id));
    }
    const currentLines = await tx
      .select()
      .from(invoiceRequestLinesTable)
      .where(eq(invoiceRequestLinesTable.invoiceRequestId, id));
    const lineMap = new Map(currentLines.map((line) => [line.id, line]));
    const seenUpdates = new Set<string>();
    const settings = await readInvoiceSettings(tx);
    for (const update of patch.lineUpdates ?? []) {
      if (seenUpdates.has(update.id)) {
        throw new InvoiceServiceError("Строка указана несколько раз", 400);
      }
      seenUpdates.add(update.id);
      const line = lineMap.get(update.id);
      if (!line) throw new InvoiceServiceError("Строка заявки не найдена", 404);
      if (!update.reason.trim()) {
        throw new InvoiceServiceError("Укажите причину изменения строки", 400);
      }
      const quantityChanged = Number(line.quantity) !== update.quantity;
      const priceChanged = Number(line.unitPrice) !== update.unitPrice;
      if (!quantityChanged && !priceChanged) continue;
      const totals = amountLine(update.quantity, update.unitPrice, settings.vatRate);
      await tx
        .update(invoiceRequestLinesTable)
        .set({
          quantity: update.quantity.toFixed(4),
          unitPrice: update.unitPrice.toFixed(4),
          lineTotal: totals.lineTotal,
          vatAmount: totals.vatAmount,
          originalQuantity: line.originalQuantity ?? line.quantity,
          originalUnitPrice: line.originalUnitPrice ?? line.unitPrice,
          adjustmentReason: update.reason.trim(),
        })
        .where(eq(invoiceRequestLinesTable.id, update.id));
    }
    for (const item of patch.addLines ?? []) {
      if (!item.reason.trim()) {
        throw new InvoiceServiceError("Укажите причину добавления строки", 400);
      }
      const totals = amountLine(item.quantity, item.unitPrice, settings.vatRate);
      await tx.insert(invoiceRequestLinesTable).values({
        invoiceRequestId: id,
        lineType: "manual",
        name: item.name.trim(),
        unit: item.unit.trim(),
        quantity: item.quantity.toFixed(4),
        unitPrice: item.unitPrice.toFixed(4),
        ...totals,
        purchasePrice: "0.0000",
        sourceOrderPrices: [],
        adjustmentReason: item.reason.trim(),
      });
    }
    await recalculateInvoiceRequest(tx, id, request.deliveryPointCount);
    return getInvoiceRequest(id, tx);
  });
}

export async function submitInvoiceRequest(id: string) {
  const [row] = await db
    .update(invoiceRequestsTable)
    .set({ status: "sent", sentAt: new Date() })
    .where(
      and(
        eq(invoiceRequestsTable.id, id),
        eq(invoiceRequestsTable.status, "draft"),
      ),
    )
    .returning({ id: invoiceRequestsTable.id });
  if (!row) {
    const [existing] = await db
      .select({ id: invoiceRequestsTable.id })
      .from(invoiceRequestsTable)
      .where(eq(invoiceRequestsTable.id, id));
    if (!existing) throw new InvoiceServiceError("Заявка не найдена", 404);
    throw new InvoiceServiceError("Отправить можно только черновик", 409);
  }
  return getInvoiceRequest(id);
}

export async function cancelInvoiceRequest(id: string, reason: string) {
  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(invoiceRequestsTable)
      .where(eq(invoiceRequestsTable.id, id))
      .for("update");
    if (!request) throw new InvoiceServiceError("Заявка не найдена", 404);
    if (request.status === "cancelled") {
      throw new InvoiceServiceError("Заявка уже отменена", 409);
    }
    if (!reason.trim()) {
      throw new InvoiceServiceError("Укажите причину отмены", 400);
    }
    await tx
      .update(invoiceRequestsTable)
      .set({
        status: "cancelled",
        cancelledAt: new Date(),
        cancelReason: reason.trim(),
      })
      .where(eq(invoiceRequestsTable.id, id));
    await tx
      .update(invoiceRequestDeliveriesTable)
      .set({ releasedAt: new Date() })
      .where(
        and(
          eq(invoiceRequestDeliveriesTable.invoiceRequestId, id),
          isNull(invoiceRequestDeliveriesTable.releasedAt),
        ),
      );
    return getInvoiceRequest(id, tx);
  });
}

export async function listLegacyInvoiceOrders() {
  const rows = await db
    .select({
      id: ordersTable.id,
      clientName: clientsTable.name,
      createdAt: ordersTable.createdAt,
      plannedMonth: ordersTable.plannedMonth,
    })
    .from(ordersTable)
    .innerJoin(clientsTable, eq(ordersTable.clientId, clientsTable.id))
    .where(
      or(
        isNull(ordersTable.plannedMonth),
        sql`${ordersTable.plannedMonth} !~ '^(19[0-9]{2}|20[0-9]{2}|21[0-9]{2})-(0[1-9]|1[0-2])$'`,
      ),
    )
    .orderBy(sql`${ordersTable.createdAt} desc`);
  return rows.map((row) => ({
    id: row.id,
    clientName: row.clientName,
    createdAt: row.createdAt.toISOString(),
    plannedMonth: row.plannedMonth,
    problem: row.plannedMonth ? "некорректный месяц" : "месяц не указан",
  }));
}
