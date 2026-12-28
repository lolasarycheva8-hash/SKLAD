import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mockState = vi.hoisted(() => ({
  mutate: vi.fn(),
  onSuccess: undefined as undefined | ((result: unknown) => void),
  result: {
    repairedCount: 231,
    unresolvedCount: 0,
    examples: [{ before: "Акт 50442 22.12", after: "Акт 50442 22.12.jpg" }],
  },
}));

vi.mock("@workspace/api-client-react", () => ({
  useRepairDeliveryActFilenames: (options: { mutation?: { onSuccess?: (result: unknown) => void } }) => {
    mockState.onSuccess = options.mutation?.onSuccess;
    return {
      data: mockState.result,
      isPending: false,
      mutate: () => {
        mockState.mutate();
        mockState.onSuccess?.(mockState.result);
      },
    };
  },
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null,
  AlertDialogAction: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  AlertDialogCancel: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

import { DeliveryActFilenameRepairButton } from "./delivery-act-filename-repair";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("DeliveryActFilenameRepairButton", () => {
  it("requires confirmation and shows the count and examples returned by the server", () => {
    render(<DeliveryActFilenameRepairButton />);
    fireEvent.click(screen.getByTestId("button-repair-delivery-act-filenames"));
    expect(screen.getByText("Добавить расширения к именам актов?")).toBeTruthy();
    fireEvent.click(screen.getByTestId("button-confirm-repair-delivery-act-filenames"));
    expect(mockState.mutate).toHaveBeenCalledOnce();
    expect(screen.getByText(/Исправлено записей: 231/)).toBeTruthy();
    expect(screen.getByText("Акт 50442 22.12.jpg")).toBeTruthy();
  });
});
