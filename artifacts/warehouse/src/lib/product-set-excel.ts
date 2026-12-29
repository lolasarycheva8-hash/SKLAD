import * as XLSX from "xlsx";

const SET_HEADERS = ["Набор", "Тип поставки", "Товар", "Артикул", "Количество", "Действует с"];
const ASSIGNMENT_HEADERS = ["Набор", "Клиент", "Объект", "Действует с"];

export function buildSetTemplate(
  products: { name: string; sku: string; unit: string; price: number }[],
  clients: string[],
): XLSX.WorkBook {
  const book = XLSX.utils.book_new();
  const add = (name: string, rows: unknown[][], widths: number[]) => {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet["!cols"] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(book, sheet, name);
  };
  add("Наборы", [SET_HEADERS], [32, 16, 48, 14, 12, 14]);
  add("Назначения", [ASSIGNMENT_HEADERS], [32, 24, 24, 14]);
  add("Как заполнять", [
    ["Лист «Наборы»: одна строка — один товар набора. Название набора повторяется в каждой его строке."],
    ["Тип поставки: коробочка или открывашка."],
    ["Название товара копируйте с листа «Товары». Если название есть в двух карточках, укажите артикул."],
    ["Действует с: ДД.ММ.ГГГГ. Пусто — с 01.12.2026."],
    ["Лист «Назначения»: клиент — для всех его объектов. Объект (код магазина или название) — только для него, это важнее клиента."],
    ["Набор с ненайденным товаром не загружается целиком. Товары сами не создаются."],
  ], [110]);
  add("Товары", [["Товар", "Артикул", "Ед.", "Цена в карточке"], ...products.map((p) => [p.name, p.sku, p.unit, p.price])], [52, 16, 8, 16]);
  add("Клиенты", [["Клиент"], ...clients.map((client) => [client])], [32]);
  return book;
}

function isoDate(value: unknown): string | null {
  if (value === "" || value == null) return null;
  if (typeof value === "number") {
    const parts = XLSX.SSF.parse_date_code(value);
    if (parts) return `${parts.y}-${String(parts.m).padStart(2, "0")}-${String(parts.d).padStart(2, "0")}`;
  }
  const text = String(value).trim();
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  const iso = ru ? `${ru[3]}-${ru[2]!.padStart(2, "0")}-${ru[1]!.padStart(2, "0")}` : text;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso)) return iso;
  throw new Error(`Не удалось прочитать дату «${text}». Пишите ДД.ММ.ГГГГ.`);
}

export function parseSetWorkbook(data: ArrayBuffer) {
  const book = XLSX.read(data, { type: "array" });
  const read = (name: string, headers: string[]) => {
    const sheet = book.Sheets[name];
    if (!sheet) throw new Error(`В файле нет листа «${name}». Скачайте шаблон.`);
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" });
    const found = (rows[0] ?? []).map((cell) => String(cell).trim().toLowerCase());
    const columns = headers.map((header) => {
      const index = found.indexOf(header.toLowerCase());
      if (index < 0) throw new Error(`На листе «${name}» нет колонки «${header}».`);
      return index;
    });
    return rows.slice(1)
      .map((cells, index) => ({ row: index + 2, values: columns.map((column) => cells[column] ?? "") }))
      .filter((item) => item.values.some((value) => String(value).trim()));
  };
  const text = (value: unknown) => String(value).trim();
  return {
    sets: read("Наборы", SET_HEADERS).map(({ row, values: [set, type, product, sku, quantity, from] }) => ({
      row, set: text(set), deliveryType: text(type), product: text(product), sku: text(sku),
      quantity: Number(text(quantity).replace(",", ".")) || 0, validFrom: isoDate(from),
    })),
    assignments: read("Назначения", ASSIGNMENT_HEADERS).map(({ row, values: [set, client, site, from] }) => ({
      row, set: text(set), client: text(client), site: text(site), validFrom: isoDate(from),
    })),
  };
}
