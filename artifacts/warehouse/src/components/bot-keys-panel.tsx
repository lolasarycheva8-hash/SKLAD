import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  extractApiError,
  getListBotApiKeysQueryKey,
  useCreateBotApiKey,
  useListBotApiKeys,
  useRevokeBotApiKey,
} from "@workspace/api-client-react";
import type { AppUser, CreateBotApiKeyInput } from "@workspace/api-client-react";
import { Bot, Copy, KeyRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { isLogisticianRole } from "@/hooks/use-permissions";

type BotScope = NonNullable<CreateBotApiKeyInput["scopes"]>[number];

const BOT_SCOPE_OPTIONS: ReadonlyArray<{
  value: BotScope;
  label: string;
  description: string;
  defaultEnabled: boolean;
}> = [
  { value: "sites:read", label: "объекты", description: "Чтение справочника объектов", defaultEnabled: true },
  { value: "products:read", label: "товары", description: "Чтение справочника товаров", defaultEnabled: true },
  { value: "deliveries:read", label: "доставки", description: "Чтение графика и ленты изменений", defaultEnabled: true },
  { value: "orders:read", label: "заказы", description: "Чтение заказов клиентов", defaultEnabled: true },
  { value: "additional_orders:create", label: "создание допзаказов", description: "Создание допзаказов из сообщений MAX", defaultEnabled: true },
  { value: "deliveries:comment", label: "комментарии", description: "Добавление комментариев к доставкам", defaultEnabled: true },
  { value: "deliveries:complete", label: "отметка выполнения", description: "Отметка выполнения доставки (done)", defaultEnabled: false },
  { value: "deliveries:act", label: "акты", description: "Загрузка фото актов (act-upload-url)", defaultEnabled: false },
  { value: "deliveries:reassign", label: "переназначение", description: "Переназначение водителя на доставку", defaultEnabled: false },
];

const DEFAULT_SELECTED_SCOPES: BotScope[] = BOT_SCOPE_OPTIONS
  .filter((option) => option.defaultEnabled)
  .map((option) => option.value);

const BOT_SCOPE_LABELS: Record<string, string> = Object.fromEntries(
  BOT_SCOPE_OPTIONS.map((option) => [option.value, option.label]),
);

const dateTime = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function canActForBot(user: AppUser): boolean {
  return (
    user.role === "admin" ||
    (isLogisticianRole(user.role) && user.editableSections.includes("deliveries"))
  );
}

export function BotKeysPanel({ users }: { users: AppUser[] }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: keys = [], isLoading } = useListBotApiKeys();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("Бот развоза");
  const [actingUserId, setActingUserId] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<BotScope[]>(DEFAULT_SELECTED_SCOPES);
  const [issuedKey, setIssuedKey] = useState<string | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);

  const actingCandidates = users.filter(canActForBot);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: getListBotApiKeysQueryKey() });

  const createKey = useCreateBotApiKey({
    mutation: {
      onSuccess: (result) => {
        setCreateOpen(false);
        setIssuedKey(result.key);
        invalidate();
      },
      onError: (error) =>
        toast({
          title: "Не удалось выпустить ключ",
          description: extractApiError(error)?.message ?? error.message,
          variant: "destructive",
        }),
    },
  });
  const revokeKey = useRevokeBotApiKey({
    mutation: {
      onSuccess: () => {
        setRevokeId(null);
        invalidate();
        toast({ title: "Ключ отозван" });
      },
      onError: (error) =>
        toast({
          title: "Не удалось отозвать ключ",
          description: extractApiError(error)?.message ?? error.message,
          variant: "destructive",
        }),
    },
  });

  function openCreateDialog() {
    setSelectedScopes(DEFAULT_SELECTED_SCOPES);
    setCreateOpen(true);
  }

  function toggleScope(scope: BotScope, checked: boolean) {
    setSelectedScopes((prev) => {
      if (checked) {
        return prev.includes(scope) ? prev : [...prev, scope];
      }
      return prev.filter((item) => item !== scope);
    });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !actingUserId) {
      toast({
        title: "Заполните поля",
        description: "Укажите название и сотрудника, от имени которого работает бот.",
        variant: "destructive",
      });
      return;
    }
    if (selectedScopes.length === 0) {
      toast({
        title: "Выберите права",
        description: "Укажите хотя бы одно разрешение для ключа.",
        variant: "destructive",
      });
      return;
    }
    createKey.mutate({
      data: {
        name: name.trim(),
        actingUserId,
        scopes: selectedScopes,
      },
    });
  }

  const revoking = keys.find((key) => key.id === revokeId);

  return (
    <div className="border rounded-md p-4 space-y-3" data-testid="bot-keys-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <p className="font-medium text-sm flex items-center gap-2">
            <Bot className="h-4 w-4" />
            Доступ для ботов
          </p>
          <p className="text-muted-foreground text-sm max-w-2xl">
            Отдельные служебные ключи для ботов. По умолчанию ключ получает права
            на чтение, создание доп.заказов и комментарии; при выпуске можно
            включить отметку выполнения, загрузку актов или переназначение.
          </p>
        </div>
        <Button
          variant="outline"
          onClick={openCreateDialog}
          data-testid="button-create-bot-key"
        >
          <KeyRound className="h-4 w-4 mr-2" />
          Выпустить ключ
        </Button>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Загрузка…</p>
      ) : keys.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ключей пока нет.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {keys.map((key) => (
            <li
              key={key.id}
              className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
              data-testid={`bot-key-${key.id}`}
            >
              <div className="space-y-0.5">
                <p className="font-medium">
                  {key.name}{" "}
                  <span className="font-mono text-xs text-muted-foreground">
                    {key.keyPrefix}…
                  </span>
                </p>
                <p className="text-xs text-muted-foreground">
                  Права: {(key.scopes ?? []).map((scope) => BOT_SCOPE_LABELS[scope] ?? scope).join(", ") || "полный доступ старого ключа"}
                </p>
                <p className="text-xs text-muted-foreground">
                  От имени: {key.actingUserName} · выпущен{" "}
                  {dateTime.format(new Date(key.createdAt))} · последний запрос:{" "}
                  {key.lastUsedAt ? dateTime.format(new Date(key.lastUsedAt)) : "не было"}
                </p>
              </div>
              {key.revokedAt ? (
                <span className="text-xs text-muted-foreground">
                  Отозван {dateTime.format(new Date(key.revokedAt))}
                </span>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  onClick={() => setRevokeId(key.id)}
                >
                  Отозвать
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <form onSubmit={submit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Новый ключ для бота</DialogTitle>
              <DialogDescription>
                Выберите сотрудника, от имени которого сохраняются изменения, и
                нужные права ключа. Удаление данных ботам недоступно.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor="botKeyName">Название</Label>
              <Input
                id="botKeyName"
                value={name}
                maxLength={100}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>От имени сотрудника</Label>
              <Select value={actingUserId} onValueChange={setActingUserId}>
                <SelectTrigger data-testid="select-bot-acting-user">
                  <SelectValue placeholder="Выберите сотрудника" />
                </SelectTrigger>
                <SelectContent>
                  {actingCandidates.map((user) => (
                    <SelectItem key={user.id} value={user.id}>
                      {user.name || user.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Права ключа</Label>
              <div className="rounded-md border divide-y">
                {BOT_SCOPE_OPTIONS.map((option) => {
                  const id = `bot-scope-${option.value}`;
                  const checked = selectedScopes.includes(option.value);
                  return (
                    <label
                      key={option.value}
                      htmlFor={id}
                      className="flex items-start gap-2.5 px-3 py-2 text-sm cursor-pointer hover:bg-muted/40"
                    >
                      <Checkbox
                        id={id}
                        checked={checked}
                        onCheckedChange={(state) =>
                          toggleScope(option.value, state === true)
                        }
                        className="mt-0.5"
                        data-testid={`checkbox-bot-scope-${option.value}`}
                      />
                      <span className="space-y-0.5">
                        <span className="block font-medium leading-none capitalize">
                          {option.label}{" "}
                          <span className="font-mono text-xs font-normal text-muted-foreground normal-case">
                            ({option.value})
                          </span>
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Отмена
              </Button>
              <Button type="submit" disabled={createKey.isPending} data-testid="button-submit-bot-key">
                Выпустить
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={issuedKey !== null} onOpenChange={(open) => !open && setIssuedKey(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Ключ выпущен</DialogTitle>
            <DialogDescription>
              Скопируйте ключ и передайте разработчику бота защищённым способом.
              Повторно его показать нельзя — при потере выпустите новый.
            </DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <Input readOnly value={issuedKey ?? ""} className="font-mono text-xs" data-testid="input-issued-bot-key" />
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Скопировать ключ"
              onClick={() => {
                if (!issuedKey) return;
                void navigator.clipboard.writeText(issuedKey).then(
                  () => toast({ title: "Ключ скопирован" }),
                  () => toast({ title: "Скопируйте ключ вручную", variant: "destructive" }),
                );
              }}
            >
              <Copy className="h-4 w-4" />
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => setIssuedKey(null)}>Готово</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={revokeId !== null} onOpenChange={(open) => !open && setRevokeId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Отозвать ключ «{revoking?.name}»?</DialogTitle>
            <DialogDescription>
              Бот с этим ключом сразу перестанет получать доступ. Действие необратимо.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevokeId(null)}>
              Отмена
            </Button>
            <Button
              variant="destructive"
              disabled={revokeKey.isPending}
              onClick={() => revokeId && revokeKey.mutate({ id: revokeId })}
            >
              Отозвать
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
