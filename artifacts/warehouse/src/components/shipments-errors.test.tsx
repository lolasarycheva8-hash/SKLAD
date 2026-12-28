import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@workspace/api-client-react";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  create: undefined as any,
  remove: undefined as any,
}));
vi.mock("@workspace/api-client-react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workspace/api-client-react")>(),
  useListShipments: () => ({ data: [] }),
  useListShipmentOrderLookup: () => ({ data: [] }),
  useListShipmentSiteLookup: () => ({ data: [] }),
  useListDrivers: () => ({ data: [] }),
  useGetShipment: () => ({ data: undefined }),
  useGetShipmentOrderLookup: () => ({ data: undefined }),
  useCreateShipment: (options: any) => {
    mocks.create = options.mutation;
    return { mutate: vi.fn() };
  },
  useDeleteShipment: (options: any) => {
    mocks.remove = options.mutation;
    return { mutate: vi.fn() };
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/hooks/use-permissions", () => ({
  usePermissions: () => ({ canEdit: () => true, isAdmin: true }),
}));

import Shipments from "@/pages/shipments";

afterEach(cleanup);
describe.each(["create", "remove"] as const)("Ошибка отгрузки: %s", (key) => {
  it.each([
    [{ error: "Недостаточно товара" }, "Недостаточно товара"],
    [{ title: "Конфликт", detail: "Заказ уже оплачен" }, "Конфликт — Заказ уже оплачен"],
    ["Временно недоступно", "Временно недоступно"],
  ])("сохраняет серверный текст %j", (data, message) => {
    render(<Shipments />);
    act(() => mocks[key].onError(new ApiError(
      new Response(null, { status: 409 }), data, { method: "POST", url: "/api/shipments" },
    )));
    expect(mocks.toast).toHaveBeenCalledWith({
      title: "Ошибка", description: message, variant: "destructive",
    });
  });
  it("сохраняет сообщение сетевой ошибки", () => {
    render(<Shipments />);
    act(() => mocks[key].onError(new Error("Сбой сети")));
    expect(mocks.toast).toHaveBeenCalledWith({
      title: "Ошибка", description: "Сбой сети", variant: "destructive",
    });
  });
});
