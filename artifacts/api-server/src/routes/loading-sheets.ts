import { Readable } from "node:stream";
import { Router, type IRouter, type Request, type Response } from "express";
import {
  AddLoadingSheetPhotoBody, CommentLoadingSheetBody, GetLoadingSheetResponse, ListLoadingSheetsQueryParams,
  ListLoadingSheetsResponse, MarkLoadingSheetLineBody, RequestLoadingSheetUploadResponse,
  RecallLoadingSheetBody, SendLoadingSheetBody, SetLoadingSheetShortageStoresBody, SetLoadingSheetSurplusStoresBody, UpdateIssuedLoadingSheetLineBody, UpdateLoadingSheetPlanBody,
} from "@workspace/api-zod";
import {
  addLoadingPhoto, assertPhotoAllowed, commentLoadingSheet, deleteLoadingPhoto, findLoadingPhoto,
  getLoadingSheet, issueLoadingSheet, listLoadingSheets, LoadingSheetError, markLoadingLine,
  recallLoadingSheet, sendLoadingSheet, setShortageStores, setSurplusStores, updateIssuedLine, updateLoadingPlan, type LoadingActor,
} from "../lib/loading-sheets";
import { ObjectNotFoundError, ObjectStorageService } from "../lib/objectStorage";
import { isDriverUser, isLogisticianRole } from "../lib/user-roles";
import { createStorageFailureLogFields } from "../lib/storage-log-sanitizer";

const router: IRouter = Router();
const storage = new ObjectStorageService();
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_PATH = /^\/objects\/uploads\/[0-9a-f-]{36}$/i;

function actorOf(req: Request): LoadingActor | null {
  const user = req.appUser;
  if (!user) return null;
  const logistician = user.role === "admin" || (isLogisticianRole(user.role) && !isDriverUser(user));
  if (!logistician && user.role !== "storekeeper") return null;
  return { name: user.name || user.email, logistician };
}

type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } };
};

function route<T>(
  schema: Schema<T> | null,
  handler: (input: T, actor: LoadingActor, req: Request, res: Response) => Promise<void>,
  logisticianOnly = false,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const actor = actorOf(req);
    if (!actor || (logisticianOnly && !actor.logistician)) {
      res.status(403).json({ error: "Нет доступа к этому действию с листом загрузки" });
      return;
    }
    if (Object.values(req.params).some((value) => !UUID.test(String(value)))) {
      res.status(404).json({ error: "Лист загрузки не найден" });
      return;
    }
    const parsed = schema?.safeParse(req.method === "GET" ? req.query : req.body);
    if (parsed && !parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    try {
      await handler(parsed?.success ? parsed.data : (undefined as T), actor, req, res);
    } catch (error) {
      if (!(error instanceof LoadingSheetError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  };
}

const sheetId = (req: Request) => String(req.params.id);
const send = (res: Response, sheet: unknown) => {
  res.json(GetLoadingSheetResponse.parse(sheet));
};

router.get("/loading-sheets", route(ListLoadingSheetsQueryParams, async ({ date }, actor, _req, res) => {
  res.json(ListLoadingSheetsResponse.parse(await listLoadingSheets(date, actor)));
}));
router.put("/loading-sheets/plan", route(UpdateLoadingSheetPlanBody, async (body, actor, _req, res) => {
  send(res, await updateLoadingPlan(body, actor));
}, true));
router.post("/loading-sheets/send", route(SendLoadingSheetBody, async (body, actor, _req, res) => {
  send(res, await sendLoadingSheet(body.date, body.driverKey, actor));
}, true));
router.get("/loading-sheets/:id", route(null, async (_body, actor, req, res) => {
  send(res, await getLoadingSheet(sheetId(req), actor));
}));
router.post("/loading-sheets/:id/mark", route(MarkLoadingSheetLineBody, async (body, actor, req, res) => {
  send(res, await markLoadingLine(sheetId(req), body, actor));
}));
router.put("/loading-sheets/:id/comment", route(CommentLoadingSheetBody, async (body, actor, req, res) => {
  send(res, await commentLoadingSheet(sheetId(req), body.comment, actor));
}));
router.post("/loading-sheets/:id/photo-upload", route(null, async (_body, actor, req, res) => {
  await assertPhotoAllowed(sheetId(req), actor);
  const uploadURL = await storage.getObjectEntityUploadURL();
  res.json(RequestLoadingSheetUploadResponse.parse({
    uploadURL, objectPath: storage.normalizeObjectEntityPath(uploadURL),
  }));
}));
router.post("/loading-sheets/:id/photos", route(AddLoadingSheetPhotoBody, async ({ objectPath }, actor, req, res) => {
  await assertPhotoAllowed(sheetId(req), actor);
  if (!UPLOAD_PATH.test(objectPath)) throw new LoadingSheetError("Некорректный путь файла", 400);
  let metadata;
  try {
    [metadata] = await (await storage.getObjectEntityFile(objectPath)).getMetadata();
  } catch (error) {
    if (!(error instanceof ObjectNotFoundError)) throw error;
    throw new LoadingSheetError("Файл не загрузился, повторите", 400);
  }
  if (!PHOTO_TYPES.has(String(metadata.contentType)) || Number(metadata.size) > MAX_PHOTO_BYTES) {
    throw new LoadingSheetError("Нужна фотография не больше 15 МБ", 400);
  }
  send(res, await addLoadingPhoto(sheetId(req), objectPath, actor));
}));
router.get("/loading-sheets/:id/photos/:photoId", route(null, async (_body, actor, req, res) => {
  const photo = await findLoadingPhoto(sheetId(req), String(req.params.photoId), actor);
  if (!photo) throw new LoadingSheetError("Фото не найдено", 404);
  try {
    const response = await storage.downloadObject(await storage.getObjectEntityFile(photo.objectPath));
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    if (response.body) Readable.fromWeb(response.body as never).pipe(res);
    else res.end();
  } catch (error) {
    req.log.warn(
      createStorageFailureLogFields({
        operation: "download-private-object", error, objectPath: photo.objectPath,
      }),
      "Error serving loading photo",
    );
    res.status(404).json({ error: "Фото не найдено" });
  }
}));
router.delete("/loading-sheets/:id/photos/:photoId", route(null, async (_body, actor, req, res) => {
  send(res, await deleteLoadingPhoto(sheetId(req), String(req.params.photoId), actor));
}));
router.post("/loading-sheets/:id/issue", route(null, async (_body, actor, req, res) => {
  send(res, await issueLoadingSheet(sheetId(req), actor));
}));
router.put("/loading-sheets/:id/shortage", route(SetLoadingSheetShortageStoresBody, async (body, actor, req, res) => {
  send(res, await setShortageStores(sheetId(req), body, actor));
}, true));
router.put("/loading-sheets/:id/surplus", route(SetLoadingSheetSurplusStoresBody, async (body, actor, req, res) => {
  send(res, await setSurplusStores(sheetId(req), body, actor));
}, true));
router.post("/loading-sheets/:id/recall", route(RecallLoadingSheetBody, async (body, actor, req, res) => {
  send(res, await recallLoadingSheet(sheetId(req), body.reason, actor));
}, true));
router.patch("/loading-sheets/:id/issued-line", route(UpdateIssuedLoadingSheetLineBody, async (body, actor, req, res) => {
  send(res, await updateIssuedLine(sheetId(req), body, actor));
}, true));

export default router;
