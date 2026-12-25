import * as XLSX from "xlsx";
import type { InvoiceRequest } from "@workspace/api-client-react";

function dateRu(value?: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(new Date(`${value.slice(0, 10)}T12:00:00`));
}

// Расположение повторяет образец бухгалтерии: колонка A пустая, таблица в B–G.
export function makeInvoiceSheet(request: InvoiceRequest): XLSX.WorkSheet {
  const rowVatTotal =
    request.lines.reduce((sum, line) => sum + Math.round(line.vatAmount * 100), 0) /
    100;
  const shops = [...new Set(request.deliveries.map((delivery) => delivery.siteName))].join(", ");
  const total = (label: string, value: number) => ["", "", "", "", "", "", label, value];
  const rows: (string | number)[][] = [
    ["", "Счет на оплату № ", "", "", "", "", ""],
    [],
    ["", "", "", "", "", "", ""],
    [],
    ["", "Поставщик\n(Исполнитель):", "ООО «ТД АЛЬЯНС»", "", "", "", ""],
    [
      "",
      "Покупатель\n(Заказчик):",
      `${request.payerName}${request.payerInn ? `, ИНН ${request.payerInn}` : ""}`,
      "", "", "", "",
    ],
    [],
    ["", "№", "Товары (работы, услуги)", "Кол-во", "Ед.", "Цена", "Сумма"],
    ...request.lines.map((line, index) => [
      "",
      index + 1,
      line.name,
      line.quantity,
      line.unit,
      line.unitPrice,
      line.lineTotal,
    ]),
    [],
    total("Итого:", request.subtotal),
    total("В том числе НДС 22%:", rowVatTotal),
    total("Всего к оплате:", request.total),
    [],
    ["", "Период", request.periodLabel],
    ["", "Дата счёта", dateRu(request.invoiceDate)],
    ["", "Комментарий", request.comment],
    ["", "Магазины", shops],
  ];
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet["!cols"] = [8.43, 12.5, 53.4, 9, 8.43, 11, 14, 14].map((wch) => ({ wch }));
  sheet["!merges"] = ["B1:G2", "C5:G5", "C6:G6", `C${rows.length}:G${rows.length}`].map((ref) =>
    XLSX.utils.decode_range(ref),
  );
  return sheet;
}

// Библиотека таблиц не пишет оформление, поэтому стили добавляются в готовый файл.
const FONTS = [
  '<font><sz val="8"/><name val="Arial"/></font>',
  '<font><b/><sz val="14"/><name val="Arial"/></font>',
  '<font><sz val="9"/><name val="Arial"/></font>',
  '<font><b/><sz val="9"/><name val="Arial"/></font>',
];
const side = (name: string, weight?: string) =>
  weight ? `<${name} style="${weight}"><color indexed="64"/></${name}>` : `<${name}/>`;
const border = (left?: string, right?: string, top?: string, bottom?: string) =>
  `<border>${side("left", left)}${side("right", right)}${side("top", top)}${side("bottom", bottom)}<diagonal/></border>`;
const BORDERS = [
  border(),
  border(undefined, undefined, undefined, "medium"),
  border("medium", undefined, "medium", "medium"),
  border("thin", undefined, "medium", "medium"),
  border("thin", "medium", "medium", "medium"),
];
// [шрифт, рамка, формат числа, горизонталь, перенос]
const STYLES: [number, number, number, string?, boolean?][] = [
  [0, 0, 0],
  [1, 0, 0, undefined, true], // 1 заголовок
  [0, 1, 0], // 2 черта под заголовком
  [2, 0, 0, undefined, true], // 3 подпись стороны
  [3, 0, 0, undefined, true], // 4 название стороны
  [3, 2, 0, "center"], [3, 3, 0, "center"], [3, 4, 0, "center"], // 5–7 шапка
  [0, 2, 0, "center"], // 8 номер
  [0, 3, 0, "left", true], // 9 наименование
  [0, 3, 0, "right"], // 10 количество
  [0, 3, 0, "center"], // 11 единица
  [0, 3, 4, "right"], // 12 цена
  [0, 4, 4, "right"], // 13 сумма
  [3, 0, 0, "right"], // 14 подпись итога
  [3, 0, 4, "right"], // 15 итог
  [2, 0, 0, "left", true], // 16 текст под таблицей
];

function stylesXml(): string {
  const xfs = STYLES.map(([font, borderId, numFmt, horizontal, wrap]) =>
    `<xf numFmtId="${numFmt}" fontId="${font}" fillId="0" borderId="${borderId}" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"${horizontal ? ` horizontal="${horizontal}"` : ""}${wrap ? ' wrapText="1"' : ""}/></xf>`,
  );
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="${FONTS.length}">${FONTS.join("")}</fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="${BORDERS.length}">${BORDERS.join("")}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

function cellStyle(column: string, row: number, lineCount: number): number {
  const headerRow = 8;
  const lastLineRow = headerRow + lineCount;
  if (row <= 2) return "BCDEFG".includes(column) ? 1 : 0;
  if (row === 3) return "BCDEFG".includes(column) ? 2 : 0;
  if (row === 5 || row === 6) return column === "B" ? 3 : 4;
  if (row === headerRow) return column === "B" ? 5 : column === "G" ? 7 : 6;
  if (row > headerRow && row <= lastLineRow) {
    return ({ B: 8, C: 9, D: 10, E: 11, F: 12, G: 13 } as Record<string, number>)[column] ?? 0;
  }
  if (row >= lastLineRow + 2 && row <= lastLineRow + 4) {
    return column === "G" ? 14 : column === "H" ? 15 : 0;
  }
  return row > lastLineRow + 4 ? 16 : 0;
}

export function buildInvoiceFile(requests: InvoiceRequest[]): Uint8Array {
  const plain = XLSX.write(buildInvoiceWorkbook(requests), { type: "array", bookType: "xlsx" });
  const zip = XLSX.CFB.read(new Uint8Array(plain), { type: "array" });
  const replace = (path: string, edit: (xml: string) => string) => {
    const entry = XLSX.CFB.find(zip, path);
    if (!entry) throw new Error(`Не найдена часть файла ${path}`);
    const content = new TextEncoder().encode(edit(new TextDecoder().decode(new Uint8Array(entry.content as ArrayLike<number>))));
    entry.content = content as never;
    entry.size = content.length;
  };
  replace("/xl/styles.xml", stylesXml);
  requests.forEach((request, index) => {
    replace(`/xl/worksheets/sheet${index + 1}.xml`, (xml) =>
      xml.replace(/<c r="([A-Z]+)(\d+)"(?: s="\d+")?/g, (_match, column: string, row: string) =>
        `<c r="${column}${row}" s="${cellStyle(column, Number(row), request.lines.length)}"`,
      ),
    );
  });
  return new Uint8Array(XLSX.CFB.write(zip, { fileType: "zip", type: "array" }) as ArrayLike<number>);
}

function safeSheetName(request: InvoiceRequest, index: number, used: Set<string>) {
  const base =
    `${request.payerName} ${request.deliveryTypes.join(" ") || "Счёт"}`
      .replace(/[\\/?*[\]:]/g, " ")
      .slice(0, 31) || `Заявка ${index + 1}`;
  let name = base;
  let suffix = 2;
  while (used.has(name)) {
    name = `${base.slice(0, 27)} ${suffix++}`;
  }
  used.add(name);
  return name;
}

export function buildInvoiceWorkbook(requests: InvoiceRequest[]): XLSX.WorkBook {
  const book = XLSX.utils.book_new();
  const usedNames = new Set<string>();
  requests.forEach((request, index) => {
    XLSX.utils.book_append_sheet(
      book,
      makeInvoiceSheet(request),
      safeSheetName(request, index, usedNames),
    );
  });
  return book;
}

export function invoiceWorkbookFileName(requests: InvoiceRequest[]): string {
  const amount = requests.reduce((sum, request) => sum + request.total, 0);
  const periods = [...new Set(requests.map((request) => request.periodLabel))];
  const period =
    periods.length === 1
      ? periods[0]
      : periods.length
        ? `${periods[0]} + ${periods.length - 1}`
        : "Период";
  return `${period} — ${amount.toFixed(2).replace(".", ",")} ₽.xlsx`;
}

export function downloadInvoiceRequests(requests: InvoiceRequest[]): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([buildInvoiceFile(requests) as BlobPart], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
  );
  link.download = invoiceWorkbookFileName(requests);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function downloadInvoiceRequest(request: InvoiceRequest): void {
  downloadInvoiceRequests([request]);
}
