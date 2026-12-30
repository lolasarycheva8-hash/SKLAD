import { useSearch, Link } from "wouter";
import { useListLoadingSheets, type LoadingSheetLine } from "@workspace/api-client-react";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { givenToStop, surplusText } from "@/lib/loading-sheet-surplus";
import { longDay, missingContentWarning } from "@/lib/loading-sheet-format";

const cell = "border border-gray-400 px-2 py-1 text-left align-top";

function Totals({ title, lines, total }: { title: string; lines: LoadingSheetLine[]; total?: boolean }) {
  return (
    <div>
      <h2 className="font-bold mb-1">{title}</h2>
      <table className="w-full border-collapse">
        <thead><tr><th className={cell}>Что</th><th className={cell}>Шт</th><th className={cell}>Дал</th></tr></thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.key}>
              <td className={cell}>{line.name}{line.detail && <div className="text-xs">{line.detail}</div>}
                {surplusText(line) && <div className="text-xs">{surplusText(line)}</div>}
                {line.unassigned > 0 && <div className="text-xs font-bold">{line.unassigned} {line.unit} без магазина</div>}
              </td>
              <td className={`${cell} font-bold`}>{line.quantity}</td>
              <td className={cell}>{line.actual ?? (line.checked ? line.quantity : "")}</td>
            </tr>
          ))}
          {total && (
            <tr className="font-bold">
              <td className={cell}>Всего</td>
              <td className={cell}>{lines.reduce((sum, line) => sum + line.quantity, 0)}</td>
              <td className={cell} />
            </tr>
          )}
          {!lines.length && <tr><td className={cell} colSpan={3}>—</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export default function LoadingSheetPrint() {
  const search = new URLSearchParams(useSearch());
  const date = search.get("date") ?? "";
  const driver = search.get("driver") ?? "";
  const { data, isLoading } = useListLoadingSheets({ date });
  const sheet = data?.sheets.find((item) => item.driverKey === driver);
  if (isLoading) return <div className="p-8">Загрузка...</div>;
  if (!sheet) return <div className="p-8">Лист не найден</div>;
  const lines = sheet.lines.filter((line) => line.quantity > 0);
  const stops = sheet.stops.filter((stop) => !stop.removed);
  const day = longDay(date);
  const warning = missingContentWarning(sheet.stops);
  const branches = [...new Set(stops.map((stop) => stop.branch).filter(Boolean))].join(", ");
  return (
    <div className="min-h-screen bg-white text-black">
      <div className="max-w-4xl mx-auto p-6 text-sm print:p-0">
        <div className="flex justify-between mb-4 print:hidden">
          <Button variant="outline" asChild>
            <Link href={`/loading-sheets?date=${date}&driver=${encodeURIComponent(driver)}`}>Назад</Link>
          </Button>
          <Button onClick={() => window.print()}><Printer className="h-4 w-4 mr-2" />Печать</Button>
        </div>
        <h1 className="text-2xl font-bold">Лист загрузки: {sheet.driverName}</h1>
        <p className="mb-4 first-letter:uppercase">
          {day} · {branches} · магазинов {stops.length}
          {sheet.status === "draft" && " · ЧЕРНОВИК"}
        </p>
        {warning && <p className="mb-4 border-2 border-black p-2 font-bold">{warning}</p>}
        <div className="grid grid-cols-2 gap-4 mb-4">
          <Totals title="1. Коробочки" lines={lines.filter((line) => line.kind === "box")} total />
          <Totals title="2. Дополнительно" lines={lines.filter((line) => line.kind === "item")} />
        </div>
        {lines.some((line) => line.actual !== null && line.actual < line.quantity) && (
          <div className="mb-4 break-inside-avoid">
            <h2 className="font-bold mb-1">Не хватило</h2>
            <table className="w-full border-collapse">
              <thead><tr><th className={cell}>Что</th><th className={cell}>Есть</th><th className={cell}>Кому не довезли</th></tr></thead>
              <tbody>
                {lines.filter((line) => line.actual !== null && line.actual < line.quantity).map((line) => (
                  <tr key={line.key}>
                    <td className={cell}>{line.name}{line.note && <div className="text-xs">{line.note}</div>}</td>
                    <td className={cell}>{line.actual} из {line.quantity}</td>
                    <td className={cell}>
                      {line.shortage.map((store) => `${store.siteName} — ${store.quantity} ${line.unit}`).join("; ") || (line.missed > 0 ? "не указано" : "магазинам хватило")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h2 className="font-bold mb-1">3. Куда везём</h2>
        <table className="w-full border-collapse mb-6">
          <thead>
            <tr>
              <th className={cell}>№</th><th className={cell}>Магазин</th><th className={cell}>Поставка</th>
              <th className={cell}>Дополнительно</th><th className={`${cell} w-14`}>Сдал</th>
            </tr>
          </thead>
          <tbody>
            {stops.map((stop, index) => (
              <tr key={stop.deliveryId} className="break-inside-avoid">
                <td className={cell}>{index + 1}</td>
                <td className={cell}><b>{stop.siteName}</b> <span className="text-gray-500">{stop.clientName}</span></td>
                <td className={cell}>
                  {stop.type || "тип не указан"}
                  {stop.problem && <div className="font-bold">{stop.problem}</div>}
                </td>
                <td className={cell}>
                  {[
                    ...stop.extras.map((extra) => `${extra.name} — ${extra.quantity} ${extra.unit}`),
                    givenToStop(sheet.lines, stop.deliveryId) && `Сверх графика: ${givenToStop(sheet.lines, stop.deliveryId)}`,
                  ].filter(Boolean).join("; ") || "—"}
                </td>
                <td className={cell} />
              </tr>
            ))}
          </tbody>
        </table>
        {sheet.comment && <p className="mb-4">Комментарий: {sheet.comment}</p>}
        <div className="flex gap-12">
          <div>Отпустил: ______________________ {sheet.issuedByName}</div>
          <div>Принял: ______________________</div>
        </div>
      </div>
    </div>
  );
}
