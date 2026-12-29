import { Router, type IRouter } from "express";
import { and, eq, ilike } from "drizzle-orm";
import { db, categoriesTable, productsTable, movementsTable } from "@workspace/db";
import {
  CreateProductBody,
  UpdateProductBody,
  GetProductParams,
  UpdateProductParams,
  DeleteProductParams,
  ListProductsQueryParams,
  ListProductsResponse,
  CreateProductResponse,
  GetProductResponse,
  UpdateProductResponse,
  CreateProductsBulkBody,
} from "@workspace/api-zod";
import { getCurrentStockForProduct, getCurrentStockMap } from "../lib/stock";
import { loadPriceHistory, PriceDateError, setProductPrice } from "../lib/product-prices";
import { todayLocalISO } from "../lib/deliveries";
import { isPostgresConstraintError } from "../lib/postgres-errors";
import { toProductDto } from "../lib/products";
import { importProducts, ProductImportError } from "../lib/product-import";
import { requirePermission, requireSectionAccess } from "../middlewares/requirePermission";

const router: IRouter = Router();
router.use("/products", requireSectionAccess("products"));
const canEditProducts = requirePermission("products");

router.get("/products", async (req, res): Promise<void> => {
  const query = ListProductsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const { search, categoryId } = query.data;

  const conditions = [];
  if (search) {
    conditions.push(ilike(productsTable.name, `%${search}%`));
  }
  if (categoryId) {
    conditions.push(eq(productsTable.categoryId, categoryId));
  }

  const rows = await db
    .select({
      product: productsTable,
      categoryName: categoriesTable.name,
    })
    .from(productsTable)
    .leftJoin(categoriesTable, eq(productsTable.categoryId, categoriesTable.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(productsTable.name);

  const stockMap = await getCurrentStockMap();

  const prices = await loadPriceHistory(rows.map((row) => row.product.id));
  let dtos = rows.map((row) => ({
    ...toProductDto(row.product, row.categoryName, stockMap.get(row.product.id) ?? 0),
    priceHistory: prices.get(row.product.id) ?? [],
  }));

  if (query.data.lowStockOnly) {
    dtos = dtos.filter((p) => p.isLowStock);
  }

  res.json(ListProductsResponse.parse(dtos));
});

router.post("/products", canEditProducts, async (req, res): Promise<void> => {
  const parsed = CreateProductBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { initialStock, ...productInput } = parsed.data;

  const [product] = await db
    .insert(productsTable)
    .values({
      name: productInput.name,
      sku: productInput.sku,
      unit: productInput.unit,
      purchasePrice: String(productInput.purchasePrice ?? 0),
      price: String(productInput.price),
      categoryId: productInput.categoryId ?? null,
      minStock: String(productInput.minStock ?? 0),
      supplier: productInput.supplier ?? null,
      supplierContact: productInput.supplierContact ?? null,
    })
    .returning();

  if (initialStock && initialStock > 0) {
    await db.insert(movementsTable).values({
      productId: product.id,
      type: "in",
      quantity: String(initialStock),
      reason: "Начальный остаток",
    });
  }

  let categoryName: string | null = null;
  if (product.categoryId) {
    const [category] = await db
      .select()
      .from(categoriesTable)
      .where(eq(categoriesTable.id, product.categoryId));
    categoryName = category?.name ?? null;
  }

  const currentStock = await getCurrentStockForProduct(product.id);

  res.status(201).json(CreateProductResponse.parse(toProductDto(product, categoryName, currentStock)));
});

router.post("/products/bulk", canEditProducts, async (req, res): Promise<void> => {
  const parsed = CreateProductsBulkBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    res.status(201).json(await importProducts(parsed.data, req.appUser?.id ?? null));
  } catch (error) {
    if (error instanceof ProductImportError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    throw error;
  }
});

router.get("/products/:id", async (req, res): Promise<void> => {
  const params = GetProductParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const rows = await db
    .select({
      product: productsTable,
      categoryName: categoriesTable.name,
    })
    .from(productsTable)
    .leftJoin(categoriesTable, eq(productsTable.categoryId, categoriesTable.id))
    .where(eq(productsTable.id, params.data.id));

  const row = rows[0];
  if (!row) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  const currentStock = await getCurrentStockForProduct(row.product.id);

  res.json(GetProductResponse.parse(toProductDto(row.product, row.categoryName, currentStock)));
});

router.patch("/products/:id", canEditProducts, async (req, res): Promise<void> => {
  const params = UpdateProductParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateProductBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const updateValues: Record<string, unknown> = {};
  if (parsed.data.name !== undefined) updateValues.name = parsed.data.name;
  if (parsed.data.sku !== undefined) updateValues.sku = parsed.data.sku;
  if (parsed.data.unit !== undefined) updateValues.unit = parsed.data.unit;
  if (parsed.data.purchasePrice !== undefined)
    updateValues.purchasePrice = String(parsed.data.purchasePrice);
  if (parsed.data.categoryId !== undefined) updateValues.categoryId = parsed.data.categoryId;
  if (parsed.data.minStock !== undefined) updateValues.minStock = String(parsed.data.minStock);
  if (parsed.data.supplier !== undefined) updateValues.supplier = parsed.data.supplier;
  if (parsed.data.supplierContact !== undefined)
    updateValues.supplierContact = parsed.data.supplierContact;

  let product: typeof productsTable.$inferSelect | undefined;
  try {
    product = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(productsTable)
        .where(eq(productsTable.id, params.data.id)).for("update");
      if (!current) return undefined;
      const { price, priceValidFrom } = parsed.data;
      // Без даты неизменённая цена в форме карточки ничего не записывает.
      if (price !== undefined && (priceValidFrom || price !== Number(current.price))) {
        const validFrom = priceValidFrom ? priceValidFrom.toISOString().slice(0, 10) : todayLocalISO();
        const { oldPrice } = await setProductPrice(tx, current.id, price, validFrom, req.appUser?.id ?? null);
        res.locals.auditMeta = { product: current.name, validFrom, before: oldPrice, after: price };
      }
      if (Object.keys(updateValues).length) {
        await tx.update(productsTable).set(updateValues).where(eq(productsTable.id, current.id));
      }
      const [updated] = await tx.select().from(productsTable).where(eq(productsTable.id, current.id));
      return updated;
    });
  } catch (error) {
    if (error instanceof PriceDateError) {
      res.status(400).json({ error: error.message });
      return;
    }
    throw error;
  }

  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  let categoryName: string | null = null;
  if (product.categoryId) {
    const [category] = await db
      .select()
      .from(categoriesTable)
      .where(eq(categoriesTable.id, product.categoryId));
    categoryName = category?.name ?? null;
  }

  const currentStock = await getCurrentStockForProduct(product.id);

  res.json(UpdateProductResponse.parse(toProductDto(product, categoryName, currentStock)));
});

router.delete("/products/:id", canEditProducts, async (req, res): Promise<void> => {
  const params = DeleteProductParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  let product: typeof productsTable.$inferSelect | undefined;
  try {
    [product] = await db
      .delete(productsTable)
      .where(eq(productsTable.id, params.data.id))
      .returning();
  } catch (error) {
    if (isPostgresConstraintError(error, { code: "23503", constraint: "product_set_items_product_id_products_id_fk" })) {
      res.status(409).json({ error: "Товар входит в набор, удалить нельзя" });
      return;
    }
    throw error;
  }

  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  res.sendStatus(204);
});

export default router;
