import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetOrderQueryKey,
  getListDeliveriesQueryKey,
  getListOrdersQueryKey,
  useListDeliveries,
  useReviewAdditionalOrder,
  type Delivery,
} from "@workspace/api-client-react";
import { Check, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { invalidateDeliveryWorkspaceQueries } from "@/lib/delivery-query-invalidation";
import {
  assignablePrimaryDeliveries,
  currentAndNextMoscowMonths,
} from "@/lib/additional-delivery-selection";

const dateFormatter = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

type ReviewableDelivery = Pick<
  Delivery,
  | "id"
  | "siteId"
  | "orderId"
  | "parentDeliveryId"
  | "plannedDate"
  | "additionalOrderStatus"
  | "confirmReason"
  | "rejectReason"
>;

export function AdditionalOrderReviewPanel({
  delivery,
  canReview,
  compact = false,
}: {
  delivery: ReviewableDelivery;
  canReview: boolean;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false);
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [rejectReasonError, setRejectReasonError] = useState<string | null>(null);
  const [targetDeliveryId, setTargetDeliveryId] = useState("");
  const [currentMonth, nextMonth] = currentAndNextMoscowMonths();
  const loadCandidates =
    confirmDialogOpen &&
    canReview &&
    delivery.additionalOrderStatus === "pending_confirmation";
  const currentDeliveries = useListDeliveries(
    { month: currentMonth, siteId: delivery.siteId },
    {
      query: {
        enabled: loadCandidates,
        queryKey: getListDeliveriesQueryKey({ month: currentMonth, siteId: delivery.siteId }),
      },
    },
  );
  const nextDeliveries = useListDeliveries(
    { month: nextMonth, siteId: delivery.siteId },
    {
      query: {
        enabled: loadCandidates,
        queryKey: getListDeliveriesQueryKey({ month: nextMonth, siteId: delivery.siteId }),
      },
    },
  );
  const candidateDeliveries = assignablePrimaryDeliveries(
    [...(currentDeliveries.data ?? []), ...(nextDeliveries.data ?? [])],
    delivery.siteId,
    [currentMonth, nextMonth],
  );
  const deliveriesLoading = currentDeliveries.isLoading || nextDeliveries.isLoading;
  const deliveriesError = currentDeliveries.isError || nextDeliveries.isError;
  useEffect(() => {
    if (!confirmDialogOpen) return;
    const currentParentIsAssignable = candidateDeliveries.some(
      (candidate) => candidate.id === delivery.parentDeliveryId,
    );
    setTargetDeliveryId((prev) => {
      if (prev && candidateDeliveries.some((candidate) => candidate.id === prev)) {
        return prev;
      }
      return currentParentIsAssignable ? delivery.parentDeliveryId ?? "" : "";
    });
  }, [
    confirmDialogOpen,
    delivery.id,
    delivery.parentDeliveryId,
    currentDeliveries.data,
    nextDeliveries.data,
  ]);

  const review = useReviewAdditionalOrder({
    mutation: {
      onSuccess: () => {
        invalidateDeliveryWorkspaceQueries(queryClient);
        queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
        if (delivery.orderId) {
          queryClient.invalidateQueries({
            queryKey: getGetOrderQueryKey(delivery.orderId),
          });
        }
        setConfirmDialogOpen(false);
        setRejectDialogOpen(false);
        setRejectReason("");
        setRejectReasonError(null);
        toast({
          title: "Решение по допзаказу сохранено",
          variant: "default",
        });
      },
      onError: (error) => {
        toast({
          title: "Не удалось сохранить решение",
          description: error.message,
          variant: "destructive",
        });
      },
    },
  });

  const status = delivery.additionalOrderStatus;
  if (!status) return null;

  const badge =
    status === "pending_confirmation" ? (
      <Badge variant="outline" className="border-amber-500 text-amber-800">
        На подтверждении
      </Badge>
    ) : status === "confirmed" ? (
      <Badge variant="outline" className="border-emerald-600 text-emerald-700">
        Подтверждён
      </Badge>
    ) : (
      <Badge variant="outline" className="border-destructive text-destructive">
        Отклонён
      </Badge>
    );

  return (
    <div
      className={compact ? "mt-2 space-y-2" : "mt-1 space-y-2"}
      data-testid={`additional-order-review-${delivery.id}`}
    >
      <div>{badge}</div>
      {status === "pending_confirmation" && delivery.confirmReason && (
        <p className="max-w-md whitespace-pre-line text-xs text-amber-900 dark:text-amber-200">
          {delivery.confirmReason}
        </p>
      )}
      {status === "rejected" && delivery.rejectReason && (
        <p
          className="max-w-md whitespace-pre-line text-xs text-destructive"
          data-testid={`text-reject-reason-${delivery.id}`}
        >
          Причина отклонения: {delivery.rejectReason}
        </p>
      )}
      {status === "pending_confirmation" && canReview && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1"
            disabled={review.isPending}
            onClick={() => {
              setTargetDeliveryId("");
              setConfirmDialogOpen(true);
            }}
            data-testid={`button-confirm-additional-order-${delivery.id}`}
          >
            {review.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            Подтвердить
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 gap-1 border-destructive/50 text-destructive hover:bg-destructive/10"
            disabled={review.isPending}
            onClick={() => {
              setRejectReason("");
              setRejectReasonError(null);
              setRejectDialogOpen(true);
            }}
            data-testid={`button-reject-additional-order-${delivery.id}`}
          >
            <X className="h-3.5 w-3.5" />
            Отклонить
          </Button>
        </div>
      )}
      <Dialog
        open={confirmDialogOpen}
        onOpenChange={(open) => {
          if (!review.isPending) setConfirmDialogOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Подтвердить допзаказ</DialogTitle>
            <DialogDescription>
              Выберите доставку этого магазина за текущий или следующий месяц. Допзаказ получит её дату и водителя.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`confirm-delivery-${delivery.id}`}>Доставка для допзаказа</Label>
            <Select
              value={targetDeliveryId}
              onValueChange={setTargetDeliveryId}
              disabled={deliveriesLoading || deliveriesError || review.isPending}
            >
              <SelectTrigger
                id={`confirm-delivery-${delivery.id}`}
                data-testid={`select-confirm-delivery-${delivery.id}`}
              >
                <SelectValue
                  placeholder={deliveriesLoading ? "Загрузка доставок…" : "Выберите доставку"}
                />
              </SelectTrigger>
              <SelectContent>
                {candidateDeliveries.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.plannedDate
                      ? dateFormatter.format(new Date(`${candidate.plannedDate.slice(0, 10)}T00:00:00`))
                      : "Без даты"}
                    {" — "}
                    {candidate.driver || "Водитель не назначен"}
                    {candidate.status === "overdue" ? " — просрочена" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {deliveriesError && (
              <p className="text-xs text-destructive" role="alert">
                Не удалось загрузить доставки магазина.
              </p>
            )}
            {!deliveriesLoading && !deliveriesError && candidateDeliveries.length === 0 && (
              <p className="text-xs text-muted-foreground">
                Нет невыполненных доставок за текущий и следующий месяц.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={review.isPending}
              onClick={() => setConfirmDialogOpen(false)}
            >
              Отмена
            </Button>
            <Button
              type="button"
              disabled={
                review.isPending ||
                !candidateDeliveries.some((candidate) => candidate.id === targetDeliveryId) ||
                deliveriesLoading ||
                deliveriesError
              }
              onClick={() =>
                review.mutate({
                  id: delivery.id,
                  data: { decision: "confirm", targetDeliveryId },
                })
              }
              data-testid={`button-submit-confirm-additional-order-${delivery.id}`}
            >
              {review.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Подтвердить
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={rejectDialogOpen}
        onOpenChange={(open) => {
          if (!review.isPending) setRejectDialogOpen(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Отклонить допзаказ?</AlertDialogTitle>
            <AlertDialogDescription>
              Заказ останется в истории с пометкой «Отклонён» и не попадёт в маршрут водителя.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`reject-reason-${delivery.id}`}>Причина отклонения</Label>
            <Textarea
              id={`reject-reason-${delivery.id}`}
              value={rejectReason}
              maxLength={1000}
              rows={3}
              placeholder="Например: товар уже привезли в основной доставке"
              disabled={review.isPending}
              onChange={(event) => {
                setRejectReason(event.target.value);
                if (rejectReasonError) setRejectReasonError(null);
              }}
              data-testid={`input-reject-reason-${delivery.id}`}
            />
            {rejectReasonError && (
              <p className="text-xs text-destructive">{rejectReasonError}</p>
            )}
            <p className="text-xs text-muted-foreground">
              Причину увидит бот и передаст её в чат.
            </p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={review.isPending}>
              Вернуться
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={review.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault();
                const reason = rejectReason.trim();
                if (!reason) {
                  setRejectReasonError("Укажите причину отклонения");
                  return;
                }
                review.mutate({
                  id: delivery.id,
                  data: { decision: "reject", rejectReason: reason },
                });
              }}
            >
              {review.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Отклонить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
