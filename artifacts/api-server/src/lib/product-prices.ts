import { asc, eq, inArray, sql } from "drizzle-orm";
import { db, productPricesTable, productsTable } from "@workspace/db";
import { todayLocalISO } from "./deliveries";

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

// Дата начала учёта: с неё действуют цены, стоявшие в карточках до появления истории.
export const PRICE_HISTORY_START = "2026-12-01";

export type PriceRow = { price: number; validFrom: string };

export async function loadPriceHistory(ids: string[], database: DbOrTx = db) {
  const map = new Map<string, PriceRow[]>();
  if (!ids.length) return map;
  const rows = await database.select().from(productPricesTable)
    .where(inArray(productPricesTable.productId, ids))
    .orderBy(asc(productPricesTable.validFrom));
  for (const row of rows) {
    const list = map.get(row.productId) ?? [];
    list.push({ price: Number(row.price), validFrom: row.validFrom });
    map.set(row.productId, list);
  }
  return map;
}

/** Цена на дату; без истории действует цена карточки. 0 — цены на дату нет. */
export function priceOn(history: PriceRow[] | undefined, cardPrice: number, date: string): number {
  if (date < PRICE_HISTORY_START) return 0;
  if (!history?.length) return cardPrice;
  let price = 0;
  for (const row of history) if (row.validFrom <= date) price = row.price;
  return price;
}

export class PriceDateError extends Error {}

/**
 * Единственный путь изменения цены продажи. В карточке всегда остаётся цена,
 * действующая сегодня; будущая попадёт туда в свою дату (applyDuePrices).
 */
export async function setProductPrice(
  tx: DbOrTx,
  productId: string,
  price: number,
  validFrom: string,
  userId: string | null,
): Promise<{ oldPrice: number; cardPrice: number }> {
  if (validFrom < PRICE_HISTORY_START) {
    throw new PriceDateError("Цену можно задать с 01.12.2026 и позже");
  }
  const [product] = await tx.select({ price: productsTable.price }).from(productsTable)
    .where(eq(productsTable.id, productId)).for("update");
  if (!product) throw new Error("Товар не найден");
  let history = (await loadPriceHistory([productId], tx)).get(productId) ?? [];
  const oldPrice = priceOn(history, Number(product.price), validFrom);
  if (!history.length && validFrom > PRICE_HISTORY_START) {
    await tx.insert(productPricesTable).values({
      productId, price: product.price, validFrom: PRICE_HISTORY_START, createdBy: userId,
    });
  }
  await tx.insert(productPricesTable)
    .values({ productId, price: price.toFixed(2), validFrom, createdBy: userId })
    .onConflictDoUpdate({
      target: [productPricesTable.productId, productPricesTable.validFrom],
      set: { price: price.toFixed(2), createdBy: userId, createdAt: new Date() },
    });
  history = (await loadPriceHistory([productId], tx)).get(productId)!;
  const today = todayLocalISO();
  const due = history.filter((row) => row.validFrom <= today).at(-1);
  const cardPrice = due?.price ?? Number(product.price);
  await tx.update(productsTable).set({ price: cardPrice.toFixed(2) }).where(eq(productsTable.id, productId));
  return { oldPrice, cardPrice };
}

let appliedFor = "";

/** Переносит в карточки цены, чья дата наступила. Достаточно раза в сутки. */
export async function applyDuePrices(today = todayLocalISO()): Promise<void> {
  if (appliedFor === today) return;
  await db.execute(sql`
    update products p set price = due.price
    from (
      select distinct on (product_id) product_id, price from product_prices
      where valid_from <= ${today} order by product_id, valid_from desc
    ) due
    where p.id = due.product_id and p.price <> due.price`);
  appliedFor = today;
}
