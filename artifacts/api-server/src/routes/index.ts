import { Router, type IRouter } from "express";
import healthRouter from "./health";
import categoriesRouter from "./categories";
import productsRouter from "./products";
import goodsReceiptsRouter from "./goods-receipts";
import dashboardRouter from "./dashboard";
import sitesRouter from "./sites";
import tradeNamesRouter from "./trade-names";
import deliveryTypesRouter from "./delivery-types";
import deliveriesRouter from "./deliveries";
import scheduleReviewRouter from "./schedule-review";
import clientsRouter from "./clients";
import ordersRouter from "./orders";
import orderSummariesRouter from "./order-summaries";
import invoicesRouter from "./invoices";
import productSetsRouter from "./product-sets";
import shipmentsRouter from "./shipments";
import usersRouter, { publicUsersRouter } from "./users";
import myRouter from "./my";
import auditRouter from "./audit";
import inventoryRouter from "./inventory";
import inventoryRecordsRouter from "./inventory-records";
import storageRouter from "./storage";
import lookupsRouter from "./lookups";
import legacyDriverAssignmentsRouter from "./legacy-driver-assignments";
import botRouter from "./bot";
import botKeysRouter from "./bot-keys";
import { requireAuth } from "../middlewares/requireAuth";
import { rejectOutOfRangeDates } from "../lib/date-range";
import { applyDuePrices } from "../lib/product-prices";
import { auditLog } from "../middlewares/auditLog";
import { restrictStorekeeper } from "../middlewares/restrictStorekeeper";
import { trackLoadingChanges } from "../middlewares/trackLoadingChanges";
import loadingSheetsRouter from "./loading-sheets";

const router: IRouter = Router();

// Health check stays unauthenticated so uptime/monitoring probes can reach it.
router.use(healthRouter);
router.use(publicUsersRouter);
router.use(rejectOutOfRangeDates);
// Цены с наступившей датой должны быть в карточках до любого чтения, в том числе ботом.
router.use((_req, _res, next) => { applyDuePrices().then(() => next(), next); });
// External bot API authenticates with its own service keys, not Clerk.
router.use(trackLoadingChanges);
router.use(botRouter);

router.use(requireAuth);
router.use(restrictStorekeeper);

// Record every mutating request (after auth so we know who did it).
router.use(auditLog);

router.use(usersRouter);
router.use(botKeysRouter);
router.use(legacyDriverAssignmentsRouter);
router.use(auditRouter);
router.use(myRouter);
router.use(categoriesRouter);
router.use(productsRouter);
router.use(goodsReceiptsRouter);
router.use(dashboardRouter);
router.use(sitesRouter);
router.use(tradeNamesRouter);
router.use(deliveryTypesRouter);
router.use(deliveriesRouter);
router.use(scheduleReviewRouter);
router.use(clientsRouter);
router.use(ordersRouter);
router.use(orderSummariesRouter);
router.use(invoicesRouter);
router.use(productSetsRouter);
router.use(shipmentsRouter);
router.use(inventoryRouter);
router.use(inventoryRecordsRouter);
router.use(loadingSheetsRouter);
router.use(storageRouter);
router.use(lookupsRouter);

export default router;
