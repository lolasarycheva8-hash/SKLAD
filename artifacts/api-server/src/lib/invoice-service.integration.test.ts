import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  appUsersTable,
  clientsTable,
  db,
  deliveriesTable,
  invoicePayersTable,
  invoiceRequestDeliveriesTable,
  invoiceRequestLinesTable,
  invoiceRequestsTable,
  orderItemsTable,
  ordersTable,
  productsTable,
  sitesTable,
} from "@workspace/db";
import {
  cancelInvoiceRequest,
  createInvoiceRequest,
  ensureInvoiceSetup,
  getInvoiceRequest,
  InvoiceServiceError,
  listPayerAssignments,
  previewInvoiceDeliveries,
  submitInvoiceRequest,
  updatePayerAssignments,
  updateInvoiceRequest,
} from "./invoice-service.ts";
import { parseInvoicePreviewQuery } from "./invoice-query.ts";

test("Stage A invoices snapshot card prices, count points once, lock, and release deliveries", async () => {
  const suffix = randomUUID();
  const created: {
    userId?: string;
    clientId?: string;
    siteId?: string;
    productId?: string;
    orderIds: string[];
    deliveryIds: string[];
    invoiceIds: string[];
  } = {
    orderIds: [],
    deliveryIds: [],
    invoiceIds: [],
  };

  try {
    await ensureInvoiceSetup();
    const [payer] = await db
      .select()
      .from(invoicePayersTable)
      .where(eq(invoicePayersTable.legalName, "МИКА ООО"));
    assert.ok(payer);
    const [alternatePayer] = await db
      .select()
      .from(invoicePayersTable)
      .where(eq(invoicePayersTable.legalName, "АЛЬТ ООО"));
    assert.ok(alternatePayer);

    const [user] = await db
      .insert(appUsersTable)
      .values({
        clerkUserId: `invoice-test-${suffix}`,
        email: `invoice-test-${suffix}@example.test`,
        role: "logistician",
        editableSections: ["orders"],
        isDriver: false,
      })
      .returning({ id: appUsersTable.id });
    created.userId = user.id;

    const clientName = `Invoice integration ${suffix}`;
    const [client] = await db
      .insert(clientsTable)
      .values({ name: clientName, defaultPayerId: payer.id })
      .returning({ id: clientsTable.id });
    created.clientId = client.id;

    const siteName = `Invoice site ${suffix}`;
    const [site] = await db
      .insert(sitesTable)
      .values({
        name: siteName,
        address: "Тестовый адрес, 1",
        branch: "Тестовый куст",
        customer: "",
        client: clientName,
        clientId: client.id,
        manager: "",
        director: "",
        project: "",
        deliveryType: "доп.заказ",
      })
      .returning({ id: sitesTable.id });
    created.siteId = site.id;
    await updatePayerAssignments([
      { scope: "site", targetId: site.id, payerId: alternatePayer.id },
    ]);
    const directAssignment = await listPayerAssignments({ search: siteName });
    assert.equal(
      directAssignment.sites.find((row) => row.id === site.id)?.effectivePayerId,
      alternatePayer.id,
    );
    await updatePayerAssignments([
      { scope: "site", targetId: site.id, payerId: null },
    ]);
    const inheritedAssignment = await listPayerAssignments({ search: siteName });
    assert.equal(
      inheritedAssignment.sites.find((row) => row.id === site.id)?.effectivePayerId,
      payer.id,
    );

    const [product] = await db
      .insert(productsTable)
      .values({
        name: `Invoice product ${suffix}`,
        sku: `INVOICE-${suffix}`,
        unit: "шт",
        price: "262.00",
        purchasePrice: "300.00",
      })
      .returning({ id: productsTable.id });
    created.productId = product.id;

    for (let index = 0; index < 2; index += 1) {
      const [order] = await db
        .insert(ordersTable)
        .values({ clientId: client.id, isPaid: false })
        .returning({ id: ordersTable.id });
      created.orderIds.push(order.id);
      await db.insert(orderItemsTable).values({
        orderId: order.id,
        productId: product.id,
        quantity: index === 0 ? "2" : "1",
        price: index === 0 ? "1490" : "2800",
      });
      const [delivery] = await db
        .insert(deliveriesTable)
        .values({
          siteId: site.id,
          orderId: order.id,
          deliveryType: index === 0 ? null : "доп.заказ",
          actualDate: "2026-12-05",
        })
        .returning({ id: deliveriesTable.id });
      created.deliveryIds.push(delivery.id);
    }

    const preview = await previewInvoiceDeliveries({
      dateFrom: "2026-12-01",
      dateTo: "2026-12-20",
      actMode: "all",
    });
    const previewRows = preview.deliveries.filter((row) =>
      created.deliveryIds.includes(row.id),
    );
    assert.equal(previewRows.length, 2);
    assert.ok(previewRows.every((row) => row.eligible));
    assert.ok(previewRows.every((row) => row.deliveryType === "доп.заказ"));
    assert.equal(new Set(previewRows.map((row) => row.pointKey)).size, 1);
    assert.equal(previewRows[0].items[0].unitPrice, 262);
    assert.equal(previewRows[0].items[0].orderPrices[0], 1490);
    assert.equal(previewRows[0].items[0].belowCost, true);

    const input = {
      payerId: payer.id,
      deliveryIds: created.deliveryIds,
      periodLabel: "декабрь",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-20",
      invoiceDate: "2026-12-24",
      branch: "Тестовый куст",
      deliveryTypes: ["доп.заказ"],
      withDelivery: true,
      comment: "Проверка",
      actMode: "all" as const,
    };
    const invoice = await createInvoiceRequest(input, user.id);
    created.invoiceIds.push(invoice.id);
    assert.equal(invoice.deliveryPointCount, 1);
    assert.equal(invoice.total, 1786);
    assert.equal(invoice.vatAmount, 322.07);
    const productLine = invoice.lines.find((line) => line.lineType === "product");
    assert.ok(productLine);
    assert.equal(productLine.quantity, 3);
    assert.equal(productLine.unitPrice, 262);
    assert.deepEqual(productLine.sourceOrderPrices, [1490, 2800]);
    assert.equal(productLine.belowCost, true);

    await assert.rejects(
      createInvoiceRequest(input, user.id),
      (error: unknown) =>
        error instanceof InvoiceServiceError && error.status === 409,
    );

    const draftEdited = await updateInvoiceRequest(
      invoice.id,
      {
        lineUpdates: [
          {
            id: productLine.id,
            quantity: 4,
            unitPrice: 250,
            reason: "Уточнили факт по документам",
          },
        ],
      },
      false,
    );
    assert.equal(draftEdited.total, 2000);
    assert.equal(draftEdited.vatAmount, 360.66);
    const editedProductLine = draftEdited.lines.find(
      (line) => line.id === productLine.id,
    );
    assert.equal(editedProductLine?.originalQuantity, 3);
    assert.equal(editedProductLine?.originalUnitPrice, 262);

    const submitted = await submitInvoiceRequest(invoice.id);
    assert.equal(submitted.status, "sent");
    await assert.rejects(
      updateInvoiceRequest(
        invoice.id,
        {
          lineUpdates: [
            {
              id: productLine.id,
              quantity: 4,
              unitPrice: 251,
              reason: "Поправка после отправки",
            },
          ],
        },
        false,
      ),
      (error: unknown) =>
        error instanceof InvoiceServiceError && error.status === 403,
    );
    const corrected = await updateInvoiceRequest(
      invoice.id,
      {
        lineUpdates: [
          {
            id: productLine.id,
            quantity: 4,
            unitPrice: 251,
            reason: "Администратор исправил сумму",
          },
        ],
      },
      true,
    );
    assert.equal(corrected.total, 2004);
    const correctedLine = corrected.lines.find(
      (line) => line.id === productLine.id,
    );
    assert.equal(correctedLine?.originalQuantity, 3);
    assert.equal(correctedLine?.originalUnitPrice, 262);
    assert.equal(correctedLine?.adjustmentReason, "Администратор исправил сумму");

    const cancelled = await cancelInvoiceRequest(
      invoice.id,
      "Проверка возврата доставок",
    );
    assert.equal(cancelled.status, "cancelled");
    const reissued = await createInvoiceRequest(input, user.id);
    created.invoiceIds.push(reissued.id);
    assert.equal(reissued.deliveryPointCount, 1);
    assert.equal(reissued.total, 1786);
    const activeLinks = await db
      .select({ id: invoiceRequestDeliveriesTable.id })
      .from(invoiceRequestDeliveriesTable)
      .where(
        and(
          inArray(invoiceRequestDeliveriesTable.deliveryId, created.deliveryIds),
          isNull(invoiceRequestDeliveriesTable.releasedAt),
        ),
      );
    assert.equal(activeLinks.length, 2);
    assert.equal((await getInvoiceRequest(invoice.id)).cancelReason, "Проверка возврата доставок");

    // Раздельный резерв: товар по доставке, услуга по точке и только один раз.
    await cancelInvoiceRequest(reissued.id, "Делим на два счёта");
    // Коробочка без набора не имеет товара и не должна занимать доставки, даже вместе с допами.
    const [box] = await db
      .insert(deliveriesTable)
      .values({ siteId: site.id, deliveryType: "коробочка", actualDate: "2026-12-06" })
      .returning({ id: deliveriesTable.id });
    created.deliveryIds.push(box.id);
    const boxInput = { ...input, deliveryIds: undefined, withDelivery: false };
    await assert.rejects(
      createInvoiceRequest({ ...boxInput, deliveryTypes: ["коробочка"] }, user.id),
      (error: unknown) => error instanceof InvoiceServiceError && error.status === 409,
    );
    const mixed = await createInvoiceRequest({ ...boxInput, deliveryTypes: ["доп.заказ", "коробочка"] }, user.id);
    created.invoiceIds.push(mixed.id);
    assert.equal(
      (await db.select().from(invoiceRequestDeliveriesTable).where(eq(invoiceRequestDeliveriesTable.deliveryId, box.id))).length,
      0,
    );
    await cancelInvoiceRequest(mixed.id, "Проверка коробочки");
    await db.delete(deliveriesTable).where(eq(deliveriesTable.id, box.id));
    created.deliveryIds.pop();
    const goodsOnly = await createInvoiceRequest({ ...input, withDelivery: false }, user.id);
    created.invoiceIds.push(goodsOnly.id);
    assert.equal(goodsOnly.total, 786);
    assert.equal(goodsOnly.deliveryPointCount, 0);
    // Куст теста свой, поэтому чужие точки в счёт не попадают.
    const serviceInput = { ...input, deliveryTypes: [], deliveryIds: undefined };
    const serviceOnly = await createInvoiceRequest(serviceInput, user.id);
    created.invoiceIds.push(serviceOnly.id);
    const ownService = serviceOnly.deliveries.filter((row) => row.siteId === site.id);
    assert.equal(ownService.length, 1);
    assert.equal(ownService[0].service, true);
    assert.equal(ownService[0].goods, false);
    await assert.rejects(
      createInvoiceRequest(serviceInput, user.id),
      (error: unknown) => error instanceof InvoiceServiceError && error.status === 409,
    );
    const held = await previewInvoiceDeliveries({
      dateFrom: "2026-12-01",
      dateTo: "2026-12-20",
      actMode: "all",
    });
    for (const row of held.deliveries.filter((item) => created.deliveryIds.includes(item.id))) {
      assert.ok(row.goodsInvoice);
      assert.ok(row.serviceInvoice);
    }
    // Отмена освобождает только то, что держала эта заявка.
    await cancelInvoiceRequest(serviceOnly.id, "Только услуга");
    const freed = await previewInvoiceDeliveries({
      dateFrom: "2026-12-01",
      dateTo: "2026-12-20",
      actMode: "all",
    });
    for (const row of freed.deliveries.filter((item) => created.deliveryIds.includes(item.id))) {
      assert.ok(row.goodsInvoice);
      assert.equal(row.serviceInvoice, null);
    }
  } finally {
    if (created.invoiceIds.length) {
      await db
        .delete(invoiceRequestsTable)
        .where(inArray(invoiceRequestsTable.id, created.invoiceIds));
    }
    if (created.deliveryIds.length) {
      await db
        .delete(deliveriesTable)
        .where(inArray(deliveriesTable.id, created.deliveryIds));
    }
    if (created.orderIds.length) {
      await db.delete(orderItemsTable).where(inArray(orderItemsTable.orderId, created.orderIds));
      await db.delete(ordersTable).where(inArray(ordersTable.id, created.orderIds));
    }
    if (created.productId) {
      await db.delete(productsTable).where(eq(productsTable.id, created.productId));
    }
    if (created.siteId) {
      await db.delete(sitesTable).where(eq(sitesTable.id, created.siteId));
    }
    if (created.clientId) {
      await db.delete(clientsTable).where(eq(clientsTable.id, created.clientId));
    }
    if (created.userId) {
      await db.delete(appUsersTable).where(eq(appUsersTable.id, created.userId));
    }
  }
});

test("предпросмотр принимает даты из строки запроса и отклоняет невозможные", () => {
  const ok = parseInvoicePreviewQuery({ dateFrom: "2026-12-01", dateTo: "2026-12-31", deliveryTypes: "коробочка" });
  assert.equal(ok.success, true);
  assert.deepEqual(ok.data?.deliveryTypes, ["коробочка"]);
  assert.equal(ok.data?.dateTo.toISOString().slice(0, 10), "2026-12-31");
  assert.equal(parseInvoicePreviewQuery({ dateFrom: "2026-02-30", dateTo: "2026-12-31" }).success, false);
  assert.equal(parseInvoicePreviewQuery({ dateTo: "2026-12-31" }).success, false);
});
