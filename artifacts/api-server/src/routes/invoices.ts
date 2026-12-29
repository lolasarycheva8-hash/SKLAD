import {
  Router,
  type IRouter,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import {
  CancelInvoiceBody,
  CancelInvoiceParams,
  CancelInvoiceResponse,
  CreateInvoiceBody,
  CreateInvoiceResponse,
  GetDeliveryCompositionParams,
  GetDeliveryCompositionResponse,
  SetDeliveryCompositionBody,
  SetDeliveryCompositionResponse,
  GetInvoiceParams,
  GetInvoiceResponse,
  GetInvoiceSettingsResponse,
  ListInvoiceLegacyOrdersResponse,
  ListInvoicePayersResponse,
  ListInvoicePayerAssignmentsQueryParams,
  ListInvoicePayerAssignmentsResponse,
  ListInvoicesQueryParams,
  ListInvoicesResponse,
  PreviewInvoicesResponse,
  SubmitInvoiceParams,
  SubmitInvoiceResponse,
  UpdateInvoiceBody,
  UpdateInvoiceParams,
  UpdateInvoicePayerBody,
  UpdateInvoicePayerParams,
  UpdateInvoicePayerResponse,
  UpdateInvoicePayerAssignmentsBody,
  UpdateInvoicePayerAssignmentsResponse,
  UpdateInvoiceResponse,
  UpdateInvoiceSettingsBody,
  UpdateInvoiceSettingsResponse,
} from "@workspace/api-zod";
import { getDeliveryComposition, ProductSetError, setDeliveryComposition } from "../lib/product-sets";
import { parseInvoicePreviewQuery } from "../lib/invoice-query";
import { isPostgresConstraintError } from "../lib/postgres-errors";
import { requireInvoiceAccess } from "../middlewares/requireInvoiceAccess";
import {
  cancelInvoiceRequest,
  createInvoiceRequest,
  ensureInvoiceSetup,
  getInvoiceRequest,
  invoiceDateOnly,
  InvoiceServiceError,
  listInvoicePayers,
  listInvoiceRequests,
  listLegacyInvoiceOrders,
  listPayerAssignments,
  previewInvoiceDeliveries,
  readInvoiceSettings,
  submitInvoiceRequest,
  updateInvoicePayer,
  updateInvoiceRequest,
  updateInvoiceSettings,
  updatePayerAssignments,
} from "../lib/invoice-service";

const router: IRouter = Router();
router.use("/invoice-payers", requireInvoiceAccess);
router.use("/invoices", requireInvoiceAccess);

function isReservationConflict(error: unknown): boolean {
  return [
    "invoice_request_deliveries_active_goods_uq",
    "invoice_request_deliveries_active_service_uq",
  ].some((constraint) =>
    isPostgresConstraintError(error, { code: "23505", constraint }),
  );
}

function respondWithServiceError(res: Response, error: unknown): boolean {
  if (error instanceof InvoiceServiceError || error instanceof ProductSetError) {
    res.status(error.status).json({ error: error.message });
    return true;
  }
  if (isReservationConflict(error)) {
    res.status(409).json({
      error: "Товар или услуга доставки уже входят в другую неотменённую заявку",
    });
    return true;
  }
  return false;
}

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await handler(req, res);
    } catch (error) {
      if (!respondWithServiceError(res, error)) next(error);
    }
  };
}

router.get(
  "/invoice-payers",
  asyncRoute(async (_req, res): Promise<void> => {
    await ensureInvoiceSetup();
    res.json(ListInvoicePayersResponse.parse(await listInvoicePayers()));
  }),
);

router.patch(
  "/invoice-payers/:id",
  asyncRoute(async (req, res): Promise<void> => {
    const params = UpdateInvoicePayerParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    const body = UpdateInvoicePayerBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    const payer = await updateInvoicePayer(params.data.id, body.data);
    res.json(UpdateInvoicePayerResponse.parse(payer));
  }),
);

router.get(
  "/invoices/settings",
  asyncRoute(async (_req, res): Promise<void> => {
    await ensureInvoiceSetup();
    res.json(GetInvoiceSettingsResponse.parse(await readInvoiceSettings()));
  }),
);

router.patch(
  "/invoices/settings",
  asyncRoute(async (req, res): Promise<void> => {
    await ensureInvoiceSetup();
    const body = UpdateInvoiceSettingsBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    const { accountingSince, ...settingsPatch } = body.data;
    const result = await updateInvoiceSettings({
      ...settingsPatch,
      ...(accountingSince === undefined
        ? {}
        : { accountingSince: invoiceDateOnly(accountingSince) }),
    });
    res.json(UpdateInvoiceSettingsResponse.parse(result));
  }),
);

router.get(
  "/invoices/assignments",
  asyncRoute(async (req, res): Promise<void> => {
    await ensureInvoiceSetup();
    const query = ListInvoicePayerAssignmentsQueryParams.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: query.error.message });
      return;
    }
    const result = await listPayerAssignments(query.data);
    res.json(ListInvoicePayerAssignmentsResponse.parse(result));
  }),
);

router.patch(
  "/invoices/assignments",
  asyncRoute(async (req, res): Promise<void> => {
    const body = UpdateInvoicePayerAssignmentsBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    const result = await updatePayerAssignments(body.data.assignments);
    res.json(UpdateInvoicePayerAssignmentsResponse.parse(result));
  }),
);

router.get(
  "/invoices/preview",
  asyncRoute(async (req, res): Promise<void> => {
    await ensureInvoiceSetup();
    const query = parseInvoicePreviewQuery(req.query);
    if (!query.success) {
      res.status(400).json({ error: query.error.message });
      return;
    }
    const result = await previewInvoiceDeliveries({
      ...query.data,
      dateFrom: invoiceDateOnly(query.data.dateFrom),
      dateTo: invoiceDateOnly(query.data.dateTo),
    });
    res.json(PreviewInvoicesResponse.parse(result));
  }),
);

router.get(
  "/invoices/deliveries/:id/composition",
  asyncRoute(async (req, res): Promise<void> => {
    const params = GetDeliveryCompositionParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    res.json(GetDeliveryCompositionResponse.parse(await getDeliveryComposition(params.data.id)));
  }),
);

router.put(
  "/invoices/deliveries/:id/composition",
  asyncRoute(async (req, res): Promise<void> => {
    const params = GetDeliveryCompositionParams.safeParse(req.params);
    const body = SetDeliveryCompositionBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: (params.error ?? body.error)!.message });
      return;
    }
    const change = { setId: body.data.setId ?? null, items: body.data.items ?? null };
    const { composition, journal } = await setDeliveryComposition(params.data.id, change, req.appUser?.id ?? null);
    res.locals.auditMeta = journal;
    res.json(SetDeliveryCompositionResponse.parse(composition));
  }),
);

router.get(
  "/invoices/legacy-orders",
  asyncRoute(async (_req, res): Promise<void> => {
    res.json(ListInvoiceLegacyOrdersResponse.parse(await listLegacyInvoiceOrders()));
  }),
);

router.get(
  "/invoices",
  asyncRoute(async (req, res): Promise<void> => {
    const query = ListInvoicesQueryParams.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: query.error.message });
      return;
    }
    const result = await listInvoiceRequests(query.data);
    res.json(ListInvoicesResponse.parse(result));
  }),
);

router.post(
  "/invoices",
  asyncRoute(async (req, res): Promise<void> => {
    const body = CreateInvoiceBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    const user = req.appUser;
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const result = await createInvoiceRequest(
      {
        ...body.data,
        periodStart: invoiceDateOnly(body.data.periodStart),
        periodEnd: invoiceDateOnly(body.data.periodEnd),
        invoiceDate: invoiceDateOnly(body.data.invoiceDate),
      },
      user.id,
    );
    res.status(201).json(CreateInvoiceResponse.parse(result));
  }),
);

router.get(
  "/invoices/:id",
  asyncRoute(async (req, res): Promise<void> => {
    const params = GetInvoiceParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    res.json(GetInvoiceResponse.parse(await getInvoiceRequest(params.data.id)));
  }),
);

router.patch(
  "/invoices/:id",
  asyncRoute(async (req, res): Promise<void> => {
    const params = UpdateInvoiceParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    const body = UpdateInvoiceBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    const user = req.appUser;
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const { invoiceDate, ...invoicePatch } = body.data;
    const result = await updateInvoiceRequest(
      params.data.id,
      {
        ...invoicePatch,
        ...(invoiceDate === undefined
          ? {}
          : { invoiceDate: invoiceDateOnly(invoiceDate) }),
      },
      user.role === "admin",
    );
    res.json(UpdateInvoiceResponse.parse(result));
  }),
);

router.post(
  "/invoices/:id/submit",
  asyncRoute(async (req, res): Promise<void> => {
    const params = SubmitInvoiceParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    res.json(
      SubmitInvoiceResponse.parse(await submitInvoiceRequest(params.data.id)),
    );
  }),
);

router.post(
  "/invoices/:id/cancel",
  asyncRoute(async (req, res): Promise<void> => {
    const params = CancelInvoiceParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: params.error.message });
      return;
    }
    const body = CancelInvoiceBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.message });
      return;
    }
    res.json(
      CancelInvoiceResponse.parse(
        await cancelInvoiceRequest(params.data.id, body.data.reason),
      ),
    );
  }),
);

export default router;
