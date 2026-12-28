import { describe, expect, it } from "vitest";
import { ApiError, extractApiError } from "@workspace/api-client-react";
import { apiErrorBlockers, apiErrorMessage } from "@/lib/order-api-errors";
import { serverBulkErrors } from "@/lib/stock-import";

const failure = (data: unknown) => new ApiError(
  new Response(null, { status: 409 }), data, { method: "POST", url: "/api/test" },
);

describe("Сообщения заказов и импорта", () => {
  it("показывает problem detail и сохраняет список блокирующих заказов", () => {
    const blockers = [{ orderId: "order-1", reason: "Нет акта" }];
    const error = failure({ detail: "Не все заказы завершены", blockers });
    expect(apiErrorMessage(error)).toBe("Не все заказы завершены");
    expect(apiErrorBlockers(error)).toEqual(blockers);
    expect(apiErrorBlockers(failure(null))).toEqual([]);
  });
  it("сохраняет резервные сообщения", () => {
    expect(apiErrorMessage(new Error("Сбой сети"))).toBe("Сбой сети");
    expect(apiErrorMessage(null)).toBe("Неизвестная ошибка");
  });
  it("импорт сохраняет текст общего отказа и подробные ошибки строк", () => {
    expect(serverBulkErrors(extractApiError(failure({ detail: "Импорт отклонён" })))).toEqual([
      { rowNumber: null, message: "Импорт отклонён" },
    ]);
    expect(serverBulkErrors(extractApiError(failure({
      error: "Ошибка импорта", errors: [{ row: 1, field: "sku", error: "Дубликат" }],
    })))).toEqual([{ rowNumber: 2, message: "sku: Дубликат" }]);
    expect(serverBulkErrors(new Error("Сбой сети"))).toEqual([{ rowNumber: null, message: "Сбой сети" }]);
  });
});
