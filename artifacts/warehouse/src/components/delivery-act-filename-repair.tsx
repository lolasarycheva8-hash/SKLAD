import { useState } from "react";
import { FileCheck2 } from "lucide-react";
import { useRepairDeliveryActFilenames } from "@workspace/api-client-react";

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
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";

export function DeliveryActFilenameRepairButton() {
  const { toast } = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [resultOpen, setResultOpen] = useState(false);
  const repair = useRepairDeliveryActFilenames({
    mutation: {
      onSuccess: () => {
        setConfirmOpen(false);
        setResultOpen(true);
      },
      onError: (error) => {
        toast({
          title: "Не удалось исправить имена актов",
          description: error.message,
          variant: "destructive",
        });
      },
    },
  });

  const result = repair.data;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9"
        onClick={() => setConfirmOpen(true)}
        disabled={repair.isPending}
        data-testid="button-repair-delivery-act-filenames"
      >
        <FileCheck2 className="mr-2 h-4 w-4" />
        {repair.isPending ? "Исправление…" : "Исправить имена актов"}
      </Button>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Добавить расширения к именам актов?</AlertDialogTitle>
            <AlertDialogDescription>
              Изменятся только отображаемые имена актов, у которых нет известного
              расширения. Сами файлы, objectPath, даты, статусы и количество актов
              останутся без изменений. Тип будет определён по MIME-типу, а при
              необходимости — по первым байтам файла.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction
              disabled={repair.isPending}
              onClick={(event) => {
                event.preventDefault();
                repair.mutate();
              }}
              data-testid="button-confirm-repair-delivery-act-filenames"
            >
              Исправить имена
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={resultOpen} onOpenChange={setResultOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Исправление имён актов завершено</DialogTitle>
            <DialogDescription>
              Исправлено записей: {result?.repairedCount ?? 0}. Не удалось определить
              расширение: {result?.unresolvedCount ?? 0}.
            </DialogDescription>
          </DialogHeader>
          {result?.examples.length ? (
            <div className="space-y-2">
              <p className="text-sm font-medium">Примеры изменений</p>
              <ul className="space-y-1 text-sm">
                {result.examples.map((example, index) => (
                  <li key={index} className="break-all">
                    <span className="text-muted-foreground">{example.before}</span>
                    <span aria-hidden="true"> → </span>
                    <span>{example.after}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
