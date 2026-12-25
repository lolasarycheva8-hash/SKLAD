import { ApiError } from "@workspace/api-client-react";
import React from "react";
import "./select-jsdom-compat";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  setLocation: vi.fn(),
  createSite: vi.fn(),
  createSiteOptions: undefined as any,
  createTradeName: vi.fn(),
  reopenSite: vi.fn(),
  createTradeNameOptions: undefined as any,
  deleteTradeNameOptions: undefined as any,
  toast: vi.fn(),
  isAdmin: false,
  role: "manager",
  canEditSites: false,
  search: "?clientId=client-1&clientName=%D0%9F%D0%B5%D1%80%D0%B2%D1%8B%D0%B9%20%D0%BA%D0%BB%D0%B8%D0%B5%D0%BD%D1%82",
  downloadTemplate: vi.fn(),
}));

vi.mock("@/lib/excel-import", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/excel-import")>(),
  downloadTemplate: mocks.downloadTemplate,
}));

vi.mock("@workspace/api-client-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/api-client-react")>();
  const mutation = () => ({
    isPending: false,
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
  });
  return {
    ...actual,
    getGetLegacyDriverAssignmentsQueryKey: () => ["legacy-drivers"],
    getListSiteChangeRequestsQueryKey: () => ["site-change-requests"],
    getListSitesQueryKey: () => ["sites"],
    getListSiteBranchLookupQueryKey: () => ["site-branch-lookup"],
    getListTradeNamesQueryKey: () => ["trade-names"],
    useApproveSiteChangeRequest: mutation,
    useCreateSite: (options: unknown) => {
      mocks.createSiteOptions = options;
      return ({
      isPending: false,
      mutate: mocks.createSite,
    });
    },
    useCreateSitesBulk: mutation,
    useCreateTradeName: (options: any) => {
      mocks.createTradeNameOptions = options;
      return ({
      isPending: false,
      mutate: vi.fn(),
      mutateAsync: mocks.createTradeName,
      });
    },
    useDeleteSite: mutation,
    useDeleteTradeName: (options: any) => {
      mocks.deleteTradeNameOptions = options;
      return mutation();
    },
    useGetLegacyDriverAssignments: () => ({ data: [] }),
    useListDeliveryTypes: () => ({ data: [{ id: "delivery-type-1", name: "коробочка" }] }),
    useListDrivers: () => ({ data: [], refetch: vi.fn().mockResolvedValue({ data: [], isError: false }) }),
    useListOrderClientLookup: () => ({
      data: [{ id: "client-1", name: "Первый клиент" }],
      isLoading: false,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [{ id: "client-1", name: "Первый клиент" }], isError: false }),
    }),
    useListSiteBranchLookup: () => ({
      data: [{ name: "Северный куст" }, { name: "Южный куст" }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    }),
    useListSiteChangeRequests: () => ({ data: [] }),
    useListSites: () => ({
      data: [
        site("linked-open", "Связанный открытый", "Первый клиент", "client-1"),
        site("other", "Чужой объект", "Второй клиент", "client-2"),
        site(
          "legacy-closed",
          "Старый закрытый",
          "\u00A0ПЕРВЫЙ\tКЛИЕНТ\u3000",
          null,
          true,
        ),
        site(
          "linked-closed",
          "Связанный закрытый",
          "Первый клиент",
          "client-1",
          true,
        ),
      ],
      isLoading: false,
    }),
    useListTradeNames: () => ({
      data: [{ id: "trade-name-1", name: "Магазин у дома" }],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    }),
    useRejectSiteChangeRequest: mutation,
    useReopenSite: () => ({
      isPending: false,
      mutate: mocks.reopenSite,
    }),
    useUpdateSite: mutation,
  };
});

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("wouter", () => ({
  useLocation: () => ["/sites", mocks.setLocation],
  useSearch: () => mocks.search,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/hooks/use-permissions", () => ({
  isLogisticianRole: (role: string) => role === "logistician" || role === "manager",
  usePermissions: () => ({
    canEdit: (section: string) => mocks.isAdmin || (section === "sites" && mocks.canEditSites),
    isAdmin: mocks.isAdmin,
    user: { role: mocks.role },
  }),
}));

vi.mock("@/components/close-site-dialog", () => ({
  CloseSiteDialog: () => null,
}));

vi.mock("@/components/legacy-driver-mapping-dialog", () => ({
  LegacyDriverMappingDialog: () => null,
}));

import Sites from "@/pages/sites";

Object.assign(HTMLElement.prototype, {
  hasPointerCapture: () => false,
  setPointerCapture: () => {},
  releasePointerCapture: () => {},
  scrollIntoView: () => {},
});

function site(
  id: string,
  name: string,
  client: string,
  clientId: string | null,
  isClosed = false,
) {
  return {
    id,
    name,
    address: "Тестовый адрес",
    branch: "Тестовый куст",
    customer: "",
    client,
    clientId,
    manager: "Менеджер",
    managerContact: "",
    director: "Руководитель",
    project: "Проект",
    driverUserId: null,
    driver: "Не назначен",
    deliveryType: "",
    closedFrom: isClosed ? "2026-09-01" : null,
    closureReason: isClosed ? "Тест" : null,
    closedBy: null,
    isClosed,
    createdAt: "2026-09-01T00:00:00.000Z",
  };
}

async function selectOption(
  testId: string,
  option: string,
) {
  fireEvent.keyDown(screen.getByTestId(testId), {
    key: "ArrowDown",
    code: "ArrowDown",
  });
  const optionNode = screen.getByRole("option", { name: option });
  fireEvent.keyDown(optionNode, { key: "Enter", code: "Enter" });
}

function fillRequiredSiteFields() {
  fireEvent.change(screen.getByTestId("input-site-name"), {
    target: { value: "Новый объект" },
  });
  fireEvent.change(screen.getByTestId("input-site-address"), {
    target: { value: "Новый адрес" },
  });
  fireEvent.change(screen.getByTestId("input-site-director"), {
    target: { value: "Новый руководитель" },
  });
  fireEvent.change(screen.getByTestId("input-site-project"), {
    target: { value: "Новый проект" },
  });
}

beforeEach(() => {
  mocks.createTradeName.mockReset();
  mocks.createTradeName.mockImplementation(
    async ({ data }: { data: { name: string } }) => ({
      id: "trade-name-created",
      name: data.name,
    }),
  );
});

afterEach(() => {
  cleanup();
  mocks.isAdmin = false;
  mocks.role = "manager";
  mocks.canEditSites = false;
  mocks.search = "?clientId=client-1&clientName=%D0%9F%D0%B5%D1%80%D0%B2%D1%8B%D0%B9%20%D0%BA%D0%BB%D0%B8%D0%B5%D0%BD%D1%82";
  mocks.setLocation.mockClear();
  mocks.reopenSite.mockClear();
});

it("показывает активные объекты клиента по умолчанию и сохраняет фильтр для архива", async () => {
  render(<Sites />);

  expect(
    (await screen.findByTestId("filter-sites-client")).textContent,
  ).toContain("Клиент: Первый клиент");
  await waitFor(() => {
    expect(screen.getByTestId("row-site-linked-open")).toBeTruthy();
  });
  expect(screen.queryByTestId("row-site-other")).toBeNull();
  expect(screen.queryByTestId("row-site-linked-closed")).toBeNull();
  expect(screen.queryByTestId("row-site-legacy-closed")).toBeNull();
  expect(screen.getByTestId("text-sites-count").textContent).toContain("1");

  fireEvent.click(screen.getByTestId("button-sites-archive"));
  expect(screen.getByTestId("row-site-linked-closed")).toBeTruthy();
  expect(screen.getByTestId("row-site-legacy-closed")).toBeTruthy();
  expect(screen.queryByTestId("row-site-linked-open")).toBeNull();
  expect(screen.queryByTestId("row-site-other")).toBeNull();
  expect(screen.getByTestId("filter-sites-client").textContent).toContain(
    "Клиент: Первый клиент",
  );
  expect(screen.getByTestId("text-sites-count").textContent).toContain("2");
});

it("администратор может вернуть архивный объект на обслуживание из строки", () => {
  mocks.isAdmin = true;
  mocks.role = "admin";
  render(<Sites />);

  fireEvent.click(screen.getByTestId("button-sites-archive"));
  fireEvent.click(screen.getByTestId("button-return-site-linked-closed"));

  expect(mocks.reopenSite).toHaveBeenCalledWith({ id: "linked-closed" });
  expect(screen.getByTestId("button-return-site-linked-closed").textContent).toContain(
    "Вернуть на обслуживание",
  );
});

it("не показывает администратору ручную привязку клиентов", () => {
  mocks.isAdmin = true;

  render(<Sites />);

  expect(
    screen.queryByTestId("button-open-site-client-mapping"),
  ).toBeNull();
  expect(screen.queryByText(/Привязка клиентов/)).toBeNull();
});

it("логист с доступом к объектам открывает общую форму, но не получает импорт и удаление", () => {
  mocks.role = "logistician";
  mocks.canEditSites = true;
  render(<Sites />);

  fireEvent.click(screen.getByTestId("button-add-site"));
  expect(screen.getByRole("dialog").textContent).toContain("Новый объект");
  expect(screen.getByTestId("input-site-name")).toBeTruthy();
  expect(screen.getByTestId("select-site-client")).toBeTruthy();
  expect(screen.getByTestId("button-submit-site")).toBeTruthy();
  expect(screen.queryByTestId("button-import-sites")).toBeNull();
  expect(screen.queryByTestId("button-delete-site-linked-open")).toBeNull();
});

it("логист может открыть добавление объекта по прямой ссылке", async () => {
  mocks.role = "logistician";
  mocks.canEditSites = true;
  mocks.search = "?add=1";
  render(<Sites />);

  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(mocks.setLocation).toHaveBeenCalledWith("/sites");
});

it("подставляет очередь из отчёта и продвигается только после успешного сохранения", () => {
  mocks.isAdmin = true;
  mocks.canEditSites = true;
  mocks.search = "?add=1&fromDeliveryImport=1&month=2026-09&importMode=add&missingSite=Первый&missingSite=Второй";
  const view = render(<Sites />);
  expect((screen.getByTestId("input-site-name") as HTMLInputElement).value).toBe("Первый");
  // Apply the navigation as the real router would, including removal of add=1.
  mocks.search = mocks.setLocation.mock.lastCall![0].split("?")[1];
  view.rerender(<Sites />);
  fireEvent.change(screen.getByTestId("input-site-address"), { target: { value: "Адрес первого" } });
  act(() => mocks.createSiteOptions.mutation.onError(new Error("Не сохранено")));
  expect((screen.getByTestId("input-site-name") as HTMLInputElement).value).toBe("Первый");
  expect((screen.getByTestId("input-site-address") as HTMLInputElement).value).toBe("Адрес первого");

  act(() => mocks.createSiteOptions.mutation.onSuccess());
  mocks.search = mocks.setLocation.mock.lastCall![0].split("?")[1];
  view.rerender(<Sites />);
  expect((screen.getByTestId("input-site-name") as HTMLInputElement).value).toBe("Второй");
  expect((screen.getByTestId("input-site-address") as HTMLInputElement).value).toBe("");
  expect(new URLSearchParams(mocks.search).getAll("missingSite")).toEqual(["Второй"]);

  act(() => mocks.createSiteOptions.mutation.onSuccess());
  mocks.search = mocks.setLocation.mock.lastCall![0].split("?")[1];
  view.rerender(<Sites />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(new URLSearchParams(mocks.search).getAll("missingSite")).toEqual([]);
  expect(screen.getByTestId("sites-delivery-import-hint").textContent).toContain("Excel-файл");
  fireEvent.click(screen.getByTestId("button-return-to-delivery-import"));
  expect(mocks.setLocation).toHaveBeenLastCalledWith("/deliveries?resumeImport=1&importMode=add&month=2026-09");
});

it.each(["manager", "logistician", "driver"])(
  "роль %s без права редактировать объекты не получает добавление даже по ссылке",
  (role) => {
    mocks.role = role;
    mocks.search = "?add=1";
    render(<Sites />);
    expect(screen.queryByTestId("button-add-site")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.setLocation).not.toHaveBeenCalled();
  },
);


it("администратор сохраняет доступ к добавлению объекта", () => {
  mocks.isAdmin = true;
  mocks.role = "admin";
  render(<Sites />);
  fireEvent.click(screen.getByTestId("button-add-site"));
  expect(screen.getByRole("dialog").textContent).toContain("Новый объект");
});

it("импорт объектов доступен после скачивания шаблона со списком клиентов", async () => {
  mocks.isAdmin = true;
  mocks.role = "admin";
  render(<Sites />);
  expect((screen.getByTestId("button-import-sites") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByTestId("button-download-template-sites"));
  await waitFor(() => expect((screen.getByTestId("button-import-sites") as HTMLButtonElement).disabled).toBe(false));
  expect(mocks.downloadTemplate).toHaveBeenCalledWith(
    expect.any(Array), "шаблон-объекты.xlsx",
    expect.arrayContaining([expect.objectContaining({
      dropdownForHeader: "Клиент",
      allowBlank: false,
      rows: [{ "Название клиента": "Первый клиент", "Контакт": "" }],
    })]),
  );
});

it.each(["admin", "logistician"] as const)(
  "%s может выбрать существующий куст и торговое название при добавлении объекта",
  async (role) => {
    const user = userEvent.setup();
    mocks.isAdmin = role === "admin";
    mocks.role = role;
    mocks.canEditSites = role === "logistician";
    render(<Sites />);

    await user.click(screen.getByTestId("button-add-site"));
    await selectOption("select-site-branch", "Северный куст");
    expect(screen.getByTestId("select-site-branch").textContent).toContain(
      "Северный куст",
    );
    await selectOption("select-site-customer", "Магазин у дома");
    expect(screen.getByTestId("select-site-customer").textContent).toContain(
      "Магазин у дома",
    );
  },
);

it.each(["admin", "logistician"] as const)(
  "%s может создать и выбрать новый куст и торговое название",
  async (role) => {
    const user = userEvent.setup();
    mocks.isAdmin = role === "admin";
    mocks.role = role;
    mocks.canEditSites = role === "logistician";
    render(<Sites />);

    await user.click(screen.getByTestId("button-add-site"));
    await selectOption("select-site-branch", "Создать новый");
    fireEvent.change(screen.getByTestId("input-new-site-branch"), { target: { value: "  Новый куст  " } });
    fireEvent.click(screen.getByTestId("button-create-site-branch"));
    expect(screen.getByTestId("select-site-branch").textContent).toContain(
      "Новый куст",
    );

    await selectOption("select-site-customer", "Создать новый");
    fireEvent.change(screen.getByTestId("input-new-site-customer"), { target: { value: "  Новое название  " } });
    fireEvent.click(screen.getByTestId("button-create-site-customer"));
    await waitFor(() =>
      expect(mocks.createTradeName).toHaveBeenCalledWith({
        data: { name: "Новое название" },
      }),
    );
    expect(screen.getByTestId("select-site-customer").textContent).toContain(
      "Новое название",
    );
  },
);

it("сбрасывает черновики и ошибку справочника после закрытия и повторного открытия формы", async () => {
  const user = userEvent.setup();
  mocks.isAdmin = true;
  mocks.role = "admin";
  mocks.createTradeName.mockRejectedValueOnce(
    new Error("Не удалось создать торговое название"),
  );
  render(<Sites />);

  await user.click(screen.getByTestId("button-add-site"));
  await selectOption("select-site-branch", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-branch"), {
    target: { value: "Черновик куста" },
  });
  await selectOption("select-site-customer", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-customer"), {
    target: { value: "Черновик названия" },
  });
  fireEvent.click(screen.getByTestId("button-create-site-customer"));
  await waitFor(() =>
    expect(
      screen.getByText("Не удалось создать торговое название"),
    ).toBeTruthy(),
  );

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(screen.getByTestId("button-add-site"));

  expect(screen.queryByTestId("input-new-site-branch")).toBeNull();
  expect(screen.queryByTestId("input-new-site-customer")).toBeNull();
  expect(
    screen.queryByText("Не удалось создать торговое название"),
  ).toBeNull();
  expect(screen.getByTestId("select-site-branch").textContent).toContain(
    "Выберите из списка",
  );
  expect(screen.getByTestId("select-site-customer").textContent).toContain(
    "Выберите из списка",
  );
});

it("выбирает торговое название только после завершения отложенного создания", async () => {
  const user = userEvent.setup();
  let resolveCreate!: (value: { id: string; name: string }) => void;
  const deferredCreate = new Promise<{ id: string; name: string }>((resolve) => {
    resolveCreate = resolve;
  });
  mocks.isAdmin = true;
  mocks.role = "admin";
  mocks.createTradeName.mockImplementationOnce(() => deferredCreate);
  render(<Sites />);

  await user.click(screen.getByTestId("button-add-site"));
  await selectOption("select-site-branch", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-branch"), {
    target: { value: "Новый куст" },
  });
  fireEvent.click(screen.getByTestId("button-create-site-branch"));
  await selectOption("select-site-customer", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-customer"), {
    target: { value: "Отложенное название" },
  });
  fireEvent.click(screen.getByTestId("button-create-site-customer"));

  expect(
    (screen.getByTestId("input-new-site-customer") as HTMLInputElement)
      .disabled,
  ).toBe(true);
  expect(screen.getByTestId("select-site-customer").textContent).not.toContain(
    "Название из API",
  );

  resolveCreate({ id: "trade-name-deferred", name: "Название из API" });
  await waitFor(() =>
    expect(screen.getByTestId("select-site-customer").textContent).toContain(
      "Название из API",
    ),
  );
  expect(screen.queryByTestId("input-new-site-customer")).toBeNull();
});

it("при создании отправляет обрезанные значения куста и торгового названия", async () => {
  const user = userEvent.setup();
  mocks.isAdmin = true;
  mocks.role = "admin";
  mocks.createTradeName.mockResolvedValue({
    id: "trade-name-created",
    name: "Название из API",
  });
  render(<Sites />);

  await user.click(screen.getByTestId("button-add-site"));
  fillRequiredSiteFields();
  await selectOption("select-site-client", "Первый клиент");
  await selectOption("select-site-branch", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-branch"), { target: { value: "  Новый куст  " } });
  fireEvent.click(screen.getByTestId("button-create-site-branch"));
  await selectOption("select-site-customer", "Создать новый");
  fireEvent.change(screen.getByTestId("input-new-site-customer"), { target: { value: "  Черновое название  " } });
  fireEvent.click(screen.getByTestId("button-create-site-customer"));
  await waitFor(() =>
    expect(screen.getByTestId("select-site-customer").textContent).toContain(
      "Название из API",
    ),
  );

  // Без типа поставки объект не создаётся.
  fireEvent.submit(screen.getByTestId("button-submit-site").closest("form")!);
  expect(mocks.createSite).not.toHaveBeenCalled();
  fireEvent.change(screen.getByTestId("select-site-delivery-type"), { target: { value: "коробочка" } });

  fireEvent.submit(screen.getByTestId("button-submit-site").closest("form")!);
  expect(mocks.createSite).toHaveBeenCalledWith({
    data: expect.objectContaining({
      branch: "Новый куст",
      customer: "Название из API",
      deliveryType: "коробочка",
    }),
  });
});

it.each(["branch", "customer"] as const)(
  "не отправляет форму с пустым или состоящим из пробелов полем %s",
  async (requiredLookup) => {
    const user = userEvent.setup();
    mocks.isAdmin = true;
    mocks.role = "admin";
    render(<Sites />);

    await user.click(screen.getByTestId("button-add-site"));
    fillRequiredSiteFields();
    await selectOption("select-site-client", "Первый клиент");
    if (requiredLookup === "branch") {
      await selectOption("select-site-customer", "Магазин у дома");
    } else {
      await selectOption("select-site-branch", "Северный куст");
    }

    const form = screen.getByTestId("button-submit-site").closest("form")!;
    fireEvent.submit(form);
    expect(mocks.createSite).not.toHaveBeenCalled();

    await selectOption(
      `select-site-${requiredLookup}`,
      "Создать новый",
    );
    fireEvent.change(screen.getByTestId(`input-new-site-${requiredLookup}`), { target: { value: "   " } });
    fireEvent.submit(form);
    expect(mocks.createSite).not.toHaveBeenCalled();
  },
);

it.each(["createTradeNameOptions", "deleteTradeNameOptions"] as const)(
  "%s показывает текст сервера без HTTP-префикса",
  (key) => {
    render(<Sites />);
    act(() => mocks[key].mutation.onError(new ApiError(
      new Response(null, { status: 409 }),
      { detail: "Торговое название используется" },
      { method: "POST", url: "/api/trade-names" },
    )));
    expect(mocks.toast).toHaveBeenCalledWith({
      title: "Ошибка",
      description: "Торговое название используется",
      variant: "destructive",
    });
  },
);