import { useEffect, useState } from "react";
import {
  getGetDeliveryCompositionQueryKey, useGetDeliveryComposition, useListProductSets, useSetDeliveryComposition,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const errorText = (error: unknown) =>
  (error as { data?: { error?: string } } | null)?.data?.error ?? "Не получилось";

/** Правка состава одной выполненной доставки: другой набор или количества. */
export function DeliveryCompositionDialog({ deliveryId, onClose, onSaved }: {
  deliveryId: string; onClose: () => void; onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const composition = useGetDeliveryComposition(deliveryId);
  const catalog = useListProductSets();
  const save = useSetDeliveryComposition();
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const data = composition.data;
  useEffect(() => {
    if (data) setQuantities(Object.fromEntries(data.items.map((item) => [item.productId, String(item.quantity)])));
  }, [data]);

  const change = (body: { setId: string | null; items: { productId: string; quantity: number }[] | null }, close: boolean) =>
    save.mutate({ id: deliveryId, data: body }, { onSuccess: (next) => {
      queryClient.setQueryData(getGetDeliveryCompositionQueryKey(deliveryId), next);
      onSaved();
      if (close) onClose();
    } });
  const sets = (catalog.data?.sets ?? []).filter((set) => !set.archived && set.deliveryType === data?.deliveryType);

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader><DialogTitle>Состав доставки{data ? `: ${data.siteName}` : ""}</DialogTitle></DialogHeader>
      {composition.isLoading && <p className="text-sm">Загрузка…</p>}
      {composition.isError && <p className="text-sm text-destructive">{errorText(composition.error)}</p>}
      {data && <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">{data.deliveryType} · {data.actualDate.split("-").reverse().join(".")} · набор: {data.setName ?? "не назначен"}{data.overridden ? " · изменён в доставке" : ""}</p>
        <label className="block">Заменить набор
          <select className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2" value="" disabled={save.isPending}
            onChange={(e) => e.target.value && change({ setId: e.target.value, items: null }, false)} data-testid="select-composition-set">
            <option value="">Выберите набор…</option>{sets.map((set) => <option key={set.id} value={set.id}>{set.name}</option>)}
          </select>
        </label>
        {data.items.map((item) => <div key={item.productId} className="flex items-center gap-2">
          <span className="flex-1">{item.name} <span className="text-muted-foreground">по {item.price.toLocaleString("ru-RU")} ₽</span></span>
          <Input className="w-24" type="number" min="0" step="0.01" value={quantities[item.productId] ?? ""} onChange={(e) => setQuantities({ ...quantities, [item.productId]: e.target.value })} data-testid={`input-composition-${item.productId}`} />
        </div>)}
        {data.items.length > 0 && <p className="text-xs text-muted-foreground">0 — товар не попадёт в счёт по этой доставке.</p>}
        {save.isError && <p className="text-destructive">{errorText(save.error)}</p>}
      </div>}
      <DialogFooter>
        {data?.overridden && <Button variant="outline" disabled={save.isPending} onClick={() => change({ setId: null, items: null }, false)}>Вернуть как в наборе</Button>}
        <Button disabled={!data?.items.length || save.isPending} data-testid="button-save-composition" onClick={() => data && change({
          setId: data.overridden ? data.setId : null,
          items: data.items.map((item) => ({ productId: item.productId, quantity: Number(quantities[item.productId]) || 0 })),
        }, true)}>Сохранить количество</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
