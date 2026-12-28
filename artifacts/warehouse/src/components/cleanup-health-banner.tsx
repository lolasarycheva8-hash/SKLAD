import { Link } from "wouter";
import { AlertTriangle } from "lucide-react";
import {
  getGetDeliveryUploadCleanupHealthQueryKey,
  useGetDeliveryUploadCleanupHealth,
} from "@workspace/api-client-react";
import { usePermissions } from "@/hooks/use-permissions";

export function CleanupHealthBanner() {
  const { isAdmin } = usePermissions();
  return isAdmin ? <AdminCleanupHealthBanner /> : null;
}

function AdminCleanupHealthBanner() {
  const { data } = useGetDeliveryUploadCleanupHealth({
    query: {
      queryKey: getGetDeliveryUploadCleanupHealthQueryKey(),
      refetchInterval: 60_000,
      refetchOnMount: "always",
      refetchOnWindowFocus: true,
    },
  });

  if (!data?.hasRepeatedFailures) return null;

  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive md:px-6"
      data-testid="banner-cleanup-repeated-failures"
    >
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>
        Автоматическая сверка файлов несколько раз завершилась с ошибкой.
        Неудачных попыток подряд: {data.consecutiveFailures}.
      </span>
      <Link
        href="/audit"
        className="font-medium underline underline-offset-2 hover:no-underline"
      >
        Подробнее в журнале действий
      </Link>
    </div>
  );
}
