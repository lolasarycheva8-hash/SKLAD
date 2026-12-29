import { and, eq, sql } from "drizzle-orm";
import { auditLogTable, db, productsTable } from "@workspace/db";

// Прайс с 01.12.2026, согласован пользователем 29.12.2026: артикул, название, было, стало.
const PRICE_LIST: PriceRow[] = [
  ["МС0001", "Белизна 1л", 31, 59],
  ["РМ0001", "Вафельное полотно 3 м", 25, 50],
  ["И002", "Ведро 10 л", 195, 200],
  ["И001", "Ведро для телеги 17 л", 1430, 1700],
  ["РМ0002", "Губка металл", 37, 76],
  ["РМ0003", "Губки 5 шт\\наб", 35, 55],
  ["И007", "Держатель МОП рамка 80 см", 470, 750],
  ["И008", "Держатель МОПов рамка 60 см", 494, 420],
  ["И005", "Держатель для МОПов \"Кентукки\"", 280, 333],
  ["И006", "Держатель для МОПов рамка 40 см", 287, 420],
  ["РМ0010", "МОП плоский 60х12см акрил карман", 341, 500],
  ["РМ0011", "МОП плоский 80 см для схой уборки", 551, 600],
  ["РМ0005", "Мешки д/мусора (120л)", 68, 135],
  ["РМ0006", "Мешки д/мусора (30л)", 27, 33],
  ["РМ0007", "Мешки д/мусора (60л)", 99, 96.5],
  ["РМ0008", "Моп веревочный", 204, 391],
  ["МС0002", "Мыло жидкое 1л", 88, 119],
  ["МС0003", "Мыло жидкое 5л", 270, 350],
  ["МС0004", "Мыло хозяйственное", 19, 27],
  ["И010", "Отжим", 1900, 2000],
  ["МС0005", "Пемолюкс", 46, 80],
  ["РМ0012", "Перчатки резиновые", 34, 53],
  ["РМ0013", "Перчатки х/б", 16, 35],
  ["3", "Полотенца бумажные", 150, 210],
  ["МС0006", "Прогресс 5л", 198, 262],
  ["И011", "Рукоятка алюминиевая телескопическая 2-секционная 1,2-2,4м", 403, 809],
  ["И012", "Рукоятка металлическая 143см для флаундеров", 260, 400],
  ["РМ0014", "Салфетка универсальная микрофибра", 13, 23],
  ["И014", "Скребок для пола", 228, 210],
  ["МС0007", "Средство д/сантехники", 104, 147],
  ["002", "Средство для ПМ машин", 1121, 1250],
  ["МС0008", "Средство для стекол и зеркал", 89, 82],
  ["МС0009", "Таблетки хлорные 300 шт\\банке", 403, 742.9],
  ["97199", "Телега уборочная хром 1х25 л с отжимом", 3538, 7000],
  ["И015", "Тележка уборочная 2х17л с мех. отжимом", 5551, 8200],
  ["СО001", "Фартук", 372, 810],
  ["И016", "Шубка для мытья стекол 35см", 66, 145],
  ["И017", "Щетка + совок на длинной ручке Ленивка", 553, 500],
  ["И018", "Щетка Элиза", 136, 240],
  ["РМ0017", "Щетка утюжек", 142, 130],
];

export type PriceRow = [sku: string, name: string, before: number, after: number];
export const PRICE_UPDATE = { path: "/system/price-list-2026-12-01", validFrom: "2026-12-01", items: PRICE_LIST };
type PriceUpdate = typeof PRICE_UPDATE;
type Item = { productId: string; sku: string; name: string; before: number; after: number };

export class PriceRevertError extends Error {}

const SYSTEM = { userEmail: "system", userName: "Обновление прайса" };

async function lockAndFind(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], path: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${PRICE_UPDATE.path}))`);
  const [row] = await tx.select().from(auditLogTable).where(eq(auditLogTable.path, path)).limit(1);
  return row;
}

/**
 * Выполняется один раз: отметка — сама запись в журнале, в одной транзакции с ценами.
 * Цена, которую успели изменить руками, не перезаписывается.
 */
export async function applyPriceUpdate(update: PriceUpdate = PRICE_UPDATE) {
  return db.transaction(async (tx) => {
    if (await lockAndFind(tx, update.path)) return null;
    const items: Item[] = [];
    const skipped: string[] = [];
    for (const [sku, name, before, after] of update.items) {
      const rows = await tx.update(productsTable).set({ price: after.toFixed(2) })
        .where(and(eq(productsTable.sku, sku), eq(productsTable.name, name), eq(productsTable.price, before.toFixed(2))))
        .returning({ id: productsTable.id });
      if (!rows.length) skipped.push(`${sku} ${name}`);
      for (const row of rows) items.push({ productId: row.id, sku, name, before, after });
    }
    await tx.insert(auditLogTable).values({
      ...SYSTEM, method: "PATCH", entity: "price-update", path: update.path, statusCode: 200,
      meta: { validFrom: update.validFrom, date: new Date().toISOString(), items, skipped },
    });
    return { items, skipped };
  });
}

/** Возвращает старые цены там, где после обновления цену не меняли. */
export async function revertPriceUpdate(
  user: { id: string; email: string; name?: string | null },
  update: PriceUpdate = PRICE_UPDATE,
) {
  const revertPath = `${update.path}/revert`;
  return db.transaction(async (tx) => {
    if (await lockAndFind(tx, revertPath)) throw new PriceRevertError("Старые цены уже возвращены");
    const [applied] = await tx.select().from(auditLogTable).where(eq(auditLogTable.path, update.path)).limit(1);
    if (!applied) throw new PriceRevertError("Обновление прайса ещё не выполнялось");
    const items: Item[] = [];
    const skipped: string[] = [];
    for (const item of (applied.meta as { items: Item[] }).items) {
      const rows = await tx.update(productsTable).set({ price: item.before.toFixed(2) })
        .where(and(eq(productsTable.id, item.productId), eq(productsTable.price, item.after.toFixed(2))))
        .returning({ id: productsTable.id });
      if (rows.length) items.push({ ...item, before: item.after, after: item.before });
      else skipped.push(`${item.sku} ${item.name}`);
    }
    await tx.insert(auditLogTable).values({
      userId: user.id, userEmail: user.email, userName: user.name ?? null,
      method: "PATCH", entity: "price-update", path: revertPath, statusCode: 200,
      meta: { date: new Date().toISOString(), items, skipped },
    });
    return { reverted: items.length, skipped };
  });
}
