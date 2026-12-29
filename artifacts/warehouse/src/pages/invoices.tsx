import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import {
  AlertTriangle, ArrowDownToLine, ArrowLeft, BadgeCheck, Building2,
  ChevronDown, CircleHelp, FileSpreadsheet, FileText, Filter, Landmark,
  LoaderCircle, Plus, Save, Send, Settings2, SlidersHorizontal, X,
} from "lucide-react";
import {
  getGetInvoiceQueryKey, getGetInvoiceSettingsQueryKey, getListInvoiceLegacyOrdersQueryKey,
  getListInvoicePayerAssignmentsQueryKey, getListInvoicePayersQueryKey, getListInvoicesQueryKey,
  getPreviewInvoicesQueryKey, useCancelInvoice, useCreateInvoice, useGetInvoice,
  useGetInvoiceSettings, useListInvoiceLegacyOrders, useListInvoicePayerAssignments,
  useListInvoicePayers, useListInvoices, usePreviewInvoices, useSubmitInvoice,
  useUpdateInvoice, useUpdateInvoicePayer, useUpdateInvoicePayerAssignments,
  useUpdateInvoiceSettings,
} from "@workspace/api-client-react";
import {
  downloadInvoiceRequest,
  downloadInvoiceRequests,
} from "@/lib/invoice-excel";
import { DeliveryCompositionDialog } from "@/components/delivery-composition-dialog";
import type {
  InvoicePayer, InvoiceRequest, InvoiceRequestLine, PreviewInvoicesParams,
} from "@workspace/api-client-react";
import { usePermissions } from "@/hooks/use-permissions";

const PAGE_SIZE = 100;
const isSetType = (type: string) => ["коробочка", "открывашка"].includes(type.trim().toLocaleLowerCase("ru"));
const isAdditionalType = (type: string) => /^доп(?:олнительный)?[.\s-]*заказ/i.test(type.trim());
const holderText = (invoice: string | null) => invoice ? `в заявке №${invoice}` : "свободно";
const invoiceNumber = (id: string) => id.slice(0, 8).toUpperCase();
function groupByReason<T extends { blockerReason?: string | null }>(rows: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const reason = row.blockerReason || "причина не указана";
    groups.set(reason, [...(groups.get(reason) ?? []), row]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}
const rub = (value: number) => new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 }).format(value || 0);
const dateRu = (value?: string | null) => value ? new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(`${value.slice(0, 10)}T12:00:00`)) : "—";
const statusText: Record<string, string> = { draft: "Черновик", sent: "В бухгалтерии", cancelled: "Отменена" };
const statusClass: Record<string, string> = {
  draft: "bg-amber-100 text-amber-900 border-amber-200",
  sent: "bg-emerald-100 text-emerald-900 border-emerald-200",
  cancelled: "bg-stone-200 text-stone-700 border-stone-300",
};
const button = "inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2.5 text-sm font-semibold transition-colors disabled:pointer-events-none disabled:opacity-45";
const field = "h-10 w-full rounded-lg border border-border bg-card px-3 text-sm text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/15";
const label = "mb-1.5 block text-[11px] font-semibold uppercase tracking-[.08em] text-muted-foreground";

function SkeletonRows() {
  return <div className="space-y-2 p-4" data-testid="invoice-loading"><div className="h-10 animate-pulse rounded-md bg-muted" /><div className="h-10 animate-pulse rounded-md bg-muted" /><div className="h-10 animate-pulse rounded-md bg-muted" /></div>;
}
function ErrorPanel({ retry }: { retry: () => void }) {
  return <div className="flex items-center justify-between rounded-xl border border-destructive/25 bg-destructive/5 p-4 text-sm" data-testid="invoice-error"><span>Не удалось загрузить данные. Проверьте соединение.</span><button className={`${button} bg-card`} onClick={retry} data-testid="button-retry-invoices">Повторить</button></div>;
}

function orderPriceHint(item: { unitPrice: number; orderPrices: number[] }) {
  const differentPrices = [...new Set(item.orderPrices)].filter(
    (price) => Math.round(price * 100) !== Math.round(item.unitPrice * 100),
  );
  if (!differentPrices.length) return undefined;
  return `В заказе было ${differentPrices.map(rub).join(", ")}; в счёте — цена карточки товара`;
}

function ProductPriceLabel({
  item,
}: {
  item: {
    productId: string;
    name: string;
    unitPrice: number;
    orderPrices: number[];
  };
}) {
  const hint = orderPriceHint(item);
  return (
    <span key={item.productId} title={hint} className="mr-1">
      {item.name}
      {hint && <span className="ml-1 text-amber-800">({hint})</span>}
    </span>
  );
}

export function InvoicesPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"registry" | "payers">("registry");
  const [dateFrom, setDateFrom] = useState("2026-12-01");
  const [dateTo, setDateTo] = useState("2026-12-31");
  const [payerId, setPayerId] = useState("");
  const [branch, setBranch] = useState("");
  const [deliveryTypes, setDeliveryTypes] = useState<string[]>([]);
  const [actMode, setActMode] = useState<"all" | "with_act" | "approved">("all");
  const [picked, setPicked] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [compositionId, setCompositionId] = useState<string | null>(null);
  useEffect(() => setPage(0), [dateFrom, dateTo, payerId, branch, deliveryTypes, actMode]);
  const [showExcluded, setShowExcluded] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [dialogPayerId, setDialogPayerId] = useState("");
  const [dialogTypes, setDialogTypes] = useState<string[]>([]);
  // null — галочка «с доставкой» стоит по правилу плательщика.
  const [deliveryChoice, setDeliveryChoice] = useState<boolean | null>(null);
  const [comment, setComment] = useState("");
  const [periodLabel, setPeriodLabel] = useState("Декабрь 2026");
  const [invoiceDate, setInvoiceDate] = useState("2026-12-31");
  const [assignmentSearch, setAssignmentSearch] = useState("");
  const [draftSettings, setDraftSettings] = useState({ accountingSince: "2026-12-01", deliveryPricePerPoint: "1000" });
  const [notice, setNotice] = useState("");
  const [, setLocation] = useLocation();
  const { user } = usePermissions();

  const params = useMemo<PreviewInvoicesParams>(() => ({
    dateFrom, dateTo, ...(payerId ? { payerId } : {}), ...(branch ? { branch } : {}),
    ...(deliveryTypes.length ? { deliveryTypes } : {}), actMode,
  }), [dateFrom, dateTo, payerId, branch, deliveryTypes, actMode]);
  const preview = usePreviewInvoices(params, { query: { queryKey: getPreviewInvoicesQueryKey(params) } });
  const payers = useListInvoicePayers();
  const settings = useGetInvoiceSettings();
  const legacy = useListInvoiceLegacyOrders();
  const requests = useListInvoices({});
  const assignments = useListInvoicePayerAssignments();
  const createInvoice = useCreateInvoice();
  const updatePayer = useUpdateInvoicePayer();
  const updateAssignments = useUpdateInvoicePayerAssignments();
  const updateSettings = useUpdateInvoiceSettings();
  useEffect(() => {
    if (settings.data) setDraftSettings({
      accountingSince: settings.data.accountingSince,
      deliveryPricePerPoint: String(settings.data.deliveryPricePerPoint),
    });
  }, [settings.data]);

  const rows = preview.data?.deliveries || [];
  const price = preview.data?.settings.deliveryPricePerPoint ?? 1000;
  const excluded = rows.filter((row) => !row.eligible || (!!row.goodsInvoice && !!row.serviceInvoice));
  const available = rows.filter((row) => row.eligible && (!row.goodsInvoice || !row.serviceInvoice));
  const goodsFree = available.filter((row) => !row.goodsInvoice && !row.goodsBlockerReason);
  // Услугу доставки такие строки ещё дают, а товар — нет.
  const goodsBlocked = rows.filter((row) => row.eligible && !!row.goodsBlockerReason && !row.goodsInvoice);
  // Листаются только строки таблицы: выбор и суммы считаются по всему списку.
  const pageCount = Math.max(1, Math.ceil(available.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const pageRows = available.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const selectedRows = goodsFree.filter((row) => picked.includes(row.id));
  const selectedPayer = selectedRows[0]?.payerId || "";
  const mixedPayer = selectedRows.some((row) => row.payerId !== selectedPayer);
  const reserved = excluded.filter((row) => row.eligible);
  const dataErrors = excluded.filter((row) => !row.eligible);
  const firstDeliveryByPoint = new Map<string, string>();
  available.forEach((delivery) => {
    if (!delivery.serviceInvoice && !firstDeliveryByPoint.has(delivery.pointKey)) {
      firstDeliveryByPoint.set(delivery.pointKey, delivery.id);
    }
  });

  const payerParams: PreviewInvoicesParams = { dateFrom, dateTo, actMode, ...(branch ? { branch } : {}), ...(dialogPayerId ? { payerId: dialogPayerId } : {}) };
  const payerPreview = usePreviewInvoices(payerParams, { query: { queryKey: getPreviewInvoicesQueryKey(payerParams), enabled: showCreate && !!dialogPayerId } });
  const payerRows = payerPreview.data?.deliveries || [];
  const payerMissed = payerRows.filter((row) => !row.eligible);
  const dialogPayer = payers.data?.find((payer) => payer.id === dialogPayerId);
  const payerGoodsBlocked = payerRows.filter((row) => row.eligible && !!row.goodsBlockerReason && !row.goodsInvoice)
    .map((row) => ({ ...row, blockerReason: `товар: ${row.goodsBlockerReason}` }));
  const payerMissedAll = [...payerMissed, ...payerGoodsBlocked];
  const payerTypes = [...new Set(payerRows.filter((row) => row.eligible && !row.goodsInvoice).map((row) => row.deliveryType))].sort((a, b) => a.localeCompare(b, "ru"));
  // Тип выбирается, только если хотя бы у одной его доставки есть товар (для коробочки — назначен набор).
  const blockedTypeReason = (type: string) => {
    const rows = payerRows.filter((row) => row.eligible && !row.goodsInvoice && row.deliveryType === type);
    return rows.every((row) => row.goodsBlockerReason) ? rows[0]?.goodsBlockerReason ?? null : null;
  };
  const chosenTypes = dialogTypes.filter((type) => payerTypes.includes(type) && !blockedTypeReason(type));
  const withDelivery = deliveryChoice ?? (!chosenTypes.length
    || (!dialogPayer?.deliveryBilledSeparately && chosenTypes.some((type) => !isAdditionalType(type))));
  const pickedIds = dialogPayerId === selectedPayer ? selectedRows.map((row) => row.id) : [];
  const goodsRows = payerRows.filter((row) => row.eligible && !row.goodsBlockerReason && !row.goodsInvoice
    && chosenTypes.includes(row.deliveryType) && (!pickedIds.length || pickedIds.includes(row.id)));
  const servicePoints = new Set(!withDelivery ? [] : (chosenTypes.length ? goodsRows : payerRows.filter((row) => row.eligible))
    .filter((row) => !row.serviceInvoice).map((row) => row.pointKey));
  const goodsSum = goodsRows.reduce((sum, row) => sum + row.goodsAmount, 0);
  const dialogTotal = goodsSum + servicePoints.size * price;
  const openCreate = () => {
    setDialogPayerId(selectedPayer || payerId);
    setDialogTypes([...new Set(selectedRows.map((row) => row.deliveryType))]);
    setDeliveryChoice(null);
    createInvoice.reset();
    setShowCreate(true);
  };
  const refreshInvoices = () => {
    void queryClient.invalidateQueries({ queryKey: getPreviewInvoicesQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
  };
  const refreshAssignments = () => {
    void queryClient.invalidateQueries({ queryKey: getListInvoicePayerAssignmentsQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getPreviewInvoicesQueryKey() });
  };
  const doCreate = () => {
    if (!dialogPayerId) return;
    createInvoice.mutate({ data: {
      payerId: dialogPayerId, deliveryTypes: chosenTypes, withDelivery,
      ...(chosenTypes.length && pickedIds.length ? { deliveryIds: goodsRows.map((row) => row.id) } : {}),
      periodLabel, periodStart: dateFrom, periodEnd: dateTo, invoiceDate, branch: branch || null, comment, actMode,
    } }, { onSuccess: (request) => {
      refreshInvoices(); setPicked([]); setShowCreate(false); setNotice("Черновик создан"); setLocation(`/invoices/${request.id}`);
    } });
  };

  return <div className="invoice-shell mx-auto max-w-[1500px] space-y-5">
    <header className="invoice-enter flex flex-col justify-between gap-4 border-b border-border pb-5 sm:flex-row sm:items-end">
      <div>
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-[.16em] text-primary"><span className="h-2 w-2 rounded-full bg-primary" /> Финансовый контур / этап Б</div>
        <h1 className="text-3xl font-bold tracking-tight sm:text-[38px]" data-testid="heading-invoices">Счета</h1>
        <p className="mt-1 text-sm text-muted-foreground">Доставлено → проверено → к выставлению</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={() => setTab("registry")} className={`${button} ${tab === "registry" ? "bg-secondary text-secondary-foreground" : "border border-border bg-card"}`} data-testid="tab-invoice-registry"><FileText size={16} /> К выставлению</button>
        <button onClick={() => setTab("payers")} className={`${button} ${tab === "payers" ? "bg-secondary text-secondary-foreground" : "border border-border bg-card"}`} data-testid="tab-invoice-payers"><Landmark size={16} /> Плательщики и назначения</button>
      </div>
    </header>
    {notice && <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900" role="status" data-testid="status-invoice-notice"><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Закрыть" data-testid="button-dismiss-notice"><X size={16} /></button></div>}

    {tab === "registry" ? <>
      <section className="grid gap-3 sm:grid-cols-3" aria-label="Сводка по выставлению">
        <div className="rounded-xl border border-border bg-card p-4"><div className="text-xs text-muted-foreground">Найдено доставок</div><div className="mt-1 font-mono text-2xl font-semibold" data-testid="metric-deliveries">{rows.length}</div><div className="mt-1 text-xs text-muted-foreground">Факт с 01.12.2026 · не архивные</div></div>
        <div className="rounded-xl border border-border bg-card p-4"><div className="text-xs text-muted-foreground">Точек со свободной услугой</div><div className="mt-1 font-mono text-2xl font-semibold" data-testid="metric-points">{preview.data?.freeServicePoints ?? "—"}</div><div className="mt-1 text-xs text-muted-foreground">Точка — объект + дата факта</div></div>
        <div className="rounded-xl border border-border bg-card p-4"><div className="text-xs text-muted-foreground">Сумма выделения</div><div className="mt-1 font-mono text-2xl font-semibold" data-testid="metric-additional-total">{rub(preview.data?.additionalOrderAmount || 0)}</div><div className="mt-1 text-xs text-muted-foreground">Допзаказы по цене на дату факта</div></div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="mb-3 flex items-center gap-2 text-sm font-semibold"><SlidersHorizontal size={16} className="text-primary" /> Фильтры реестра</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <label><span className={label}>Факт с</span><input className={field} type="date" min="2026-12-01" value={dateFrom} onChange={(e) => setDateFrom(e.target.value < "2026-12-01" ? "2026-12-01" : e.target.value)} data-testid="input-invoice-date-from" /></label>
          <label><span className={label}>Факт по</span><input className={field} type="date" min="2026-12-01" value={dateTo} onChange={(e) => setDateTo(e.target.value)} data-testid="input-invoice-date-to" /></label>
          <label><span className={label}>Плательщик</span><select className={field} value={payerId} onChange={(e) => { setPayerId(e.target.value); setPicked([]); }} data-testid="select-invoice-payer"><option value="">Все плательщики</option>{(payers.data || []).map((payer) => <option key={payer.id} value={payer.id}>{payer.legalName}</option>)}</select></label>
          <label><span className={label}>Куст</span><select className={field} value={branch} onChange={(e) => setBranch(e.target.value)} data-testid="select-invoice-branch"><option value="">Все кусты</option>{(preview.data?.branches || []).map((item) => <option key={item}>{item}</option>)}</select></label>
          <fieldset className="min-w-0"><legend className={label}>Типы доставки</legend><div className="max-h-24 overflow-y-auto rounded-lg border border-border bg-card p-2" data-testid="filter-invoice-types"><label className="flex items-center gap-2 py-1 text-xs"><input type="checkbox" checked={!deliveryTypes.length} onChange={() => setDeliveryTypes([])} data-testid="checkbox-all-invoice-types" /> Все типы</label>{(preview.data?.deliveryTypes || []).map((item) => <label key={item} className="flex items-center gap-2 py-1 text-xs"><input type="checkbox" checked={deliveryTypes.includes(item)} onChange={(e) => setDeliveryTypes(e.target.checked ? [...deliveryTypes, item] : deliveryTypes.filter((type) => type !== item))} data-testid={`checkbox-invoice-type-${item.replace(/[^a-zA-Zа-яА-Я0-9]/g, "-")}`} />{item}</label>)}</div></fieldset>
          <label><span className={label}>Режим акта</span><select className={field} value={actMode} onChange={(e) => setActMode(e.target.value as typeof actMode)} data-testid="select-invoice-act-mode"><option value="all">Любой статус акта</option><option value="with_act">Только с актом</option><option value="approved">Акт согласован</option></select></label>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5"><CircleHelp size={14} /> В счёт попадает только факт доставки от 1 декабря 2026 года и позже.</span>
          <button className="inline-flex items-center gap-1 font-semibold text-foreground hover:text-primary" onClick={() => setShowExcluded((value) => !value)} data-testid="button-toggle-excluded"><Filter size={14} /> Не попадает в счёт: ошибки {dataErrors.length + goodsBlocked.length} · в заявках {reserved.length} <ChevronDown size={14} /></button>
        </div>
      </section>

      {preview.isLoading || requests.isLoading ? <SkeletonRows /> : preview.isError || requests.isError ? <ErrorPanel retry={() => { void preview.refetch(); void requests.refetch(); }} /> : <>
        {showExcluded && <section className="overflow-hidden rounded-xl border border-amber-300 bg-amber-50/70" data-testid="panel-excluded-deliveries">
          <div className="flex items-center gap-2 border-b border-amber-200 px-4 py-3 text-sm font-semibold text-amber-950"><AlertTriangle size={16} /> Не попадает в счёт</div>
          {dataErrors.length ? groupByReason(dataErrors).map(([reason, list]) => <details key={reason} className="border-b border-amber-200" data-testid="group-excluded-reason">
            <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-amber-950">{reason} — {list.length}</summary>
            <div className="max-h-80 divide-y divide-amber-200 overflow-auto">{list.map((delivery) => <div key={delivery.id} className="px-4 py-2 text-sm"><b>{delivery.siteName}</b><span className="ml-2 text-muted-foreground">{delivery.clientName} · {dateRu(delivery.actualDate)}</span></div>)}</div>
          </details>) : <p className="px-4 py-4 text-sm text-muted-foreground">Ошибок в данных нет.</p>}
          {groupByReason(goodsBlocked.map((row) => ({ ...row, blockerReason: row.goodsBlockerReason }))).map(([reason, list]) => <details key={`goods-${reason}`} className="border-b border-amber-200" data-testid="group-excluded-goods">
            <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-amber-950">товар: {reason} — {list.length}</summary>
            <div className="max-h-80 divide-y divide-amber-200 overflow-auto">{list.map((delivery) => <div key={delivery.id} className="flex items-center justify-between gap-2 px-4 py-2 text-sm"><span><b>{delivery.siteName}</b><span className="ml-2 text-muted-foreground">{delivery.clientName} · {dateRu(delivery.actualDate)}</span></span>{isSetType(delivery.deliveryType) && <button className="text-xs font-semibold text-primary" onClick={() => setCompositionId(delivery.id)}>Состав</button>}</div>)}</div>
          </details>)}
          {reserved.length > 0 && <details className="bg-card/60" data-testid="group-excluded-reserved">
            <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-muted-foreground">Уже в заявках (не ошибка) — {reserved.length}</summary>
            <div className="max-h-80 divide-y divide-border overflow-auto">{reserved.map((delivery) => <div key={delivery.id} className="px-4 py-2 text-sm"><b>{delivery.siteName}</b><span className="ml-2 text-muted-foreground">{delivery.clientName} · {dateRu(delivery.actualDate)} · товар {holderText(delivery.goodsInvoice)} · услуга {holderText(delivery.serviceInvoice)}</span></div>)}</div>
          </details>}
        </section>}
        <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
          <div className="flex flex-col justify-between gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center">
            <div><h2 className="font-semibold">Доставки к выставлению</h2><p className="mt-0.5 text-xs text-muted-foreground">Отметьте строки, если товар нужен не весь</p></div>
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={() => setPicked(goodsFree.filter((row) => !payerId || row.payerId === payerId).map((row) => row.id))} className="text-xs font-semibold text-primary" data-testid="button-select-eligible">Выбрать доступные</button>
              <button onClick={() => setPicked([])} className="text-xs text-muted-foreground" data-testid="button-clear-selection">Снять выбор</button>
              <button onClick={() => requests.data?.length && downloadInvoiceRequests(requests.data.filter((request) => request.status !== "cancelled"))} disabled={!requests.data?.some((request) => request.status !== "cancelled")} className={`${button} border border-border bg-card`} data-testid="button-export-invoices"><FileSpreadsheet size={15} /> Книга заявок</button>
            </div>
          </div>
          {preview.isFetching && !preview.isLoading && <div className="h-0.5 animate-pulse bg-primary" />}
          {available.length === 0 ? <div className="px-6 py-12 text-center" data-testid="empty-invoice-deliveries"><div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground"><BadgeCheck /></div><h3 className="font-semibold">Нет доставок для выставления</h3><p className="mt-1 text-sm text-muted-foreground">Попробуйте изменить период или фильтры.</p></div> :
            <div className="overflow-x-auto"><table className="invoice-table w-full min-w-[950px] text-left text-sm" data-testid="table-invoice-deliveries">
              <thead className="bg-muted/55 text-muted-foreground"><tr><th className="w-10 px-4 py-3"><input aria-label="Выбрать все на всех страницах" title="Выбрать все на всех страницах" type="checkbox" checked={goodsFree.length > 0 && goodsFree.every((row) => picked.includes(row.id))} onChange={(e) => setPicked(e.target.checked ? goodsFree.map((row) => row.id) : [])} data-testid="checkbox-select-all-deliveries" /></th><th className="px-3 py-3">Доставка / объект</th><th className="px-3 py-3">Плательщик</th><th className="px-3 py-3">Факт</th><th className="px-3 py-3">Куст / водитель</th><th className="px-3 py-3">Тип / акт</th><th className="px-3 py-3">Товар / услуга</th><th className="px-4 py-3 text-right">Свободно на сумму</th></tr></thead>
              <tbody>{pageRows.map((delivery) => <tr key={delivery.id} data-testid={`row-invoice-delivery-${delivery.id}`}>
                <td className="px-4 py-3"><input type="checkbox" aria-label={`Выбрать доставку ${delivery.siteName}`} disabled={!!delivery.goodsInvoice || !!delivery.goodsBlockerReason} checked={!delivery.goodsInvoice && !delivery.goodsBlockerReason && picked.includes(delivery.id)} onChange={(e) => setPicked((old) => e.target.checked ? [...old, delivery.id] : old.filter((id) => id !== delivery.id))} data-testid={`checkbox-delivery-${delivery.id}`} /></td>
                <td className="px-3 py-3"><div className="font-semibold">{delivery.siteName}{delivery.additionalOrder && <span className="ml-2 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-orange-900">Допзаказ</span>}</div><div className="text-xs text-muted-foreground">{delivery.address} · {delivery.clientName}</div>{delivery.items?.length > 0 && <div className="mt-1 text-[11px] text-muted-foreground">{delivery.items.slice(0, 2).map((item) => <ProductPriceLabel key={`${item.source}-${item.productId}`} item={item} />).reduce((acc, item) => <>{acc}, {item}</>, <></>)}{delivery.items.length > 2 ? ` +${delivery.items.length - 2}` : ""}</div>}</td>
                <td className="px-3 py-3">{delivery.payerName || <span className="text-destructive">Не назначен</span>}</td>
                <td className="whitespace-nowrap px-3 py-3 font-mono text-xs">{dateRu(delivery.actualDate)}</td>
                <td className="px-3 py-3"><div>{delivery.branch}</div><div className="text-xs text-muted-foreground">{delivery.driver || "—"}</div></td>
                <td className="px-3 py-3"><div>{delivery.deliveryType}</div><div className="text-xs text-muted-foreground">Акт: {delivery.actStatus === "approved" ? "согласован" : delivery.actStatus === "pending" ? "на проверке" : "нет"}</div></td>
                 <td className="whitespace-nowrap px-3 py-3 text-xs" data-testid={`status-delivery-${delivery.id}`}><div>Товар: {delivery.goodsBlockerReason && !delivery.goodsInvoice ? <span className="text-destructive">{delivery.goodsBlockerReason}</span> : holderText(delivery.goodsInvoice)}</div><div>Услуга: {holderText(delivery.serviceInvoice)}</div>{isSetType(delivery.deliveryType) && !delivery.goodsInvoice && <button className="mt-1 font-semibold text-primary" onClick={() => setCompositionId(delivery.id)} data-testid={`button-composition-${delivery.id}`}>Состав{delivery.compositionChanged ? " (изменён)" : ""}</button>}{!!delivery.overlap?.length && <div className="mt-1 whitespace-normal text-amber-800" data-testid={`note-overlap-${delivery.id}`}>есть и в наборе, и в заказе: {delivery.overlap.join(", ")}</div>}</td>
                <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-medium">{rub((delivery.goodsInvoice ? 0 : delivery.goodsAmount) + (firstDeliveryByPoint.get(delivery.pointKey) === delivery.id ? price : 0))}</td>
              </tr>)}</tbody>
            </table></div>}
          {available.length > PAGE_SIZE && <nav className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2 text-sm" aria-label="Страницы списка доставок">
            <span className="text-muted-foreground" data-testid="text-invoice-page">Строки {currentPage * PAGE_SIZE + 1}–{currentPage * PAGE_SIZE + pageRows.length} из {available.length}</span>
            <div className="flex items-center gap-2">
              <button className={`${button} border border-border bg-card`} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)} data-testid="button-invoice-prev-page">Назад</button>
              <span className="font-mono text-xs">{currentPage + 1} / {pageCount}</span>
              <button className={`${button} border border-border bg-card`} disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)} data-testid="button-invoice-next-page">Дальше</button>
            </div>
          </nav>}
          <div className="flex flex-col justify-between gap-3 border-t border-border bg-muted/25 px-4 py-3 sm:flex-row sm:items-center">
            <div className="text-sm"><span className="font-semibold">{selectedRows.length}</span> отмечено<span className="ml-2 text-xs text-muted-foreground">свободных услуг за период: {preview.data?.freeServicePoints ?? 0}</span>{mixedPayer && <span className="ml-2 text-destructive">Выберите доставки одного плательщика</span>}</div>
            <button onClick={openCreate} disabled={mixedPayer} className={`${button} bg-primary text-primary-foreground hover:bg-primary/90`} data-testid="button-create-invoice-draft"><Plus size={16} /> Сформировать счёт</button>
          </div>
        </section>
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3"><FileText size={16} className="text-primary" /><h2 className="font-semibold">Заявки на счёт</h2><span className="ml-auto text-xs text-muted-foreground">{requests.data?.length || 0} записей</span></div>
          {!requests.data?.length ? <p className="px-4 py-8 text-center text-sm text-muted-foreground">Заявок пока нет.</p> : <div className="divide-y divide-border">{requests.data.map((request) => <button key={request.id} onClick={() => setLocation(`/invoices/${request.id}`)} className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-muted/35" data-testid={`link-invoice-request-${request.id}`}><div><div className="font-semibold">№{invoiceNumber(request.id)} · {request.payerName} <span className="ml-1 font-mono text-xs text-muted-foreground">{request.periodLabel}</span></div><div className="mt-1 text-xs text-muted-foreground">{request.deliveryPointCount} точек доставки · {dateRu(request.invoiceDate)} · {request.deliveryTypes.join(", ") || "Счёт"}</div></div><div className="flex items-center gap-3"><span className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${statusClass[request.status]}`}>{statusText[request.status]}</span><span className="invoice-mono font-semibold">{rub(request.total)}</span></div></button>)}</div>}
        </section>
        <section className="overflow-hidden rounded-xl border border-amber-300 bg-amber-50/60">
          <div className="flex items-center gap-2 border-b border-amber-200 px-4 py-3"><AlertTriangle size={16} className="text-amber-800" /><h2 className="font-semibold text-amber-950">Проблемные заказы: месяц 0026 / 0027 или без месяца</h2></div>
          {legacy.isLoading ? <SkeletonRows /> : legacy.isError ? <div className="p-4"><ErrorPanel retry={() => void legacy.refetch()} /></div> : legacy.data?.length ? <div className="divide-y divide-amber-200">{legacy.data.map((order) => <div key={order.id} className="flex flex-col justify-between gap-1 px-4 py-3 text-sm sm:flex-row"><span><b>{order.clientName}</b><span className="ml-2 text-xs text-muted-foreground">{dateRu(order.createdAt)}</span></span><span className="text-xs text-amber-950">{order.plannedMonth || "Месяц не указан"} · {order.problem}</span></div>)}</div> : <p className="px-4 py-4 text-sm text-muted-foreground">Проблемных заказов нет.</p>}
        </section>
      </>}
      {compositionId && <DeliveryCompositionDialog deliveryId={compositionId} onClose={() => setCompositionId(null)} onSaved={refreshInvoices} />}
      {showCreate && <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/40 p-0 sm:items-center sm:p-4" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowCreate(false); }}>
        <div role="dialog" aria-modal="true" aria-labelledby="create-invoice-title" className="max-h-[92dvh] w-full max-w-xl overflow-y-auto rounded-t-2xl border border-border bg-card p-5 shadow-2xl sm:rounded-2xl invoice-enter" data-testid="dialog-create-invoice">
          <div className="flex items-start justify-between"><div><p className="text-[11px] font-bold uppercase tracking-[.14em] text-primary">Новый документ</p><h2 id="create-invoice-title" className="mt-1 text-xl font-bold">Сформировать счёт</h2></div><button onClick={() => setShowCreate(false)} aria-label="Закрыть" data-testid="button-close-create"><X size={18} /></button></div>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            <label className="sm:col-span-2"><span className={label}>Плательщик</span><select className={field} value={dialogPayerId} onChange={(e) => { setDialogPayerId(e.target.value); setDialogTypes([]); setDeliveryChoice(null); }} data-testid="select-dialog-payer"><option value="">Выберите плательщика…</option>{(payers.data || []).map((payer) => <option key={payer.id} value={payer.id}>{payer.legalName}</option>)}</select></label>
            <fieldset className="sm:col-span-2"><legend className={label}>Товар: типы поставки (можно ни одного)</legend>
              <div className="flex max-h-28 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">{payerTypes.map((type) => <label key={type} className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={!!blockedTypeReason(type)} checked={chosenTypes.includes(type)} onChange={(e) => { setDialogTypes(e.target.checked ? [...chosenTypes, type] : chosenTypes.filter((item) => item !== type)); setDeliveryChoice(null); }} data-testid={`checkbox-dialog-type-${type}`} />{type}{blockedTypeReason(type) && <span className="text-xs text-muted-foreground">— {blockedTypeReason(type)}</span>}</label>)}{!payerTypes.length && <span className="text-sm text-muted-foreground">Свободного товара нет</span>}</div>
              {pickedIds.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Товар берётся только из отмеченных строк: {pickedIds.length}.</p>}
            </fieldset>
            <label className="flex items-center gap-2 text-sm font-medium sm:col-span-2"><input type="checkbox" checked={withDelivery} onChange={(e) => setDeliveryChoice(e.target.checked)} data-testid="checkbox-with-delivery" /> С доставкой{dialogPayer?.deliveryBilledSeparately && <span className="text-xs font-normal text-muted-foreground">(этому плательщику доставка отдельным счётом)</span>}</label>
            <label><span className={label}>Период — название</span><input className={field} value={periodLabel} onChange={(e) => setPeriodLabel(e.target.value)} data-testid="input-invoice-period-label" /></label>
            <label><span className={label}>Дата счёта</span><input className={field} type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} data-testid="input-invoice-date" /></label>
            <label className="sm:col-span-2"><span className={label}>Комментарий</span><textarea className="min-h-20 w-full rounded-lg border border-border bg-card p-3 text-sm outline-none focus:border-primary" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Комментарий для счёта" data-testid="input-invoice-comment" /></label>
          </div>
          <div className="mt-4 flex items-center justify-between gap-3 rounded-lg bg-muted/55 p-3 text-sm" data-testid="status-create-summary"><span>Товар: {goodsRows.length} доставок, {rub(goodsSum)} · доставка: {servicePoints.size} точ. × {rub(price)}</span><b className="invoice-mono">{rub(dialogTotal)}</b></div>
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950" data-testid="status-payer-missed">
            {payerPreview.isFetching ? "Проверяю, что не попало в счёт…" : payerPreview.isError ? "Не удалось проверить, что не попало в счёт." : payerMissedAll.length ? <>
              <b>Не попали в счёт по этому плательщику за период: {payerMissedAll.length}</b>
              <ul className="mt-1 list-disc pl-5">{groupByReason(payerMissedAll).map(([reason, list]) => <li key={reason}>{reason} — {list.length}</li>)}</ul>
            </> : "Все доставки этого плательщика за период проходят в счёт."}
          </div>
          {createInvoice.isError && <p className="mt-3 text-sm text-destructive" role="alert" data-testid="error-create-invoice">Черновик не создан. {(createInvoice.error as { data?: { error?: string } } | null)?.data?.error ?? "Проверьте выбор и повторите."}</p>}
          <div className="mt-5 flex justify-end gap-2"><button className={`${button} border border-border bg-card`} onClick={() => setShowCreate(false)} data-testid="button-cancel-create">Назад</button><button className={`${button} bg-primary text-primary-foreground`} disabled={createInvoice.isPending || payerPreview.isFetching || !periodLabel.trim() || !dialogPayerId || dialogTotal <= 0} onClick={doCreate} data-testid="button-confirm-create">{createInvoice.isPending ? <LoaderCircle size={16} className="animate-spin" /> : <Plus size={16} />} Создать черновик</button></div>
        </div>
      </div>}
    </> : <PayerManagement
      payers={payers.data || []}
      assignments={assignments.data}
      settings={settings.data}
      payerLoading={payers.isLoading || assignments.isLoading || settings.isLoading}
      payerError={payers.isError || assignments.isError || settings.isError}
      onRetry={() => { void payers.refetch(); void assignments.refetch(); void settings.refetch(); }}
       saveError={updatePayer.isError || updateAssignments.isError || updateSettings.isError}
      search={assignmentSearch}
      setSearch={setAssignmentSearch}
      draftSettings={draftSettings}
      setDraftSettings={setDraftSettings}
      onPayerSave={(id, data) => updatePayer.mutate({ id, data }, { onSuccess: () => { void queryClient.invalidateQueries({ queryKey: getListInvoicePayersQueryKey() }); void queryClient.invalidateQueries({ queryKey: getPreviewInvoicesQueryKey() }); } })}
       onAssignmentsSave={(items, onSuccess) => updateAssignments.mutate({ data: { assignments: items } }, { onSuccess: () => { refreshAssignments(); onSuccess?.(); } })}
      onSettingsSave={() => updateSettings.mutate({ data: { accountingSince: draftSettings.accountingSince, deliveryPricePerPoint: Number(draftSettings.deliveryPricePerPoint) } }, { onSuccess: () => { void queryClient.invalidateQueries({ queryKey: getGetInvoiceSettingsQueryKey() }); void queryClient.invalidateQueries({ queryKey: getPreviewInvoicesQueryKey() }); } })}
      saving={updatePayer.isPending || updateAssignments.isPending || updateSettings.isPending}
      canEdit={user?.role === "admin" || user?.role === "logistician" || user?.role === "manager"}
    />}
  </div>;
}

function PayerManagement(props: {
  payers: InvoicePayer[];
  assignments?: { clients: { id: string; name: string; defaultPayerId: string | null; defaultPayerName: string | null }[]; sites: { id: string; name: string; address: string; branch: string; clientId: string; clientName: string; payerId: string | null; payerName: string | null; effectivePayerId: string | null; effectivePayerName: string | null }[] };
  settings?: { accountingSince: string; vatRate: number; pricesIncludeVat: boolean; deliveryPricePerPoint: number };
  payerLoading: boolean; payerError: boolean; onRetry: () => void; saveError: boolean;
  search: string; setSearch: (value: string) => void;
  draftSettings: { accountingSince: string; deliveryPricePerPoint: string }; setDraftSettings: (value: { accountingSince: string; deliveryPricePerPoint: string }) => void;
  onPayerSave: (id: string, data: { legalName?: string; inn?: string; deliveryBilledSeparately?: boolean }) => void;
  onAssignmentsSave: (
    assignments: { scope: "client" | "site"; targetId: string; payerId: string | null }[],
    onSuccess?: () => void,
  ) => void;
  onSettingsSave: () => void; saving: boolean; canEdit: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [payerDraft, setPayerDraft] = useState<Record<string, { legalName: string; inn: string }>>({});
  const [clientFilter, setClientFilter] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [numbersFilter, setNumbersFilter] = useState("");
  const [bulkPayerId, setBulkPayerId] = useState("");
  const [selectedSiteIds, setSelectedSiteIds] = useState<string[]>([]);
  const [siteDisplayCount, setSiteDisplayCount] = useState(100);
  const [importAssignments, setImportAssignments] = useState<
    { scope: "site"; targetId: string; payerId: string | null }[]
  >([]);
  const [importMessage, setImportMessage] = useState("");
  if (props.payerLoading) return <SkeletonRows />;
  if (props.payerError) return <ErrorPanel retry={props.onRetry} />;
  const assignment = props.assignments;
  const allSites = assignment?.sites || [];
  const allClients = assignment?.clients || [];
  const searchText = props.search.trim().toLocaleLowerCase("ru");
  const numberTokens = numbersFilter
    .split(/[\s,;]+/u)
    .map((value) => value.trim().toLocaleLowerCase("ru"))
    .filter(Boolean);
  const visibleSites = allSites.filter((site) => {
    const searchable = `${site.name} ${site.address} ${site.branch} ${site.clientName}`.toLocaleLowerCase("ru");
    const numberMatch = !numberTokens.length || numberTokens.some((token) => {
      const name = site.name.trim().toLocaleLowerCase("ru");
      return name === token || name.startsWith(`${token} `) || name.startsWith(`${token}-`);
    });
    return (!clientFilter || site.clientId === clientFilter)
      && (!branchFilter || site.branch === branchFilter)
      && (!searchText || searchable.includes(searchText))
      && numberMatch;
  });
  const visibleClients = allClients.filter((client) =>
    !searchText || client.name.toLocaleLowerCase("ru").includes(searchText),
  );
  const hasTargetFilter = Boolean(clientFilter || branchFilter || numberTokens.length || searchText);
  const renderedSites = visibleSites.slice(0, siteDisplayCount);
  const selectAllTargets = hasTargetFilter ? visibleSites : renderedSites;
  const branches = [...new Set(allSites.map((site) => site.branch).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "ru"));
  const normalizedExcelKey = (value: unknown) =>
    String(value ?? "").trim().replace(/\s+/gu, " ").toLocaleLowerCase("ru");

  const applySelectedSites = () => {
    if (!selectedSiteIds.length || !bulkPayerId) return;
    const payerId = bulkPayerId === "__clear__" ? null : bulkPayerId;
    props.onAssignmentsSave(
      selectedSiteIds.map((targetId) => ({ scope: "site", targetId, payerId })),
      () => {
        setSelectedSiteIds([]);
        setImportMessage(`Назначение обновлено для ${selectedSiteIds.length} объектов.`);
      },
    );
  };

  const downloadAssignmentTemplate = () => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([["Объект", "Плательщик"]]),
      "Назначения",
    );
    XLSX.writeFile(book, "Шаблон_назначения_плательщиков.xlsx");
  };

  const readAssignmentFile = async (file?: File) => {
    if (!file) return;
    setImportAssignments([]);
    setImportMessage("");
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      if (!firstSheet) throw new Error("В файле нет листа с назначениями.");
      const rows = XLSX.utils.sheet_to_json<unknown[]>(firstSheet, {
        header: 1,
        defval: "",
      });
      const headers = (rows[0] || []).map(normalizedExcelKey);
      const siteColumn = headers.indexOf("объект");
      const payerColumn = headers.indexOf("плательщик");
      if (siteColumn < 0 || payerColumn < 0) {
        throw new Error("В первой строке нужны колонки «Объект» и «Плательщик».");
      }
      const sitesByName = new Map<string, typeof allSites>();
      allSites.forEach((site) => {
        const key = normalizedExcelKey(site.name);
        sitesByName.set(key, [...(sitesByName.get(key) || []), site]);
      });
      const payersByName = new Map(
        props.payers.map((payer) => [normalizedExcelKey(payer.legalName), payer.id]),
      );
      const imported: { scope: "site"; targetId: string; payerId: string | null }[] = [];
      const errors: string[] = [];
      const seen = new Set<string>();
      rows.slice(1).forEach((row, index) => {
        const siteName = normalizedExcelKey(row[siteColumn]);
        const payerName = normalizedExcelKey(row[payerColumn]);
        if (!siteName && !payerName) return;
        const matchingSites = sitesByName.get(siteName) || [];
        if (matchingSites.length !== 1) {
          errors.push(`строка ${index + 2}: ${matchingSites.length ? "объект указан неоднозначно" : "объект не найден"}`);
          return;
        }
        const target = matchingSites[0];
        if (seen.has(target.id)) {
          errors.push(`строка ${index + 2}: объект указан повторно`);
          return;
        }
        const matchedPayerId = payerName ? payersByName.get(payerName) : null;
        if (payerName && !matchedPayerId) {
          errors.push(`строка ${index + 2}: плательщик «${String(row[payerColumn]).trim()}» не найден`);
          return;
        }
        seen.add(target.id);
        imported.push({ scope: "site", targetId: target.id, payerId: matchedPayerId ?? null });
      });
      setImportAssignments(imported);
      setImportMessage(
        `${imported.length} назначений готовы${errors.length ? `; ошибок: ${errors.slice(0, 4).join("; ")}${errors.length > 4 ? `; ещё ${errors.length - 4}` : ""}` : ""}.`,
      );
    } catch (error) {
      setImportMessage(error instanceof Error ? error.message : "Не удалось прочитать Excel-файл.");
    }
  };

  const applyImport = () => {
    if (!importAssignments.length) return;
    const count = importAssignments.length;
    props.onAssignmentsSave(importAssignments, () => {
      setImportAssignments([]);
      setImportMessage(`Импортировано назначений: ${count}.`);
    });
  };
  return <div className="space-y-5">
    {props.saveError && <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive" role="alert" data-testid="error-payer-save">Не удалось сохранить изменения. Проверьте выбранного плательщика и повторите.</p>}
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center gap-2"><Settings2 size={16} className="text-primary" /><div><h2 className="font-semibold">Правила расчёта</h2><p className="text-xs text-muted-foreground">Параметры применяются к новым предпросмотрам и черновикам.</p></div></div>
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <label><span className={label}>Учитывать факт с</span><input className={field} type="date" min="2026-12-01" value={props.draftSettings.accountingSince || props.settings?.accountingSince || "2026-12-01"} onChange={(e) => props.setDraftSettings({ ...props.draftSettings, accountingSince: e.target.value })} data-testid="input-accounting-since" /></label>
        <label><span className={label}>Доставка за точку, ₽</span><input className={field} type="number" min="0" value={props.draftSettings.deliveryPricePerPoint || props.settings?.deliveryPricePerPoint || 1000} onChange={(e) => props.setDraftSettings({ ...props.draftSettings, deliveryPricePerPoint: e.target.value })} data-testid="input-delivery-price-per-point" /></label>
        <button className={`${button} bg-secondary text-secondary-foreground`} disabled={!props.canEdit || props.saving} onClick={props.onSettingsSave} data-testid="button-save-invoice-settings"><Save size={15} /> Сохранить</button>
      </div>
      {props.settings && <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground"><span className="rounded bg-muted px-2 py-1">НДС: {props.settings.vatRate}%</span><span className="rounded bg-muted px-2 py-1">{props.settings.pricesIncludeVat ? "Цены с НДС" : "Цены без НДС"}</span><span className="rounded bg-muted px-2 py-1">НДС округляется по каждой строке</span></div>}
    </section>
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3"><div className="flex items-center gap-2"><Landmark size={16} className="text-primary" /><h2 className="font-semibold">Справочник плательщиков</h2></div><span className="text-xs text-muted-foreground">{props.payers.length} записей</span></div>
      {!props.payers.length ? <p className="p-5 text-sm text-muted-foreground">Справочник пока пуст.</p> : <div className="divide-y divide-border">{props.payers.map((payer) => {
        const value = payerDraft[payer.id] || { legalName: payer.legalName, inn: payer.inn || "" };
        const isEditing = editing === payer.id;
        return <div key={payer.id} className="grid gap-2 px-4 py-3 sm:grid-cols-[1fr_190px_auto] sm:items-center" data-testid={`row-invoice-payer-${payer.id}`}>
          <div>{isEditing ? <input className={field} value={value.legalName} onChange={(e) => setPayerDraft({ ...payerDraft, [payer.id]: { ...value, legalName: e.target.value } })} data-testid={`input-payer-name-${payer.id}`} /> : <div className="font-semibold">{payer.legalName}</div>}</div>
          <div>{isEditing ? <input className={field} value={value.inn} onChange={(e) => setPayerDraft({ ...payerDraft, [payer.id]: { ...value, inn: e.target.value } })} placeholder="ИНН" data-testid={`input-payer-inn-${payer.id}`} /> : <span className="font-mono text-sm text-muted-foreground">ИНН {payer.inn || "не указан"}</span>}<label className="mt-1 flex items-center gap-2 text-xs"><input type="checkbox" checked={payer.deliveryBilledSeparately} disabled={!props.canEdit || props.saving} onChange={(e) => props.onPayerSave(payer.id, { deliveryBilledSeparately: e.target.checked })} data-testid={`checkbox-payer-separate-${payer.id}`} />доставка отдельным счётом</label></div>
          {props.canEdit && <div className="flex gap-2">{isEditing ? <><button className={`${button} bg-primary text-primary-foreground`} onClick={() => { props.onPayerSave(payer.id, { legalName: value.legalName, inn: value.inn }); setEditing(null); }} data-testid={`button-save-payer-${payer.id}`}><Save size={14} /> Сохранить</button><button className={`${button} border border-border`} onClick={() => setEditing(null)} data-testid={`button-cancel-payer-${payer.id}`}>Отмена</button></> : <button className={`${button} border border-border bg-card`} onClick={() => setEditing(payer.id)} data-testid={`button-edit-payer-${payer.id}`}>Изменить</button>}</div>}
        </div>;
      })}</div>}
    </section>
    <section className="overflow-hidden rounded-xl border border-border bg-card" data-testid="panel-payer-assignments">
      <div className="flex flex-col justify-between gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center">
        <div><div className="flex items-center gap-2"><Building2 size={16} className="text-primary" /><h2 className="font-semibold">Назначения плательщиков</h2></div><p className="mt-1 text-xs text-muted-foreground">Плательщик объекта приоритетнее плательщика клиента. Можно отфильтровать объекты и назначить им плательщика разом.</p></div>
        <input className={`${field} sm:max-w-xs`} value={props.search} onChange={(e) => { props.setSearch(e.target.value); setSelectedSiteIds([]); setSiteDisplayCount(100); }} placeholder="Поиск по клиенту, объекту или адресу" data-testid="input-assignment-search" />
      </div>
      <div className="grid gap-3 border-b border-border p-4 md:grid-cols-3">
        <label><span className={label}>Клиент</span><select className={field} value={clientFilter} onChange={(e) => { setClientFilter(e.target.value); setSelectedSiteIds([]); setSiteDisplayCount(100); }} data-testid="select-assignment-client"><option value="">Все клиенты</option>{allClients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}</select></label>
        <label><span className={label}>Куст</span><select className={field} value={branchFilter} onChange={(e) => { setBranchFilter(e.target.value); setSelectedSiteIds([]); setSiteDisplayCount(100); }} data-testid="select-assignment-branch"><option value="">Все кусты</option>{branches.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
        <label><span className={label}>Список номеров объектов</span><input className={field} value={numbersFilter} onChange={(e) => { setNumbersFilter(e.target.value); setSelectedSiteIds([]); setSiteDisplayCount(100); }} placeholder="Например: 244, 50982" data-testid="input-assignment-site-numbers" /></label>
      </div>
      <div className="flex flex-col gap-3 border-b border-border bg-muted/20 p-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={selectAllTargets.length > 0 && selectAllTargets.every((site) => selectedSiteIds.includes(site.id))} onChange={(e) => setSelectedSiteIds(e.target.checked ? [...new Set([...selectedSiteIds, ...selectAllTargets.map((site) => site.id)])] : selectedSiteIds.filter((id) => !selectAllTargets.some((site) => site.id === id)))} data-testid="checkbox-select-filtered-sites" />Выбрать {hasTargetFilter ? "все найденные" : "первые 100"}</label>
          <span className="text-xs text-muted-foreground">Найдено: {visibleSites.length} · выбрано: {selectedSiteIds.length}</span>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <select className={`${field} sm:min-w-[230px]`} value={bulkPayerId} onChange={(e) => setBulkPayerId(e.target.value)} data-testid="select-bulk-payer">
            <option value="">Выберите плательщика…</option>
            {props.payers.map((payer) => <option key={payer.id} value={payer.id}>{payer.legalName}</option>)}
            <option value="__clear__">Снять прямое назначение</option>
          </select>
          <button className={`${button} bg-primary text-primary-foreground`} disabled={!props.canEdit || props.saving || !selectedSiteIds.length || !bulkPayerId} onClick={applySelectedSites} data-testid="button-assign-payer-bulk">Назначить выбранным</button>
        </div>
      </div>
      {!assignment || (!assignment.clients.length && !assignment.sites.length) ? <div className="px-5 py-8 text-center text-sm text-muted-foreground">Совпадений нет.</div> : <div className="grid gap-0 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        <div>
          <div className="bg-muted/35 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Клиенты · значение по умолчанию</div>
          {visibleClients.map((client) => <div key={client.id} className="flex items-center justify-between gap-2 border-b border-border px-4 py-3" data-testid={`row-client-payer-${client.id}`}><span className="min-w-0 truncate text-sm font-medium">{client.name}</span><select className="h-9 max-w-[220px] rounded-md border border-border bg-card px-2 text-xs" disabled={!props.canEdit || props.saving} value={client.defaultPayerId || ""} onChange={(e) => props.onAssignmentsSave([{ scope: "client", targetId: client.id, payerId: e.target.value || null }])} data-testid={`select-client-payer-${client.id}`}><option value="">Не назначен</option>{props.payers.map((payer) => <option key={payer.id} value={payer.id}>{payer.legalName}</option>)}</select></div>)}
          {!visibleClients.length && <p className="px-4 py-5 text-sm text-muted-foreground">Нет клиентов по этому поиску.</p>}
        </div>
        <div>
          <div className="bg-muted/35 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Объекты · прямое назначение и итог</div>
          {renderedSites.map((site) => <div key={site.id} className="grid grid-cols-[auto_1fr] gap-3 border-b border-border px-4 py-3" data-testid={`row-site-payer-${site.id}`}>
            <input className="mt-1" type="checkbox" checked={selectedSiteIds.includes(site.id)} onChange={(e) => setSelectedSiteIds((old) => e.target.checked ? [...new Set([...old, site.id])] : old.filter((id) => id !== site.id))} aria-label={`Выбрать объект ${site.name}`} data-testid={`checkbox-assignment-site-${site.id}`} />
            <div>
              <div className="mb-2 flex justify-between gap-2"><div className="min-w-0"><div className="truncate text-sm font-medium">{site.name}</div><div className="truncate text-xs text-muted-foreground">{site.clientName} · {site.branch} · {site.address}</div></div><span className="whitespace-nowrap text-[10px] text-muted-foreground">{site.effectivePayerName || "Нет плательщика"}</span></div>
              <select className="h-9 w-full rounded-md border border-border bg-card px-2 text-xs" disabled={!props.canEdit || props.saving} value={site.payerId || ""} onChange={(e) => props.onAssignmentsSave([{ scope: "site", targetId: site.id, payerId: e.target.value || null }])} data-testid={`select-site-payer-${site.id}`}><option value="">По умолчанию клиента</option>{props.payers.map((payer) => <option key={payer.id} value={payer.id}>{payer.legalName}</option>)}</select>
            </div>
          </div>)}
          {visibleSites.length > renderedSites.length && <button className="w-full px-4 py-3 text-sm font-semibold text-primary hover:bg-muted/25" onClick={() => setSiteDisplayCount((count) => Math.min(count + 100, visibleSites.length))} data-testid="button-show-more-sites">Показать ещё {Math.min(100, visibleSites.length - renderedSites.length)} объектов</button>}
          {!renderedSites.length && <p className="px-4 py-5 text-sm text-muted-foreground">Объекты не найдены.</p>}
        </div>
      </div>}
      <div className="border-t border-border bg-muted/15 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><div className="text-sm font-semibold">Загрузка назначений из Excel</div><p className="mt-1 text-xs text-muted-foreground">Первый лист, колонки «Объект» и «Плательщик». Пустой плательщик снимает прямое назначение.</p></div>
          <div className="flex flex-wrap gap-2">
            <button className={`${button} border border-border bg-card`} onClick={downloadAssignmentTemplate} data-testid="button-download-payer-template">Скачать шаблон</button>
            <label className={`${button} cursor-pointer border border-border bg-card`} data-testid="label-upload-payer-assignments">Выбрать файл<input className="sr-only" type="file" accept=".xlsx,.xls" onChange={(e) => void readAssignmentFile(e.currentTarget.files?.[0])} data-testid="input-upload-payer-assignments" /></label>
            <button className={`${button} bg-primary text-primary-foreground`} disabled={!props.canEdit || props.saving || !importAssignments.length} onClick={applyImport} data-testid="button-apply-payer-import">Применить {importAssignments.length || ""}</button>
          </div>
        </div>
        {importMessage && <p className="mt-3 rounded-md border border-border bg-card px-3 py-2 text-xs" role="status" data-testid="status-payer-import">{importMessage}</p>}
      </div>
    </section>
  </div>;
}

export function InvoiceDetailPage() {
  const [, setLocation] = useLocation();
  const id = window.location.pathname.split("/").filter(Boolean).at(-1) || "";
  const queryClient = useQueryClient();
  const { user } = usePermissions();
  const isAdmin = user?.role === "admin";
  const requestQuery = useGetInvoice(id, { query: { enabled: !!id, queryKey: getGetInvoiceQueryKey(id) } });
  const request = requestQuery.data;
  const update = useUpdateInvoice();
  const submit = useSubmitInvoice();
  const cancel = useCancelInvoice();
  const [periodLabel, setPeriodLabel] = useState<string | undefined>();
  const [invoiceDate, setInvoiceDate] = useState<string | undefined>();
  const [comment, setComment] = useState<string | undefined>();
  const [reason, setReason] = useState("");
  const [lineValues, setLineValues] = useState<Record<string, { quantity: string; unitPrice: string }>>({});
  const [cancelReason, setCancelReason] = useState("");
  const [showCancel, setShowCancel] = useState(false);
  const [notice, setNotice] = useState("");

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: getGetInvoiceQueryKey(id) });
    void queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getPreviewInvoicesQueryKey() });
  };
  const getLineValue = (line: InvoiceRequestLine) => lineValues[line.id] || { quantity: String(line.quantity), unitPrice: String(line.unitPrice) };
  const saveChanges = () => {
    if (!request) return;
    const lineUpdates = request.lines.flatMap((line) => {
      const value = getLineValue(line);
      const quantity = Number(value.quantity), unitPrice = Number(value.unitPrice);
      if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice) || quantity < 0 || unitPrice < 0) return [{ id: line.id, quantity: -1, unitPrice: -1, reason: "" }];
      if (quantity === line.quantity && unitPrice === line.unitPrice) return [];
      return [{ id: line.id, quantity, unitPrice, reason: reason.trim() }];
    });
    if (lineUpdates.some((line) => !line.reason)) { setNotice("Для изменения строк укажите причину."); return; }
    const data: { periodLabel?: string; invoiceDate?: string; comment?: string; lineUpdates?: typeof lineUpdates } = {};
    if (periodLabel !== undefined && periodLabel !== request.periodLabel) data.periodLabel = periodLabel;
    if (invoiceDate !== undefined && invoiceDate !== request.invoiceDate) data.invoiceDate = invoiceDate;
    if (comment !== undefined && comment !== request.comment) data.comment = comment;
    if (lineUpdates.length) data.lineUpdates = lineUpdates;
    if (!Object.keys(data).length) { setNotice("Изменений нет."); return; }
    if (request.status === "sent") {
      if (!reason.trim()) { setNotice("Для изменений после отправки укажите причину."); return; }
      const currentComment = data.comment ?? request.comment;
      data.comment = `${currentComment}${currentComment ? "\n" : ""}Корректировка администратора: ${reason.trim()}`;
    }
    update.mutate({ id, data }, { onSuccess: () => { refresh(); setNotice("Изменения сохранены"); setReason(""); setLineValues({}); } });
  };
  const doExport = () => {
    if (!request) return;
    downloadInvoiceRequest(request);
  };
  if (requestQuery.isLoading) return <div className="mx-auto max-w-5xl"><SkeletonRows /></div>;
  if (requestQuery.isError || !request) return <div className="mx-auto max-w-5xl space-y-4"><button onClick={() => setLocation("/invoices")} className="text-sm font-semibold text-primary" data-testid="link-back-invoices"><ArrowLeft size={15} className="mr-1 inline" /> К реестру</button><ErrorPanel retry={() => void requestQuery.refetch()} /></div>;

  const editable = request.status === "draft" || (request.status === "sent" && isAdmin);
  return <div className="invoice-shell mx-auto max-w-6xl space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <button onClick={() => setLocation("/invoices")} className="inline-flex items-center gap-2 text-sm font-semibold text-muted-foreground hover:text-primary" data-testid="link-back-invoices"><ArrowLeft size={16} /> К реестру счетов</button>
      <div className="flex flex-wrap gap-2">
        <button className={`${button} border border-border bg-card`} onClick={doExport} data-testid="button-download-invoice-excel"><ArrowDownToLine size={16} /> Скачать Excel</button>
        {request.status === "draft" && <button className={`${button} bg-primary text-primary-foreground`} disabled={submit.isPending} onClick={() => submit.mutate({ id }, { onSuccess: () => { refresh(); setNotice("Заявка отправлена в бухгалтерию"); } })} data-testid="button-submit-invoice"><Send size={15} /> Отправить в бухгалтерию</button>}
        {request.status !== "cancelled" && <button className={`${button} border border-destructive/30 bg-card text-destructive`} onClick={() => setShowCancel(true)} data-testid="button-open-cancel-invoice">Отменить заявку</button>}
      </div>
    </div>
    {notice && <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950" role="status" data-testid="status-detail-notice">{notice}</div>}
    <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      <div className="flex flex-col justify-between gap-4 border-b border-border bg-muted/30 p-5 sm:flex-row sm:items-start">
        <div><div className="flex flex-wrap items-center gap-2"><span className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${statusClass[request.status]}`}>{statusText[request.status]}</span><span className="invoice-mono text-xs text-muted-foreground">№{invoiceNumber(request.id)}</span></div><h1 className="mt-3 text-2xl font-bold" data-testid="heading-invoice-detail">{request.payerName}</h1><p className="mt-1 text-sm text-muted-foreground">ИНН {request.payerInn || "не указан"} · {request.periodLabel} · {request.branch || "Все кусты"}</p></div>
        <div className="text-left sm:text-right"><div className="text-xs text-muted-foreground">К оплате</div><div className="invoice-mono mt-1 text-3xl font-semibold">{rub(request.total)}</div><div className="mt-1 text-xs text-muted-foreground">{request.deliveryPointCount} точек · счёт от {dateRu(request.invoiceDate)}</div></div>
      </div>
      {request.status === "sent" && <div className="flex gap-2 border-b border-emerald-200 bg-emerald-50 px-5 py-3 text-sm text-emerald-950"><BadgeCheck size={17} /> Отправлена в бухгалтерию {request.sentAt ? dateRu(request.sentAt) : ""}. {isAdmin ? "Администратор может внести изменение с причиной." : "После отправки изменения недоступны."}</div>}
      {request.status === "cancelled" && <div className="border-b border-stone-300 bg-stone-100 px-5 py-3 text-sm text-stone-800">Заявка отменена: {request.cancelReason || "причина не указана"}</div>}
      <div className="grid gap-4 p-5 sm:grid-cols-3">
        <label><span className={label}>Период в документе</span><input className={field} disabled={!editable} value={periodLabel ?? request.periodLabel} onChange={(e) => setPeriodLabel(e.target.value)} data-testid="input-detail-period-label" /></label>
        <label><span className={label}>Дата счёта</span><input className={field} disabled={!editable} type="date" value={invoiceDate ?? request.invoiceDate.slice(0, 10)} onChange={(e) => setInvoiceDate(e.target.value)} data-testid="input-detail-invoice-date" /></label>
        <label className="sm:col-span-3"><span className={label}>Комментарий</span><textarea className="min-h-[70px] w-full rounded-lg border border-border bg-card p-3 text-sm outline-none focus:border-primary disabled:bg-muted/40" disabled={!editable} value={comment ?? request.comment} onChange={(e) => setComment(e.target.value)} data-testid="input-detail-comment" /></label>
      </div>
      <div className="overflow-x-auto"><table className="invoice-table w-full min-w-[820px] text-left text-sm" data-testid="table-invoice-lines"><thead className="bg-muted/55 text-muted-foreground"><tr><th className="px-5 py-3">Товар / услуга</th><th className="px-3 py-3">Кол-во</th><th className="px-3 py-3">Ед.</th><th className="px-3 py-3">Цена</th><th className="px-3 py-3">Сумма</th><th className="px-5 py-3">Расхождение</th></tr></thead>
        <tbody>{request.lines.map((line) => {
          const value = getLineValue(line);
          const lineTotal = Number(value.quantity) * Number(value.unitPrice);
          const hasDiscrepancy = line.originalQuantity !== null
            && line.originalUnitPrice !== null
            && (line.originalQuantity !== line.quantity || line.originalUnitPrice !== line.unitPrice);
          return <tr key={line.id} data-testid={`row-invoice-line-${line.id}`}><td className="px-5 py-3"><div className="font-medium">{line.name}</div>{line.purchasePrice > 0 && <div className="text-[11px] text-muted-foreground">Закупка: {rub(line.purchasePrice)}</div>}</td><td className="px-3 py-3"><input className="h-9 w-20 rounded border border-border bg-card px-2 text-right font-mono text-sm disabled:border-transparent" type="number" min="0" step="0.01" disabled={!editable} value={value.quantity} onChange={(e) => setLineValues({ ...lineValues, [line.id]: { ...value, quantity: e.target.value } })} data-testid={`input-line-quantity-${line.id}`} /></td><td className="px-3 py-3">{line.unit}</td><td className="px-3 py-3"><input className="h-9 w-28 rounded border border-border bg-card px-2 text-right font-mono text-sm disabled:border-transparent" type="number" min="0" step="0.01" disabled={!editable} value={value.unitPrice} onChange={(e) => setLineValues({ ...lineValues, [line.id]: { ...value, unitPrice: e.target.value } })} data-testid={`input-line-price-${line.id}`} /></td><td className="whitespace-nowrap px-3 py-3 text-right font-mono font-medium">{rub(lineTotal)}</td><td className="px-5 py-3">{hasDiscrepancy && <div className="mb-1 text-xs text-amber-900" data-testid={`invoice-line-discrepancy-${line.id}`}>Было: {line.originalQuantity} × {rub(line.originalUnitPrice!)} → {line.quantity} × {rub(line.unitPrice)}</div>}{line.adjustmentReason && <div className="text-xs text-amber-900" title={line.adjustmentReason}>{line.adjustmentReason}</div>}{line.belowCost && <div className="mt-1 text-xs text-destructive">Ниже закупочной цены</div>}{!hasDiscrepancy && !line.adjustmentReason && !line.belowCost && <span className="text-muted-foreground">—</span>}</td></tr>;
        })}</tbody></table></div>
      {editable && <div className="flex flex-col justify-between gap-3 border-t border-border bg-muted/20 p-4 sm:flex-row sm:items-end">
        <label className="flex-1"><span className={label}>{request.status === "sent" ? "Причина изменения (обязательна)" : "Причина корректировки строк"}</span><input className={field} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Например: уточнено количество по акту" data-testid="input-invoice-adjustment-reason" /></label>
        <button className={`${button} bg-secondary text-secondary-foreground`} disabled={update.isPending} onClick={saveChanges} data-testid="button-save-invoice"><Save size={15} /> Сохранить изменения</button>
      </div>}
      {!editable && <div className="border-t border-border bg-muted/25 px-5 py-3 text-xs text-muted-foreground">Изменение отправленной заявки доступно только администратору и обязательно фиксируется с причиной.</div>}
      <div className="grid gap-5 border-t border-border bg-muted/15 p-5 sm:grid-cols-[1fr_280px]">
        <div><h2 className="mb-2 text-sm font-semibold">Доставки в заявке · {request.deliveries.length}</h2><div className="max-h-52 space-y-2 overflow-auto">{request.deliveries.map((delivery) => <div key={delivery.deliveryId} className="flex flex-wrap justify-between gap-1 border-b border-border/70 pb-2 text-xs" data-testid={`row-invoice-delivery-detail-${delivery.deliveryId}`}><span className="font-medium">{delivery.siteName}<span className="ml-2 font-normal text-muted-foreground">{delivery.clientName} · {delivery.branch}</span></span><span className="text-muted-foreground">{dateRu(delivery.actualDate)} · {delivery.deliveryType} · {[delivery.goods && "товар", delivery.service && "услуга"].filter(Boolean).join(" + ")}</span></div>)}</div></div>
         <div className="space-y-2 text-sm"><div className="flex justify-between"><span className="text-muted-foreground">Подытог</span><span className="invoice-mono">{rub(request.subtotal)}</span></div><div className="flex justify-between"><span className="text-muted-foreground">НДС по строкам</span><span className="invoice-mono">{rub(request.lines.reduce((sum, line) => sum + Math.round(line.vatAmount * 100), 0) / 100)}</span></div><div className="flex justify-between border-t border-border pt-2 text-base font-bold"><span>Всего к оплате</span><span className="invoice-mono">{rub(request.total)}</span></div><div className="pt-2 text-[11px] leading-relaxed text-muted-foreground">НДС выделяется построчно с округлением 22/122. В Excel сумма НДС отражается отдельной строкой.</div></div>
      </div>
    </section>
    {cancel.isError && <p className="text-sm text-destructive" role="alert" data-testid="error-cancel-invoice">Не удалось отменить заявку.</p>}
    {showCancel && <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/40 p-0 sm:items-center sm:p-4"><div role="dialog" aria-modal="true" className="w-full max-w-md rounded-t-2xl border border-border bg-card p-5 shadow-2xl sm:rounded-2xl" data-testid="dialog-cancel-invoice"><h2 className="text-lg font-bold">Отменить заявку?</h2><p className="mt-1 text-sm text-muted-foreground">Доставки снова станут доступны для выставления после отмены.</p><label className="mt-4 block"><span className={label}>Причина отмены</span><textarea className="min-h-24 w-full rounded-lg border border-border bg-card p-3 text-sm outline-none focus:border-primary" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} data-testid="input-cancel-reason" /></label><div className="mt-4 flex justify-end gap-2"><button className={`${button} border border-border`} onClick={() => setShowCancel(false)} data-testid="button-dismiss-cancel">Назад</button><button className={`${button} bg-destructive text-destructive-foreground`} disabled={!cancelReason.trim() || cancel.isPending} onClick={() => cancel.mutate({ id, data: { reason: cancelReason.trim() } }, { onSuccess: () => { refresh(); setShowCancel(false); setNotice("Заявка отменена"); } })} data-testid="button-confirm-cancel">Отменить заявку</button></div></div></div>}
  </div>;
}
