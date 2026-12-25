import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";
import type { InvoiceRequest } from "@workspace/api-client-react";
import {
  buildInvoiceFile,
  buildInvoiceWorkbook,
  invoiceWorkbookFileName,
  makeInvoiceSheet,
} from "./invoice-excel.ts";

const request = {
  id: "invoice-1",
  payerId: "payer-1",
  payerName: "МИКА ООО",
  payerInn: "7700000000",
  periodLabel: "Декабрь 2026",
  periodStart: "2026-12-01",
  periodEnd: "2026-12-20",
  invoiceDate: "2026-12-24",
  branch: "Север",
  deliveryTypes: ["доп.заказ"],
  comment: "Тестовая выгрузка",
  status: "draft",
  deliveryPointCount: 1,
  subtotal: 1786,
  vatAmount: 322.07,
  total: 1786,
  lines: [
    {
      id: "line-1",
      lineType: "product",
      name: "Товар",
      unit: "шт",
      quantity: 3,
      unitPrice: 262,
      lineTotal: 786,
      vatAmount: 141.74,
      purchasePrice: 300,
      belowCost: true,
      sourceOrderPrices: [1490, 2800],
      originalQuantity: null,
      originalUnitPrice: null,
      adjustmentReason: null,
    },
    {
      id: "line-2",
      lineType: "delivery",
      name: "Доставка МС и оборудования",
      unit: "точка",
      quantity: 1,
      unitPrice: 1000,
      lineTotal: 1000,
      vatAmount: 180.33,
      purchasePrice: 0,
      belowCost: false,
      sourceOrderPrices: [],
      originalQuantity: null,
      originalUnitPrice: null,
      adjustmentReason: null,
    },
  ],
  deliveries: [
    {
      deliveryId: "delivery-1",
      siteName: "Объект 244",
      siteAddress: "Москва",
      clientName: "МИКА",
      branch: "Север",
      driver: "Водитель",
      actualDate: "2026-12-05",
      deliveryType: "доп.заказ",
      actStatus: "approved",
      goods: true,
      service: true,
    },
  ],
  createdAt: "2026-12-24T00:00:00.000Z",
} as InvoiceRequest;

test("invoice workbook uses the required table and line-rounded VAT footer", () => {
  const sheet = makeInvoiceSheet(request);
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: true,
    blankrows: true,
  }) as unknown[][];

  assert.equal(rows[0][1], "Счет на оплату № ");
  assert.deepEqual(rows[4].slice(1, 3), ["Поставщик\n(Исполнитель):", "ООО «ТД АЛЬЯНС»"]);
  assert.deepEqual(rows[5].slice(1, 3), ["Покупатель\n(Заказчик):", "МИКА ООО, ИНН 7700000000"]);
  assert.deepEqual(rows[7].slice(1), ["№", "Товары (работы, услуги)", "Кол-во", "Ед.", "Цена", "Сумма"]);
  assert.equal(rows[8][2], "Товар");
  assert.equal(rows.flat().includes("Артикул 1С"), false);

  const vatRow = rows.find((row) => row[6] === "В том числе НДС 22%:");
  const dueRow = rows.find((row) => row[6] === "Всего к оплате:");
  assert.equal(vatRow?.[7], 322.07);
  assert.equal(dueRow?.[7], 1786);
  const listStart = rows.findIndex((row) => row[2] === "Магазины");
  assert.deepEqual(rows[listStart + 1].slice(1), [1, "Объект 244", "05.12.2026"]);
  const goodsOnly = makeInvoiceSheet({
    ...request,
    deliveries: [{ ...request.deliveries[0], service: false }],
  });
  assert.equal(JSON.stringify(goodsOnly).includes("Магазины"), false);
});

test("итоговый файл содержит рамки, ширины колонок и жирные итоги", () => {
  const book = XLSX.read(buildInvoiceFile([request]), { type: "array", cellStyles: true });
  const sheet = book.Sheets[book.SheetNames[0]];
  assert.equal(sheet["C9"].v, "Товар");
  assert.ok(Math.abs(sheet["!cols"]![2].wch! - 53.4) < 1.5);
  const zip = XLSX.CFB.read(buildInvoiceFile([request]), { type: "array" });
  const xml = (path: string) => new TextDecoder().decode(new Uint8Array(XLSX.CFB.find(zip, path)!.content as ArrayLike<number>));
  assert.match(xml("/xl/styles.xml"), /style="medium"/);
  assert.match(xml("/xl/worksheets/sheet1.xml"), /<pageSetUpPr fitToPage="1"\/>/);
  assert.match(xml("/xl/worksheets/sheet1.xml"), /<pageSetup [^>]*fitToWidth="1" fitToHeight="0"\/>/);
  assert.match(xml("/xl/worksheets/sheet1.xml"), /<c r="B8" s="5"/);
  assert.match(xml("/xl/worksheets/sheet1.xml"), /<c r="G9" s="13"/);
  assert.match(xml("/xl/worksheets/sheet1.xml"), /<c r="H14" s="15"/);
});

test("multiple invoice sheets get unique names and the filename includes period and total", () => {
  const workbook = buildInvoiceWorkbook([request, request]);
  assert.deepEqual(workbook.SheetNames, ["МИКА допы + доставка", "МИКА допы + доставка 2"]);
  assert.equal(
    invoiceWorkbookFileName([request, request]),
    "Декабрь 2026 — 3572,00 ₽.xlsx",
  );
});
