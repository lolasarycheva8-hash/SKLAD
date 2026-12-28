import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CleanupHealthBanner } from "./cleanup-health-banner";

const mocks = vi.hoisted(() => ({
  isAdmin: true,
  health: undefined as undefined | {
    hasRepeatedFailures: boolean;
    consecutiveFailures: number;
  },
  query: vi.fn(),
}));

vi.mock("@/hooks/use-permissions", () => ({
  usePermissions: () => ({ isAdmin: mocks.isAdmin }),
}));
vi.mock("@workspace/api-client-react", () => ({
  getGetDeliveryUploadCleanupHealthQueryKey: () => ["/cleanup-health"],
  useGetDeliveryUploadCleanupHealth: (options: unknown) => {
    mocks.query(options);
    return { data: mocks.health };
  },
}));

afterEach(cleanup);
beforeEach(() => {
  mocks.isAdmin = true;
  mocks.health = { hasRepeatedFailures: true, consecutiveFailures: 3 };
  mocks.query.mockClear();
});

describe("CleanupHealthBanner", () => {
  it("shows repeated failures and a link to audit for an administrator", () => {
    render(<CleanupHealthBanner />);
    expect(screen.getByRole("status").textContent).toContain("попыток подряд: 3");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/audit");
    expect(mocks.query).toHaveBeenCalledWith({
      query: {
        queryKey: ["/cleanup-health"],
        refetchInterval: 60_000,
        refetchOnMount: "always",
        refetchOnWindowFocus: true,
      },
    });
  });

  it("disappears when refreshed data reports a successful reconciliation", () => {
    const view = render(<CleanupHealthBanner />);
    mocks.health = { hasRepeatedFailures: false, consecutiveFailures: 0 };
    view.rerender(<CleanupHealthBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not show a warning before data arrives or for a single failure", () => {
    mocks.health = undefined;
    const view = render(<CleanupHealthBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    mocks.health = { hasRepeatedFailures: false, consecutiveFailures: 1 };
    view.rerender(<CleanupHealthBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not request health or expose cached failures to non-admins", () => {
    mocks.isAdmin = false;
    render(<CleanupHealthBanner />);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("removes the warning when administrative rights are lost", () => {
    const view = render(<CleanupHealthBanner />);
    mocks.query.mockClear();
    mocks.isAdmin = false;
    view.rerender(<CleanupHealthBanner />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
