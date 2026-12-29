import { Router, type IRouter, type Request, type Response } from "express";
import {
  AssignProductSetBody, AssignProductSetResponse, CreateProductSetBody, CreateProductSetResponse,
  ImportProductSetsBody, ImportProductSetsResponse, ListProductSetsResponse,
  UpdateProductSetBody, UpdateProductSetParams, UpdateProductSetResponse,
} from "@workspace/api-zod";
import { requireInvoiceAccess } from "../middlewares/requireInvoiceAccess";
import { assignProductSet, listProductSets, ProductSetError, saveProductSet } from "../lib/product-sets";
import { importProductSets } from "../lib/product-set-import";

const router: IRouter = Router();
// Наборы определяют суммы счетов, поэтому доступ тот же, что у «Счетов».
router.use("/product-sets", requireInvoiceAccess);

const day = (value: Date | string) => (typeof value === "string" ? value : value.toISOString()).slice(0, 10);

function route<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } } } | null,
  handler: (body: T, req: Request, res: Response) => Promise<void>,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const parsed = schema?.safeParse(req.body);
    if (parsed && !parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    try {
      await handler(parsed?.success ? parsed.data : (undefined as T), req, res);
    } catch (error) {
      if (!(error instanceof ProductSetError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  };
}

router.get("/product-sets", route(null, async (_body, _req, res) => {
  res.json(ListProductSetsResponse.parse(await listProductSets()));
}));

router.post("/product-sets", route(CreateProductSetBody, async (body, req, res) => {
  const set = await saveProductSet(null, { ...body, validFrom: day(body.validFrom) }, req.appUser?.id ?? null);
  res.status(201).json(CreateProductSetResponse.parse(set));
}));

router.post("/product-sets/assignments", route(AssignProductSetBody, async (body, req, res) => {
  const result = await assignProductSet({ ...body, setId: body.setId ?? null, validFrom: day(body.validFrom) }, req.appUser?.id ?? null);
  res.json(AssignProductSetResponse.parse(result));
}));

router.post("/product-sets/import", route(ImportProductSetsBody, async (body, req, res) => {
  const result = await importProductSets({
    dryRun: body.dryRun,
    sets: body.sets.map((row) => ({ ...row, validFrom: row.validFrom ? day(row.validFrom) : null })),
    assignments: body.assignments.map((row) => ({ ...row, validFrom: row.validFrom ? day(row.validFrom) : null })),
  }, req.appUser?.id ?? null);
  res.json(ImportProductSetsResponse.parse(result));
}));

router.patch("/product-sets/:id", route(UpdateProductSetBody, async (body, req, res) => {
  const params = UpdateProductSetParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const set = await saveProductSet(params.data.id, {
    ...body, validFrom: body.validFrom ? day(body.validFrom) : undefined,
  }, req.appUser?.id ?? null);
  res.json(UpdateProductSetResponse.parse(set));
}));

export default router;
