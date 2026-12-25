import { hasIntegrity, uuid, type Integrity } from "../../../packages/contracts/src/device.ts";

export type Upload = Integrity & {
  id: string; ownerId: string; lessonId: string; backendOrigin: string; savedAt: number;
};

const prefix = "mojanauka-admin-upload-v1:";
const retention = 7 * 24 * 60 * 60_000;
const maximumRecords = 20;
const fields = ["id", "ownerId", "lessonId", "backendOrigin", "sha256", "sizeBytes", "savedAt"];
const keyFor = (upload: Pick<Upload, "backendOrigin" | "ownerId" | "lessonId" | "id">) =>
  prefix + encodeURIComponent(upload.backendOrigin) + ":" + upload.ownerId + ":" + upload.lessonId + ":" + upload.id;

function valid(value: unknown): value is Upload {
  return hasIntegrity(value) && uuid(value.id) && uuid(value.ownerId) && uuid(value.lessonId) &&
    typeof value.backendOrigin === "string" && URL.parse(value.backendOrigin)?.origin === value.backendOrigin &&
    typeof value.savedAt === "number" && Number.isSafeInteger(value.savedAt) &&
    value.savedAt <= Date.now() && value.savedAt > Date.now() - retention &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function records(preferredKey?: string) {
  const found: Upload[] = [];
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  for (const key of keys) {
    if (!key?.startsWith(prefix)) continue;
    let value: unknown;
    const raw = localStorage.getItem(key);
    try { value = raw && raw.length < 2048 ? JSON.parse(raw) : undefined; } catch { /* Discard malformed metadata. */ }
    if (!valid(value) || keyFor(value) !== key) localStorage.removeItem(key);
    else found.push(value);
  }
  found.sort((a, b) => b.savedAt - a.savedAt || Number(keyFor(b) === preferredKey) - Number(keyFor(a) === preferredKey));
  for (const stale of found.slice(maximumRecords)) localStorage.removeItem(keyFor(stale));
  return found.slice(0, maximumRecords);
}

export function pendingUpload(backendOrigin: string, ownerId: string, lessonId: string) {
  try {
    return records().find(entry => entry.backendOrigin === backendOrigin && entry.ownerId === ownerId && entry.lessonId === lessonId);
  } catch {
    return undefined;
  }
}

export function rememberUpload(upload: Upload) {
  if (!valid(upload)) throw new Error("Invalid upload metadata");
  // Persist an explicit allowlist, never a File, a signed URL, or session credentials.
  const { id, ownerId, lessonId, backendOrigin, sha256, sizeBytes, savedAt } = upload;
  records();
  localStorage.setItem(keyFor(upload), JSON.stringify({ id, ownerId, lessonId, backendOrigin, sha256, sizeBytes, savedAt }));
  records(keyFor(upload));
}

export function forgetUpload(upload: Upload) {
  // Each upload has its own key, so another tab's operation is retained.
  localStorage.removeItem(keyFor(upload));
}
