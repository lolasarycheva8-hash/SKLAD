import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  clientsTable, db, deliveriesTable, deliverySetOverridesTable, invoiceRequestDeliveriesTable,
  productSetAssignmentsTable, productSetItemsTable, productSetsTable, productSetVersionsTable,
  productsTable, sitesTable,
} from "@workspace/db";
import { invoiceNumber } from "./invoice-guards.ts";
import { moscowDateISO } from "./calendar-month.ts";
import { loadPriceHistory, PRICE_HISTORY_START, priceOn } from "./product-prices";

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
export const SET_TYPES = ["коробочка", "открывашка"] as const;
export const isSetType = (type: string) => (SET_TYPES as readonly string[]).includes(type.trim().toLocaleLowerCase("ru"));
export type SetItem = { productId: string; quantity: number };

export class ProductSetError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const assertDate = (validFrom: string) => {
  if (validFrom < PRICE_HISTORY_START) throw new ProductSetError("Дата должна быть не раньше 01.12.2026");
};

async function loadSets(database: DbOrTx) {
  const [sets, versions, items] = await Promise.all([
    database.select().from(productSetsTable).orderBy(asc(productSetsTable.name)),
    database.select().from(productSetVersionsTable).orderBy(asc(productSetVersionsTable.validFrom)),
    database.select({ item: productSetItemsTable, name: productsTable.name, unit: productsTable.unit, price: productsTable.price })
      .from(productSetItemsTable).innerJoin(productsTable, eq(productsTable.id, productSetItemsTable.productId))
      .orderBy(asc(productsTable.name)),
  ]);
  return sets.map((set) => ({
    ...set,
    versions: versions.filter((version) => version.setId === set.id).map((version) => ({
      validFrom: version.validFrom,
      items: items.filter((row) => row.item.versionId === version.id).map((row) => ({
        productId: row.item.productId, name: row.name, unit: row.unit,
        quantity: Number(row.item.quantity), price: Number(row.price),
      })),
    })),
  }));
}
type LoadedSet = Awaited<ReturnType<typeof loadSets>>[number];

export async function listProductSets(database: DbOrTx = db) {
  const [sets, assignments] = await Promise.all([
    loadSets(database),
    database.select({
      row: productSetAssignmentsTable, clientName: clientsTable.name, siteName: sitesTable.name,
    }).from(productSetAssignmentsTable)
      .leftJoin(clientsTable, eq(clientsTable.id, productSetAssignmentsTable.clientId))
      .leftJoin(sitesTable, eq(sitesTable.id, productSetAssignmentsTable.siteId))
      .orderBy(asc(productSetAssignmentsTable.validFrom)),
  ]);
  const names = new Map(sets.map((set) => [set.id, set.name]));
  return {
    sets: sets.map((set) => ({
      id: set.id, name: set.name, deliveryType: set.deliveryType,
      archived: !!set.archivedAt, versions: set.versions,
    })),
    assignments: assignments.map(({ row, clientName, siteName }) => ({
      id: row.id, deliveryType: row.deliveryType, clientId: row.clientId, siteId: row.siteId,
      target: siteName ?? clientName ?? "", setId: row.setId,
      setName: row.setId ? names.get(row.setId) ?? null : null, validFrom: row.validFrom,
    })),
  };
}

async function writeVersion(tx: DbOrTx, setId: string, validFrom: string, items: SetItem[], userId: string | null) {
  assertDate(validFrom);
  if (!items.length) throw new ProductSetError("Добавьте в набор хотя бы один товар");
  if (new Set(items.map((item) => item.productId)).size !== items.length) {
    throw new ProductSetError("Товар указан в наборе несколько раз");
  }
  if (items.some((item) => !(item.quantity > 0))) throw new ProductSetError("Количество должно быть больше нуля");
  const found = await tx.select({ id: productsTable.id }).from(productsTable)
    .where(inArray(productsTable.id, items.map((item) => item.productId)));
  if (found.length !== items.length) throw new ProductSetError("Товар не найден в справочнике");
  // Та же дата — исправление версии, новая дата — новая версия.
  const [version] = await tx.insert(productSetVersionsTable).values({ setId, validFrom, createdBy: userId })
    .onConflictDoUpdate({
      target: [productSetVersionsTable.setId, productSetVersionsTable.validFrom],
      set: { createdBy: userId, createdAt: new Date() },
    }).returning();
  await tx.delete(productSetItemsTable).where(eq(productSetItemsTable.versionId, version!.id));
  await tx.insert(productSetItemsTable).values(items.map((item) => ({
    versionId: version!.id, productId: item.productId, quantity: item.quantity.toFixed(2),
  })));
}

async function assertNameFree(tx: DbOrTx, name: string, exceptId?: string) {
  const rows = await tx.select({ id: productSetsTable.id }).from(productSetsTable)
    .where(and(eq(productSetsTable.name, name), isNull(productSetsTable.archivedAt)));
  if (rows.some((row) => row.id !== exceptId)) throw new ProductSetError(`Набор «${name}» уже есть`, 409);
}

export async function saveProductSet(
  id: string | null,
  input: { name?: string; deliveryType?: string; archived?: boolean; validFrom?: string; items?: SetItem[] },
  userId: string | null,
) {
  const setId = await db.transaction(async (tx) => {
    const name = input.name?.trim();
    if (input.name !== undefined && !name) throw new ProductSetError("Укажите название набора");
    let current = id;
    if (!current) {
      if (!name || !input.deliveryType || !isSetType(input.deliveryType) || !input.validFrom || !input.items) {
        throw new ProductSetError("Укажите название, тип поставки, дату и товары");
      }
      await assertNameFree(tx, name);
      const [set] = await tx.insert(productSetsTable).values({ name, deliveryType: input.deliveryType }).returning();
      current = set!.id;
    } else {
      const [set] = await tx.select().from(productSetsTable).where(eq(productSetsTable.id, current)).for("update");
      if (!set) throw new ProductSetError("Набор не найден", 404);
      const archivedAt = input.archived === undefined ? set.archivedAt : input.archived ? set.archivedAt ?? new Date() : null;
      if (!archivedAt) await assertNameFree(tx, name ?? set.name, set.id);
      await tx.update(productSetsTable).set({ name: name ?? set.name, archivedAt }).where(eq(productSetsTable.id, set.id));
    }
    if (input.items) {
      if (!input.validFrom) throw new ProductSetError("Укажите, с какой даты действует состав");
      await writeVersion(tx, current, input.validFrom, input.items, userId);
    }
    return current;
  });
  return (await listProductSets()).sets.find((set) => set.id === setId)!;
}

async function writeAssignment(
  tx: DbOrTx,
  input: { deliveryType: string; clientId: string | null; siteId: string | null; setId: string | null; validFrom: string },
  userId: string | null,
) {
  const table = productSetAssignmentsTable;
  await tx.delete(table).where(and(
    input.siteId ? eq(table.siteId, input.siteId) : eq(table.clientId, input.clientId!),
    eq(table.deliveryType, input.deliveryType),
    eq(table.validFrom, input.validFrom),
  ));
  await tx.insert(table).values({ ...input, createdBy: userId });
}

export async function assignProductSet(
  input: { setId: string | null; deliveryType: string; clientId?: string | null; siteIds?: string[]; validFrom: string },
  userId: string | null,
) {
  assertDate(input.validFrom);
  const targets = input.siteIds?.length
    ? [...new Set(input.siteIds)].map((siteId) => ({ siteId, clientId: null }))
    : input.clientId ? [{ siteId: null, clientId: input.clientId }] : [];
  if (!targets.length) throw new ProductSetError("Выберите клиента или объекты");
  if (!isSetType(input.deliveryType)) throw new ProductSetError("Тип поставки: коробочка или открывашка");
  await db.transaction(async (tx) => {
    if (input.setId) {
      const [set] = await tx.select().from(productSetsTable).where(eq(productSetsTable.id, input.setId));
      if (!set || set.archivedAt) throw new ProductSetError("Набор не найден или в архиве");
      if (set.deliveryType !== input.deliveryType) throw new ProductSetError("Тип набора не совпадает с типом поставки");
    }
    for (const target of targets) {
      await writeAssignment(tx, { ...target, deliveryType: input.deliveryType, setId: input.setId, validFrom: input.validFrom }, userId);
    }
  });
  return { updated: targets.length };
}

export type CompositionSource = {
  id: string; siteId: string; clientId: string; deliveryType: string; actualDate: string;
};
export type Composition = {
  setId: string | null; setName: string | null; items: SetItem[]; overridden: boolean;
};

/** Состав коробочек и открывашек: правка доставки, затем набор объекта, затем клиента. */
export async function loadCompositions(rows: CompositionSource[], database: DbOrTx = db) {
  const result = new Map<string, Composition>();
  const sources = rows.filter((row) => isSetType(row.deliveryType));
  if (!sources.length) return result;
  const [sets, assignments, overrides] = await Promise.all([
    loadSets(database),
    database.select().from(productSetAssignmentsTable).orderBy(asc(productSetAssignmentsTable.validFrom)),
    database.select().from(deliverySetOverridesTable)
      .where(inArray(deliverySetOverridesTable.deliveryId, sources.map((row) => row.id))),
  ]);
  const setById = new Map(sets.map((set) => [set.id, set]));
  const overrideById = new Map(overrides.map((row) => [row.deliveryId, row]));
  const latest = new Map<string, typeof assignments>();
  for (const row of assignments) {
    const key = `${row.siteId ?? row.clientId}:${row.deliveryType}`;
    latest.set(key, [...(latest.get(key) ?? []), row]);
  }
  const effective = (target: string, type: string, date: string) =>
    latest.get(`${target}:${type}`)?.filter((row) => row.validFrom <= date).at(-1)?.setId ?? null;
  const usable = (set: LoadedSet | undefined, row: CompositionSource) =>
    set && set.deliveryType === row.deliveryType &&
    (!set.archivedAt || row.actualDate < moscowDateISO(set.archivedAt)) ? set : undefined;

  for (const row of sources) {
    const override = overrideById.get(row.id);
    const chosenId = override?.setId
      ?? effective(row.siteId, row.deliveryType, row.actualDate)
      ?? effective(row.clientId, row.deliveryType, row.actualDate);
    const chosen = chosenId ? setById.get(chosenId) : undefined;
    // Набор, выбранный в самой доставке, действует и после архивирования.
    const set = override?.setId ? chosen : usable(chosen, row);
    const version = set?.versions.filter((item) => item.validFrom <= row.actualDate).at(-1);
    const items = override?.items ?? version?.items.map(({ productId, quantity }) => ({ productId, quantity }));
    if (!items) continue;
    result.set(row.id, { setId: set?.id ?? null, setName: set?.name ?? null, items, overridden: !!override });
  }
  return result;
}

async function loadDeliveryForComposition(id: string, database: DbOrTx) {
  const [row] = await database.select({
    id: deliveriesTable.id, siteId: sitesTable.id, clientId: sitesTable.clientId, siteName: sitesTable.name,
    deliveryType: deliveriesTable.deliveryType, siteType: sitesTable.deliveryType, actualDate: deliveriesTable.actualDate,
  }).from(deliveriesTable).innerJoin(sitesTable, eq(sitesTable.id, deliveriesTable.siteId))
    .where(eq(deliveriesTable.id, id));
  if (!row) throw new ProductSetError("Доставка не найдена", 404);
  const deliveryType = (row.deliveryType ?? "").trim() || row.siteType.trim();
  if (!isSetType(deliveryType)) throw new ProductSetError("Состав правится у коробочек и открывашек");
  if (!row.actualDate) throw new ProductSetError("У доставки нет даты факта");
  return { ...row, deliveryType, actualDate: row.actualDate };
}

export async function getDeliveryComposition(id: string, database: DbOrTx = db) {
  const delivery = await loadDeliveryForComposition(id, database);
  const composition = (await loadCompositions([delivery], database)).get(id);
  const ids = composition?.items.map((item) => item.productId) ?? [];
  const products = ids.length
    ? await database.select().from(productsTable).where(inArray(productsTable.id, ids))
    : [];
  const history = await loadPriceHistory(ids, database);
  const byId = new Map(products.map((product) => [product.id, product]));
  return {
    deliveryId: id, siteName: delivery.siteName, deliveryType: delivery.deliveryType, actualDate: delivery.actualDate,
    setId: composition?.setId ?? null, setName: composition?.setName ?? null, overridden: composition?.overridden ?? false,
    items: (composition?.items ?? []).map((item) => ({
      productId: item.productId, name: byId.get(item.productId)?.name ?? "Товар удалён", quantity: item.quantity,
      price: priceOn(history.get(item.productId), Number(byId.get(item.productId)?.price ?? 0), delivery.actualDate),
    })),
  };
}

export type CompositionChange = { setId: string | null; items: SetItem[] | null } | null;

/** change = null возвращает состав из назначенного набора. */
export async function setDeliveryComposition(id: string, change: CompositionChange, userId: string | null) {
  return db.transaction(async (tx) => {
    // Тот же замок держит создание заявки на счёт.
    await tx.select({ id: deliveriesTable.id }).from(deliveriesTable).where(eq(deliveriesTable.id, id)).for("update");
    const delivery = await loadDeliveryForComposition(id, tx);
    const [held] = await tx.select({ request: invoiceRequestDeliveriesTable.invoiceRequestId })
      .from(invoiceRequestDeliveriesTable)
      .where(and(
        eq(invoiceRequestDeliveriesTable.deliveryId, id),
        isNull(invoiceRequestDeliveriesTable.releasedAt),
        sql`${invoiceRequestDeliveriesTable.goods}`,
      ));
    if (held) {
      throw new ProductSetError(`Товар доставки уже в заявке №${invoiceNumber(held.request)}. Сначала отмените заявку.`, 409);
    }
    const before = await getDeliveryComposition(id, tx);
    if (!change || (!change.setId && !change.items)) {
      await tx.delete(deliverySetOverridesTable).where(eq(deliverySetOverridesTable.deliveryId, id));
    } else {
      if (change.setId) {
        const [set] = await tx.select().from(productSetsTable).where(eq(productSetsTable.id, change.setId));
        if (!set || set.deliveryType !== delivery.deliveryType) throw new ProductSetError("Набор другого типа или не найден");
      }
      if (change.items) {
        const ids = change.items.map((item) => item.productId);
        if (new Set(ids).size !== ids.length || change.items.some((item) => !(item.quantity >= 0))) {
          throw new ProductSetError("Проверьте товары и количество");
        }
        const found = ids.length ? await tx.select({ id: productsTable.id }).from(productsTable).where(inArray(productsTable.id, ids)) : [];
        if (found.length !== ids.length) throw new ProductSetError("Товар не найден в справочнике");
      }
      const values = { setId: change.setId, items: change.items, updatedBy: userId, updatedAt: new Date() };
      await tx.insert(deliverySetOverridesTable).values({ deliveryId: id, ...values })
        .onConflictDoUpdate({ target: deliverySetOverridesTable.deliveryId, set: values });
    }
    const after = await getDeliveryComposition(id, tx);
    const brief = (value: typeof after) => ({
      set: value.setName, items: value.items.map((item) => `${item.name} × ${item.quantity}`),
    });
    return { composition: after, journal: { site: delivery.siteName, date: delivery.actualDate, before: brief(before), after: brief(after) } };
  });
}
