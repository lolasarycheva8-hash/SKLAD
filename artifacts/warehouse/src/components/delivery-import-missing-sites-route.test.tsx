import "./select-jsdom-compat";
import React from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Route, Router, Switch } from "wouter";
import * as XLSX from "xlsx";

// Сквозной маршрут между реальными страницами доставок и объектов:
// отчёт импорта -> форма объекта по query-параметрам -> возврат к импорту.
const mocks = vi.hoisted(() => ({
  createBulk: vi.fn(),
  replaceBulk: vi.fn(),
  createSite: vi.fn(),
  createSiteOptions: undefined as any,
  listDeliveriesQuery: vi.fn(),
  toast: vi.fn(),
  lookupSites: [] as Record<string, unknown>[],
}));

function lookupSite(id: string, name: string) {
  return {
    id,
    name,
    address: `Адрес ${name}`,
    branch: "",
    manager: "",
    deliveryType: "",
    driverUserId: "driver-1",
    driver: "Иван Водитель",
    client: "",
    isClosed: false,
  };
}

// Административные блоки со своими запросами проверяются отдельно.
vi.mock("@/components/schedule-excel-update", () => ({ ScheduleExcelUpdate: () => null }));
vi.mock("@/components/delivery-act-filename-repair", () => ({ DeliveryActFilenameRepairButton: () => null }));

vi.mock("@workspace/api-client-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/api-client-react")>();
  const mutation = () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() });
  const listQuery = (data: unknown) => () => ({
    data,
    isLoading: false,
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: vi.fn().mockResolvedValue({ data, isError: false }),
  });
  const drivers = [{ id: "driver-1", name: "Иван Водитель", email: "driver@example.test" }];
  return {
    ...actual,
    // Доставки
    useGetDeliveryScheduleImportStatus: () => ({
      data: { imported: false, canImport: true },
      isError: false,
    }),
    useApproveDeliveryAct: mutation,
    useCreateDelivery: mutation,
    useCreateDeliveriesBulk: () => ({ isPending: false, mutate: mocks.createBulk }),
    useReplaceDeliveriesBulk: () => ({ isPending: false, mutate: mocks.replaceBulk }),
    useDeleteDelivery: mutation,
    useRestoreDelivery: mutation,
    useUpdateDeliveriesBulk: mutation,
    useRescheduleDelivery: mutation,
    useUpdateDelivery: mutation,
    useListDeliveries: (params: { month: string; archived: boolean }) => {
      mocks.listDeliveriesQuery(params);
      return listQuery([])();
    },
    useListDeliverySiteLookup: () => listQuery([...mocks.lookupSites])(),
    useListDrivers: listQuery(drivers),
    useListDeliveryTypeLookup: listQuery([]),
    // Объекты
    useListSites: listQuery([]),
    useListSiteBranchLookup: listQuery([]),
    useCreateSite: (options: unknown) => {
      mocks.createSiteOptions = options;
      return { isPending: false, mutate: mocks.createSite };
    },
    useCreateSitesBulk: mutation,
    useUpdateSite: mutation,
    useDeleteSite: mutation,
    useReopenSite: mutation,
    useListTradeNames: listQuery([]),
    useListOrderClientLookup: listQuery([]),
    useCreateTradeName: mutation,
    useDeleteTradeName: mutation,
    useGetLegacyDriverAssignments: () => ({ data: [] }),
    useListSiteChangeRequests: () => ({ data: [] }),
    useApproveSiteChangeRequest: mutation,
    useRejectSiteChangeRequest: mutation,
    useListDeliveryTypes: () => ({ data: [] }),
  };
});

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@/hooks/use-permissions", () => ({
  isLogisticianRole: (role: string) => role === "logistician" || role === "manager",
  usePermissions: () => ({
    user: { id: "admin-1", role: "admin" },
    canEdit: () => true,
    isAdmin: true,
    canApproveDeliveryActs: false,
  }),
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/components/delivery-photos-dialog", () => ({ DeliveryPhotosDialog: () => null }));
vi.mock("@/components/close-site-dialog", () => ({ CloseSiteDialog: () => null }));
vi.mock("@/components/legacy-driver-mapping-dialog", () => ({
  LegacyDriverMappingDialog: () => null,
}));

import Deliveries from "@/pages/deliveries";
import Sites from "@/pages/sites";

Object.assign(HTMLElement.prototype, {
  hasPointerCapture: () => false,
  setPointerCapture: () => {},
  releasePointerCapture: () => {},
  scrollIntoView: () => {},
});

const MISSING = ["Новый объект Гамма", "Новый объект Дельта"];

function buildImportFile(): File {
  const row = (name: string, day: number, month = 8) => ({
    Объект: name,
    Водитель: "Иван Водитель",
    "Email водителя": "driver@example.test",
    "Плановая дата": new Date(Date.UTC(2026, month, day)),
  });
  const worksheet = XLSX.utils.json_to_sheet([
    row("Объект Альфа", 15),
    row(MISSING[0], 16),
    row(MISSING[1], 17),
    row("Объект Альфа", 2, 9),
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "График");
  const bytes = XLSX.write(workbook, {
    bookType: "xlsx",
    type: "array",
    cellDates: true,
  }) as ArrayBuffer;
  const file = new File([bytes], "график-доставок.xlsx", {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.slice(0) });
  return file;
}

function App() {
  return (
    <Router>
      <Switch>
        <Route path="/deliveries" component={Deliveries} />
        <Route path="/sites" component={Sites} />
      </Switch>
    </Router>
  );
}

function currentSearch() {
  return new URLSearchParams(window.location.search);
}

beforeEach(() => {
  mocks.lookupSites = [lookupSite("site-alpha", "Объект Альфа")];
  mocks.createSite.mockImplementation(({ data }: { data: { name: string } }) => {
    mocks.lookupSites.push(lookupSite(`site-${mocks.lookupSites.length}`, data.name));
  });
  window.localStorage.clear();
  window.history.replaceState({}, "", "/deliveries?month=2026-09");
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
});

it("ведёт от отчёта с отсутствующим объектом к форме и обратно к тому же месяцу и режиму без частичного импорта", async () => {
  const user = userEvent.setup();
  render(<App />);

  // 1. Отчёт импорта с отсутствующими объектами в режиме «Добавить из файла».
  expect((screen.getByTestId("input-month-selector") as HTMLSelectElement).value).toBe("09");
  await user.click(screen.getByTestId("button-add-deliveries-from-file"));
  await user.upload(screen.getByTestId("input-import-deliveries"), buildImportFile());
  await screen.findByRole("heading", { name: "Перед загрузкой будут пропущены строки: 3" });
  expect(screen.getAllByText("Объект не найден в справочнике")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "Загрузить остальные" })).toBeNull();

  // 2. Переход открывает форму нового объекта по query-параметрам.
  await user.click(screen.getByRole("button", { name: "Добавить отсутствующие объекты" }));
  await waitFor(() => expect(window.location.pathname).toBe("/sites"));
  const dialog = await screen.findByRole("dialog");
  expect((within(dialog).getByTestId("input-site-name") as HTMLInputElement).value).toBe(MISSING[0]);
  await waitFor(() => expect(currentSearch().get("add")).toBeNull());
  expect(currentSearch().get("fromDeliveryImport")).toBe("1");
  expect(currentSearch().get("month")).toBe("2026-09");
  expect(currentSearch().get("importMode")).toBe("add");
  expect(currentSearch().getAll("missingSite")).toEqual(MISSING);
  expect(screen.getByTestId("sites-delivery-import-hint").textContent).toContain(
    "повторно выберите исходный Excel-файл",
  );

  // Сохраняем оба объекта: форма переходит к следующему, URL сохраняет месяц и режим.
  for (const [index, name] of MISSING.entries()) {
    act(() => {
      mocks.createSite({ data: { name } });
      mocks.createSiteOptions.mutation.onSuccess();
    });
    await waitFor(() =>
      expect(currentSearch().getAll("missingSite")).toEqual(MISSING.slice(index + 1)),
    );
    expect(currentSearch().get("month")).toBe("2026-09");
    expect(currentSearch().get("importMode")).toBe("add");
  }
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // 3. Возврат в тот же месяц с подсказкой повторно выбрать Excel.
  await user.click(screen.getByTestId("button-return-to-delivery-import"));
  await waitFor(() => expect(window.location.pathname).toBe("/deliveries"));
  expect(Object.fromEntries(currentSearch())).toEqual({
    resumeImport: "1",
    importMode: "add",
    month: "2026-09",
  });
  expect((screen.getByTestId("input-month-selector") as HTMLSelectElement).value).toBe("09");
  expect((screen.getByTestId("input-year-selector") as HTMLInputElement).value).toBe("2026");
  expect(mocks.listDeliveriesQuery).toHaveBeenLastCalledWith(
    expect.objectContaining({ month: "2026-09" }),
  );
  const hint = screen.getByTestId("delivery-import-resume-hint");
  expect(hint.textContent).toContain("повторно выберите исходный Excel-файл");

  // 4. До повторного выбора файла ни add, ни replace не отправлены.
  expect(mocks.createBulk).not.toHaveBeenCalled();
  expect(mocks.replaceBulk).not.toHaveBeenCalled();

  // Повторный выбор того же файла идёт в сохранённом режиме add.
  await user.click(screen.getByTestId("button-resume-delivery-import"));
  await user.upload(screen.getByTestId("input-import-deliveries"), buildImportFile());
  await screen.findByRole("heading", { name: "Перед загрузкой будут пропущены строки: 1" });
  expect(screen.queryByTestId("delivery-import-resume-hint")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Загрузить остальные" }));
  expect(mocks.replaceBulk).not.toHaveBeenCalled();
  expect(mocks.createBulk).toHaveBeenCalledOnce();
  expect(
    mocks.createBulk.mock.calls[0][0].data.items.map(
      (item: { plannedDate: string }) => item.plannedDate,
    ),
  ).toEqual(["2026-09-15", "2026-09-16", "2026-09-17"]);
});
