import { Router, type IRouter } from "express";
import { desc, eq, and, isNull } from "drizzle-orm";
import { db, appUsersTable, botApiKeysTable } from "@workspace/db";
import {
  CreateBotApiKeyBody,
  CreateBotApiKeyResponse,
  ListBotApiKeysResponse,
  RevokeBotApiKeyParams,
  RevokeBotApiKeyResponse,
} from "@workspace/api-zod";

import { requireAdmin } from "../middlewares/requirePermission";
import {
  BOT_API_SCOPES,
  DEFAULT_BOT_API_SCOPES,
  generateBotApiKey,
  type BotApiScope,
} from "../lib/bot-api";
import { canEditDeliveries } from "../lib/delivery-acts";
import { normalizeAppUser } from "../lib/user-roles";

const router: IRouter = Router();

router.use("/bot-keys", requireAdmin);

function toBotApiKeyDto(
  row: typeof botApiKeysTable.$inferSelect,
  actingUserName: string,
) {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes,
    actingUserId: row.actingUserId,
    actingUserName,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  };
}

async function listKeys() {
  const rows = await db
    .select({
      key: botApiKeysTable,
      userName: appUsersTable.name,
      userEmail: appUsersTable.email,
    })
    .from(botApiKeysTable)
    .innerJoin(appUsersTable, eq(botApiKeysTable.actingUserId, appUsersTable.id))
    .orderBy(desc(botApiKeysTable.createdAt));
  return rows.map((row) =>
    toBotApiKeyDto(row.key, row.userName || row.userEmail),
  );
}

router.get("/bot-keys", async (_req, res): Promise<void> => {
  res.json(ListBotApiKeysResponse.parse(await listKeys()));
});

router.post("/bot-keys", async (req, res): Promise<void> => {
  const parsed = CreateBotApiKeyBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Укажите название ключа и сотрудника" });
    return;
  }
  const name = parsed.data.name.trim();
  if (!name) {
    res.status(400).json({ error: "Укажите название ключа" });
    return;
  }
  const [actingUser] = await db
    .select()
    .from(appUsersTable)
    .where(eq(appUsersTable.id, parsed.data.actingUserId));
  if (!actingUser || !canEditDeliveries(normalizeAppUser(actingUser))) {
    res.status(400).json({
      error:
        "Сотрудник для ключа должен иметь право изменять график доставок",
    });
    return;
  }

  const requestedScopes = parsed.data.scopes;
  const scopes: BotApiScope[] = requestedScopes
    ? BOT_API_SCOPES.filter((scope) => requestedScopes.includes(scope))
    : DEFAULT_BOT_API_SCOPES;
  if (scopes.length === 0) {
    res.status(400).json({ error: "Выберите хотя бы одно право для ключа" });
    return;
  }

  const generated = generateBotApiKey();
  const [row] = await db
    .insert(botApiKeysTable)
    .values({
      name,
      keyHash: generated.keyHash,
      keyPrefix: generated.keyPrefix,
      scopes,
      actingUserId: actingUser.id,
      createdBy: req.appUser?.id ?? null,
    })
    .returning();

  req.log.info({ botKeyId: row.id }, "Bot API key created");
  res.status(201).json(
    CreateBotApiKeyResponse.parse({
      key: generated.key,
      item: toBotApiKeyDto(row, actingUser.name || actingUser.email),
    }),
  );
});

router.post("/bot-keys/:id/revoke", async (req, res): Promise<void> => {
  const params = RevokeBotApiKeyParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Некорректный ключ" });
    return;
  }
  await db
    .update(botApiKeysTable)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(botApiKeysTable.id, params.data.id),
        isNull(botApiKeysTable.revokedAt),
      ),
    );
  const item = (await listKeys()).find((key) => key.id === params.data.id);
  if (!item) {
    res.status(404).json({ error: "Ключ не найден" });
    return;
  }
  res.json(RevokeBotApiKeyResponse.parse(item));
});

export default router;
