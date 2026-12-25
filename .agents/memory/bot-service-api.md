---
name: Bot service API
description: Decisions for the MAX bot API — identity, chat-message idempotency, completion before the act, and reuse of web routes.
---
- Drivers are identified by phone (user choice); stores by the site field «Код магазина» (user choice).
- A driver may mark a delivery done before the act arrives; send the actual date and act status remains pending until an act is attached.
- Deduplicate additional orders and done messages by the originating MAX message ID.
- Undated additional orders return an explicit recipient routing target for the responsible logistician.
- An explicit `plannedDate: null` means remain undated; never silently select the nearest delivery.
- A pending additional order is visible to logistics but hidden from driver routes until confirmed; rejection retains the historical order.
- The bot reads shop/product catalogs and reports fleet plan-versus-done by date.
- Bot writes go through the existing web routes in-process, never duplicate business rules in the bot router.
**Why:** the user explicitly updated the bot workflow: offline drivers need to send the actual date later, an act may follow separately, and some additional orders require logistician approval.
**How to apply:** keep message IDs stable across retries, keep pending-act status visible, call existing routes as the driver or key's acting user, preserve pending/rejected orders outside driver routes, emit review decisions in the changes feed, and keep storeCode out of site change proposals.

Ключ «Бот развоза» пользователь выпускает сам на проде после публикации. В чат ключ не отправляем.
**Why:** пользователь явно закрепил этот порядок.
**How to apply:** не выпускать ключ за пользователя и не запрашивать его значение в переписке.
