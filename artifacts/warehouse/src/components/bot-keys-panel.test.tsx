import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AppUser } from "@workspace/api-client-react";

const { createMutateSpy, toastSpy } = vi.hoisted(() => ({
  createMutateSpy: vi.fn(),
  toastSpy: vi.fn(),
}));

vi.mock("@workspace/api-client-react", () => ({
  extractApiError: () => null,
  getListBotApiKeysQueryKey: () => ["/api/bot-keys"],
  useListBotApiKeys: () => ({ data: [], isLoading: false }),
  useCreateBotApiKey: () => ({ mutate: createMutateSpy, isPending: false }),
  useRevokeBotApiKey: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy }),
}));

vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (val: string) => void;
    children: React.ReactNode;
  }) => (
    <select
      aria-label="От имени сотрудника"
      data-testid="select-bot-acting-user"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="">Выберите сотрудника</option>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

import { BotKeysPanel } from "./bot-keys-panel";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const adminUser: AppUser = {
  id: "user-admin-1",
  clerkUserId: "clerk-1",
  email: "admin@example.com",
  name: "Админ",
  phone: null,
  role: "admin",
  isDriver: false,
  editableSections: [],
  assignedSiteIds: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("BotKeysPanel", () => {
  it("выпускает ключ с выбранными дополнительными правами deliveries:act и deliveries:complete", async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <BotKeysPanel users={[adminUser]} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByTestId("button-create-bot-key"));
    await user.selectOptions(
      screen.getByTestId("select-bot-acting-user"),
      "user-admin-1",
    );

    const completeBox = screen.getByTestId("checkbox-bot-scope-deliveries:complete");
    const actBox = screen.getByTestId("checkbox-bot-scope-deliveries:act");
    expect(completeBox.getAttribute("data-state")).toBe("unchecked");
    expect(actBox.getAttribute("data-state")).toBe("unchecked");

    await user.click(completeBox);
    await user.click(actBox);
    await user.click(screen.getByTestId("button-submit-bot-key"));

    expect(createMutateSpy).toHaveBeenCalledWith({
      data: {
        name: "Бот развоза",
        actingUserId: "user-admin-1",
        scopes: [
          "sites:read",
          "products:read",
          "deliveries:read",
          "orders:read",
          "additional_orders:create",
          "deliveries:comment",
          "deliveries:complete",
          "deliveries:act",
        ],
      },
    });
  });
});
