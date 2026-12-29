import { clientsTable, db, productsTable, sitesTable, invoicePayersTable } from "@workspace/db";
import { assignProductSet, isSetType, listProductSets, saveProductSet, type SetItem } from "./product-sets";
import { PRICE_HISTORY_START } from "./product-prices";

type SetRow = { row: number; set: string; deliveryType: string; product: string; sku?: string; quantity: number; validFrom?: string | null };
type AssignmentRow = { row: number; set: string; client?: string; site?: string; validFrom?: string | null };

const key = (value: string) => value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("ru").replace(/ё/g, "е");
// «МИКА ООО» и «МИКА» — один клиент; похожие названия не подбираем.
const legalKey = (value: string) => key(value).replace(/^(?:ооо|ао|пао|ип) /u, "").replace(/ (?:ооо|ао|пао|ип)$/u, "").replace(/["«»]/g, "");

/**
 * Разбирает файл и, если dryRun=false, сохраняет то, что сопоставилось целиком.
 * Набор с ненайденным товаром не сохраняется: неполный состав попал бы в счёт.
 */
export async function importProductSets(
  input: { sets: SetRow[]; assignments: AssignmentRow[]; dryRun: boolean },
  userId: string | null,
) {
  const [products, clients, sites, payers, existing] = await Promise.all([
    db.select({ id: productsTable.id, name: productsTable.name, sku: productsTable.sku }).from(productsTable),
    db.select().from(clientsTable),
    db.select({ id: sitesTable.id, name: sitesTable.name, storeCode: sitesTable.storeCode, clientId: sitesTable.clientId }).from(sitesTable),
    db.select().from(invoicePayersTable),
    listProductSets(),
  ]);
  const errors: string[] = [];
  const missingProducts: { row: number; set: string; product: string }[] = [];
  const groups = new Map<string, { name: string; deliveryType: string; validFrom: string; items: SetItem[]; broken: boolean }>();

  for (const row of input.sets) {
    const name = row.set.trim();
    const deliveryType = key(row.deliveryType);
    const validFrom = row.validFrom || PRICE_HISTORY_START;
    if (!name) { errors.push(`Наборы, строка ${row.row}: нет названия набора`); continue; }
    const group = groups.get(key(name)) ?? { name, deliveryType, validFrom, items: [], broken: false };
    groups.set(key(name), group);
    const fail = (message: string) => { group.broken = true; errors.push(`Наборы, строка ${row.row} («${name}»): ${message}`); };
    if (!isSetType(deliveryType)) fail("тип поставки должен быть «коробочка» или «открывашка»");
    if (group.deliveryType !== deliveryType) fail("у одного набора разные типы поставки");
    if (group.validFrom !== validFrom) fail("у одного набора разные даты «действует с»");
    if (validFrom < PRICE_HISTORY_START) fail("дата раньше 01.12.2026");
    if (!(row.quantity > 0)) fail("количество должно быть больше нуля");
    const sku = row.sku?.trim();
    const matches = products.filter((product) => sku ? key(product.sku) === key(sku) : key(product.name) === key(row.product));
    if (!matches.length) {
      group.broken = true;
      missingProducts.push({ row: row.row, set: name, product: sku ? `${row.product} (артикул ${sku})` : row.product });
    } else if (matches.length > 1) {
      fail(`товар «${row.product}» есть в нескольких карточках, укажите артикул`);
    } else if (sku && row.product.trim() && key(matches[0]!.name) !== key(row.product)) {
      fail(`артикул ${sku} принадлежит товару «${matches[0]!.name}», а не «${row.product}»`);
    } else if (group.items.some((item) => item.productId === matches[0]!.id)) {
      fail(`товар «${row.product}» повторяется`);
    } else {
      group.items.push({ productId: matches[0]!.id, quantity: row.quantity });
    }
  }

  const active = new Map(existing.sets.filter((set) => !set.archived).map((set) => [key(set.name), set]));
  const signature = (items: SetItem[]) => items.map((item) => `${item.productId}:${item.quantity}`).sort().join("|");
  const setResults = [...groups.entries()].map(([groupKey, group]) => {
    const current = active.get(groupKey);
    if (current && current.deliveryType !== group.deliveryType && !group.broken) {
      group.broken = true;
      errors.push(`Набор «${group.name}» уже есть с типом «${current.deliveryType}»`);
    }
    const version = current?.versions.filter((item) => item.validFrom <= group.validFrom).at(-1);
    const status = group.broken ? "skipped" as const : !current ? "new" as const
      : version && signature(version.items) === signature(group.items) ? "same" as const : "changed" as const;
    return { name: group.name, deliveryType: group.deliveryType, validFrom: group.validFrom, itemCount: group.items.length, status };
  });

  const payerClients = (value: string) => {
    const payer = payers.find((item) => legalKey(item.legalName) === legalKey(value));
    return payer ? clients.filter((client) => client.defaultPayerId === payer.id) : [];
  };
  const assignments: { setKey: string; set: string; target: string; validFrom: string; clientIds: string[]; siteIds: string[] }[] = [];
  for (const row of input.assignments) {
    const setKey = key(row.set);
    const fail = (message: string) => errors.push(`Назначения, строка ${row.row}: ${message}`);
    const group = groups.get(setKey);
    if (group?.broken) { fail(`набор «${row.set}» не загружен, назначение пропущено`); continue; }
    if (!group && !active.has(setKey)) { fail(`набор «${row.set}» не найден`); continue; }
    const validFrom = row.validFrom || PRICE_HISTORY_START;
    if (validFrom < PRICE_HISTORY_START) { fail("дата раньше 01.12.2026"); continue; }
    const clientName = row.client?.trim() ?? "";
    let found = clientName ? clients.filter((client) => legalKey(client.name) === legalKey(clientName)) : [];
    if (clientName && !found.length) found = payerClients(clientName);
    if (clientName && !found.length) { fail(`клиент «${clientName}» не найден`); continue; }
    const siteName = row.site?.trim() ?? "";
    if (siteName) {
      let matched = sites.filter((site) => key(site.storeCode ?? "") === key(siteName));
      if (!matched.length) matched = sites.filter((site) => key(site.name) === key(siteName));
      if (found.length) matched = matched.filter((site) => found.some((client) => client.id === site.clientId));
      if (matched.length !== 1) { fail(matched.length ? `объектов «${siteName}» несколько, укажите клиента` : `объект «${siteName}» не найден`); continue; }
      assignments.push({ setKey, set: row.set.trim(), target: matched[0]!.name, validFrom, clientIds: [], siteIds: [matched[0]!.id] });
    } else if (found.length) {
      assignments.push({ setKey, set: row.set.trim(), target: found.map((client) => client.name).join(", "), validFrom, clientIds: found.map((client) => client.id), siteIds: [] });
    } else {
      fail("укажите клиента или объект");
    }
  }

  if (!input.dryRun) {
    const ids = new Map([...active].map(([name, set]) => [name, set.id]));
    for (const [groupKey, group] of groups) {
      if (group.broken) continue;
      const status = setResults.find((item) => key(item.name) === groupKey)!.status;
      if (status === "same") continue;
      const id = ids.get(groupKey) ?? null;
      const saved = await saveProductSet(id, { name: group.name, deliveryType: group.deliveryType, validFrom: group.validFrom, items: group.items }, userId);
      ids.set(groupKey, saved.id);
    }
    const sets = new Map((await listProductSets()).sets.map((set) => [set.id, set]));
    for (const assignment of assignments) {
      const setId = ids.get(assignment.setKey)!;
      const deliveryType = sets.get(setId)!.deliveryType;
      if (assignment.siteIds.length) {
        await assignProductSet({ setId, deliveryType, siteIds: assignment.siteIds, validFrom: assignment.validFrom }, userId);
      }
      for (const clientId of assignment.clientIds) {
        await assignProductSet({ setId, deliveryType, clientId, validFrom: assignment.validFrom }, userId);
      }
    }
  }

  return {
    saved: !input.dryRun,
    errors,
    missingProducts,
    sets: setResults,
    assignments: assignments.map(({ set, target, validFrom }) => ({ set, target, validFrom })),
  };
}
