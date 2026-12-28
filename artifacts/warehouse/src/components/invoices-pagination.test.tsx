import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { InvoicesPage } from "@/pages/invoices";

const deliveries = Array.from({ length: 250 }, (_, i) => ({
  id: `d${i}`, siteId: `s${i}`, siteName: `Объект ${i}`, address: "", clientName: "К", payerId: "p", payerName: "П",
  branch: "", driver: "", actualDate: "2026-12-02", deliveryType: "доп.заказ", actStatus: "none", eligible: true,
  blockerReason: null, additionalOrder: true, items: [], goodsAmount: 0, pointKey: `s${i}`, goodsInvoice: null, serviceInvoice: null,
}));
const preview = { data: { deliveries, branches: [], deliveryTypes: [], freeServicePoints: 250, settings: { deliveryPricePerPoint: 1000 } } };
const empty = { data: undefined };
const list = { data: [] };
const mutation = { mutate: vi.fn(), reset: vi.fn() };

vi.mock("@/hooks/use-permissions", () => ({ usePermissions: () => ({ user: { role: "admin" } }) }));
vi.mock("@workspace/api-client-react", async (load) => ({
  ...(await load<Record<string, unknown>>()),
  usePreviewInvoices: () => preview,
  useListInvoicePayers: () => list, useGetInvoiceSettings: () => empty,
  useListInvoiceLegacyOrders: () => list, useListInvoices: () => list,
  useListInvoicePayerAssignments: () => empty, useCreateInvoice: () => mutation,
  useUpdateInvoicePayer: () => mutation, useUpdateInvoicePayerAssignments: () => mutation,
  useUpdateInvoiceSettings: () => mutation,
}));

afterEach(cleanup);

it("показывает по 100 доставок, а выбор действует на весь список", () => {
  render(<QueryClientProvider client={new QueryClient()}><InvoicesPage /></QueryClientProvider>);
  const rows = () => screen.getAllByTestId(/^row-invoice-delivery-/);
  expect(rows()).toHaveLength(100);
  fireEvent.click(screen.getByTestId("checkbox-select-all-deliveries"));
  expect(screen.getByTestId("button-create-invoice-draft").previousElementSibling?.textContent).toContain("250");
  fireEvent.click(screen.getByTestId("button-invoice-next-page"));
  fireEvent.click(screen.getByTestId("button-invoice-next-page"));
  expect(rows()).toHaveLength(50);
  expect(screen.getByTestId("text-invoice-page").textContent).toBe("Строки 201–250 из 250");
  expect((screen.getByTestId("checkbox-delivery-d249") as HTMLInputElement).checked).toBe(true);
});
