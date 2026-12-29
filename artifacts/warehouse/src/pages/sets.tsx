import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import {
  getListProductSetsQueryKey, useAssignProductSet, useCreateProductSet, useImportProductSets,
  useListInvoicePayerAssignments, useListProductSets, useListProducts, useUpdateProductSet,
} from "@workspace/api-client-react";
import type { ProductSet, ProductSetImportInput, ProductSetImportResult } from "@workspace/api-client-react";
import { buildSetTemplate, parseSetWorkbook } from "@/lib/product-set-excel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const START = "2026-12-01";
const select = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";
const rub = (value: number) => `${value.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ₽`;
const dateRu = (value: string) => value.split("-").reverse().join(".");
const STATUS = { new: "новый", changed: "изменится состав", same: "без изменений", skipped: "не загрузится" } as const;
const errorText = (error: unknown) =>
  (error as { data?: { error?: string } } | null)?.data?.error ?? (error instanceof Error ? error.message : "Не получилось");

type Draft = {
  id: string | null; name: string; deliveryType: "коробочка" | "открывашка"; validFrom: string;
  items: { productId: string; quantity: string }[];
};

const latest = (set: ProductSet) => set.versions[set.versions.length - 1];
const today = () => {
  const now = new Date();
  const value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return value < START ? START : value;
};

export default function ProductSetsPage() {
  const queryClient = useQueryClient();
  const catalog = useListProductSets();
  const products = useListProducts();
  // Клиенты и объекты — из «Счетов»: прав на разделы «Клиенты» и «Объекты» у логиста может не быть.
  const targets = useListInvoicePayerAssignments();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: getListProductSetsQueryKey() });
  const create = useCreateProductSet();
  const update = useUpdateProductSet();
  const assign = useAssignProductSet();
  const importSets = useImportProductSets();

  const [draft, setDraft] = useState<Draft | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [message, setMessage] = useState("");
  const [assignment, setAssignment] = useState({ setId: "", target: "client" as "client" | "sites", clientId: "", validFrom: START });
  const [siteSearch, setSiteSearch] = useState("");
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const [file, setFile] = useState<Omit<ProductSetImportInput, "dryRun"> | null>(null);
  const [result, setResult] = useState<ProductSetImportResult | null>(null);

  const sets = catalog.data?.sets ?? [];
  const activeSets = sets.filter((set) => !set.archived);
  const chosenSet = activeSets.find((set) => set.id === assignment.setId);
  const needle = siteSearch.trim().toLocaleLowerCase("ru");
  const foundSites = (targets.data?.sites ?? []).filter((site) =>
    (!assignment.clientId || site.clientId === assignment.clientId) &&
    (!needle || `${site.name} ${site.storeCode ?? ""} ${site.branch}`.toLocaleLowerCase("ru").includes(needle)));
  const price = (id: string) => products.data?.find((product) => product.id === id)?.price ?? 0;
  const draftTotal = draft?.items.reduce((sum, item) => sum + price(item.productId) * (Number(item.quantity) || 0), 0) ?? 0;

  const open = (set: ProductSet | null, copy = false) => {
    create.reset();
    update.reset();
    const version = set ? latest(set) : undefined;
    setDraft({
      id: set && !copy ? set.id : null,
      name: set ? (copy ? `${set.name} (копия)` : set.name) : "",
      deliveryType: (set?.deliveryType as Draft["deliveryType"]) ?? "коробочка",
      validFrom: set && !copy ? today() : START,
      items: version?.items.map((item) => ({ productId: item.productId, quantity: String(item.quantity) })) ?? [{ productId: "", quantity: "1" }],
    });
  };

  const save = () => {
    if (!draft) return;
    const items = draft.items.filter((item) => item.productId).map((item) => ({ productId: item.productId, quantity: Number(item.quantity) }));
    const options = { onSuccess: () => { setDraft(null); refresh(); setMessage("Набор сохранён"); } };
    if (draft.id) update.mutate({ id: draft.id, data: { name: draft.name, validFrom: draft.validFrom, items } }, options);
    else create.mutate({ data: { name: draft.name, deliveryType: draft.deliveryType, validFrom: draft.validFrom, items } }, options);
  };

  const doAssign = (setId: string | null, deliveryType: "коробочка" | "открывашка") => {
    assign.mutate({ data: {
      setId, deliveryType, validFrom: assignment.validFrom,
      ...(assignment.target === "client" ? { clientId: assignment.clientId } : { siteIds }),
    } }, { onSuccess: ({ updated }) => { refresh(); setSiteIds([]); setMessage(setId ? `Набор назначен: ${updated}` : `Назначение снято: ${updated}`); } });
  };

  const downloadTemplate = () => XLSX.writeFile(
    buildSetTemplate(products.data ?? [], (targets.data?.clients ?? []).map((client) => client.name)),
    "Шаблон_наборов.xlsx",
  );

  const readFile = async (input: File | undefined) => {
    if (!input) return;
    setMessage("");
    setResult(null);
    importSets.reset();
    try {
      const parsed = parseSetWorkbook(await input.arrayBuffer());
      setFile(parsed);
      importSets.mutate({ data: { ...parsed, dryRun: true } }, { onSuccess: setResult });
    } catch (error) {
      setFile(null);
      setMessage(errorText(error));
    }
  };

  return <div className="space-y-6">
    <h1 className="block w-full rounded-md bg-[#f5ecd9] px-4 py-2 text-2xl font-bold text-blue-900" data-testid="text-page-title">Наборы</h1>
    {message && <p role="status" className="rounded-md border bg-muted/40 px-3 py-2 text-sm" data-testid="status-sets">{message}</p>}

    <div className="flex flex-wrap items-center gap-2">
      <Button onClick={() => open(null)} data-testid="button-add-set">Добавить набор</Button>
      <Button variant="outline" onClick={downloadTemplate} disabled={!products.data || !targets.data} data-testid="button-set-template">Скачать шаблон</Button>
      <Button variant="outline" asChild>
        <label className="cursor-pointer">Загрузить из Excel
          <input type="file" accept=".xlsx,.xls" className="hidden" data-testid="input-set-file"
            onChange={(event) => { void readFile(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
      </Button>
      <label className="ml-auto flex items-center gap-2 text-sm"><Checkbox checked={showArchived} onCheckedChange={(value) => setShowArchived(value === true)} /> Показывать архив</label>
    </div>

    {catalog.isLoading ? <p className="text-sm text-muted-foreground">Загрузка…</p>
      : catalog.isError ? <p className="text-sm text-destructive">{errorText(catalog.error)}</p>
      : !sets.length ? <p className="rounded-md border p-6 text-center text-sm text-muted-foreground">Наборов пока нет. Добавьте набор или загрузите из Excel.</p>
      : <div className="grid gap-3 md:grid-cols-2">{sets.filter((set) => showArchived || !set.archived).map((set) => {
        const version = latest(set);
        return <section key={set.id} className="rounded-lg border bg-card p-4" data-testid={`card-set-${set.id}`}>
          <div className="flex items-start justify-between gap-2">
            <div><h2 className="font-semibold">{set.name}</h2><p className="text-xs text-muted-foreground">{set.deliveryType}{set.archived ? " · в архиве" : ""}{version ? ` · состав с ${dateRu(version.validFrom)}` : ""}{set.versions.length > 1 ? ` · версий: ${set.versions.length}` : ""}</p></div>
            <b className="whitespace-nowrap text-sm">{rub(version?.items.reduce((sum, item) => sum + item.price * item.quantity, 0) ?? 0)}</b>
          </div>
          <ul className="mt-2 text-sm">{version?.items.map((item) => <li key={item.productId}>{item.name} × {item.quantity} {item.unit} <span className="text-muted-foreground">по {rub(item.price)}</span></li>)}</ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => open(set)}>Изменить</Button>
            <Button size="sm" variant="outline" onClick={() => open(set, true)}>Копировать</Button>
            <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => update.mutate({ id: set.id, data: { archived: !set.archived } }, { onSuccess: refresh, onError: (error) => setMessage(errorText(error)) })}>{set.archived ? "Вернуть из архива" : "В архив"}</Button>
          </div>
        </section>;
      })}</div>}

    <section className="space-y-3 rounded-lg border bg-card p-4">
      <h2 className="font-semibold">Назначение наборов</h2>
      <p className="text-xs text-muted-foreground">Назначение объекту важнее назначения клиенту.</p>
      <div className="grid gap-3 md:grid-cols-4">
        <div><Label>Набор</Label><select className={select} value={assignment.setId} onChange={(e) => setAssignment({ ...assignment, setId: e.target.value })} data-testid="select-assign-set"><option value="">Выберите набор…</option>{activeSets.map((set) => <option key={set.id} value={set.id}>{set.name} ({set.deliveryType})</option>)}</select></div>
        <div><Label>Кому</Label><select className={select} value={assignment.target} onChange={(e) => setAssignment({ ...assignment, target: e.target.value as "client" | "sites" })} data-testid="select-assign-target"><option value="client">Клиенту</option><option value="sites">Выбранным объектам</option></select></div>
        <div><Label>Клиент</Label><select className={select} value={assignment.clientId} onChange={(e) => { setAssignment({ ...assignment, clientId: e.target.value }); setSiteIds([]); }} data-testid="select-assign-client"><option value="">{assignment.target === "client" ? "Выберите клиента…" : "Все клиенты"}</option>{(targets.data?.clients ?? []).map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}</select></div>
        <div><Label>Действует с</Label><Input type="date" min={START} value={assignment.validFrom} onChange={(e) => setAssignment({ ...assignment, validFrom: e.target.value })} data-testid="input-assign-date" /></div>
      </div>
      {assignment.target === "sites" && <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input className="max-w-xs" placeholder="Название, код магазина или куст" value={siteSearch} onChange={(e) => setSiteSearch(e.target.value)} />
          <Button size="sm" variant="outline" onClick={() => setSiteIds([...new Set([...siteIds, ...foundSites.map((site) => site.id)])])}>Выбрать все найденные ({foundSites.length})</Button>
          <Button size="sm" variant="ghost" onClick={() => setSiteIds([])}>Снять выбор ({siteIds.length})</Button>
        </div>
        <div className="max-h-52 overflow-y-auto rounded-md border p-2">{foundSites.slice(0, 200).map((site) => <label key={site.id} className="flex items-center gap-2 py-1 text-sm"><Checkbox checked={siteIds.includes(site.id)} onCheckedChange={(value) => setSiteIds(value === true ? [...siteIds, site.id] : siteIds.filter((id) => id !== site.id))} />{site.name}<span className="text-xs text-muted-foreground">{site.clientName} · {site.branch}</span></label>)}{foundSites.length > 200 && <p className="text-xs text-muted-foreground">Показаны первые 200, уточните поиск.</p>}</div>
      </div>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!chosenSet || assign.isPending || (assignment.target === "client" ? !assignment.clientId : !siteIds.length)} onClick={() => chosenSet && doAssign(chosenSet.id, chosenSet.deliveryType as Draft["deliveryType"])} data-testid="button-assign-set">Назначить</Button>
        {(["коробочка", "открывашка"] as const).map((type) => <Button key={type} variant="ghost" disabled={assign.isPending || (assignment.target === "client" ? !assignment.clientId : !siteIds.length)} onClick={() => doAssign(null, type)}>Снять набор: {type}</Button>)}
      </div>
      {assign.isError && <p className="text-sm text-destructive">{errorText(assign.error)}</p>}
      <div className="max-h-72 overflow-y-auto">
        <table className="w-full text-left text-sm"><thead className="text-muted-foreground"><tr><th className="py-1">Кому</th><th>Тип</th><th>Набор</th><th>С даты</th></tr></thead>
          <tbody>{(catalog.data?.assignments ?? []).map((row) => <tr key={row.id} className="border-t"><td className="py-1">{row.target}{row.siteId ? " (объект)" : ""}</td><td>{row.deliveryType}</td><td>{row.setName ?? "снят"}</td><td>{dateRu(row.validFrom)}</td></tr>)}</tbody></table>
      </div>
    </section>

    <Dialog open={!!file} onOpenChange={(value) => { if (!value && !importSets.isPending) setFile(null); }}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
        <DialogHeader><DialogTitle>{result?.saved ? "Загрузка завершена" : "Проверка файла"}</DialogTitle></DialogHeader>
        {importSets.isPending && <p className="text-sm">Проверяю…</p>}
        {importSets.isError && <p className="text-sm text-destructive">{errorText(importSets.error)}</p>}
        {result && <div className="space-y-3 text-sm">
          {result.missingProducts.length > 0 && <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-950" data-testid="list-missing-products"><b>Не найдены в справочнике: {result.missingProducts.length}</b><ul className="list-disc pl-5">{result.missingProducts.map((item) => <li key={item.row}>{item.product} — строка {item.row}, набор «{item.set}»</li>)}</ul></div>}
          {result.errors.length > 0 && <ul className="list-disc pl-5 text-destructive">{result.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
          <div><b>Наборы</b><ul>{result.sets.map((set) => <li key={set.name}>{set.name} ({set.deliveryType}), товаров: {set.itemCount}, с {dateRu(set.validFrom)} — {STATUS[set.status]}</li>)}</ul></div>
          <div><b>Назначения</b><ul className="max-h-48 overflow-y-auto">{result.assignments.map((row, index) => <li key={index}>{row.set} → {row.target}, с {dateRu(row.validFrom)}</li>)}</ul></div>
        </div>}
        <DialogFooter>
          <Button variant="outline" onClick={() => setFile(null)}>Закрыть</Button>
          {result && !result.saved && <Button disabled={importSets.isPending || (!result.sets.some((set) => set.status !== "skipped") && !result.assignments.length)} onClick={() => file && importSets.mutate({ data: { ...file, dryRun: false } }, { onSuccess: (data) => { setResult(data); refresh(); } })} data-testid="button-confirm-set-import">Записать то, что прошло проверку</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={!!draft} onOpenChange={(value) => { if (!value) setDraft(null); }}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
        <DialogHeader><DialogTitle>{draft?.id ? "Изменить набор" : "Новый набор"}</DialogTitle></DialogHeader>
        {draft && <div className="space-y-3">
          <div><Label>Название</Label><Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} data-testid="input-set-name" /></div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label>Тип поставки</Label><select className={select} disabled={!!draft.id} value={draft.deliveryType} onChange={(e) => setDraft({ ...draft, deliveryType: e.target.value as Draft["deliveryType"] })} data-testid="select-set-type"><option value="коробочка">коробочка</option><option value="открывашка">открывашка</option></select></div>
            <div><Label>Состав действует с</Label><Input type="date" min={START} value={draft.validFrom} onChange={(e) => setDraft({ ...draft, validFrom: e.target.value })} data-testid="input-set-date" /></div>
          </div>
          {draft.items.map((item, index) => <div key={index} className="flex items-center gap-2">
            <select className={select} value={item.productId} onChange={(e) => setDraft({ ...draft, items: draft.items.map((row, i) => i === index ? { ...row, productId: e.target.value } : row) })} data-testid={`select-set-product-${index}`}><option value="">Выберите товар…</option>{(products.data ?? []).map((product) => <option key={product.id} value={product.id}>{product.name} — {product.sku} — {rub(product.price)}</option>)}</select>
            <Input className="w-24" type="number" min="0.01" step="0.01" value={item.quantity} onChange={(e) => setDraft({ ...draft, items: draft.items.map((row, i) => i === index ? { ...row, quantity: e.target.value } : row) })} data-testid={`input-set-quantity-${index}`} />
            <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, items: draft.items.filter((_, i) => i !== index) })}>Убрать</Button>
          </div>)}
          <Button size="sm" variant="outline" onClick={() => setDraft({ ...draft, items: [...draft.items, { productId: "", quantity: "1" }] })}>Добавить товар</Button>
          <p className="text-sm">Итого по сегодняшним ценам карточек: <b>{rub(draftTotal)}</b></p>
          {(create.isError || update.isError) && <p className="text-sm text-destructive">{errorText(create.error ?? update.error)}</p>}
        </div>}
        <DialogFooter><Button onClick={save} disabled={create.isPending || update.isPending} data-testid="button-save-set">Сохранить</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
