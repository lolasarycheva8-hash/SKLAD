import { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListLoadingSheetsQueryKey, useAddLoadingSheetPhoto, useCommentLoadingSheet, useDeleteLoadingSheetPhoto,
  useIssueLoadingSheet, useListLoadingSheets, useMarkLoadingSheetLine, useRequestLoadingSheetUpload,
  useRecallLoadingSheet, useSendLoadingSheet, useSetLoadingSheetShortageStores, useSetLoadingSheetSurplusStores, useUpdateIssuedLoadingSheetLine, useUpdateLoadingSheetPlan,
  type LoadingSheet, type LoadingSheetLine,
} from "@workspace/api-client-react";
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, Camera, Check, ChevronDown, Printer, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/use-permissions";
import { cn } from "@/lib/utils";
import { givenToStop, surplusText, unassignedLabel } from "@/lib/loading-sheet-surplus";
import { formatDay, missingContentWarning, moscowTime, moscowToday } from "@/lib/loading-sheet-format";


const isShort = (line: LoadingSheetLine) => line.actual !== null && line.actual < line.quantity;
const needsStore = (line: LoadingSheetLine) => line.missed > 0 && line.shortage.length === 0;
const isRecalled = (sheet: LoadingSheet) => sheet.status === "draft" && !!sheet.sentAt;
const NO_STORE = "Не указано, кому не хватило";
const required = (sheet: LoadingSheet) => sheet.lines.filter((line) => line.quantity > 0);
const activeStops = (sheet: LoadingSheet) => sheet.stops.filter((stop) => !stop.removed);
const hasChanges = (sheet: LoadingSheet) =>
  sheet.lines.some((line) => line.change !== "none") || sheet.stops.some((stop) => stop.change !== "none");

export function sheetStatus(sheet: LoadingSheet): { label: string; className: string } {
  // Сколько штук не хватает всего, а не сколько строк.
  const short = Math.round(sheet.lines.filter(isShort)
    .reduce((sum, line) => sum + line.quantity - line.actual!, 0) * 100) / 100;
  const shortText = short ? `, не хватает ${short}` : "";
  if (isRecalled(sheet)) return { label: "Отозван со склада, черновик", className: "bg-orange-100 text-orange-800" };
  if (sheet.status === "draft") return { label: "Черновик", className: "bg-muted text-muted-foreground" };
  if (sheet.status === "issued") {
    return { label: `Выдан водителю${shortText}`, className: short ? "bg-red-100 text-red-800" : "bg-green-100 text-green-800" };
  }
  const lines = required(sheet);
  const done = lines.length > 0 && lines.every((line) => line.checked);
  if (done) return { label: `Собран${shortText}`, className: short ? "bg-red-100 text-red-800" : "bg-green-100 text-green-800" };
  if (short) return { label: `Собирается${shortText}`, className: "bg-red-100 text-red-800" };
  return { label: "Отправлен складу", className: "bg-blue-100 text-blue-800" };
}

const CHANGE_LABEL = { new: "добавлено", changed: "изменено", removed: "убрано", none: "" } as const;

export default function LoadingSheetsPage() {
  const search = new URLSearchParams(useSearch());
  const [, navigate] = useLocation();
  const date = search.get("date") || moscowToday();
  const driver = search.get("driver");
  const { user } = usePermissions();
  const logistician = !!user && user.role !== "storekeeper";
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading, isError } = useListLoadingSheets(
    { date },
    { query: { queryKey: getListLoadingSheetsQueryKey({ date }), refetchInterval: 20_000 } },
  );
  const refresh = () => queryClient.invalidateQueries({ queryKey: getListLoadingSheetsQueryKey({ date }) });
  const options = {
    mutation: {
      onSettled: refresh,
      onError: (error: unknown) => {
        const message = (error as { data?: { error?: string } })?.data?.error;
        toast({ title: message ?? "Не получилось, повторите", variant: "destructive" });
      },
    },
  };
  const send = useSendLoadingSheet(options);
  const [confirming, setConfirming] = useState<LoadingSheet | null>(null);
  const sendNow = (sheet: LoadingSheet) =>
    send.mutate({ data: { date: sheet.date, driverKey: sheet.driverKey } });
  // Если у магазина нет состава, перед отправкой переспрашиваем.
  const askSend = (sheet: LoadingSheet) =>
    missingContentWarning(sheet.stops) ? setConfirming(sheet) : sendNow(sheet);
  const confirmDialog = confirming && (
    <Dialog open onOpenChange={(open) => !open && setConfirming(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Отправить складу?</DialogTitle>
          <DialogDescription data-testid="text-send-warning">
            {missingContentWarning(confirming.stops)} Отправить всё равно?
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => setConfirming(null)}>Отмена</Button>
          <Button onClick={() => { sendNow(confirming); setConfirming(null); }}>Отправить</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  const go = (next: { date?: string; driver?: string | null }) => {
    const params = new URLSearchParams({ date: next.date ?? date });
    if (next.driver) params.set("driver", next.driver);
    navigate(`/loading-sheets?${params}`);
  };
  const selected = data?.sheets.find((sheet) => sheet.driverKey === driver);

  if (selected) {
    return (
      <>
        <SheetView key={selected.driverKey} sheet={selected} logistician={logistician}
          options={options} back={() => go({})} sending={send.isPending} onSend={() => askSend(selected)} />
        {confirmDialog}
      </>
    );
  }

  return (
    <div className="max-w-3xl space-y-4">
      <h1 className="text-2xl font-bold">Листы загрузки</h1>
      <Input type="date" className="w-44" value={date} data-testid="input-loading-date"
        onChange={(event) => event.target.value && go({ date: event.target.value })} />
      {isLoading && <p className="text-muted-foreground">Загрузка...</p>}
      {isError && <p className="text-red-700">Не удалось загрузить листы</p>}
      {data && data.unassigned.length > 0 && (
        <div className="rounded-md border border-orange-300 bg-orange-50 p-3 text-sm text-orange-900">
          Без водителя, в листы не попали: {data.unassigned.join(", ")}
        </div>
      )}
      {data && data.sheets.length === 0 && (
        <p className="text-muted-foreground">
          {logistician ? "На эту дату нет доставок с водителем" : "На эту дату складу ничего не отправлено"}
        </p>
      )}
      {data?.sheets.map((sheet) => {
        const status = sheetStatus(sheet);
        return (
          <div key={sheet.driverKey} className="rounded-lg border bg-card p-4 space-y-2" data-testid="card-loading-sheet">
            <button className="w-full text-left" onClick={() => go({ driver: sheet.driverKey })}>
              <div className="font-semibold text-lg">{sheet.driverName}</div>
              <div className="text-sm text-muted-foreground">
                {formatDay(sheet.date)} · магазинов {activeStops(sheet).length}
              </div>
              <Badge className={cn("mt-2 border-0", status.className)}>{status.label}</Badge>
              {sheet.status === "sent" && hasChanges(sheet) && (
                <Badge className="mt-2 ml-2 border-0 bg-orange-100 text-orange-800">Есть изменения</Badge>
              )}
              {logistician && sheet.lines.some(needsStore) && (
                <Badge className="mt-2 ml-2 border-0 bg-red-600 text-white">{NO_STORE}</Badge>
              )}
              {logistician && unassignedLabel(sheet.lines) && (
                <Badge className="mt-2 ml-2 border-0 bg-orange-500 text-white">{unassignedLabel(sheet.lines)}</Badge>
              )}
            </button>
            {logistician && sheet.status === "draft" && (
              <Button className="w-full" disabled={send.isPending}
                onClick={() => askSend(sheet)}>
                Отправить складу
              </Button>
            )}
          </div>
        );
      })}
      {confirmDialog}
    </div>
  );
}

type Options = { mutation: { onSettled: () => unknown; onError: (error: unknown) => void } };

function SheetView({ sheet, logistician, options, back, sending, onSend }: {
  sheet: LoadingSheet; logistician: boolean; options: Options; back: () => void;
  sending: boolean; onSend: () => void;
}) {
  const plan = useUpdateLoadingSheetPlan(options);
  const setStores = useSetLoadingSheetShortageStores(options);
  const setSurplus = useSetLoadingSheetSurplusStores(options);
  const recall = useRecallLoadingSheet(options);
  const [sharing, setSharing] = useState<LoadingSheetLine | null>(null);
  const [recalling, setRecalling] = useState(false);
  const [choosing, setChoosing] = useState<LoadingSheetLine | null>(null);
  const [openBox, setOpenBox] = useState<string | null>(null);
  const mark = useMarkLoadingSheetLine(options);
  const issue = useIssueLoadingSheet(options);
  const comment = useCommentLoadingSheet(options);
  const issuedLine = useUpdateIssuedLoadingSheetLine(options);
  const requestUpload = useRequestLoadingSheetUpload(options);
  const addPhoto = useAddLoadingSheetPhoto(options);
  const deletePhoto = useDeleteLoadingSheetPhoto(options);
  const { toast } = useToast();
  const [editing, setEditing] = useState<LoadingSheetLine | null>(null);
  const [uploading, setUploading] = useState(false);
  const [commentDraft, setCommentDraft] = useState<string | null>(null);

  const { id, status, date, driverKey } = sheet;
  const sent = status === "sent";
  const issued = status === "issued";
  const lines = required(sheet);
  const done = lines.filter((line) => line.checked).length;
  const short = sheet.lines.filter(isShort);
  const stops = activeStops(sheet);
  const editPlan = (data: { stopOrder?: string[]; removedStopIds?: string[] }) =>
    plan.mutate({ data: { date, driverKey, ...data } });
  const removedByLogist = () => sheet.stops.filter((stop) => stop.removed).map((stop) => stop.deliveryId);

  function move(index: number, step: number) {
    const ids = stops.map((stop) => stop.deliveryId);
    [ids[index], ids[index + step]] = [ids[index + step]!, ids[index]!];
    editPlan({ stopOrder: ids });
  }

  async function upload(files: FileList | null) {
    if (!files?.length || !id) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const target = await requestUpload.mutateAsync({ id });
        const response = await fetch(target.uploadURL, {
          method: "PUT", body: file, headers: { "Content-Type": file.type || "image/jpeg" },
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error("upload");
        await addPhoto.mutateAsync({ id, data: { objectPath: target.objectPath } });
      }
    } catch {
      toast({ title: "Фото не загрузилось, повторите", variant: "destructive" });
    } finally {
      setUploading(false);
    }
  }

  const statusBadge = sheetStatus(sheet);
  const warning = missingContentWarning(sheet.stops);
  const canMark = sent && !!id;

  return (
    <div className="max-w-3xl space-y-5">
      <Button variant="ghost" size="sm" className="-ml-3" onClick={back}>
        <ArrowLeft className="h-4 w-4 mr-1" /> Все листы
      </Button>
      <div>
        <div className="flex items-start justify-between gap-3">
          <h1 className="text-2xl font-bold">{sheet.driverName}</h1>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/loading-sheets/print?date=${date}&driver=${encodeURIComponent(driverKey)}`}>
              <Printer className="h-4 w-4 mr-1" /> Печать
            </Link>
          </Button>
        </div>
        <div className="text-sm text-muted-foreground">
          {formatDay(date)} · магазинов {stops.length}
          {sent && ` · собрано ${done} из ${lines.length}`}
        </div>
        <Badge className={cn("mt-2 border-0", statusBadge.className)}>{statusBadge.label}</Badge>
        {logistician && sheet.lines.some(needsStore) && (
          <Badge className="mt-2 ml-2 border-0 bg-red-600 text-white">{NO_STORE}</Badge>
        )}
        {logistician && unassignedLabel(sheet.lines) && (
          <Badge className="mt-2 ml-2 border-0 bg-orange-500 text-white">{unassignedLabel(sheet.lines)}</Badge>
        )}
        {issued && (
          <div className="mt-1 text-sm">Выдал {sheet.issuedByName}, {sheet.issuedAt && moscowTime(sheet.issuedAt)}</div>
        )}
        {sent && (
          <div className="mt-3 h-2 rounded bg-muted">
            <div className="h-2 rounded bg-green-600" style={{ width: `${lines.length ? (done / lines.length) * 100 : 0}%` }} />
          </div>
        )}
      </div>

      {warning && (
        <div className="flex gap-2 rounded-md border border-orange-300 bg-orange-50 p-3 text-sm text-orange-900"
          data-testid="text-missing-content">
          <AlertTriangle className="h-5 w-5 shrink-0" />{warning}
        </div>
      )}

      {logistician && status === "draft" && (
        <Button className="w-full" disabled={sending} data-testid="button-send-sheet" onClick={onSend}>
          Отправить складу
        </Button>
      )}

      {short.length > 0 && (
        <section className="rounded-md border border-red-200 bg-red-50 p-3 text-red-900">
          <h2 className="font-semibold uppercase text-sm mb-1">Не хватило</h2>
          {short.map((line) => (
            <div key={line.key} className="flex justify-between gap-2 py-1" data-testid="row-shortage">
              <div>
                {line.name}
                {line.note && <div className="text-sm">{line.note}</div>}
                {line.shortage.map((store) => (
                  <div key={store.deliveryId} className="text-sm font-medium">
                    {store.siteName}: не довезли {store.quantity} {line.unit}
                  </div>
                ))}
                {logistician && needsStore(line) && <div className="text-sm font-semibold">{NO_STORE}</div>}
                {logistician && line.missed > 0 && line.stores.length > 1 && (
                  <Button variant="outline" size="sm" className="mt-1" onClick={() => setChoosing(line)}>
                    {line.shortage.length ? "Изменить магазины" : "Указать магазин"}
                  </Button>
                )}
              </div>
              <b className="whitespace-nowrap">{line.actual} из {line.quantity}</b>
            </div>
          ))}
        </section>
      )}

      {(["box", "item"] as const).map((kind) => {
        const group = sheet.lines.filter((line) => line.kind === kind);
        if (!group.length) return null;
        return (
          <section key={kind}>
            <h2 className="font-semibold mb-1">
              {kind === "box"
                ? `Коробочки и открывашки: ${group.reduce((sum, line) => sum + line.quantity, 0)}`
                : "Дополнительно"}
            </h2>
            <div className="divide-y rounded-lg border bg-card">
              {group.map((line) => (
                <div key={line.key} data-testid="row-loading-line"
                  className={cn("flex items-center gap-3 p-3",
                    line.change !== "none" && "bg-amber-100", isShort(line) && "bg-red-50")}>
                  {(canMark || issued) && line.quantity > 0 && (
                    <button aria-label={`Отметить ${line.name}`} disabled={!canMark || mark.isPending}
                      className={cn("h-8 w-8 shrink-0 rounded-md border-2 flex items-center justify-center",
                        line.checked && (isShort(line) ? "bg-red-600 border-red-600 text-white" : "bg-green-600 border-green-600 text-white"))}
                      onClick={() => mark.mutate({
                        id: id!,
                        data: { key: line.key, quantity: line.quantity, checked: !line.checked, actual: null, note: "" },
                      })}>
                      {line.checked && (isShort(line) ? <AlertTriangle className="h-4 w-4" /> : <Check className="h-5 w-5" />)}
                    </button>
                  )}
                  <div className="min-w-0 flex-1">
                    {line.contents.length > 0 ? (
                      <button className={cn("flex items-center gap-1 text-left", line.change === "removed" && "line-through")}
                        aria-expanded={openBox === line.key}
                        onClick={() => setOpenBox(openBox === line.key ? null : line.key)}>
                        {line.name}
                        <ChevronDown className={cn("h-4 w-4 shrink-0", openBox === line.key && "rotate-180")} />
                      </button>
                    ) : (
                      <div className={cn(line.change === "removed" && "line-through")}>{line.name}</div>
                    )}
                    {openBox === line.key && (
                      <table className="my-1 w-full text-sm" data-testid="table-box-contents">
                        <thead className="text-xs text-muted-foreground">
                          <tr>
                            <th className="text-left font-normal">Товар</th>
                            <th className="pl-2 text-right font-normal">На одну</th>
                            <th className="pl-2 text-right font-normal">На все</th>
                          </tr>
                        </thead>
                        <tbody>
                          {line.contents.map((item) => (
                            <tr key={item.name} className="border-t">
                              <td className="py-1">{item.name}</td>
                              <td className="pl-2 text-right whitespace-nowrap">{item.quantity} {item.unit}</td>
                              <td className="pl-2 text-right whitespace-nowrap font-medium">
                                {Math.round(item.quantity * line.quantity * 100) / 100} {item.unit}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {line.detail && <div className="text-xs text-muted-foreground">{line.detail}</div>}
                    {line.change !== "none" && (
                      <div className="text-xs text-amber-800">
                        {CHANGE_LABEL[line.change]}{line.previous !== null && `, было ${line.previous}`}
                      </div>
                    )}
                    {logistician && line.quantity !== line.computed && (
                      <div className="text-xs text-muted-foreground">поправлено, по графику {line.computed}</div>
                    )}
                    {surplusText(line) && <div className="text-xs font-medium">{surplusText(line)}</div>}
                    {logistician && line.unassigned > 0 && (
                      <div className="text-sm font-semibold text-orange-700" data-testid="text-unassigned">
                        {line.unassigned} {line.unit} без магазина
                      </div>
                    )}
                    {logistician && status !== "draft" && line.quantity > line.computed && (
                      <Button variant="outline" size="sm" className="my-1 mr-3" onClick={() => setSharing(line)}>
                        {line.unassigned > 0 ? "Указать, кому или в запас" : "Изменить излишек"}
                      </Button>
                    )}
                    {(canMark || (issued && logistician)) && line.quantity > 0 && (
                      <button className="text-xs underline text-muted-foreground" onClick={() => setEditing(line)}>
                        {issued ? "Исправить" : "Не хватает"}
                      </button>
                    )}
                    {logistician && !issued && line.change !== "removed" && (
                      <button className="text-xs underline text-muted-foreground ml-3"
                        onClick={() => {
                          const value = window.prompt(`Количество «${line.name}» (по графику ${line.computed})`, String(line.quantity));
                          if (value === null) return;
                          const quantity = value.trim() === "" ? null : Number(value.replace(",", "."));
                          if (quantity !== null && !(quantity >= 0)) return;
                          plan.mutate({ data: { date, driverKey, quantityKey: line.key, quantity } });
                        }}>
                        Изменить количество
                      </button>
                    )}
                  </div>
                  <div className="text-lg font-bold whitespace-nowrap">
                    {isShort(line) ? `${line.actual} из ${line.quantity}` : line.quantity}
                  </div>
                </div>
              ))}
            </div>
          </section>
        );
      })}

      <section>
        <h2 className="font-semibold mb-1">Куда везём</h2>
        <div className="divide-y rounded-lg border bg-card">
          {sheet.stops.map((stop) => {
            const index = stops.indexOf(stop);
            return (
              <div key={stop.deliveryId} data-testid="row-loading-stop"
                className={cn("flex gap-3 p-3", stop.change !== "none" && "bg-amber-100", stop.removed && "opacity-60")}>
                <div className="w-6 text-muted-foreground">{stop.removed ? "—" : index + 1}</div>
                <div className="min-w-0 flex-1 text-sm">
                  <div className={cn(stop.removed && "line-through")}>
                    <b>{stop.siteName}</b> <span className="text-muted-foreground">{stop.clientName} · {stop.branch}</span>
                  </div>
                  <div>{[stop.type, ...stop.boxes].filter(Boolean).join(" · ")}</div>
                  {stop.problem && <div className="font-medium text-orange-700">{stop.problem}</div>}
                  {stop.extras.length > 0 && (
                    <div className="text-muted-foreground">
                      {stop.extras.map((extra) => `${extra.name} — ${extra.quantity} ${extra.unit}`).join("; ")}
                    </div>
                  )}
                  {!stop.removed && givenToStop(sheet.lines, stop.deliveryId) && (
                    <div className="font-medium">Сверх графика: {givenToStop(sheet.lines, stop.deliveryId)}</div>
                  )}
                  {stop.change !== "none" && <div className="text-xs text-amber-800">{CHANGE_LABEL[stop.change]}</div>}
                </div>
                {logistician && !issued && !stop.removed && (
                  <div className="flex items-start gap-1">
                    <Button variant="ghost" size="icon" aria-label="Выше" disabled={index === 0 || plan.isPending}
                      onClick={() => move(index, -1)}><ArrowUp className="h-4 w-4" /></Button>
                    <Button variant="ghost" size="icon" aria-label="Ниже" disabled={index === stops.length - 1 || plan.isPending}
                      onClick={() => move(index, 1)}><ArrowDown className="h-4 w-4" /></Button>
                    <Button variant="ghost" size="icon" aria-label="Убрать магазин" disabled={plan.isPending}
                      onClick={() => editPlan({ removedStopIds: [...removedByLogist(), stop.deliveryId] })}>
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                )}
                {logistician && !issued && stop.removed && (
                  <Button variant="outline" size="sm" disabled={plan.isPending}
                    onClick={() => editPlan({ removedStopIds: removedByLogist().filter((item) => item !== stop.deliveryId) })}>
                    Вернуть
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {(status !== "draft" || (logistician && sheet.photos.length > 0)) && id && (
        <>
          <section>
            <h2 className="font-semibold mb-2">Фото загрузки</h2>
            <div className="flex flex-wrap gap-2">
              {sheet.photos.map((photo, index) => (
                <div key={photo.id} className="relative">
                  <a href={`/api/loading-sheets/${id}/photos/${photo.id}`} target="_blank" rel="noreferrer">
                    <img src={`/api/loading-sheets/${id}/photos/${photo.id}`} alt={`Фото ${index + 1}`}
                      className="h-24 w-24 rounded-md border object-cover" />
                  </a>
                  {photo.previous && <div className="text-xs text-muted-foreground">до отзыва</div>}
                  {!issued && !photo.previous && (
                    <button aria-label="Удалить фото" className="absolute right-1 top-1 rounded bg-black/60 p-1 text-white"
                      onClick={() => deletePhoto.mutate({ id, photoId: photo.id })}>
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
              {(sent || issued && logistician) && (
                <label className="h-24 w-24 cursor-pointer rounded-md border-2 border-dashed flex flex-col items-center justify-center text-xs text-center">
                  <Camera className="h-5 w-5 mb-1" />
                  {uploading ? "Загрузка..." : "Добавить фото"}
                  <input type="file" accept="image/*" multiple className="sr-only" disabled={uploading}
                    data-testid="input-loading-photo"
                    onChange={(event) => { void upload(event.target.files); event.target.value = ""; }} />
                </label>
              )}
            </div>
          </section>
          <section>
            <h2 className="font-semibold mb-2">Комментарий</h2>
            {sent || logistician ? (
              <Textarea value={commentDraft ?? sheet.comment} maxLength={1000}
                onChange={(event) => setCommentDraft(event.target.value)}
                onBlur={() => {
                  if (commentDraft !== null && commentDraft !== sheet.comment) {
                    comment.mutate({ id, data: { comment: commentDraft } }, { onSuccess: () => setCommentDraft(null) });
                  }
                }} />
            ) : <p className="text-sm">{sheet.comment || "—"}</p>}
          </section>
        </>
      )}

      {sent && id && (
        <div className="space-y-2">
          <Button className="w-full h-12 text-base" data-testid="button-issue-sheet"
            disabled={issue.isPending || !sheet.photos.some((photo) => !photo.previous) || done < lines.length}
            onClick={() => issue.mutate({ id })}>
            Выдано водителю
          </Button>
          <p className="text-sm text-muted-foreground">
            {!sheet.photos.some((photo) => !photo.previous) ? "Приложите хотя бы одно фото загрузки. " : ""}
            {done < lines.length ? `Отметьте все строки, осталось ${lines.length - done}. ` : ""}
            Время и имя запишутся сами. После выдачи изменить лист может только логист.
          </p>
        </div>
      )}

      {logistician && sent && id && (
        <Button variant="outline" className="w-full" data-testid="button-recall-sheet" onClick={() => setRecalling(true)}>
          Отозвать лист
        </Button>
      )}

      {sheet.history.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-semibold">История</summary>
          {sheet.history.map((event, index) => (
            <div key={index} className="py-1 text-muted-foreground">
              {moscowTime(event.createdAt)} · {event.userName} · {event.action}
            </div>
          ))}
        </details>
      )}

      {recalling && id && (
        <RecallDialog close={() => setRecalling(false)}
          save={(reason) => {
            recall.mutate({ id, data: { reason } });
            setRecalling(false);
          }} />
      )}
      {sharing && id && (
        <SurplusDialog line={sharing} stops={stops} close={() => setSharing(null)}
          save={(stores, spare) => {
            setSurplus.mutate({ id, data: { key: sharing.key, stores, spare } });
            setSharing(null);
          }} />
      )}
      {choosing && id && (
        <StoreDialog line={choosing} close={() => setChoosing(null)}
          save={(stores) => {
            setStores.mutate({ id, data: { key: choosing.key, stores } });
            setChoosing(null);
          }} />
      )}
      {editing && id && (
        <FactDialog line={editing} issued={issued} close={() => setEditing(null)}
          save={(actual, note) => {
            if (issued) issuedLine.mutate({ id, data: { key: editing.key, actual, note } });
            else mark.mutate({ id, data: { key: editing.key, quantity: editing.quantity, checked: true, actual, note } });
            setEditing(null);
          }} />
      )}
    </div>
  );
}

function StoreDialog({ line, close, save }: {
  line: LoadingSheetLine; close: () => void; save: (stores: { deliveryId: string; quantity: number }[]) => void;
}) {
  const shortage = line.missed;
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(line.shortage.map((store) => [store.deliveryId, String(store.quantity)])));
  const chosen = line.stores
    .map((store) => ({
      deliveryId: store.deliveryId,
      quantity: Number((values[store.deliveryId] ?? "").replace(",", ".")),
      expected: store.quantity,
    }))
    .filter((store) => store.quantity !== 0);
  const total = Math.round(chosen.reduce((sum, store) => sum + store.quantity, 0) * 100) / 100;
  const valid = total === shortage &&
    chosen.every((store) => store.quantity > 0 && store.quantity <= store.expected);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Кому не хватило: {line.name}</DialogTitle>
          <DialogDescription>Не хватает {shortage} {line.unit}. Распределено {Number.isFinite(total) ? total : "—"}.</DialogDescription>
        </DialogHeader>
        {line.stores.map((store) => (
          <label key={store.deliveryId} className="flex items-center justify-between gap-3 text-sm">
            <span>{store.siteName} <span className="text-muted-foreground">ждал {store.quantity} {line.unit}</span></span>
            <Input className="w-24" inputMode="decimal" placeholder="0" aria-label={`Не довезли: ${store.siteName}`}
              value={values[store.deliveryId] ?? ""}
              onChange={(event) => setValues({ ...values, [store.deliveryId]: event.target.value })} />
          </label>
        ))}
        <DialogFooter>
          <Button disabled={!valid} data-testid="button-save-stores"
            onClick={() => save(chosen.map(({ deliveryId, quantity }) => ({ deliveryId, quantity })))}>
            Сохранить
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RecallDialog({ close, save }: { close: () => void; save: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Отозвать лист?</DialogTitle>
          <DialogDescription>
            Лист вернётся в черновик и пропадёт у склада. Отметки и фото останутся в истории.
          </DialogDescription>
        </DialogHeader>
        <label className="text-sm space-y-1">
          <span>Причина</span>
          <Textarea value={reason} maxLength={500} data-testid="input-recall-reason"
            onChange={(event) => setReason(event.target.value)} />
        </label>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={close}>Отмена</Button>
          <Button disabled={!reason.trim()} data-testid="button-confirm-recall" onClick={() => save(reason.trim())}>
            Отозвать
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SurplusDialog({ line, stops, close, save }: {
  line: LoadingSheetLine; stops: LoadingSheet["stops"]; close: () => void;
  save: (stores: { deliveryId: string; quantity: number }[], spare: number) => void;
}) {
  const surplus = Math.round((line.quantity - line.computed) * 100) / 100;
  const [values, setValues] = useState<Record<string, string>>(() => ({
    ...Object.fromEntries(line.given.map((store) => [store.deliveryId, String(store.quantity)])),
    spare: line.spare ? String(line.spare) : "",
  }));
  const number = (key: string) => Number((values[key] ?? "").replace(",", "."));
  const chosen = stops.map((stop) => ({ deliveryId: stop.deliveryId, quantity: number(stop.deliveryId) }))
    .filter((store) => store.quantity !== 0);
  const spare = number("spare");
  const total = Math.round((chosen.reduce((sum, store) => sum + store.quantity, 0) + spare) * 100) / 100;
  const valid = total === surplus && spare >= 0 && chosen.every((store) => store.quantity > 0);
  const field = (key: string, label: string) => (
    <label key={key} className="flex items-center justify-between gap-3 text-sm">
      <span>{label}</span>
      <Input className="w-24" inputMode="decimal" placeholder="0" aria-label={label}
        value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
    </label>
  );
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Кому сверх графика: {line.name}</DialogTitle>
          <DialogDescription>
            Лишних {surplus} {line.unit}. Распределено {Number.isFinite(total) ? total : "—"}.
          </DialogDescription>
        </DialogHeader>
        {field("spare", "Это запас")}
        {stops.map((stop) => field(stop.deliveryId, stop.siteName))}
        <DialogFooter>
          <Button disabled={!valid} data-testid="button-save-surplus" onClick={() => save(chosen, spare)}>
            Сохранить
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FactDialog({ line, issued, close, save }: {
  line: LoadingSheetLine; issued: boolean; close: () => void; save: (actual: number, note: string) => void;
}) {
  const [actual, setActual] = useState(String(line.actual ?? (issued ? line.quantity : "")));
  const [note, setNote] = useState(line.note);
  const value = Number(actual.replace(",", "."));
  const valid = actual.trim() !== "" && value >= 0 && value <= line.quantity;
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{line.name}: нужно {line.quantity}</DialogTitle></DialogHeader>
        <label className="text-sm space-y-1">
          <span>Сколько есть на самом деле</span>
          <Input inputMode="decimal" value={actual} onChange={(event) => setActual(event.target.value)}
            data-testid="input-loading-actual" />
        </label>
        <label className="text-sm space-y-1">
          <span>Пояснение</span>
          <Input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
        </label>
        <DialogFooter>
          <Button disabled={!valid} onClick={() => save(value, note)}>Сохранить</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
