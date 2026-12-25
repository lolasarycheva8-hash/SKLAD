import { isDriverUser, isLogisticianRole } from "./user-roles.ts";

type DeliveryActor = {
  id: string;
  isDriver: boolean;
  role: string;
  editableSections: readonly string[];
};

export const DELIVERY_ACT_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

const DELIVERY_ACT_MIME_TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

const DELIVERY_ACT_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".pdf",
  ".heic",
  ".heif",
  ".webp",
]);

export function deliveryActExtensionFromMimeType(
  mimeType: string | null | undefined,
): string | null {
  if (!mimeType) return null;
  const normalized = mimeType.split(";", 1)[0]?.trim().toLocaleLowerCase("en-US");
  return normalized ? DELIVERY_ACT_MIME_TYPE_EXTENSIONS[normalized] ?? null : null;
}

export function deliveryActExtensionFromBytes(
  bytes: Uint8Array | Buffer,
): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ".jpg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return ".png";
  }
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return ".pdf";
  }
  return null;
}

export function deliveryActHasKnownExtension(fileName: string): boolean {
  const match = /\.([a-z0-9]{1,10})$/i.exec(fileName);
  return !!match && DELIVERY_ACT_EXTENSIONS.has(`.${match[1]!.toLocaleLowerCase("en-US")}`);
}

export function ensureDeliveryActFileNameExtension(
  fileName: string,
  mimeType: string | null | undefined,
  bytes?: Uint8Array | Buffer,
): string {
  if (deliveryActHasKnownExtension(fileName)) return fileName;
  const extension =
    deliveryActExtensionFromMimeType(mimeType) ??
    (bytes ? deliveryActExtensionFromBytes(bytes) : null);
  return extension ? `${fileName}${extension}` : fileName;
}

export function isDateInPlannedMonth(
  plannedDate: string | null,
  actualDate: string,
  scheduleMonth?: string | null,
): boolean {
  const effectiveMonth = scheduleMonth ?? plannedDate?.slice(0, 7);
  return effectiveMonth !== undefined && actualDate.slice(0, 7) === effectiveMonth;
}

export function canEditDeliveries(user?: DeliveryActor | null): boolean {
  return (
    user?.role === "admin" ||
    (!!user &&
      isLogisticianRole(user.role) &&
      user.editableSections.includes("deliveries"))
  );
}

export function canApproveDeliveryActs(user?: DeliveryActor | null): boolean {
  return canEditDeliveries(user);
}

export function canUploadDeliveryActs(
  user: DeliveryActor | null | undefined,
  deliveryDriverUserId: string | null,
): boolean {
  return (
    canEditDeliveries(user) ||
    (!!user &&
      isDriverUser(user) &&
      user.id === deliveryDriverUserId)
  );
}

export function canAccessDeliveryActs(
  user: DeliveryActor | null | undefined,
  deliveryDriverUserId: string | null,
): boolean {
  return (
    canApproveDeliveryActs(user) ||
    canUploadDeliveryActs(user, deliveryDriverUserId)
  );
}

export function isUploadObjectPath(objectPath: string): boolean {
  return /^\/objects\/uploads\/[A-Za-z0-9_-]+$/.test(objectPath);
}

export function isAllowedDeliveryActMimeType(mimeType: string): boolean {
  return DELIVERY_ACT_MIME_TYPES.has(mimeType);
}

export function isDeliveryActAlreadyAttached(
  existing: { id: string } | undefined,
): boolean {
  return existing !== undefined;
}